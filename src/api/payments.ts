/**
 * Tochiwears — Payment provider webhooks (public, signature-verified)
 */

import { Hono } from 'hono';
import { verifyWebhookSignature } from '@/lib/paystack';
import { findPaymentByReference, refreshPayment } from '@/lib/payments';

const app = new Hono();

/**
 * POST /payments/paystack/webhook
 * Set this URL in Paystack: Settings → API Keys & Webhooks → Live/Test Webhook URL.
 * The body is only used to find which payment to re-check; the status itself
 * is fetched from Paystack's verify API.
 */
app.post('/paystack/webhook', async (c) => {
  const raw = await c.req.text();
  if (!verifyWebhookSignature(raw, c.req.header('x-paystack-signature'))) {
    console.warn('Rejected Paystack webhook: bad signature');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  let event: { event?: string; data?: { reference?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  // Only charge events concern order payments; acknowledge everything else.
  if (!event.event?.startsWith('charge.')) return c.json({ received: true });

  const reference = event.data?.reference;
  const payment = reference ? await findPaymentByReference(reference) : null;
  if (!payment) {
    // Not one of ours (e.g. a payment made another way on the same account).
    console.warn(`Paystack ${event.event} for unknown reference ${reference}`);
    return c.json({ received: true });
  }

  // Errors propagate as 5xx so Paystack retries later.
  const updated = await refreshPayment(payment);
  console.log(`💳 Paystack ${event.event} → ${payment.reference}: ${updated.status}`);
  return c.json({ received: true });
});

export default app;
