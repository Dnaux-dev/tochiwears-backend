/**
 * Tochiwears — Order payments via Monnify
 *
 * 1. startPayment: re-hold the order's stock, create a Monnify checkout, return checkoutUrl.
 * 2. Customer pays on Monnify; Monnify redirects to the frontend and sends a webhook.
 * 3. refreshPayment (from the webhook, the redirect page, or an admin) asks Monnify for the
 *    real status and, once fully paid, marks the order paid (which deducts stock).
 *
 * Status is only ever taken from Monnify's API, never from a webhook body or redirect.
 */

import crypto from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { orderItems, orders, payments, stockReservations, type Payment, type User } from '@/db/schema';
import { ApiError } from '@/lib/http';
import { getAvailability } from '@/lib/catalog';
import { transitionOrder } from '@/lib/orders';
import {
  getTransactionByPaymentReference,
  initTransaction,
  MonnifyError,
  monnifyEnabled,
  nairaToKobo,
  type TransactionStatus,
} from '@/lib/monnify';

/** Monnify checkout links last ~40 minutes; hold stock a little longer. */
const CHECKOUT_HOLD_MINUTES = 45;
/** Reuse an unfinished checkout instead of creating a new one within this window. */
const REUSE_CHECKOUT_MINUTES = 30;

const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
const PAYMENT_REDIRECT_URL = (process.env.PAYMENT_REDIRECT_URL || `${CLIENT_URL}/checkout/complete`).replace(
  /\/+$/,
  '',
);

export type PaymentStatus = 'pending' | 'paid' | 'partially_paid' | 'failed' | 'expired';

function assertEnabled() {
  if (!monnifyEnabled) throw new ApiError(503, 'Online payment is not configured on the server');
}

/** Fields safe to show customers. */
export function publicPayment(p: Payment) {
  return {
    id: p.id,
    reference: p.reference,
    status: p.status,
    amountKobo: p.amountKobo,
    amountPaidKobo: p.amountPaidKobo,
    paymentMethod: p.paymentMethod,
    paidAt: p.paidAt,
    createdAt: p.createdAt,
  };
}

export function listPayments(orderId: string) {
  return db.select().from(payments).where(eq(payments.orderId, orderId)).orderBy(desc(payments.createdAt));
}

/**
 * Hold this order's stock again for the length of a checkout. Throws 409 if an
 * item is no longer available (e.g. the original hold expired and it sold out).
 */
async function reholdStock(orderId: string) {
  await db.transaction(async (tx) => {
    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    const variantIds = items.map((i) => i.variantId);

    await tx.execute(
      sql`select 1 from inventory where variant_id in (${sql.join(variantIds.map((v) => sql`${v}`), sql`, `)}) order by variant_id for update`,
    );
    const own = await tx
      .select({ variantId: stockReservations.variantId, quantity: stockReservations.quantity })
      .from(stockReservations)
      .where(and(eq(stockReservations.orderId, orderId), sql`${stockReservations.expiresAt} > now()`));
    const availability = await getAvailability(variantIds, tx);

    const short = items.filter((i) => {
      const stock = availability.get(i.variantId)!;
      const heldByThisOrder = own.filter((r) => r.variantId === i.variantId).reduce((n, r) => n + r.quantity, 0);
      return !stock.allowBackorder && i.quantity > stock.available + heldByThisOrder;
    });
    if (short.length) {
      throw new ApiError(409, 'Some items in this order are no longer in stock', {
        items: short.map((i) => ({ sku: i.sku, productName: i.productName, requested: i.quantity })),
      });
    }

    await tx.delete(stockReservations).where(eq(stockReservations.orderId, orderId));
    const expiresAt = new Date(Date.now() + CHECKOUT_HOLD_MINUTES * 60_000);
    await tx
      .insert(stockReservations)
      .values(items.map((i) => ({ orderId, variantId: i.variantId, quantity: i.quantity, expiresAt })));
  });
}

/**
 * Start (or resume) online payment for a pending order owned by `user`.
 */
export async function startPayment(user: User, orderId: string) {
  assertEnabled();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order || order.userId !== user.id) throw new ApiError(404, 'Order not found');
  if (order.status !== 'pending') throw new ApiError(400, `This order is already ${order.status}`);
  if (order.totalKobo <= 0) throw new ApiError(400, 'This order has nothing to pay');

  // Resume a recent unfinished checkout rather than opening a second one.
  const [recent] = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.orderId, order.id),
        eq(payments.status, 'pending'),
        sql`${payments.createdAt} > now() - make_interval(mins => ${REUSE_CHECKOUT_MINUTES})`,
      ),
    )
    .orderBy(desc(payments.createdAt))
    .limit(1);
  if (recent?.checkoutUrl && recent.amountKobo === order.totalKobo) {
    return { payment: recent, reused: true };
  }

  await reholdStock(order.id);

  const reference = `${order.orderNumber}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const [payment] = await db
    .insert(payments)
    .values({ orderId: order.id, reference, amountKobo: order.totalKobo })
    .returning();

  try {
    const result = await initTransaction({
      amountKobo: order.totalKobo,
      customerName: [order.customerFirstName, order.customerLastName].filter(Boolean).join(' ') || order.customerEmail,
      customerEmail: order.customerEmail,
      paymentReference: reference,
      paymentDescription: `Tochiwears order ${order.orderNumber}`,
      redirectUrl: `${PAYMENT_REDIRECT_URL}?orderId=${order.id}`,
      metadata: { orderId: order.id, orderNumber: order.orderNumber },
    });
    const [updated] = await db
      .update(payments)
      .set({ providerReference: result.transactionReference, checkoutUrl: result.checkoutUrl })
      .where(eq(payments.id, payment.id))
      .returning();
    return { payment: updated, reused: false };
  } catch (err) {
    await db.update(payments).set({ status: 'failed', providerStatus: 'INIT_FAILED' }).where(eq(payments.id, payment.id));
    if (err instanceof MonnifyError) {
      console.error(`Monnify init failed for ${reference}:`, err.message);
      throw new ApiError(502, 'Could not start payment with Monnify. Please try again.', { reason: err.message });
    }
    throw err;
  }
}

function normalize(tx: TransactionStatus, expectedKobo: number): { status: PaymentStatus; paidKobo: number } {
  const paidKobo = nairaToKobo(tx.amountPaid ?? 0);
  switch ((tx.paymentStatus || '').toUpperCase()) {
    case 'PAID':
    case 'OVERPAID':
      return { status: paidKobo >= expectedKobo ? 'paid' : 'partially_paid', paidKobo };
    case 'PARTIALLY_PAID':
      return { status: 'partially_paid', paidKobo };
    case 'EXPIRED':
      return { status: 'expired', paidKobo };
    case 'FAILED':
    case 'CANCELLED':
    case 'ABANDONED':
    case 'REVERSED':
      return { status: 'failed', paidKobo };
    default:
      return { status: 'pending', paidKobo };
  }
}

async function appendAdminNote(orderId: string, note: string) {
  await db
    .update(orders)
    .set({ adminNotes: sql`concat_ws(E'\\n', ${orders.adminNotes}, ${note}::text)` })
    .where(and(eq(orders.id, orderId), sql`coalesce(${orders.adminNotes}, '') not like ${'%' + note + '%'}`));
}

/**
 * Ask Monnify for a payment's real status and apply it. Idempotent: safe to
 * call from the webhook, the redirect page and admins at the same time.
 */
export async function refreshPayment(payment: Payment): Promise<Payment> {
  assertEnabled();
  let tx: TransactionStatus;
  try {
    tx = await getTransactionByPaymentReference(payment.reference);
  } catch (err) {
    if (err instanceof MonnifyError) {
      throw new ApiError(502, 'Could not check payment status with Monnify', { reason: err.message });
    }
    throw err;
  }

  const { status, paidKobo } = normalize(tx, payment.amountKobo);
  // "paid" is final: never downgrade it.
  const nextStatus = payment.status === 'paid' ? 'paid' : status;
  const [updated] = await db
    .update(payments)
    .set({
      status: nextStatus,
      providerStatus: tx.paymentStatus,
      providerReference: tx.transactionReference || payment.providerReference,
      amountPaidKobo: paidKobo,
      paymentMethod: tx.paymentMethod ?? payment.paymentMethod,
      ...(nextStatus === 'paid' && !payment.paidAt && { paidAt: tx.paidOn ? new Date(tx.paidOn) : new Date() }),
    })
    .where(eq(payments.id, payment.id))
    .returning();

  if (nextStatus === 'paid') await markOrderPaid(updated);
  if (nextStatus === 'partially_paid') {
    await appendAdminNote(
      payment.orderId,
      `⚠️ Payment ${payment.reference} is PARTIAL: ₦${(paidKobo / 100).toLocaleString()} of ₦${(payment.amountKobo / 100).toLocaleString()} received. Not fulfilled.`,
    );
  }
  return updated;
}

async function markOrderPaid(payment: Payment) {
  const [order] = await db.select().from(orders).where(eq(orders.id, payment.orderId)).limit(1);
  if (!order) return;

  if (order.status === 'pending') {
    try {
      await transitionOrder(order.id, 'paid', { actorId: `monnify:${payment.reference}`, allowShortfall: true });
    } catch (err) {
      // Another request (webhook vs redirect) marked it paid first: fine.
      const [now] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, order.id));
      if (now?.status === 'pending') throw err;
    }
  } else if (order.status === 'cancelled' || order.status === 'refunded') {
    await appendAdminNote(
      order.id,
      `⚠️ Payment ${payment.reference} (₦${(payment.amountKobo / 100).toLocaleString()}) was received after the order was ${order.status}. Refund the customer or reinstate the order.`,
    );
  }
}

/** Refresh the order's unfinished payments (latest first) and return them all. */
export async function refreshOrderPayments(orderId: string) {
  const open = await db
    .select()
    .from(payments)
    .where(and(eq(payments.orderId, orderId), inArray(payments.status, ['pending', 'partially_paid'])))
    .orderBy(desc(payments.createdAt))
    .limit(3);
  for (const p of open) {
    if (p.providerStatus === 'INIT_FAILED') continue;
    await refreshPayment(p);
  }
  return listPayments(orderId);
}

export async function findPaymentByReference(reference: string) {
  const [payment] = await db.select().from(payments).where(eq(payments.reference, reference)).limit(1);
  return payment ?? null;
}
