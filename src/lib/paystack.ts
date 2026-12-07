/**
 * Tochiwears — Paystack API client
 *
 *   POST /transaction/initialize          { email, amount (kobo), reference, callback_url } → authorization_url
 *   GET  /transaction/verify/:reference   → status, amount (kobo), currency, channel, paid_at
 *   Webhooks: header `x-paystack-signature` = HMAC-SHA512(rawBody, secretKey), hex
 *
 * Paystack amounts are already in kobo, like ours.
 */

import crypto from 'node:crypto';

const SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const BASE_URL = (process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co').replace(/\/+$/, '');

export const paystackEnabled = Boolean(SECRET_KEY);
export const paystackMode = SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'test';

export class PaystackError extends Error {
  constructor(
    message: string,
    public httpStatus?: number,
  ) {
    super(message);
  }
}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!paystackEnabled) throw new PaystackError('Paystack is not configured');
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET_KEY}`, ...init.headers },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new PaystackError(`Could not reach Paystack: ${(err as Error).message}`);
  }
  const json = (await res.json().catch(() => null)) as PaystackEnvelope<T> | null;
  if (!res.ok || !json?.status) {
    throw new PaystackError(json?.message || `Paystack request failed (HTTP ${res.status})`, res.status);
  }
  return json.data;
}

export interface InitTransactionInput {
  amountKobo: number;
  email: string;
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
}

export interface InitTransactionResult {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export function initTransaction(input: InitTransactionInput) {
  return call<InitTransactionResult>('/transaction/initialize', {
    method: 'POST',
    body: JSON.stringify({
      email: input.email,
      amount: Math.round(input.amountKobo),
      currency: 'NGN',
      reference: input.reference,
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    }),
  });
}

export interface TransactionStatus {
  id: number;
  reference: string;
  /** success | failed | abandoned | ongoing | pending | processing | queued | reversed */
  status: string;
  /** In kobo. */
  amount: number;
  currency: string;
  channel?: string | null;
  paid_at?: string | null;
  gateway_response?: string | null;
}

/** Authoritative status, straight from Paystack. Never trust webhook bodies or redirects alone. */
export function verifyTransaction(reference: string) {
  return call<TransactionStatus>(`/transaction/verify/${encodeURIComponent(reference)}`, { method: 'GET' });
}

/** Constant-time check of the `x-paystack-signature` header against the raw request body. */
export function verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
  if (!SECRET_KEY || !signature) return false;
  const expected = crypto.createHmac('sha512', SECRET_KEY).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature.trim().toLowerCase(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
