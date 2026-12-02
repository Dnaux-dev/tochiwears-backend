/**
 * Tochiwears — Monnify (Moniepoint) API client
 *
 *   POST /api/v1/auth/login                              Basic base64(apiKey:secretKey) → accessToken
 *   POST /api/v1/merchant/transactions/init-transaction  → checkoutUrl (valid ~40 min)
 *   GET  /api/v2/merchant/transactions/query?paymentReference=…  → paymentStatus, amountPaid
 *   Webhooks: header `monnify-signature` = HMAC-SHA512(rawBody, secretKey), hex
 *
 * Amounts sent to / received from Monnify are in naira (decimals); we store kobo.
 */

import crypto from 'node:crypto';

const API_KEY = process.env.MONNIFY_API_KEY;
const SECRET_KEY = process.env.MONNIFY_SECRET_KEY;
const CONTRACT_CODE = process.env.MONNIFY_CONTRACT_CODE;
const BASE_URL = (process.env.MONNIFY_BASE_URL || 'https://sandbox.monnify.com').replace(/\/+$/, '');

export const monnifyEnabled = Boolean(API_KEY && SECRET_KEY && CONTRACT_CODE);
export const monnifyMode = /sandbox/i.test(BASE_URL) ? 'sandbox' : 'live';

export class MonnifyError extends Error {
  constructor(
    message: string,
    public httpStatus?: number,
  ) {
    super(message);
  }
}

interface MonnifyEnvelope<T> {
  requestSuccessful: boolean;
  responseMessage: string;
  responseCode: string;
  responseBody: T;
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function call<T>(path: string, init: RequestInit & { auth?: 'basic' | 'bearer' } = {}): Promise<T> {
  if (!monnifyEnabled) throw new MonnifyError('Monnify is not configured');
  const { auth = 'bearer', ...rest } = init;
  const authorization =
    auth === 'basic'
      ? `Basic ${Buffer.from(`${API_KEY}:${SECRET_KEY}`).toString('base64')}`
      : `Bearer ${await getAccessToken()}`;

  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...rest,
      headers: { 'Content-Type': 'application/json', Authorization: authorization, ...rest.headers },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new MonnifyError(`Could not reach Monnify: ${(err as Error).message}`);
  }

  const json = (await res.json().catch(() => null)) as MonnifyEnvelope<T> | null;
  if (!res.ok || !json?.requestSuccessful) {
    // A rejected token: clear it so the next call logs in again.
    if (res.status === 401 && auth === 'bearer') cachedToken = null;
    throw new MonnifyError(json?.responseMessage || `Monnify request failed (HTTP ${res.status})`, res.status);
  }
  return json.responseBody;
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const body = await call<{ accessToken: string; expiresIn: number }>('/api/v1/auth/login', {
    method: 'POST',
    auth: 'basic',
  });
  cachedToken = { value: body.accessToken, expiresAt: Date.now() + (body.expiresIn || 3000) * 1000 };
  return body.accessToken;
}

export const koboToNaira = (kobo: number) => Math.round(kobo) / 100;
export const nairaToKobo = (naira: number | string) => Math.round(Number(naira) * 100);

export interface InitTransactionInput {
  amountKobo: number;
  customerName: string;
  customerEmail: string;
  paymentReference: string;
  paymentDescription: string;
  redirectUrl: string;
  metadata?: Record<string, string>;
}

export interface InitTransactionResult {
  transactionReference: string;
  paymentReference: string;
  checkoutUrl: string;
}

export function initTransaction(input: InitTransactionInput) {
  return call<InitTransactionResult>('/api/v1/merchant/transactions/init-transaction', {
    method: 'POST',
    body: JSON.stringify({
      amount: koboToNaira(input.amountKobo),
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      paymentReference: input.paymentReference,
      paymentDescription: input.paymentDescription,
      currencyCode: 'NGN',
      contractCode: CONTRACT_CODE,
      redirectUrl: input.redirectUrl,
      paymentMethods: ['CARD', 'ACCOUNT_TRANSFER', 'USSD'],
      metadata: input.metadata,
    }),
  });
}

export interface TransactionStatus {
  transactionReference: string;
  paymentReference: string;
  /** PAID | OVERPAID | PARTIALLY_PAID | PENDING | EXPIRED | FAILED | … */
  paymentStatus: string;
  amountPaid: number | string;
  totalPayable?: number | string;
  paymentMethod?: string;
  paidOn?: string;
}

/** Authoritative status, straight from Monnify. Never trust webhook bodies or redirects alone. */
export function getTransactionByPaymentReference(paymentReference: string) {
  return call<TransactionStatus>(
    `/api/v2/merchant/transactions/query?paymentReference=${encodeURIComponent(paymentReference)}`,
    { method: 'GET' },
  );
}

/** Constant-time check of the `monnify-signature` header against the raw request body. */
export function verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
  if (!SECRET_KEY || !signature) return false;
  const expected = crypto.createHmac('sha512', SECRET_KEY).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature.trim().toLowerCase(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
