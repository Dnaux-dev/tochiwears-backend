/**
 * Tochiwears — Payments
 * One row per checkout attempt with the payment provider (Monnify).
 */

import { relations } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { bigint, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { orders } from './orders';

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().$defaultFn(() => uuidv7()),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    provider: text('provider').notNull().default('monnify'),
    /** Our reference sent to the provider (Monnify paymentReference). Unique per attempt. */
    reference: text('reference').notNull().unique(),
    /** Provider's own reference (Monnify transactionReference). */
    providerReference: text('provider_reference'),
    amountKobo: bigint('amount_kobo', { mode: 'number' }).notNull(),
    amountPaidKobo: bigint('amount_paid_kobo', { mode: 'number' }),
    /** pending | paid | partially_paid | failed | expired */
    status: text('status').notNull().default('pending'),
    /** Raw provider status, e.g. PAID, PENDING, PARTIALLY_PAID, EXPIRED. */
    providerStatus: text('provider_status'),
    checkoutUrl: text('checkout_url'),
    paymentMethod: text('payment_method'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index('payments_order_idx').on(t.orderId, t.createdAt),
    index('payments_provider_ref_idx').on(t.providerReference),
  ],
);

export const paymentsRelations = relations(payments, ({ one }) => ({
  order: one(orders, { fields: [payments.orderId], references: [orders.id] }),
}));

export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;
