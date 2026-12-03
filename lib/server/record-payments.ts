import type Stripe from 'stripe'
import { netPaid } from '@/lib/paid'
import { submitAwaitingRequest } from '@/lib/server/card-gate'
import { serviceDb, sendAndLog, stripe } from '@/lib/server/billing'
import { bookingPayment, paymentOnCanceledAlert } from '@/lib/server/emails'
import { adminRecipients } from '@/lib/server/unpaid-holds'
import { isSecured } from '@/lib/payment-policy'
import { bookingFacts } from '@/lib/server/booking-facts'
import { saveCardFromPaymentIntent } from '@/lib/server/booking-card'

// Turning a Stripe payment into a row in our ledger. Lives here rather
// than in the webhook because the webhook is not the only way these
// arrive: an event can be missed — a bad endpoint URL, a deploy mid-flight,
// a signature mismatch — and when that happens the money is real and the
// booking still says unpaid. The reconcile route replays the same work
// from Stripe's own record, so a missed event is a delay rather than a
// permanent hole.
//
// Every function here is idempotent on the Stripe id, so replaying costs
// nothing.

// What the customer actually paid with. Stripe Checkout can complete via
// card, Cash App Pay, or whatever else the dashboard enables — the ledger
// and the receipt should say which, not assume 'Card'.
async function howTheyPaid(ref: string | Stripe.PaymentIntent):
  Promise<{ ledger: 'stripe' | 'cashapp'; label: string }> {
  try {
    const pi = typeof ref === 'string'
      ? await stripe().paymentIntents.retrieve(ref, { expand: ['latest_charge'] })
      : ref
    let charge = pi.latest_charge
    if (typeof charge === 'string') charge = await stripe().charges.retrieve(charge)
    const type = charge && typeof charge !== 'string' ? charge.payment_method_details?.type : undefined
    if (type === 'cashapp') return { ledger: 'cashapp', label: 'Cash App' }
    return { ledger: 'stripe', label: 'Card' }
  } catch {
    // Never lose a payment record over a labelling lookup.
    return { ledger: 'stripe', label: 'Card' }
  }
}

// Record a Stripe invoice payment in our payments ledger, so membership
// charges (first signup and every monthly renewal) show on Payments and
// Reports beside desk payments. Idempotent on the invoice id.
// A hold becomes confirmed once it's secured (at least the deposit, or any
// payment when it has none). A finished or canceled booking is never
// reopened by a payment.
async function secureIfPaid(bookingId: string): Promise<void> {
  const db = serviceDb()
  // Paying shows they meant it: a request still waiting on its card is
  // sent to our team now (0064) rather than stranded.
  await submitAwaitingRequest(bookingId).catch((e) => console.error('[record-payments] submit request', e))
  const { data } = await db.from('bookings').select('status, deposit_cents, payments(amount_cents, status, refunds(amount_cents))').eq('id', bookingId).maybeSingle()
  const r = data as { status: string; deposit_cents: number | null; payments: { amount_cents: number; status: string }[] } | null
  if (!r || r.status !== 'hold') return
  const paid = netPaid(r.payments ?? [])
  if (!isSecured(paid, r.deposit_cents)) return
  await db.from('bookings').update({ status: 'confirmed', hold_expires_at: null, hold_warned_at: null })
    .eq('id', bookingId).eq('status', 'hold')
}

// Money on a canceled booking needs a person: refund it or rebook them.
async function alertCanceledPayment(b: { id: string; code: string; title: string }, amount: number, method: string) {
  try {
    const { data } = await serviceDb().from('bookings').select('client_name').eq('id', b.id).maybeSingle()
    const name = (data as { client_name?: string } | null)?.client_name ?? 'A customer'
    const body = paymentOnCanceledAlert({ code: b.code, name, amountCents: amount, method })
    for (const to of await adminRecipients()) await sendAndLog('booking.payment_on_canceled', to, body, { bookingId: b.id })
  } catch (e) {
    console.error('[record-payments] canceled alert', e)
  }
}

export async function recordInvoicePayment(invoice: Stripe.Invoice): Promise<void> {
  if (!invoice.id || !invoice.amount_paid || invoice.amount_paid <= 0) return
  const db = serviceDb()
  const { data: existing } = await db
    .from('payments')
    .select('id')
    .eq('stripe_payment_intent_id', invoice.id)
    .limit(1)
  if ((existing ?? []).length > 0) return
  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
  let accountId: string | null = null
  if (customerId) {
    const { data: acct } = await db.from('client_accounts').select('id').eq('stripe_customer_id', customerId).maybeSingle()
    accountId = (acct as { id: string } | null)?.id ?? null
  }
  const { data: org } = await db.from('organizations').select('id').limit(1).single()
  const what = invoice.lines?.data?.[0]?.description || 'Fitness membership'
  await db.from('payments').insert({
    org_id: (org as { id: string }).id,
    account_id: accountId,
    booking_id: null,
    method: 'stripe',
    status: 'paid',
    amount_cents: invoice.amount_paid,
    memo: `${invoice.customer_name ?? 'Member'} · ${what}`,
    stripe_payment_intent_id: invoice.id,
  })
}

// A member paid for their own booking through Checkout. Record it in the
// payments ledger exactly the way the desk would, stop the hold from
// expiring, and mail the deposit/paid-in-full receipt. Idempotent on the
// Checkout session id, so a replayed webhook can't double-charge the
// ledger. Two separate things: paying at least the deposit SECURES the
// booking (status → confirmed, the deposit clock stops); APPROVAL of a
// customer's request (approved_at) is a person's call and is untouched here.
export async function recordBookingCheckout(session: Stripe.Checkout.Session): Promise<void> {
  const bookingId = session.metadata?.booking_id
  const amount = session.amount_total ?? 0
  if (!bookingId || amount <= 0) return
  const db = serviceDb()
  const ref = typeof session.payment_intent === 'string' ? session.payment_intent : session.id
  const { data: existing } = await db.from('payments').select('id').eq('stripe_payment_intent_id', ref).limit(1)
  // limit(1), not maybeSingle(): if two copies ever exist, maybeSingle()
  // errors, reads as "not recorded", and the payment is recorded AGAIN.
  if ((existing ?? []).length > 0) return

  const { data: bookingRow } = await db.from('bookings')
    .select('id, code, title, account_id, status').eq('id', bookingId).maybeSingle()
  const b = bookingRow as { id: string; code: string; title: string; account_id: string | null; status: string } | null
  if (!b) return
  const wasCanceled = b.status === 'canceled'

  const paidWith = await howTheyPaid(ref)
  const { data: org } = await db.from('organizations').select('id').limit(1).single()
  const { data: paymentRow, error: insErr } = await db.from('payments').insert({
    org_id: (org as { id: string }).id,
    account_id: b.account_id,
    booking_id: b.id,
    method: paidWith.ledger,
    status: 'paid',
    amount_cents: amount,
    memo: `${b.title} · ${b.code}`,
    stripe_payment_intent_id: ref,
  }).select('id, code').single()
  // The other event for this same payment got here first (0060's unique
  // index) — it's recorded once, and its emails went with it.
  if (insErr?.code === '23505') return
  if (wasCanceled) await alertCanceledPayment(b, amount, paidWith.label)

  // A canceled booking stays canceled. This can genuinely happen — the
  // customer pays, the webhook is delayed, staff cancel in the meantime —
  // and quietly resurrecting the booking would put a room back on the
  // calendar that everyone believes is free. The payment above is still
  // recorded, because the money is real and somebody now owes a refund.
  if (!wasCanceled) await secureIfPaid(b.id)

  // The card they just paid with becomes the booking's card on file when
  // none is saved yet — the rental agreement requires one for damages.
  if (typeof session.payment_intent === 'string' && !wasCanceled) {
    try {
      const pi = await stripe().paymentIntents.retrieve(session.payment_intent)
      await saveCardFromPaymentIntent(pi, b.id)
    } catch { /* the payment is recorded either way */ }
  }

  // The receipt reads as a deposit or a paid-in-full note depending on
  // what's left, built from the booking row rather than anything Stripe sent.
  // Nothing is sent for a canceled booking — "you're all set" would be a lie,
  // and the refund sends its own email once staff issue it.
  if (wasCanceled) return
  const paymentCode = (paymentRow as { id: string; code?: string } | null)?.code
  const resolved = await bookingFacts(b.id)
  if (resolved) {
    await sendAndLog('booking.payment', resolved.to.email, bookingPayment(resolved.facts, {
      amountCents: amount,
      method: paidWith.label,
      code: paymentCode ?? b.code,
    }), { accountId: b.account_id, bookingId: b.id })
  }
}

// Same recording, from a bare PaymentIntent — desk charges (card on file,
// phone orders through Elements) have no Checkout session around them.
// Idempotent on the intent id, so the webhook and the confirm endpoint can
// both fire without doubling the ledger.
export async function recordBookingIntent(pi: Stripe.PaymentIntent): Promise<boolean> {
  if (pi.status !== 'succeeded') return false
  const bookingId = pi.metadata?.booking_id
  const amount = pi.amount_received ?? 0
  if (!bookingId || amount <= 0) return false
  const db = serviceDb()
  const { data: existing } = await db.from('payments').select('id').eq('stripe_payment_intent_id', pi.id).limit(1)
  if ((existing ?? []).length > 0) return true

  const { data: bookingRow } = await db.from('bookings')
    .select('id, code, title, account_id, status').eq('id', bookingId).maybeSingle()
  const b = bookingRow as { id: string; code: string; title: string; account_id: string | null; status: string } | null
  if (!b) return false
  const wasCanceled = b.status === 'canceled'

  const paidWith = await howTheyPaid(pi)
  const { data: org } = await db.from('organizations').select('id').limit(1).single()
  const { error: insErr } = await db.from('payments').insert({
    org_id: (org as { id: string }).id,
    account_id: b.account_id,
    booking_id: b.id,
    method: paidWith.ledger,
    status: 'paid',
    amount_cents: amount,
    memo: `${b.title} · ${b.code}`,
    stripe_payment_intent_id: pi.id,
    // A desk charge says who pressed the button (charge-card sets it).
    ...(/^[0-9a-f-]{36}$/i.test(pi.metadata?.taken_by_staff ?? '') ? { taken_by: pi.metadata.taken_by_staff } : {}),
  })
  if (insErr?.code === '23505') return true // recorded once already

  if (wasCanceled) { // money recorded; a canceled booking stays canceled
    await alertCanceledPayment(b, amount, paidWith.label)
    return true
  }
  await secureIfPaid(b.id)
  // The card they paid with becomes the booking's card on file — the same
  // as the Checkout path, whichever Stripe event arrives first.
  try { await saveCardFromPaymentIntent(pi, b.id) } catch { /* recorded either way */ }

  const resolved = await bookingFacts(b.id)
  if (resolved) {
    await sendAndLog('booking.payment', resolved.to.email, bookingPayment(resolved.facts, {
      amountCents: amount,
      method: paidWith.label,
      code: b.code,
    }), { accountId: b.account_id, bookingId: b.id })
  }
  return true
}
