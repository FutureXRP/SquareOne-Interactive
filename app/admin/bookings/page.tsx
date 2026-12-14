'use client'
import { agreementMatchesTime } from '@/lib/rental-agreement'
import { tulsaInstant } from '@/lib/tulsa-time'
import Link from 'next/link'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { PageHero, HeroStat } from '@/components/admin/PageHero'
import { card, INK, SUB, FAINT, LINE, BLUE, GREEN, GOLD, RED } from '@/lib/theme'
import { formatCents, formatHour } from '@/lib/format'
import { getActiveRooms, roomLabel, rentalPriceCentsAt, type RoomConfig } from '@/lib/facilities-store'
import { getMyStaff, getStaff, ROLE_LABEL, CAN_BOOK, type StaffMember } from '@/lib/staff-store'
import { getActiveAddons, addonPriceCents, addonPriceLabel, type AddonConfig } from '@/lib/addons-store'
import { getActivePackages, type EventPackage } from '@/lib/packages-store'
import {
  getStaffBookings, addStaffBooking, addStaffBookingMulti, rescheduleBooking, updateBookingFields, recordPayment, deleteBooking, isoDate,
  markBookingsSeen, setBookingRunBy, addonsTaken, isInReview, approveBooking, keepWithoutDeposit, sendWithoutCard, reinstateBooking, canceledByLabel, bookingPayUrl, contactsForAccounts, findAccountByEmail, type AccountContact,
  BOOKINGS_EVENT, PAY_LABEL, type StaffBooking, type PayMethod,
} from '@/lib/staff-bookings-store'
import { isSupabaseConfigured } from '@/lib/supabase'
import { ChargeCard } from '@/components/admin/ChargeCard'
import { BookingAgreementCard } from '@/components/admin/BookingAgreementCard'
import { ChangeRequestsQueue } from '@/components/admin/ChangeRequestsQueue'
import { getAgreementStatuses, AGREEMENTS_EVENT, type AgreementStatus } from '@/lib/agreements-store'

// Signed dollars → cents: "-25" and "25" both work, for adjustments that
// can cut or add to a price.
function signedCents(v: string): number {
  const n = Number.parseFloat(v.replace(/[$,\s]/g, ''))
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

function dollarsToCents(v: string): number {
  const n = Number.parseFloat(v.replace(/[$,\s]/g, ''))
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0
}

const START_TIMES = Array.from({ length: 16 }, (_, i) => i + 6) // 6 AM – 9 PM
const PAY_METHODS: PayMethod[] = ['stripe', 'cash', 'cashapp', 'check', 'card']

function PayButtons({ onPick, picked, disabled }: { onPick: (m: PayMethod) => void; picked?: PayMethod | null; disabled?: boolean }) {
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {PAY_METHODS.map((m) => (
        <button key={m} disabled={disabled} onClick={() => onPick(m)} style={{
          font: 'inherit', cursor: 'pointer', fontSize: 12.5, fontWeight: 600,
          color: picked === m ? '#fff' : SUB, background: picked === m ? BLUE : '#fff',
          border: `1.5px solid ${picked === m ? BLUE : LINE}`, borderRadius: 999, padding: '6px 15px',
          opacity: disabled ? 0.5 : 1,
        }}>
          {PAY_LABEL[m]}
        </button>
      ))}
    </div>
  )
}

export default function AdminBookingsPage() {
  const [bookings, setBookings] = useState<StaffBooking[]>([])
  const [rooms, setRooms] = useState<RoomConfig[]>([])
  const [me, setMe] = useState<StaffMember | null>(null)
  const [allStaff, setAllStaff] = useState<StaffMember[]>([])
  const [allAddons, setAllAddons] = useState<AddonConfig[]>([])
  const [showNew, setShowNew] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [payingId, setPayingId] = useState<string | null>(null)
  // Where that panel opened: under the row in the list, or in the unpaid
  // list at the top — it opens where it was clicked, never somewhere else.
  const [payingFrom, setPayingFrom] = useState<'list' | 'queue'>('list')
  // Keep a clicked row where it is on screen while panels above it open
  // or close (otherwise the page lurches and staff lose their place).
  const anchorRef = useRef<{ id: string; top: number } | null>(null)
  const holdPlace = (id: string) => {
    const el = document.getElementById(`bk-${id}`)
    anchorRef.current = el ? { id, top: el.getBoundingClientRect().top } : null
  }
  const [payAmount, setPayAmount] = useState('') // blank = the whole balance
  const [conflictMsg, setConflictMsg] = useState(false)
  const [addonConflictMsg, setAddonConflictMsg] = useState(false)
  const [busyWrite, setBusyWrite] = useState(false)
  // "Run by" is a two-step: pick the name, then explicitly confirm — the
  // confirm is what saves it and sends the assignment email, so nobody is
  // put on a booking (or emailed about one) by a slipped dropdown.
  const [pendingRunBy, setPendingRunBy] = useState<Record<string, string | null>>({})
  const [runByNote, setRunByNote] = useState<Record<string, { ok: boolean; text: string }>>({})

  const confirmRunBy = async (bookingId: string, staffId: string | null) => {
    const who = staffId ? allStaff.find((s) => s.id === staffId) : null
    const res = await setBookingRunBy(bookingId, staffId)
    setPendingRunBy((cur) => { const n = { ...cur }; delete n[bookingId]; return n })
    // The note reports what the SERVER says happened — never a promise the
    // email went out unless it actually did.
    const why: Record<string, string> = {
      no_staff_login: 'they have no login linked — link one on Settings, then re-confirm',
      no_email: 'their login has no email address on it',
      not_found: 'the booking details could not be read',
      signed_out: 'your session expired — sign in and re-confirm',
      network: 'the server could not be reached — re-confirm to retry',
    }
    setRunByNote((cur) => ({
      ...cur,
      [bookingId]: !res.ok
        ? { ok: false, text: 'Could not save the assignment — try again.' }
        : !who
          ? { ok: true, text: 'Assignment removed. No email is sent for removals.' }
          : res.alertSent
            ? { ok: true, text: `${who.name} is assigned — the alert email is on its way to their login address. It will show under Email health → Recent sends.` }
            : { ok: false, text: `${who.name} is assigned, but the alert email was NOT sent: ${why[res.alertReason ?? ''] ?? res.alertReason ?? 'unknown reason'}.` },
    }))
  }
  // Canceled bookings are kept, not deleted — but they shouldn't be the
  // first thing the desk reads through.
  const [showCanceled, setShowCanceled] = useState(false)
  // account id → the member's email and phone, for store bookings whose
  // contact details live on the account rather than the booking row.
  const [accountContacts, setAccountContacts] = useState<Map<string, AccountContact>>(new Map())
  // A calendar deep-link waiting to scroll its booking into view.
  const [scrollToId, setScrollToId] = useState<string | null>(null)
  // booking id → signed rental agreement; null until 0053 runs.
  const [agreements, setAgreements] = useState<Map<string, AgreementStatus> | null>(null)

  useEffect(() => {
    if (!scrollToId || bookings.length === 0) return
    const el = document.getElementById(`bk-${scrollToId}`)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    // Clear the target either way — a scroll request that lingers fires
    // again on the next bookings refresh and yanks the page out from
    // under whatever staff are typing.
    setScrollToId(null)
  }, [scrollToId, bookings])

  useLayoutEffect(() => {
    const a = anchorRef.current
    if (!a) return
    anchorRef.current = null
    const el = document.getElementById(`bk-${a.id}`)
    if (el) window.scrollBy(0, el.getBoundingClientRect().top - a.top)
  }, [payingId, editingId, payingFrom])

  // New-booking form state
  const [nbClient, setNbClient] = useState('')
  const [nbTitle, setNbTitle] = useState('')
  const [nbRoom, setNbRoom] = useState('')
  // Extra rooms held for the same window — a promotion or facility-wide
  // event blocks every room it touches, priced once on the lead room.
  const [nbMoreRooms, setNbMoreRooms] = useState<string[]>([])
  const [conflictRooms, setConflictRooms] = useState<string[] | null>(null)
  const [nbDate, setNbDate] = useState('')
  const [nbStart, setNbStart] = useState(17)
  const [nbHours, setNbHours] = useState(2)
  const [nbPrice, setNbPrice] = useState('')
  // One-time price adjustment: ± dollars plus the why, shown as its own
  // line above the total and written into the booking's notes.
  const [nbAdjust, setNbAdjust] = useState('')
  const [nbAdjustWhy, setNbAdjustWhy] = useState('')
  // Free-text for the people working the event — room changes, allergies,
  // where the tables go. Rides on the booking and lands in the run-by email.
  const [nbNote, setNbNote] = useState('')
  const [nbDeposit, setNbDeposit] = useState('') // '' = room default
  const [nbPay, setNbPay] = useState<PayMethod | 'hold'>('hold')
  const [nbAddons, setNbAddons] = useState<string[]>([])
  const [nbRunBy, setNbRunBy] = useState('')
  const [nbPackage, setNbPackage] = useState('')
  const [nbEmail, setNbEmail] = useState('')
  const [nbPhone, setNbPhone] = useState('')
  // Does the typed email belong to an existing account? undefined = still
  // checking or nothing typed; null = no account; else the match.
  const [nbAcct, setNbAcct] = useState<{ accountId: string; name: string } | null | undefined>(undefined)
  const [nbTaken, setNbTaken] = useState<string[]>([]) // extras booked elsewhere for this window
  const [packages, setPackages] = useState<EventPackage[]>([])

  useEffect(() => {
    if (!isSupabaseConfigured()) return
    let on = true
    const sync = () => {
      Promise.all([getStaffBookings(), getActiveRooms(), getMyStaff(), getStaff().catch(() => []), getActiveAddons().catch(() => []), getActivePackages().catch(() => [])]).then(([b, r, m, s, a, pk]) => {
        if (on) { setBookings(b); setRooms(r); setMe(m); setAllStaff(s); setAllAddons(a); setPackages(pk) }
        // Member contact details live on the account, not the booking row.
        contactsForAccounts(b.map((x) => x.accountId ?? '').filter(Boolean))
          .then((em) => { if (on) setAccountContacts(em) }).catch(() => {})
        getAgreementStatuses().then((m) => { if (on) setAgreements(m) }).catch(() => {})
      }).catch(() => {})
    }
    sync()
    setNbDate(isoDate(0))
    markBookingsSeen() // clears the sidebar's new-booking badge
    // Front Desk deep-link: /admin/bookings?new=1 opens the booking form
    if (new URLSearchParams(window.location.search).get('new') === '1') setShowNew(true)
    // Calendar deep-link: ?open=<id> opens that booking's full details.
    const openId = new URLSearchParams(window.location.search).get('open')
    if (openId) { setEditingId(openId); setShowCanceled(true); setScrollToId(openId) }
    window.addEventListener(BOOKINGS_EVENT, sync)
    window.addEventListener(AGREEMENTS_EVENT, sync)
    return () => { on = false; window.removeEventListener(BOOKINGS_EVENT, sync); window.removeEventListener(AGREEMENTS_EVENT, sync) }
  }, [])

  // Watch the email field: a short pause after typing, then check whether
  // it belongs to an existing account so staff see the link before booking.
  useEffect(() => {
    const email = nbEmail.trim()
    if (!email || !email.includes('@') || !isSupabaseConfigured()) { setNbAcct(undefined); return }
    let on = true
    const t = setTimeout(() => {
      findAccountByEmail(email).then((m) => { if (on) setNbAcct(m) }).catch(() => { if (on) setNbAcct(null) })
    }, 400)
    return () => { on = false; clearTimeout(t) }
  }, [nbEmail])

  const room = rooms.find((r) => r.id === nbRoom) ?? rooms[0]
  const nbDow = nbDate ? new Date(`${nbDate}T00:00:00`).getDay() : 0
  const roomAddons = allAddons.filter((a) => room?.addonIds?.includes(a.id))
  const pickedAddons = roomAddons.filter((a) => nbAddons.includes(a.id))
  const nbAddonsCents = pickedAddons.reduce((n, a) => n + addonPriceCents(a, nbHours), 0)
  const autoPriceCents = (room ? rentalPriceCentsAt(room, nbDow, nbStart, nbHours) : 0) + nbAddonsCents
  const baseCents = nbPrice.trim() === '' ? autoPriceCents : dollarsToCents(nbPrice)
  const nbAdjustCents = signedCents(nbAdjust)
  const priceCents = Math.max(0, baseCents + nbAdjustCents)

  // Grey out extras someone else already has for this window.
  useEffect(() => {
    if (!nbDate || roomAddons.length === 0 || !isSupabaseConfigured()) {
      setNbTaken([])
      return
    }
    addonsTaken(nbDate, nbStart, nbHours).then((t) => {
      const taken = t ?? []
      setNbTaken(taken)
      if (taken.length > 0) setNbAddons((cur) => cur.filter((id) => !taken.includes(id)))
    }).catch(() => setNbTaken([]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nbDate, nbStart, nbHours, roomAddons.length, bookings])
  // Deposit defaults from the room; adjustable per booking (0009 required)
  const roomDepositCents = room?.depositRequired ? (room.depositCents ?? 0) : 0
  const depositCents = room?.depositCents === undefined
    ? undefined
    : nbDeposit.trim() === '' ? (roomDepositCents > 0 ? roomDepositCents : null) : (dollarsToCents(nbDeposit) || null)
  const canBook = me ? CAN_BOOK.includes(me.role) : false

  const createBooking = async () => {
    if (!room || !nbClient.trim() || !me || busyWrite) return
    // Every booking should carry an email and a phone — how the
    // confirmation reaches them and how the desk calls them. Staff can
    // still book without, but only on purpose.
    const email = nbEmail.trim()
    const phoneVal = nbPhone.trim()
    const missing = [
      ...(!email ? ['email — no confirmation, no pay link, no account connection'] : []),
      ...(phoneVal.replace(/\D/g, '').length < 7 ? ['phone — nobody can call them about this event'] : []),
    ]
    if (missing.length > 0 && !window.confirm(`Missing customer ${missing.join('; and ')}. Book anyway?`)) return
    setBusyWrite(true)
    // The authoritative match happens here, not from the display state —
    // so a booking is never linked to a stale lookup.
    const match = email ? await findAccountByEmail(email).catch(() => null) : null
    setConflictMsg(false)
    setAddonConflictMsg(false)
    setConflictRooms(null)
    const extraRooms = nbMoreRooms.filter((id) => id !== room.id && rooms.some((r) => r.id === id))
    const details = {
      roomId: room.id,
      title: nbTitle.trim() || `${room.name} rental`,
      client: nbClient.trim(),
      date: nbDate,
      startH: nbStart,
      hours: nbHours,
      priceCents,
      hold: nbPay === 'hold',
      createdBy: me.id,
      depositCents,
      addonIds: nbAddons,
      runByStaffId: nbRunBy || null,
      packageId: nbPackage || null,
      contactEmail: email || null,
      contactPhone: phoneVal || null,
      accountId: match?.accountId ?? null,
      ...(room.setupMin !== undefined ? { setupMin: room.setupMin, cleanupMin: room.cleanupMin ?? 0 } : {}),
      // Staff notes and the adjustment's paper trail ride on the booking note.
      ...((nbNote.trim() || nbAdjustCents !== 0)
        ? {
          note: [
            nbNote.trim(),
            nbAdjustCents !== 0
              ? `Adjustment: ${nbAdjustCents < 0 ? '−' : '+'}${formatCents(Math.abs(nbAdjustCents))}${nbAdjustWhy.trim() ? ` (${nbAdjustWhy.trim()})` : ''}`
              : '',
          ].filter(Boolean).join(' · '),
        }
        : {}),
    }
    // A package's other rooms are booked with it by the database (0055);
    // the multi path reports exactly which room is in the way.
    const pkgRooms = (packages.find((p) => p.id === nbPackage)?.roomIds ?? []).filter((id) => id !== room.id)
    const res = extraRooms.length > 0 || pkgRooms.length > 0
      ? await addStaffBookingMulti(details, extraRooms, (id) => rooms.find((r) => r.id === id)?.name ?? 'a room', pkgRooms)
      : await addStaffBooking(details)
    if (res.ok && nbPay === 'stripe') {
      const fresh = await getStaffBookings()
      const mine = fresh.find((b) => b.code === res.code)
      if (mine) {
        // A card is charged on the booking's secure page, not asserted at
        // the desk — open it so the customer can pay right now.
        const url = bookingPayUrl(mine)
        if (url) window.open(url, '_blank', 'noopener')
      }
    }
    // Cash / Cash App at creation is an INTENTION, not a payment — nothing
    // is recorded until the money is actually in hand and staff record it
    // under Take payment. The booking is confirmed but owes its balance.
    setBusyWrite(false)
    if (res.ok) {
      setShowNew(false)
      setNbClient(''); setNbTitle(''); setNbPrice(''); setNbDeposit(''); setNbPay('hold'); setNbAddons([]); setNbRunBy(''); setNbPackage(''); setNbEmail(''); setNbPhone(''); setNbAdjust(''); setNbAdjustWhy(''); setNbMoreRooms([]); setNbNote(''); setNbAcct(undefined)
    } else if (res.conflict) {
      const takenRooms = (res as { takenRooms?: string[] }).takenRooms
      if (res.addonConflict) setAddonConflictMsg(true)
      else if (takenRooms && takenRooms.length > 0) setConflictRooms(takenRooms)
      else setConflictMsg(true)
    }
  }

  const active = bookings.filter((b) => b.status === 'hold' || b.status === 'confirmed')
  const onBooksCents = active.reduce((n, b) => n + b.priceCents, 0)
  const collectedCents = bookings.reduce((n, b) => n + b.paidCents, 0)
  const holds = active.filter((b) => b.status === 'hold')
  // Customer-made reservations nobody has signed off on yet.
  const inReview = active.filter(isInReview)
  // Anything live and not paid in full — the other half of "needs our
  // attention". In-review bookings stay in their own queue (approval is
  // step one); soonest event first, since that's the money at risk.
  const unpaid = active
    .filter((b) => b.priceCents > 0 && b.paidCents < b.priceCents && !isInReview(b) && !b.awaitingCardSince)
    .sort((a, b) => a.date.localeCompare(b.date) || a.startH - b.startH)

  // Today first, then what's coming, then history newest-first. The desk
  // is almost always asking about today, and was scrolling past weeks of
  // finished days to reach it.
  const byDate = useMemo(() => {
    const today = isoDate(0)
    const groups = new Map<string, StaffBooking[]>()
    const sorted = [...bookings].sort((a, b) => a.date.localeCompare(b.date) || a.startH - b.startH)
    for (const b of sorted) {
      // A canceled booking with money on it is never hidden. Somebody paid
      // and nobody has given it back yet — that is the last thing that
      // should be behind a toggle.
      if (!showCanceled && b.status === 'canceled' && b.paidCents === 0) continue
      const list = groups.get(b.date) ?? []
      list.push(b)
      groups.set(b.date, list)
    }
    const entries = [...groups.entries()]
    return {
      today: entries.filter(([d]) => d === today),
      upcoming: entries.filter(([d]) => d > today),
      past: entries.filter(([d]) => d < today).reverse(),
    }
  }, [bookings, showCanceled])

  const canceledCount = bookings.filter((b) => b.status === 'canceled' && b.paidCents === 0).length
  // Canceled but paid: the desk owes these people their money back.
  const refundOwed = bookings.filter((b) => b.status === 'canceled' && b.paidCents > 0)
  const refundOwedCents = refundOwed.reduce((n, b) => n + b.paidCents, 0)
  const hasAny = byDate.today.length + byDate.upcoming.length + byDate.past.length > 0

  const dateLabel = (d: string) => (d === isoDate(0) ? 'Today' : d === isoDate(1) ? 'Tomorrow' : d)

  // Never let the count contradict the rows underneath it: a day showing
  // three canceled bookings used to be labelled "0 bookings".
  const dayCount = (list: StaffBooking[]): string => {
    const live = list.filter((b) => b.status !== 'canceled').length
    const canceled = list.length - live
    const parts: string[] = []
    if (live > 0) parts.push(`${live} booking${live === 1 ? '' : 's'}`)
    if (canceled > 0) parts.push(`${canceled} canceled`)
    return parts.join(' · ') || 'nothing booked'
  }

  // The Take payment panel — under a booking's row in the list, or right
  // under its line in the unpaid list at the top (so nothing jumps).
  const payPanel = (b: StaffBooking) => {
    if (!me) return null
              // Take the whole balance, the deposit, or any amount typed.
              const remaining = b.priceCents - b.paidCents
              const depositDue = b.depositCents && b.depositCents > 0
                ? Math.min(Math.max(b.depositCents - b.paidCents, 0), remaining)
                : 0
              const typed = payAmount.trim() === '' ? null : dollarsToCents(payAmount)
              const amount = Math.min(typed ?? remaining, remaining)
              const leftAfter = remaining - amount
              return (
                <div style={{ padding: '4px 18px 16px 39px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 9 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>Collect</span>
                    <input
                      className="sq-input"
                      style={{ width: 108, padding: '7px 10px', fontSize: 12.5, textAlign: 'right' }}
                      inputMode="decimal"
                      autoComplete="off"
                      name="collect-amount"
                      placeholder={(remaining / 100).toFixed(2)}
                      value={payAmount}
                      onChange={(e) => setPayAmount(e.target.value)}
                    />
                    {depositDue > 0 && depositDue < remaining && (
                      <button className="sq-btn sq-btn-ghost" style={{ padding: '6px 12px', fontSize: 11.5 }}
                        onClick={() => setPayAmount((depositDue / 100).toFixed(2))}>
                        Deposit {formatCents(depositDue)}
                      </button>
                    )}
                    <button className="sq-btn sq-btn-ghost" style={{ padding: '6px 12px', fontSize: 11.5 }}
                      onClick={() => setPayAmount((remaining / 100).toFixed(2))}>
                      Full {formatCents(remaining)}
                    </button>
                  </div>
                  <PayButtons disabled={busyWrite || amount <= 0} onPick={async (m) => {
                    // Card = the customer pays on the secure page, so the
                    // charge is real and Stripe's records match ours.
                    // Cash/Cash App = money changed hands here, record it.
                    if (m === 'stripe') {
                      const url = bookingPayUrl(b)
                      if (url) window.open(url, '_blank', 'noopener')
                      else window.alert('Run migration 0037 to turn on card payment links.')
                      return
                    }
                    // "Card (offline)" is for card money that already moved
                    // on other rails (the old terminal, pre-Stripe) — it
                    // records, it never charges. Make sure nobody reaches
                    // for it instead of a real Stripe charge.
                    if (m === 'card' && !window.confirm(
                      'Card (offline) RECORDS a card payment that was already collected outside Stripe — the old terminal, or before the Stripe switchover. It does NOT charge anything. To actually charge a card, use Card (Stripe). Record it?',
                    )) return
                    setBusyWrite(true)
                    const recorded = await recordPayment(b, m, me.id, amount)
                    setBusyWrite(false)
                    if (!recorded) {
                      window.alert(m === 'card'
                        ? 'Could not record it — Card (offline) needs migration 0052_offline_card.sql run in Supabase first.'
                        : 'Could not record the payment — try again.')
                      return
                    }
                    setPayingId(null)
                    setPayAmount('')
                  }} />
                  <p style={{ fontSize: 11.5, color: leftAfter > 0 ? GOLD : SUB, margin: '8px 0 0', lineHeight: 1.5 }}>
                    {amount <= 0
                      ? 'Enter an amount to collect.'
                      : leftAfter > 0
                        ? (b.depositCents && b.paidCents + amount < b.depositCents
                          ? `Taking ${formatCents(amount)} — that's below the ${formatCents(b.depositCents)} deposit, so the booking isn't secured yet (${formatCents(leftAfter)} still due).`
                          : `Taking ${formatCents(amount)} as a deposit — ${formatCents(leftAfter)} still due, and the booking is secured.`)
                        : `Taking ${formatCents(amount)} — paid in full.`}
                  </p>
                  <p style={{ fontSize: 11.5, color: FAINT, margin: '4px 0 0', lineHeight: 1.5 }}>
                    Card opens the booking&rsquo;s secure payment page — have them pay there (it&rsquo;s the same
                    link as in their email), and it records itself the moment Stripe confirms. Cash, Cash App,
                    and checks record here directly — record a check only once it&rsquo;s physically in hand.
                  </p>
                  {/* Charge without the customer's device: their saved card,
                      or a number read over the phone into Stripe's own field. */}
                  {/* Charges EXACTLY the amount typed in Collect — blank charges
                      nothing (never "the whole balance"), and it asks first. */}
                  <ChargeCard
                    bookingId={b.id}
                    amountCents={typed ?? 0}
                    amountLabel={formatCents(typed ?? 0)}
                    who={`${b.client} (${b.code})`}
                    card={b.card ? `${b.card.brand.replace(/^./, (c) => c.toUpperCase())} ending ${b.card.last4}` : null}
                    onPaid={() => { setPayingId(null); setPayAmount('') }}
                  />
                </div>
              )
  }

  // One day's rows. Extracted so Today, Upcoming and Earlier can each
  // render the same list without duplicating it three times.
  const renderDay = (list: StaffBooking[]) => (
    <div className="sq-card" style={{ ...card, overflow: 'hidden' }}>
      {list.map((b, i) => {
        const zone = roomLabel(b.roomId)
        const isEditing = editingId === b.id
        const isPaying = payingId === b.id
        return (
          <div key={b.id} id={`bk-${b.id}`} style={{ borderBottom: i < list.length - 1 ? `1px solid ${LINE}` : 'none', opacity: b.status === 'canceled' ? 0.5 : 1 }}>
            <div className="sq-row" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 18px', flexWrap: 'wrap' }}>
              <span style={{ width: 9, height: 9, borderRadius: 2, background: zone.color, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 170 }}>
                <p style={{ fontSize: 13, fontWeight: 700, color: INK, margin: 0 }}>{b.title} · {zone.name}</p>
                <p style={{ fontSize: 12, color: SUB, margin: 0 }}>
                  {b.client} · {formatHour(b.startH)}–{formatHour(b.startH + b.hours)} · {b.code} · by {b.takenBy}
                </p>
              </div>
              {b.status === 'canceled' ? (
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 10.5, fontWeight: 700, color: SUB, background: '#eef2f8', padding: '2px 10px', borderRadius: 999 }}>Canceled</span>
                  {/* A canceled standing-reservation date stays on record —
                      deleting it would let the weekly job book it again. */}
                  {canBook && !b.standingId && (
                    <button className="sq-btn sq-btn-danger" style={{ padding: '4px 10px', fontSize: 10.5 }}
                      onClick={async () => { if (window.confirm(`Delete ${b.code} permanently?`)) await deleteBooking(b.id) }}>Delete</button>
                  )}
                </span>
              ) : b.standingId ? (
                // Put here by a standing reservation on the Calendar tab.
                <span style={{ fontSize: 10.5, fontWeight: 700, color: BLUE, background: '#eef4fb', padding: '2px 10px', borderRadius: 999 }}>Standing group</span>
              ) : b.awaitingCardSince ? (
                // Placed online, but the customer hasn't added the card the
                // request needs — not sent to us yet (0064).
                <span title="The customer hasn't added a card on file, so the request hasn't been sent. The time is held for them for an hour, then released."
                  style={{ fontSize: 10.5, fontWeight: 700, color: SUB, background: '#eef2f8', padding: '2px 10px', borderRadius: 999 }}>
                  Unfinished request — no card yet
                </span>
              ) : isInReview(b) ? (
                // Booked by a customer and waiting on one of us to say yes.
                <span style={{ fontSize: 10.5, fontWeight: 700, color: '#5b4708', background: '#fdf3dc', padding: '2px 10px', borderRadius: 999 }}>
                  In review{b.paidCents > 0 ? ` · ${formatCents(b.paidCents)} paid` : b.depositOverdueAt ? ' · deposit overdue' : b.holdDeadline ? ` · deposit due ${new Date(b.holdDeadline).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}
                </span>
              ) : b.status === 'hold' && b.paidCents === 0 ? (
                b.depositOverdueAt
                  ? <span style={{ fontSize: 10.5, fontWeight: 700, color: '#8c2f24', background: '#fdecea', padding: '2px 10px', borderRadius: 999 }}>Deposit overdue — your decision</span>
                  : <span style={{ fontSize: 10.5, fontWeight: 700, color: GOLD, background: '#faf0dc', padding: '2px 10px', borderRadius: 999 }}>
                      Hold — unpaid{b.holdDeadline ? ` · deposit due ${new Date(b.holdDeadline).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}
                    </span>
              ) : b.paidCents > 0 && b.paidCents < b.priceCents ? (
                // A deposit locks the slot in, but it isn't paid in full.
                <span style={{ fontSize: 10.5, fontWeight: 700, color: '#b07818', background: '#faf0dc', padding: '2px 10px', borderRadius: 999 }}>
                  Deposit paid · {formatCents(b.priceCents - b.paidCents)} due
                </span>
              ) : (
                <span style={{ fontSize: 10.5, fontWeight: 700, color: GREEN, background: '#e5f2ea', padding: '2px 10px', borderRadius: 999 }}>
                  {b.payMethod ? `Paid · ${PAY_LABEL[b.payMethod] ?? b.payMethod}` : 'Confirmed'}
                </span>
              )}
              <span style={{ fontSize: 13.5, fontWeight: 700, color: INK, minWidth: 70, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatCents(b.priceCents)}</span>
              {b.leadBookingId && (
                // An extra room on a package/multi-room booking: everything
                // is done on the main booking, and this room follows it.
                <span style={{ fontSize: 11, color: FAINT }}>
                  Part of {bookings.find((x) => x.id === b.leadBookingId)?.code ?? 'another booking'}
                </span>
              )}
              {b.status !== 'canceled' && canBook && !b.leadBookingId && (
                <span style={{ display: 'flex', gap: 6 }}>
                  {isInReview(b) && !b.leadBookingId && (
                    <button className="sq-btn sq-btn-primary" style={{ padding: '5px 12px', fontSize: 11.5 }}
                      onClick={() => approveBooking(b.id, me?.id ?? null)}>Approve request</button>
                  )}
                  {b.awaitingCardSince && (
                    <button className="sq-btn sq-btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} disabled={busyWrite}
                      title="For a customer who can't add a card online — sends their request to review without one"
                      onClick={async () => {
                        if (!window.confirm(`Send ${b.code} to review without a card on file? Every reservation normally needs one.`)) return
                        setBusyWrite(true); await sendWithoutCard(b.id); setBusyWrite(false)
                      }}>Send without card</button>
                  )}
                  {b.status === 'hold' && !b.leadBookingId && b.priceCents > 0 && !b.awaitingCardSince
                    && !(b.depositCents && b.depositCents > 0 ? b.paidCents >= b.depositCents : b.paidCents > 0) && (
                    <button className="sq-btn sq-btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} disabled={busyWrite}
                      title="Stops the 24-hour deposit clock — the deposit is still owed"
                      onClick={async () => {
                        if (!window.confirm(`Keep ${b.code} without its deposit? It won't go to the overdue-deposit list — the deposit is still owed.`)) return
                        setBusyWrite(true); await keepWithoutDeposit(b.id); setBusyWrite(false)
                      }}>Keep without deposit</button>
                  )}
                  {b.paidCents < b.priceCents && b.priceCents > 0 && (
                    <button className="sq-btn sq-btn-primary" style={{ padding: '5px 12px', fontSize: 11.5 }} onClick={() => {
                      holdPlace(b.id)
                      setPayingFrom('list')
                      setPayingId(isPaying && payingFrom === 'list' ? null : b.id)
                      setEditingId(null)
                      // Open on the deposit when the room asks for one.
                      const due = b.depositCents && b.depositCents > 0
                        ? Math.min(Math.max(b.depositCents - b.paidCents, 0), b.priceCents - b.paidCents)
                        : 0
                      setPayAmount(due > 0 && due < b.priceCents - b.paidCents ? (due / 100).toFixed(2) : '')
                    }}>{b.paidCents > 0 ? 'Take balance' : 'Take payment'}</button>
                  )}
                  <button className="sq-btn sq-btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} onClick={() => { holdPlace(b.id); setEditingId(isEditing ? null : b.id); setPayingId(null) }}>{isEditing ? 'Close' : 'Edit'}</button>
                </span>
              )}
              {b.status === 'canceled' && canBook && !b.leadBookingId && (
                // A canceled booking that really happened (a hold that
                // expired before the party, say) can come back — then
                // payments and edits work on it like any other booking.
                <button className="sq-btn sq-btn-ghost" style={{ padding: '5px 12px', fontSize: 11.5 }} disabled={busyWrite}
                  onClick={async () => {
                    if (!window.confirm(`Reinstate ${b.code} for ${b.client}? It comes back as a live booking (on the deposit rule if it isn't secured yet), and the customer is emailed.`)) return
                    setBusyWrite(true)
                    const ok = await reinstateBooking(b)
                    setBusyWrite(false)
                    if (!ok) window.alert('Could not reinstate — the room may have been rebooked for that time.')
                  }}>
                  Reinstate
                </button>
              )}
            </div>

            {isPaying && payingFrom === 'list' && payPanel(b)}

            {isEditing && (
              <div style={{ padding: '4px 18px 16px 39px' }}>
                {/* Everything the customer gave us at booking time */}
                {(() => {
                  const acct = b.accountId ? accountContacts.get(b.accountId) : undefined
                  const email = b.contactEmail || acct?.email
                  const phone = b.contactPhone || acct?.phone
                  const extras = (b.addonIds ?? []).map((id) => allAddons.find((a) => a.id === id)?.name ?? id)
                  return (
                    <div style={{ background: '#fafbfd', border: `1px solid ${LINE}`, borderRadius: 10, padding: '10px 14px', margin: '0 0 12px', fontSize: 12.5, color: SUB, lineHeight: 1.7, maxWidth: 620 }}>
                      <p style={{ margin: 0 }}>
                        <strong style={{ color: INK }}>Client:</strong> {b.client}
                        {b.accountId ? ' · member account' : ' · guest'}
                        {' · booked by '}{b.takenBy}
                      </p>
                      <p style={{ margin: 0 }}>
                        <strong style={{ color: INK }}>Contact:</strong>{' '}
                        {email
                          ? <a href={`mailto:${email}`} style={{ color: BLUE, fontWeight: 600 }}>{email}</a>
                          : 'no email on file'}
                        {phone && <> · <a href={`tel:${phone}`} style={{ color: BLUE, fontWeight: 600 }}>{phone}</a></>}
                        {!email && !phone && ' — ask when they arrive'}
                      </p>
                      {extras.length > 0 && (
                        <p style={{ margin: 0 }}>
                          <strong style={{ color: INK }}>Add-ons:</strong> {extras.join(', ')}
                        </p>
                      )}
                      <p style={{ margin: 0 }}>
                        <strong style={{ color: INK }}>Money:</strong>{' '}
                        {formatCents(b.priceCents)} total · {formatCents(b.paidCents)} paid
                        {b.depositCents != null && b.depositCents > 0 ? ` · ${formatCents(b.depositCents)} deposit asked` : ''}
                      </p>
                      {b.note && (
                        <p style={{ margin: 0 }}>
                          <strong style={{ color: INK }}>Notes &amp; requests:</strong> {b.note}
                        </p>
                      )}
                    </div>
                  )
                })()}
                {/* The signed rental agreement and card on file */}
                <BookingAgreementCard
                  b={b}
                  // A companion room's agreement is its lead booking's.
                  agreement={agreements === null ? undefined : (agreements.get(b.leadBookingId ?? b.id) ?? null)}
                  leadCode={b.leadBookingId ? bookings.find((x) => x.id === b.leadBookingId)?.code : undefined}
                  canCharge={!!me && ['owner', 'admin', 'manager'].includes(me.role)}
                />
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 12, marginBottom: 12, maxWidth: 620 }}>
                  <div>
                    <label className="sq-label">Date</label>
                    <input type="date" className="sq-input" defaultValue={b.date} key={`bd-${b.id}`}
                      onBlur={async (e) => {
                        // Clicking in and out changes nothing — and must send nothing.
                        if (!e.target.value || e.target.value === b.date) return
                        const r = await rescheduleBooking(b.id, e.target.value, b.startH, b.hours, b)
                        if (r.conflict) window.alert('That time is taken in that room.')
                      }} />
                  </div>
                  <div>
                    <label className="sq-label">Start</label>
                    {/* The booking's real start is always an option, so the
                        picker never shows (or saves) a rounded time. */}
                    <select className="sq-select" value={b.startH}
                      onChange={async (e) => { const r = await rescheduleBooking(b.id, b.date, Number(e.target.value), b.hours, b); if (r.conflict) window.alert('That time is taken in that room.') }}>
                      {[...new Set([...START_TIMES, b.startH])].sort((x, y) => x - y).map((h) => <option key={h} value={h}>{formatHour(h)}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="sq-label">Length</label>
                    <select className="sq-select" value={b.hours}
                      onChange={async (e) => { const r = await rescheduleBooking(b.id, b.date, b.startH, Number(e.target.value), b); if (r.conflict) window.alert('That length overlaps another booking.') }}>
                      {[...new Set([1, 2, 3, 4, 5, 6, 7, 8, b.hours])].sort((x, y) => x - y).map((h) => <option key={h} value={h}>{Number.isInteger(h) ? `${h} hr` : `${Math.floor(h)} hr ${Math.round((h % 1) * 60)} min`}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="sq-label">Price ($)</label>
                    <input className="sq-input" inputMode="decimal" defaultValue={(b.priceCents / 100).toFixed(2)} key={`bp-${b.id}`}
                      onBlur={(e) => {
                        // Only a real price change saves (and emails anyone).
                        // A blank or unreadable entry is a slip, not "$0" — put the price back.
                        if (!Number.isFinite(Number.parseFloat(e.target.value.replace(/[$,\s]/g, '')))) {
                          e.target.value = (b.priceCents / 100).toFixed(2)
                          return
                        }
                        const cents = dollarsToCents(e.target.value)
                        if (cents === b.priceCents) return
                        updateBookingFields(b.id, { price_cents: cents })
                      }} />
                  </div>
                  <div>
                    <label className="sq-label">Adjust once ($)</label>
                    {/* ± amount, Enter applies: changes the price one time and
                        logs the adjustment in the booking's notes. */}
                    <input className="sq-input" inputMode="decimal" placeholder="±, Enter applies" key={`badj-${b.id}`}
                      onKeyDown={async (e) => {
                        if (e.key !== 'Enter') return
                        const el = e.target as HTMLInputElement
                        const cents = signedCents(el.value)
                        if (cents === 0) return
                        const tag = `Adjustment: ${cents < 0 ? '−' : '+'}${formatCents(Math.abs(cents))}`
                        const ok = await updateBookingFields(b.id, {
                          price_cents: Math.max(0, b.priceCents + cents),
                          note: b.note ? `${b.note} · ${tag}` : tag,
                        }, me?.id ?? null)
                        if (ok) el.value = ''
                      }} />
                  </div>
                  {b.runByStaffId !== undefined && allStaff.length > 0 && (
                    <div>
                      <label className="sq-label">Run by</label>
                      <select className="sq-select"
                        value={(b.id in pendingRunBy ? pendingRunBy[b.id] : b.runByStaffId) ?? ''}
                        onChange={(e) => {
                          setPendingRunBy((cur) => ({ ...cur, [b.id]: e.target.value || null }))
                          setRunByNote((cur) => { const n = { ...cur }; delete n[b.id]; return n })
                        }}>
                        <option value="">— unassigned —</option>
                        {allStaff.map((s) => <option key={s.id} value={s.id}>{s.name}{s.linked ? '' : ' (no login — can’t be emailed)'}</option>)}
                      </select>
                    </div>
                  )}
                  {b.setupMin !== undefined && (
                    <div>
                      <label className="sq-label">Arrive early (min)</label>
                      {/* Staff setup time before the event — moves the arrive-by
                          in the assignment email and on My Schedule, and holds
                          the room on the calendar. */}
                      <input className="sq-input" inputMode="numeric" defaultValue={String(b.setupMin ?? 0)} key={`bsu-${b.id}`}
                        onBlur={async (e) => {
                          const n = Math.max(0, Math.round(Number(e.target.value) || 0))
                          if (n === (b.setupMin ?? 0)) return
                          const ok = await updateBookingFields(b.id, { setup_min: n }, me?.id ?? null)
                          if (!ok) window.alert('That setup window overlaps the previous booking in this room — shorten it or move one of them.')
                        }} />
                    </div>
                  )}
                  {b.cleanupMin !== undefined && (
                    <div>
                      <label className="sq-label">Stay after (min)</label>
                      <input className="sq-input" inputMode="numeric" defaultValue={String(b.cleanupMin ?? 0)} key={`bcl-${b.id}`}
                        onBlur={async (e) => {
                          const n = Math.max(0, Math.round(Number(e.target.value) || 0))
                          if (n === (b.cleanupMin ?? 0)) return
                          const ok = await updateBookingFields(b.id, { cleanup_min: n }, me?.id ?? null)
                          if (!ok) window.alert('That cleanup window overlaps the next booking in this room — shorten it or move one of them.')
                        }} />
                    </div>
                  )}
                </div>
                {b.setupMin !== undefined && (b.setupMin > 0 || (b.cleanupMin ?? 0) > 0 || b.runByStaffId) && (
                  <p style={{ fontSize: 11, color: FAINT, margin: '-6px 0 12px', lineHeight: 1.5, maxWidth: 620 }}>
                    Staff hours for this event: arrive by <strong style={{ color: INK }}>{formatHour(Math.max(b.startH - (b.setupMin ?? 0) / 60, 0))}</strong>,
                    stay until <strong style={{ color: INK }}>{formatHour(b.startH + b.hours + (b.cleanupMin ?? 0) / 60)}</strong>.
                    These show on the assigned person&rsquo;s My Schedule; re-confirm the run-by to resend their email with new times.
                  </p>
                )}
                {/* Staff notes — free text the crew reads before the event.
                    Edits save when you click away; adjustments append their
                    own paper trail here too, so keep what's worth keeping. */}
                {b.note !== undefined && (
                  <div style={{ marginBottom: 12, maxWidth: 620 }}>
                    <label className="sq-label" htmlFor={`bn-${b.id}`}>Staff notes</label>
                    <textarea id={`bn-${b.id}`} className="sq-textarea" rows={2} maxLength={500} key={`bn-${b.id}`}
                      defaultValue={b.note ?? ''}
                      placeholder="room changes, setup details, anything the crew needs to know — saves when you click away"
                      onBlur={async (e) => {
                        const next = e.target.value.trim()
                        if (next === (b.note ?? '').trim()) return
                        await updateBookingFields(b.id, { note: next || null }, me?.id ?? null)
                      }} />
                  </div>
                )}
                {(() => {
                  const pending = b.id in pendingRunBy ? pendingRunBy[b.id] : undefined
                  if (pending === undefined || pending === (b.runByStaffId ?? null)) return null
                  const who = pending ? allStaff.find((s) => s.id === pending) : null
                  return (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
                      <button className="sq-btn sq-btn-primary" style={{ padding: '7px 15px', fontSize: 12 }} onClick={() => confirmRunBy(b.id, pending)}>
                        {who ? `Confirm — assign ${who.name} & send email alert` : 'Confirm — remove assignment'}
                      </button>
                      <button className="sq-btn sq-btn-ghost" style={{ padding: '7px 13px', fontSize: 12 }}
                        onClick={() => setPendingRunBy((cur) => { const n = { ...cur }; delete n[b.id]; return n })}>
                        Never mind
                      </button>
                      {who && !who.linked && (
                        <span style={{ fontSize: 11.5, fontWeight: 600, color: '#b07818' }}>
                          {who.name} has no login linked — they can be assigned, but no email can reach them.
                        </span>
                      )}
                    </div>
                  )
                })()}
                {runByNote[b.id] && (
                  <p style={{ fontSize: 12, fontWeight: 600, color: runByNote[b.id].ok ? GREEN : '#b07818', margin: '0 0 12px' }}>
                    {runByNote[b.id].text}
                  </p>
                )}
                <button className="sq-btn sq-btn-danger" style={{ padding: '6px 13px', fontSize: 11.5 }} onClick={async () => { await updateBookingFields(b.id, { status: 'canceled' }, me?.id ?? null); setEditingId(null) }}>
                  Cancel this booking
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )

  const DayGroup = ({ date, list }: { date: string; list: StaffBooking[] }) => (
    <div style={{ marginBottom: 22 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '0 0 10px' }}>
        <span style={{ width: 8, height: 8, background: BLUE, borderRadius: 2 }} />
        <span style={{ fontSize: 12, fontWeight: 700, color: BLUE, textTransform: 'uppercase', letterSpacing: '0.08em' }}>{dateLabel(date)}</span>
        <div style={{ height: 1, flex: 1, background: LINE }} />
        <span style={{ fontSize: 11.5, color: FAINT }}>{dayCount(list)}</span>
      </div>
      {renderDay(list)}
    </div>
  )

  const SectionRule = ({ label }: { label: string }) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '28px 0 14px' }}>
      <span style={{ fontSize: 11, fontWeight: 700, color: FAINT, textTransform: 'uppercase', letterSpacing: '0.08em' }}>{label}</span>
      <div style={{ height: 1, flex: 1, background: LINE }} />
    </div>
  )

  return (
    <div className="sq-page" style={{ padding: '34px 40px 20px', maxWidth: 1180, margin: '0 auto' }}>
      <PageHero title="Bookings" sub="Create bookings for people, reschedule, and take payment by card, cash, or Cash App — right from the desk." chip={`${holds.length} holds open`}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <HeroStat label="On the books" value={formatCents(onBooksCents)} sub={`${formatCents(collectedCents)} collected`} />
          <HeroStat label="In review" value={String(inReview.length)} sub={inReview.length === 1 ? 'waiting on us' : 'waiting on us'} />
          <button className="sq-btn" style={{ background: '#fff', color: '#182740' }} onClick={() => setShowNew((v) => !v)}>
            {showNew ? 'Close' : '+ New booking'}
          </button>
        </div>
      </PageHero>

      {me && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: SUB }}>
            Signed in as <strong style={{ color: INK }}>{me.name}</strong> · {ROLE_LABEL[me.role]}
          </span>
          {!canBook && (
            <span style={{ fontSize: 11.5, fontWeight: 600, color: '#b07818', background: '#faf0dc', padding: '3px 11px', borderRadius: 999 }}>
              {ROLE_LABEL[me.role]}s can&apos;t create bookings or take payments
            </span>
          )}
        </div>
      )}

      {/* New booking form */}
      {showNew && (
        <div className="sq-card" style={{ ...card, padding: '20px 24px', marginBottom: 20, borderTop: `3px solid ${BLUE}` }}>
          <p style={{ fontSize: 14, fontWeight: 800, color: INK, margin: '0 0 14px' }}>New booking</p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 14, marginBottom: 14 }}>
            <div>
              <label className="sq-label" htmlFor="nb-client">Who is it for?</label>
              <input id="nb-client" className="sq-input" value={nbClient} onChange={(e) => setNbClient(e.target.value)} placeholder="Henderson family" />
            </div>
            <div>
              <label className="sq-label" htmlFor="nb-title">What is it? (optional)</label>
              <input id="nb-title" className="sq-input" value={nbTitle} onChange={(e) => setNbTitle(e.target.value)} placeholder="Birthday party" />
            </div>
            <div>
              <label className="sq-label" htmlFor="nb-email">Their email — confirmation &amp; account link</label>
              <input id="nb-email" type="email" className="sq-input" value={nbEmail} onChange={(e) => setNbEmail(e.target.value)} placeholder="parent@email.com" />
              {nbEmail.trim().includes('@') && nbAcct !== undefined && (
                <p style={{ fontSize: 11, fontWeight: 600, color: nbAcct ? GREEN : SUB, margin: '4px 0 0', lineHeight: 1.45 }}>
                  {nbAcct
                    ? `✓ ${nbAcct.name}'s account — this booking will show under their My bookings.`
                    : 'No account with this email yet — their confirmation will invite them to sign up, and the booking attaches when they do.'}
                </p>
              )}
            </div>
            <div>
              <label className="sq-label" htmlFor="nb-phone">Their phone</label>
              <input id="nb-phone" type="tel" className="sq-input" value={nbPhone} onChange={(e) => setNbPhone(e.target.value)} placeholder="(918) 555-0123" />
            </div>
            {packages.length > 0 && (
              <div>
                <label className="sq-label" htmlFor="nb-pkg">Party package (optional)</label>
                <select id="nb-pkg" className="sq-select" value={nbPackage} onChange={(e) => {
                  const id = e.target.value
                  setNbPackage(id)
                  const pkg = packages.find((p) => p.id === id)
                  if (pkg) {
                    // The package fills in the details — all still adjustable.
                    setNbTitle(pkg.name)
                    setNbHours(Math.min(Math.max(pkg.hours, 1), 6))
                    setNbPrice((pkg.priceCents / 100).toFixed(2))
                    if (pkg.roomIds.length > 0) setNbRoom(pkg.roomIds[0])
                    // Every room in the package is blocked with it — shown
                    // ticked so the desk sees it before saving.
                    setNbMoreRooms(pkg.roomIds.slice(1))
                  } else {
                    setNbPrice('')
                  }
                }}>
                  <option value="">— none, plain rental —</option>
                  {packages.map((p) => <option key={p.id} value={p.id}>{p.name} · {formatCents(p.priceCents)}</option>)}
                </select>
              </div>
            )}
            <div>
              <label className="sq-label" htmlFor="nb-room">Room</label>
              <select id="nb-room" className="sq-select" value={room?.id ?? ''} onChange={(e) => { setNbRoom(e.target.value); setNbPrice(''); setNbMoreRooms((cur) => cur.filter((id) => id !== e.target.value)) }}>
                {rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
          </div>
          {/* One event can take over several rooms — a promotion, an
              all-facility party. Extras are held at $0 under the same
              name; the price above covers the whole thing. */}
          {rooms.length > 1 && (
            <div style={{ marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                <span className="sq-label" style={{ marginBottom: 0 }}>Also hold these rooms (same time)</span>
                <button type="button" className="sq-btn sq-btn-ghost" style={{ padding: '2px 9px', fontSize: 10.5 }}
                  onClick={() => setNbMoreRooms((cur) => {
                    const others = rooms.filter((r) => r.id !== room?.id).map((r) => r.id)
                    return cur.length === others.length ? [] : others
                  })}>
                  {nbMoreRooms.length === rooms.filter((r) => r.id !== room?.id).length ? 'Clear' : 'Every room'}
                </button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', marginTop: 6 }}>
                {rooms.filter((r) => r.id !== room?.id).map((r) => (
                  <label key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: INK, cursor: 'pointer' }}>
                    <input type="checkbox" style={{ accentColor: BLUE }} checked={nbMoreRooms.includes(r.id)}
                      onChange={(e) => setNbMoreRooms((cur) => e.target.checked ? [...cur, r.id] : cur.filter((id) => id !== r.id))} />
                    {r.name}
                  </label>
                ))}
              </div>
              {nbMoreRooms.length > 0 && (
                <p style={{ fontSize: 11, color: FAINT, margin: '6px 0 0' }}>
                  {nbMoreRooms.length + 1} rooms will be blocked for this window. The price below covers the whole event —
                  the extra rooms are held at $0 under the same booking name.
                </p>
              )}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 14, marginBottom: 14 }}>
            <div>
              <label className="sq-label" htmlFor="nb-date">Date</label>
              <input id="nb-date" type="date" className="sq-input" value={nbDate} onChange={(e) => setNbDate(e.target.value)} />
            </div>
            <div>
              <label className="sq-label" htmlFor="nb-start">Start</label>
              <select id="nb-start" className="sq-select" value={nbStart} onChange={(e) => setNbStart(Number(e.target.value))}>
                {START_TIMES.map((h) => <option key={h} value={h}>{formatHour(h)}</option>)}
              </select>
            </div>
            <div>
              <label className="sq-label" htmlFor="nb-hours">Length</label>
              <select id="nb-hours" className="sq-select" value={nbHours} onChange={(e) => { setNbHours(Number(e.target.value)); setNbPrice('') }}>
                {[1, 2, 3, 4, 5, 6].map((h) => <option key={h} value={h}>{h} hour{h > 1 ? 's' : ''}</option>)}
              </select>
            </div>
            <div>
              <label className="sq-label" htmlFor="nb-price">Price ($)</label>
              <input id="nb-price" className="sq-input" inputMode="decimal" value={nbPrice} placeholder={(autoPriceCents / 100).toFixed(2)} onChange={(e) => setNbPrice(e.target.value)} />
            </div>
            {room?.depositCents !== undefined && (
              <div>
                <label className="sq-label" htmlFor="nb-dep">Deposit ($)</label>
                <input id="nb-dep" className="sq-input" inputMode="decimal" value={nbDeposit}
                  placeholder={(roomDepositCents / 100).toFixed(2)} onChange={(e) => setNbDeposit(e.target.value)} />
              </div>
            )}
          </div>

          {/* Reserved extras — same availability guard as the store */}
          {roomAddons.length > 0 && (
            <>
              <span className="sq-label">Extras</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
                {roomAddons.map((a) => {
                  const on = nbAddons.includes(a.id)
                  const gone = nbTaken.includes(a.id)
                  return (
                    <label key={a.id} title={gone ? 'Already booked for this time' : a.blurb} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: gone ? FAINT : INK, cursor: gone ? 'default' : 'pointer', background: gone ? '#f4f6fa' : on ? '#eef4fb' : '#fff', border: `1.5px solid ${on ? BLUE : LINE}`, borderRadius: 10, padding: '6px 12px', opacity: gone ? 0.75 : 1 }}>
                      <input type="checkbox" checked={on} disabled={gone} style={{ accentColor: BLUE }}
                        onChange={() => setNbAddons((cur) => on ? cur.filter((id) => id !== a.id) : [...cur, a.id])} />
                      <span>
                        <span style={{ fontWeight: 700 }}>{a.name}</span>
                        <span style={{ color: gone ? FAINT : SUB, fontVariantNumeric: 'tabular-nums' }}> +{addonPriceLabel(a)}</span>
                        {gone && <span style={{ display: 'block', fontSize: 10.5, color: RED, fontWeight: 600 }}>Already booked for this time</span>}
                      </span>
                    </label>
                  )
                })}
              </div>
            </>
          )}

          {/* Who runs it — drives the staff payout once the booking is paid in full */}
          {allStaff.length > 0 && (
            <div style={{ marginBottom: 14, maxWidth: 320 }}>
              <label className="sq-label" htmlFor="nb-runby">Run by (staff payout)</label>
              <select id="nb-runby" className="sq-select" value={nbRunBy} onChange={(e) => setNbRunBy(e.target.value)}>
                <option value="">— assign later —</option>
                {allStaff.map((s) => <option key={s.id} value={s.id}>{s.name} · {ROLE_LABEL[s.role]}</option>)}
              </select>
            </div>
          )}

          {/* What the people working this event need to know */}
          <div style={{ marginBottom: 12, maxWidth: 620 }}>
            <label className="sq-label" htmlFor="nb-note">Notes for staff (optional)</label>
            <textarea id="nb-note" className="sq-textarea" rows={2} maxLength={500}
              placeholder="room changes, table layout, allergies — anything the person running it should know"
              value={nbNote} onChange={(e) => setNbNote(e.target.value)} />
            <p style={{ fontSize: 10.5, color: FAINT, margin: '3px 0 0' }}>
              Shows on the booking&apos;s details and goes out in the run-by assignment email.
            </p>
          </div>
          {/* One-time price adjustment — its own line above the total */}
          <span className="sq-label">One-time adjustment (optional)</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8, maxWidth: 620 }}>
            <input className="sq-input" style={{ width: 120 }} inputMode="decimal" placeholder="-25.00 or 25.00"
              value={nbAdjust} onChange={(e) => setNbAdjust(e.target.value)} />
            <input className="sq-input" style={{ flex: 1, minWidth: 180 }} placeholder="why — returning customer, comp, damage fee…"
              value={nbAdjustWhy} onChange={(e) => setNbAdjustWhy(e.target.value)} />
          </div>
          {nbAdjustCents !== 0 && (
            <div style={{ maxWidth: 320, marginBottom: 14, fontSize: 12.5, color: SUB, fontVariantNumeric: 'tabular-nums' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
                <span>Room, extras &amp; package</span><span>{formatCents(baseCents)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0', color: nbAdjustCents < 0 ? GREEN : '#b07818', fontWeight: 600 }}>
                <span>Adjustment{nbAdjustWhy.trim() ? ` — ${nbAdjustWhy.trim()}` : ''}</span>
                <span>{nbAdjustCents < 0 ? '−' : '+'}{formatCents(Math.abs(nbAdjustCents))}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0 0', borderTop: `1px solid ${LINE}`, color: INK, fontWeight: 800 }}>
                <span>Total</span><span>{formatCents(priceCents)}</span>
              </div>
            </div>
          )}

          <span className="sq-label">Payment</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}>
            <button onClick={() => setNbPay('hold')} style={{
              font: 'inherit', cursor: 'pointer', fontSize: 12.5, fontWeight: 600,
              color: nbPay === 'hold' ? '#fff' : SUB, background: nbPay === 'hold' ? '#b07818' : '#fff',
              border: `1.5px solid ${nbPay === 'hold' ? '#b07818' : LINE}`, borderRadius: 999, padding: '6px 15px',
            }}>
              Hold — collect later
            </button>
            <PayButtons picked={nbPay === 'hold' ? null : nbPay} onPick={(m) => setNbPay(m)} />
          </div>

          {conflictMsg && (
            <p style={{ fontSize: 12.5, color: RED, fontWeight: 600, margin: '0 0 12px' }}>
              That room is already booked for that time — the database blocked the double-booking. Pick another slot.
            </p>
          )}
          {conflictRooms && (
            <p style={{ fontSize: 12.5, color: RED, fontWeight: 600, margin: '0 0 12px' }}>
              {conflictRooms.join(', ')} {conflictRooms.length === 1 ? 'is' : 'are'} already booked for that time, so nothing
              was booked — every room has to be free to block them together. Move that booking or pick another slot, then try again.
            </p>
          )}
          {addonConflictMsg && (
            <p style={{ fontSize: 12.5, color: RED, fontWeight: 600, margin: '0 0 12px' }}>
              One of the extras is already booked for that time — the database blocked it. Drop the extra or pick another slot.
            </p>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <p style={{ fontSize: 12, color: FAINT, margin: 0 }}>
              {nbPay === 'hold'
                ? 'Books the slot as a striped hold until payment lands. Within 14 days of the event the customer gets 24 hours to pay at least the deposit; booked further out, the 24 hours start at 14 days out. If it’s still unpaid after that, it comes to you to keep or cancel.'
                : nbPay === 'stripe'
                  ? `Books the slot and opens the secure card page for ${formatCents(priceCents)} — it confirms itself when Stripe does.`
                  : `Confirms the slot with ${formatCents(priceCents)} still owed in ${PAY_LABEL[nbPay]}. Nothing reads as paid until the money is in hand — record it then under Take payment.`}
            </p>
            <button className="sq-btn sq-btn-primary" disabled={!nbClient.trim() || !canBook || busyWrite} onClick={createBooking}>
              {busyWrite ? 'Booking…' : nbPay === 'hold' ? 'Book with hold' : nbPay === 'stripe' ? `Book & take ${formatCents(priceCents)}` : `Book — ${formatCents(priceCents)} due in ${PAY_LABEL[nbPay]}`}
            </button>
          </div>
        </div>
      )}

      {/* When both attention queues are clear, say so — a section that only
          exists when busy looks like a section that doesn't exist at all. */}
      {inReview.length === 0 && unpaid.length === 0 && (
        <div className="sq-card" style={{ ...card, padding: '12px 20px', marginBottom: 16, borderLeft: `3px solid ${GREEN}` }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: GREEN, margin: 0 }}>
            ✓ Nothing needs your attention — no reservations waiting for approval, nothing unpaid.
          </p>
          <p style={{ fontSize: 12, color: SUB, margin: '2px 0 0' }}>
            New customer reservations and any booking owing money will appear right here.
          </p>
        </div>
      )}

      {/* Reservations waiting on approval — pinned where nobody can miss them */}
      {/* Deposit overdue — the 24 hours ran out; nothing is removed until one of us decides */}
      {(() => {
        const overdue = bookings.filter((b) => b.status === 'hold' && !!b.depositOverdueAt && !b.leadBookingId)
          .sort((a, b) => a.date.localeCompare(b.date) || a.startH - b.startH)
        if (overdue.length === 0) return null
        return (
          <div className="sq-card" style={{ ...card, overflow: 'hidden', marginBottom: 16, border: '1px solid #f3c4bf' }}>
            <div style={{ padding: '12px 20px', background: '#fdecea', borderBottom: `1px solid ${LINE}` }}>
              <p style={{ fontSize: 13, fontWeight: 700, color: '#8c2f24', margin: 0 }}>
                {overdue.length} booking{overdue.length === 1 ? '' : 's'} with an overdue deposit — your decision
              </p>
              <p style={{ fontSize: 12, color: SUB, margin: '2px 0 0', lineHeight: 1.5 }}>
                The 24 hours to pay the deposit ran out. Nothing has been removed — the room is still held. Call the
                customer if you can, then keep the booking without the deposit or cancel it.
              </p>
            </div>
            {overdue.map((b, i) => (
              <div key={b.id} style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '12px 20px', borderTop: i ? `1px solid ${LINE}` : 'none' }}>
                <div style={{ flex: 1, minWidth: 210 }}>
                  <p style={{ fontSize: 13, fontWeight: 700, color: INK, margin: 0 }}>{b.title} · {b.code}</p>
                  <p style={{ fontSize: 12, color: SUB, margin: 0 }}>
                    {b.client} · {b.date} · {formatHour(b.startH)}–{formatHour(b.startH + b.hours)} · {formatCents(b.priceCents)}
                    {b.paidCents > 0 ? ` · ${formatCents(b.paidCents)} paid` : ' · nothing paid'}
                    {b.depositCents ? ` · deposit ${formatCents(b.depositCents)}` : ''}
                  </p>
                </div>
                {canBook && (
                  <span style={{ display: 'flex', gap: 6 }}>
                    <button className="sq-btn sq-btn-primary" style={{ padding: '6px 13px', fontSize: 11.5 }} disabled={busyWrite}
                      onClick={async () => {
                        if (!window.confirm(`Keep ${b.code} for ${b.client} without the deposit? It stays on the calendar as confirmed, the deposit is still owed, and the customer is emailed.`)) return
                        setBusyWrite(true); await keepWithoutDeposit(b.id); setBusyWrite(false)
                      }}>Keep without deposit</button>
                    <button className="sq-btn sq-btn-ghost" style={{ padding: '6px 13px', fontSize: 11.5, color: RED }} disabled={busyWrite}
                      onClick={async () => {
                        if (!window.confirm(`Cancel ${b.code} for ${b.client}? The room is released and the customer is emailed that we canceled it.`)) return
                        setBusyWrite(true); await updateBookingFields(b.id, { status: 'canceled' }, me?.id ?? null); setBusyWrite(false)
                      }}>Cancel booking</button>
                  </span>
                )}
              </div>
            ))}
          </div>
        )
      })()}

      {/* Customer change requests — nothing moves until one of us says yes */}
      <ChangeRequestsQueue bookings={bookings} canDecide={!!me && ['owner', 'admin', 'manager'].includes(me.role)} />

      {inReview.length > 0 && (
        <div className="sq-card" style={{ ...card, overflow: 'hidden', marginBottom: 16, border: '1px solid #e8d9a8' }}>
          <div style={{ padding: '12px 20px', background: '#fdf3dc', borderBottom: `1px solid ${LINE}` }}>
            <p style={{ fontSize: 13, fontWeight: 700, color: '#5b4708', margin: 0 }}>
              {inReview.length} reservation{inReview.length === 1 ? '' : 's'} waiting for approval
            </p>
            <p style={{ fontSize: 12, color: SUB, margin: '2px 0 0', lineHeight: 1.5 }}>
              Customer bookings nobody has signed off on yet. Approving sends their approval email with a pay link.
              It doesn&rsquo;t waive the deposit — an unpaid party within 14 days still has 24 hours to pay it.
            </p>
          </div>
          {[...inReview].sort((a, b) => a.date.localeCompare(b.date) || a.startH - b.startH).map((b, i) => (
            <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 20px', borderBottom: i < inReview.length - 1 ? `1px solid ${LINE}` : 'none', flexWrap: 'wrap' }}>
              {/* The row itself jumps to the booking in the list below,
                  details open — Confirm stays its own button. */}
              <div role="button" tabIndex={0} title="Jump to this booking below"
                style={{ flex: 1, minWidth: 210, cursor: 'pointer' }}
                onClick={() => { setEditingId(b.id); setPayingId(null); setScrollToId(b.id) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { setEditingId(b.id); setPayingId(null); setScrollToId(b.id) } }}>
                <p style={{ fontSize: 13, fontWeight: 700, color: INK, margin: 0 }}>{b.title} · {b.code}</p>
                <p style={{ fontSize: 12, color: SUB, margin: 0 }}>
                  {b.client} · {b.date} · {formatHour(b.startH)}–{formatHour(b.startH + b.hours)} · {formatCents(b.priceCents)}
                  {b.paidCents > 0 ? ` · ${formatCents(b.paidCents)} paid` : ' · unpaid'}
                </p>
                {(() => {
                  // The store's own price for this room and time (before any
                  // add-ons or coupon) — so a tampered request stands out.
                  const r = rooms.find((x) => x.id === b.roomId)
                  if (!r || b.packageId) return null
                  const [yy, mm, dd] = b.date.split('-').map(Number)
                  const storeCents = rentalPriceCentsAt(r, new Date(yy, mm - 1, dd).getDay(), b.startH, Math.round(b.hours))
                  if (storeCents <= 0 || b.priceCents >= storeCents) return null
                  return (
                    <p style={{ fontSize: 11.5, margin: '2px 0 0', fontWeight: 700, color: '#b3261e' }}>
                      Check the price: the store charges {formatCents(storeCents)} for this room and time before add-ons;
                      this request is {formatCents(b.priceCents)}{(b.note ?? '').toLowerCase().includes('coupon') || (b.note ?? '').toLowerCase().includes('promo') ? ' (a coupon is noted)' : ''}.
                    </p>
                  )
                })()}
                {(agreements !== null || b.card !== undefined) && (
                  <p style={{ fontSize: 11, margin: '2px 0 0', fontWeight: 600 }}>
                    {agreements !== null && (() => {
                      const ag = agreements.get(b.leadBookingId ?? b.id)
                      const from = tulsaInstant(b.date, b.startH)
                      if (!ag) return <span style={{ color: RED }}>✗ no signed agreement</span>
                      // Signed once is signed for good (no re-signing after changes).
                      return agreementMatchesTime(ag.snapshot, from, new Date(from.getTime() + b.hours * 3600_000))
                        ? <span style={{ color: GREEN }}>✓ agreement signed</span>
                        : <span style={{ color: GREEN }}>✓ agreement signed <span style={{ color: FAINT, fontWeight: 500 }}>(before the last change)</span></span>
                    })()}
                    {agreements !== null && b.card !== undefined && <span style={{ color: FAINT }}> · </span>}
                    {b.card !== undefined && (b.card
                      ? <span style={{ color: GREEN }}>✓ card on file</span>
                      : <span style={{ color: RED }}>✗ no card on file</span>)}
                  </p>
                )}
              </div>
              <button className="sq-btn sq-btn-primary" style={{ padding: '6px 14px', fontSize: 11.5 }} disabled={busyWrite}
                onClick={async () => { setBusyWrite(true); await approveBooking(b.id, me?.id ?? null); setBusyWrite(false) }}>
                Approve request
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Money still owed — the other queue that must never need scrolling */}
      {unpaid.length > 0 && (
        <div className="sq-card" style={{ ...card, overflow: 'hidden', marginBottom: 16, border: '1px solid #f0c9c3' }}>
          <div style={{ padding: '12px 20px', background: '#fdeceb', borderBottom: `1px solid ${LINE}` }}>
            <p style={{ fontSize: 13, fontWeight: 700, color: '#8c2f24', margin: 0 }}>
              {unpaid.length} booking{unpaid.length === 1 ? '' : 's'} not paid in full · {formatCents(unpaid.reduce((n, b) => n + (b.priceCents - b.paidCents), 0))} outstanding
            </p>
            <p style={{ fontSize: 12, color: SUB, margin: '2px 0 0', lineHeight: 1.5 }}>
              Soonest event first. Click a booking to jump to it below; Collect opens its payment panel.
            </p>
          </div>
          {unpaid.slice(0, 15).map((b, i) => {
            const owed = b.priceCents - b.paidCents
            const depositMet = b.depositCents != null && b.depositCents > 0 && b.paidCents >= b.depositCents
            return (
              <Fragment key={b.id}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 20px', borderBottom: i < Math.min(unpaid.length, 15) - 1 ? `1px solid ${LINE}` : 'none', flexWrap: 'wrap' }}>
                {/* Click the row to jump to the booking in the list below,
                    details open; Collect still opens the payment panel. */}
                <div role="button" tabIndex={0} title="Jump to this booking below"
                  style={{ flex: 1, minWidth: 210, cursor: 'pointer' }}
                  onClick={() => { setEditingId(b.id); setPayingId(null); setScrollToId(b.id) }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { setEditingId(b.id); setPayingId(null); setScrollToId(b.id) } }}>
                  <p style={{ fontSize: 13, fontWeight: 700, color: INK, margin: 0 }}>{b.title} · {b.code}</p>
                  <p style={{ fontSize: 12, color: SUB, margin: 0 }}>
                    {b.client} · {b.date} · {formatHour(b.startH)}–{formatHour(b.startH + b.hours)}
                    {b.status === 'hold' ? ' · hold' : ''}{depositMet ? ' · deposit met' : ''}
                  </p>
                </div>
                <span style={{ fontSize: 12.5, fontWeight: 800, color: RED, fontVariantNumeric: 'tabular-nums' }}>
                  {formatCents(owed)} due
                </span>
                <button className="sq-btn sq-btn-primary" style={{ padding: '6px 14px', fontSize: 11.5 }}
                  onClick={() => {
                    // Opens right here — no jumping down the page.
                    const open = payingId === b.id && payingFrom === 'queue'
                    setPayingFrom('queue')
                    setPayingId(open ? null : b.id)
                    const due = b.depositCents && b.depositCents > 0
                      ? Math.min(Math.max(b.depositCents - b.paidCents, 0), b.priceCents - b.paidCents)
                      : 0
                    setPayAmount(due > 0 && due < b.priceCents - b.paidCents ? (due / 100).toFixed(2) : '')
                  }}>
                  {payingId === b.id && payingFrom === 'queue' ? 'Close' : 'Collect'}
                </button>
              </div>
              {payingId === b.id && payingFrom === 'queue' && (
                <div style={{ borderBottom: `1px solid ${LINE}`, background: '#fbfcfe' }}>{payPanel(b)}</div>
              )}
              </Fragment>
            )
          })}
          {unpaid.length > 15 && (
            <p style={{ fontSize: 11.5, color: FAINT, margin: 0, padding: '8px 20px' }}>
              …and {unpaid.length - 15} more further out — they&rsquo;re in the list below too.
            </p>
          )}
        </div>
      )}

      {/* Booking list — today first, then what's coming, then history */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: SUB }}>
          {byDate.today.length > 0
            ? `${dayCount(byDate.today[0][1])} today`
            : 'Nothing booked today'}
        </span>
        <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {canceledCount > 0 && (
            <button className="sq-btn sq-btn-ghost" style={{ padding: '6px 13px', fontSize: 11.5 }}
              onClick={() => setShowCanceled((v) => !v)}>
              {showCanceled ? 'Hide' : 'Show'} {canceledCount} canceled
            </button>
          )}
          <Link href="/admin/bookings/history" className="sq-btn sq-btn-ghost" style={{ padding: '6px 13px', fontSize: 11.5 }}>
            Past bookings →
          </Link>
        </span>
      </div>

      {refundOwed.length > 0 && (
        <div className="sq-card" style={{ ...card, padding: '14px 18px', marginBottom: 16, background: '#fae7e4', border: '1px solid #f0cdc7' }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: '#a33427', margin: '0 0 3px' }}>
            {formatCents(refundOwedCents)} taken on {refundOwed.length} canceled booking{refundOwed.length === 1 ? '' : 's'}
          </p>
          <p style={{ fontSize: 12.5, color: SUB, margin: 0, lineHeight: 1.55 }}>
            These were paid and then canceled, so the money is still ours and shouldn&rsquo;t be. They stay
            visible until refunded — open one and use Refund on the <Link href="/admin/payments" style={{ color: BLUE, fontWeight: 600 }}>Payments</Link> tab.
          </p>
        </div>
      )}

      {!hasAny && (
        <div className="sq-card" style={{ ...card, padding: '30px 32px', textAlign: 'center' }}>
          <p style={{ fontSize: 14, color: SUB, margin: 0 }}>
            {bookings.length === 0
              ? 'No bookings yet — create the first one, or wait for store requests to land here.'
              : 'Nothing to show. Every booking on the books is canceled — use the button above to see them.'}
          </p>
        </div>
      )}

      {/* Today, always first — it's what the desk is nearly always asking about */}
      {byDate.today.map(([date, list]) => <DayGroup key={date} date={date} list={list} />)}
      {byDate.today.length === 0 && hasAny && (
        <div className="sq-card" style={{ ...card, padding: '18px 22px', marginBottom: 22 }}>
          <p style={{ fontSize: 13, color: SUB, margin: 0 }}>Nothing booked today.</p>
        </div>
      )}

      {byDate.upcoming.length > 0 && <SectionRule label="Coming up" />}
      {byDate.upcoming.map(([date, list]) => <DayGroup key={date} date={date} list={list} />)}

      {byDate.past.length > 0 && <SectionRule label="Earlier — most recent first" />}
      {byDate.past.map(([date, list]) => <DayGroup key={date} date={date} list={list} />)}

      <p style={{ fontSize: 11.5, color: FAINT, marginTop: 4 }}>
        Live booking book — changes land on <Link href="/admin/board" style={{ color: BLUE, fontWeight: 600 }}>the Board</Link>, in Payments,
        and in members&apos; accounts instantly. Double-booking is blocked by the database itself.
      </p>
    </div>
  )
}
