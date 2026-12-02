/**
 * Tochiwears — Payment provider webhooks (public, signature-verified)
 */

import { Hono } from 'hono';
import { verifyWebhookSignature } from '@/lib/monnify';
import { findPaymentByReference, refreshPayment } from '@/lib/payments';

const app = new Hono();

/**
 * POST /payments/monnify/webhook
 * Configure this URL in the Monnify dashboard. The body is only used to find
 * which payment to re-check; the status itself is fetched from Monnify's API.
 */
app.post('/monnify/webhook', async (c) => {
  const raw = await c.req.text();
  if (!verifyWebhookSignature(raw, c.req.header('monnify-signature'))) {
    console.warn('Rejected Monnify webhook: bad signature');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  let event: { eventType?: string; eventData?: { paymentReference?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  const reference = event.eventData?.paymentReference;
  const payment = reference ? await findPaymentByReference(reference) : null;
  if (!payment) {
    // Not one of ours (or another integration on the same account): acknowledge so it isn't retried.
    console.warn(`Monnify webhook ${event.eventType} for unknown reference ${reference}`);
    return c.json({ received: true });
  }

  // Errors propagate as 5xx so Monnify retries later.
  const updated = await refreshPayment(payment);
  console.log(`💳 Monnify ${event.eventType} → ${payment.reference}: ${updated.status}`);
  return c.json({ received: true });
});

export default app;
