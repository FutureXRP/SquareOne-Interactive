import { NextResponse } from 'next/server'
import { netPaid } from '@/lib/paid'
import { stripe, stripeConfigured, getCaller, ensureCustomer, siteUrl, serviceDb } from '@/lib/server/billing'
import { waiversDueForBooking, WAIVER_FIRST_MESSAGE } from '@/lib/server/booking-waivers'

// A member paying for their own room/party booking from their account —
// a deposit to lock it in, or the balance before the day of. No staff, no
// phone call.
//
// The browser names the booking and which half it's paying; the amount is
// computed here from the booking row, so a shopper can't talk the price
// down by posting a smaller number.

interface BookingRow {
  id: string
  code: string
  title: string
  price_cents: number
  status: string
  account_id: string | null
  deposit_cents?: number | null
  payments: { amount_cents: number; status: string }[]
}

const COL_SETS = [
  'id, code, title, price_cents, status, account_id, deposit_cents, payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, price_cents, status, account_id, payments(amount_cents, status, refunds(amount_cents))',
]

export async function POST(req: Request) {
  if (!stripeConfigured()) return NextResponse.json({ error: 'stripe_not_configured' }, { status: 501 })
  const caller = await getCaller(req)
  if (!caller) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  const { bookingId, which, amountCents } = (await req.json().catch(() => ({}))) as
    { bookingId?: string; which?: 'deposit' | 'balance' | 'custom'; amountCents?: number }
  if (!bookingId) return NextResponse.json({ error: 'missing bookingId' }, { status: 400 })

  try {
    const db = serviceDb()
    let b: BookingRow | null = null
    for (const cols of COL_SETS) {
      const { data, error } = await db.from('bookings').select(cols).eq('id', bookingId).maybeSingle()
      if (!error && data) { b = data as unknown as BookingRow; break }
    }
    if (!b) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    // Someone else's booking is none of this caller's business.
    if (b.account_id !== caller.accountId) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
    if (b.status === 'canceled') return NextResponse.json({ error: 'canceled' }, { status: 409 })

    const paid = netPaid(b.payments ?? [])
    const balance = Math.max(0, b.price_cents - paid)
    if (balance <= 0) return NextResponse.json({ error: 'already_paid' }, { status: 409 })
    // Waivers first, payment second — the same rule as the pay link.
    if ((await waiversDueForBooking(b.id)).length > 0) {
      return NextResponse.json({ error: 'waiver_required', message: WAIVER_FIRST_MESSAGE }, { status: 409 })
    }

    // A deposit only means something while it's still smaller than what's
    // left; past that point "deposit" and "balance" are the same button.
    // Partial payments run from the deposit (or $10 when none is set) up
    // to the balance — clamped here, never trusted from the browser.
    const depositDue = b.deposit_cents && b.deposit_cents > 0 ? Math.max(0, b.deposit_cents - paid) : 0
    const minPartial = depositDue > 0 ? Math.min(depositDue, balance) : Math.min(1000, balance)
    let amount: number
    if (which === 'deposit' && depositDue > 0) {
      amount = Math.min(depositDue, balance)
    } else if (which === 'custom') {
      const asked = Math.round(Number(amountCents) || 0)
      if (asked < minPartial) return NextResponse.json({ error: 'too_small', minCents: minPartial }, { status: 400 })
      amount = Math.min(asked, balance)
    } else {
      amount = balance
    }
    if (amount <= 0) return NextResponse.json({ error: 'nothing_due' }, { status: 409 })

    const customer = await ensureCustomer(caller)
    const base = siteUrl(req)
    const label = which === 'custom' && amount < balance ? 'Partial payment' : amount < balance ? 'Deposit' : 'Balance'

    // Same as the pay link: a checkout page closes at the hold's 24-hour
    // deadline (Stripe allows 30 minutes to 24 hours).
    let expiresAt: number | undefined
    {
      const { data: h } = await db.from('bookings').select('status, hold_expires_at, hold_warned_at').eq('id', b.id).maybeSingle()
      const hold = h as { status: string; hold_expires_at: string | null; hold_warned_at: string | null } | null
      if (hold?.status === 'hold' && hold.hold_warned_at && hold.hold_expires_at) {
        const now = Math.floor(Date.now() / 1000)
        expiresAt = Math.min(now + 24 * 3600 - 60, Math.max(now + 31 * 60, Math.floor(new Date(hold.hold_expires_at).getTime() / 1000)))
      }
    }
    const session = await stripe().checkout.sessions.create({
      mode: 'payment',
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      customer,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: amount,
          product_data: {
            name: `${b.title} — ${label}`,
            description: `Booking ${b.code}`,
          },
        },
      }],
      payment_intent_data: {
        metadata: { booking_id: b.id, account_id: caller.accountId, kind: 'booking' },
        // Save the card so the desk can charge the balance later with the
        // customer's say-so, instead of asking them to type it again.
        setup_future_usage: 'off_session',
      },
      metadata: { booking_id: b.id, account_id: caller.accountId, kind: 'booking' },
      success_url: `${base}/account?paid=${b.code}`,
      cancel_url: `${base}/account`,
    })

    return NextResponse.json({ url: session.url, amountCents: amount })
  } catch (e) {
    console.error('[billing/booking-checkout]', e)
    return NextResponse.json({ error: 'checkout_failed' }, { status: 500 })
  }
}
