import { serviceDb } from '@/lib/server/billing'
import { netPaid } from '@/lib/paid'
import type { BookingFacts } from '@/lib/server/emails'
import { waiversDueForBooking } from '@/lib/server/booking-waivers'
import { bookingDoc } from '@/lib/server/booking-card'
import { withinDepositWindow, clockStartsAt, isSecured } from '@/lib/payment-policy'

function site(): string {
  return (process.env.NEXT_PUBLIC_SITE_URL || '').replace(/\/$/, '')
}

// Everything an email needs to say about a booking, read straight from the
// database. Shared by /api/notify (browser-triggered confirmations) and the
// Stripe webhook (a member paying for their own booking), so both write the
// same words from the same rows.

export interface BookingRecord {
  id: string; code: string; title: string; client_name: string; during: string
  price_cents: number; status: string; account_id: string | null
  deposit_cents?: number | null
  contact_email?: string | null
  contact_phone?: string | null
  note?: string | null
  approved_at?: string | null
  pay_token?: string | null
  canceled_via?: string | null
  canceled_by_staff?: { name: string } | null
  facilities: { name: string } | null
  setup_min?: number
  cleanup_min?: number
  card_last4?: string | null
  hold_expires_at?: string | null
  hold_warned_at?: string | null
  addon_ids?: string[] | null
  payments: { amount_cents: number; status: string }[]
}

const COL_SETS = [
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, contact_phone, note, approved_at, pay_token, canceled_via, canceled_by_staff:canceled_by(name), setup_min, cleanup_min, card_last4, hold_expires_at, hold_warned_at, addon_ids, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, contact_phone, note, approved_at, pay_token, canceled_via, canceled_by_staff:canceled_by(name), setup_min, cleanup_min, card_last4, hold_expires_at, hold_warned_at, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, contact_phone, note, approved_at, pay_token, canceled_via, canceled_by_staff:canceled_by(name), setup_min, cleanup_min, card_last4, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, contact_phone, note, approved_at, pay_token, canceled_via, canceled_by_staff:canceled_by(name), setup_min, cleanup_min, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, note, approved_at, pay_token, canceled_via, canceled_by_staff:canceled_by(name), setup_min, cleanup_min, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, note, approved_at, pay_token, canceled_via, canceled_by_staff:canceled_by(name), facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, note, approved_at, pay_token, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, note, approved_at, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, contact_email, note, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, deposit_cents, note, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
  'id, code, title, client_name, during, price_cents, status, account_id, facilities:facility_id(name), payments(amount_cents, status, refunds(amount_cents))',
]

// The address we write to: the booking's own contact email first (walk-ins
// booked at the desk), otherwise the account holder's.
export async function recipientFor(accountId: string | null, contactEmail: string | null): Promise<{ email: string; name: string; phone?: string | null } | null> {
  if (contactEmail) return { email: contactEmail, name: '' }
  if (!accountId) return null
  // clients.phone arrives with 0049 — fall back to email-only before it.
  let data: unknown[] | null = null
  for (const cols of ['full_name, email, phone, is_primary', 'full_name, email, is_primary']) {
    const res = await serviceDb()
      .from('clients')
      .select(cols)
      .eq('account_id', accountId)
      .order('is_primary', { ascending: false })
      .limit(1)
    if (!res.error) { data = res.data; break }
  }
  const row = (data as { full_name: string; email: string | null; phone?: string | null }[] | null)?.[0]
  return row?.email ? { email: row.email, name: row.full_name, phone: row.phone?.trim() || null } : null
}

function parseRange(during: string): { from: Date; to: Date } | null {
  const m = /^[[(]"?([^",]+)"?\s*,\s*"?([^")\]]+)"?[)\]]$/.exec(during)
  if (!m) return null
  return { from: new Date(m[1]), to: new Date(m[2]) }
}

// "Wednesday, November 11 at 3 PM" — how a hold's deadline reads.
export function deadlinePhrase(iso: string): string {
  const d = new Date(iso)
  const day = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Chicago' })
  return `${day} at ${hour(d)}`
}

function hour(d: Date): string {
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: d.getMinutes() ? '2-digit' : undefined, timeZone: 'America/Chicago' })
}

// The facts with or without a customer address. Staff-facing emails (an
// assignment alert) must not depend on the CUSTOMER having an email on
// file — a desk booking with no contact email still has a staff member
// who needs to know they're running it.
export async function bookingFactsAny(bookingId: string):
  Promise<{ b: BookingRecord; facts: BookingFacts; to: { email: string; name: string } | null } | null> {
  let b: BookingRecord | null = null
  for (const cols of COL_SETS) {
    const { data, error } = await serviceDb().from('bookings').select(cols).eq('id', bookingId).maybeSingle()
    if (!error && data) { b = data as unknown as BookingRecord; break }
  }
  if (!b) return null
  const to = await recipientFor(b.account_id, b.contact_email ?? null)
  const range = parseRange(b.during)
  // Signed — online or uploaded (0059) — AND still describing this event:
  // one signed before the date, time, or rooms changed needs signing again.
  let agreementSigned: boolean | undefined
  {
    const { data: ag, error: agErr } = await serviceDb().from('rental_agreements').select('id').eq('booking_id', b.id).maybeSingle()
    if (!agErr) {
      agreementSigned = !!ag
      if (ag) {
        const d = await bookingDoc(b.id).catch(() => null)
        if (d?.agreementStale) agreementSigned = false
      }
    }
  }
  // The unbilled buffer around the event (0039) — what staff running it
  // need for arrive-by and stay-until times.
  const setupMin = b.setup_min ?? 0
  const cleanupMin = b.cleanup_min ?? 0
  const paid = netPaid(b.payments)
  // Waivers still owed (0054) — only worth a lookup while it's live.
  const waiversDue = b.status === 'hold' || b.status === 'confirmed' ? (await waiversDueForBooking(b.id)).length : 0
  // Extras from what's actually booked (addon_ids); the old "Add-ons:"
  // note line only for rows from before add-ons were tracked.
  let addons: string | undefined
  if (b.addon_ids && b.addon_ids.length > 0) {
    const { data: ad } = await serviceDb().from('addons').select('id, name').in('id', b.addon_ids)
    const names = ((ad ?? []) as { id: string; name: string }[]).map((x) => x.name)
    addons = names.length > 0 ? names.join(', ') : undefined
  }
  if (!addons && b.note?.startsWith('Add-ons:')) addons = b.note.replace('Add-ons: ', '')
  return {
    b,
    to,
    facts: {
      code: b.code,
      room: b.facilities?.name ?? 'Your room',
      what: b.title,
      date: range ? range.from.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Chicago' }) : '—',
      time: range ? `${hour(range.from)} – ${hour(range.to)}` : '—',
      priceCents: b.price_cents,
      paidCents: paid,
      depositCents: b.deposit_cents ?? null,
      name: to?.name || b.client_name,
      addons,
      // The raw note reaches staff emails; the legacy Add-ons: shape
      // already surfaces through addons above.
      note: b.note && !b.note.startsWith('Add-ons:') ? b.note : undefined,
      // Whether a member account is behind this booking — a booking taken
      // at the desk against a bare email gets a sign-up nudge instead.
      hasAccount: !!b.account_id,
      // The number staff can call about this event: the booking's own
      // phone first, else the account's primary member.
      phone: b.contact_phone?.trim() || to?.phone || undefined,
      // The rental agreement and card on file (0053): undefined before the
      // migration, so the email nudge only speaks once the step exists.
      agreementSigned,
      cardOnFile: 'card_last4' in b ? !!b.card_last4 : undefined,
      inReview: 'approved_at' in b ? b.approved_at === null : undefined,
      // The direct pay link, when 0037 has run and there's something owed.
      payUrl: b.pay_token ? `${site()}/pay/${b.pay_token}` : undefined,
      setupMin: setupMin > 0 ? setupMin : undefined,
      cleanupMin: cleanupMin > 0 ? cleanupMin : undefined,
      arriveBy: range && setupMin > 0 ? hour(new Date(range.from.getTime() - setupMin * 60_000)) : undefined,
      stayUntil: range && cleanupMin > 0 ? hour(new Date(range.to.getTime() + cleanupMin * 60_000)) : undefined,
      canceledVia: (b.canceled_via as BookingFacts['canceledVia']) ?? undefined,
      canceledByName: b.canceled_by_staff?.name ?? undefined,
      // The unpaid hold's 24-hour deadline, once it has been given one.
      holdDeadline: b.status === 'hold' && b.hold_warned_at && b.hold_expires_at && !isSecured(paid, b.deposit_cents)
        ? deadlinePhrase(b.hold_expires_at)
        : undefined,
      waiversDue: waiversDue > 0 ? waiversDue : undefined,
      status: b.status,
      // More than 14 days out with nothing paid: the day the 24 hours to
      // pay the deposit will start.
      depositClockOn: b.status === 'hold' && !isSecured(paid, b.deposit_cents) && !b.hold_warned_at && range && !withinDepositWindow(range.from)
        ? clockStartsAt(range.from).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Chicago' })
        : undefined,
    },
  }
}

// Customer-facing emails still require someone to send to.
export async function bookingFacts(bookingId: string):
  Promise<{ b: BookingRecord; facts: BookingFacts; to: { email: string; name: string } } | null> {
  const r = await bookingFactsAny(bookingId)
  if (!r || !r.to) return null
  return { b: r.b, facts: r.facts, to: r.to }
}
