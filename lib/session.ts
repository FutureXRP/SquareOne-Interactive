'use client'
// Live member session — Supabase Auth + the member RPCs. The 'sq-session'
// window event fires on any auth or profile change, same contract the UI
// already listens for. The shopping cart stays device-local (normal for
// carts); saved cards stay local until Stripe arrives.

import { agreementMatchesTime, type AgreementSnapshot } from '@/lib/rental-agreement'
import { netPaid } from '@/lib/paid'
import { tulsaInstant, tulsaDayHour } from '@/lib/tulsa-time'
import { supabase, emit, isSupabaseConfigured } from '@/lib/supabase'
import { notify } from '@/lib/notify-client'

export const SESSION_EVENT = 'sq-session'

export interface ProfileCard {
  brand: string
  last4: string
  exp: string
}

export interface Profile {
  accountId: string
  name: string
  email: string
  memberId: string
  planId: string | null
  status: 'active' | 'canceling' | 'none'
  since: string
  renewsOn: string
  balanceCents: number
  card: ProfileCard | null
}

let authHooked = false
function hookAuth() {
  if (authHooked || typeof window === 'undefined' || !isSupabaseConfigured()) return
  authHooked = true
  supabase().auth.onAuthStateChange(() => emit(SESSION_EVENT))
}

// ── Auth ─────────────────────────────────────────────────────
export async function signUpAuth(name: string, email: string, password: string, phone?: string):
  Promise<{ ok: boolean; needsConfirm: boolean; error?: string }> {
  hookAuth()
  const { data, error } = await supabase().auth.signUp({ email, password })
  if (error) return { ok: false, needsConfirm: false, error: error.message }
  if (!data.session) return { ok: true, needsConfirm: true } // email confirmation is on
  // p_phone arrives with migration 0049 — before it runs, the phoned call
  // has no matching function, so fall back to the plain one rather than
  // letting signup fail over an optional field.
  const cleaned = phone?.trim()
  if (cleaned) {
    const { error: rpcErr } = await supabase().rpc('ensure_my_account', { p_full_name: name, p_phone: cleaned })
    if (rpcErr) await supabase().rpc('ensure_my_account', { p_full_name: name })
  } else {
    await supabase().rpc('ensure_my_account', { p_full_name: name })
  }
  emit(SESSION_EVENT)
  return { ok: true, needsConfirm: false }
}

export async function signInAuth(email: string, password: string): Promise<{ ok: boolean; error?: string }> {
  hookAuth()
  const { error } = await supabase().auth.signInWithPassword({ email, password })
  if (error) return { ok: false, error: error.message }
  await supabase().rpc('ensure_my_account', { p_full_name: '' })
  emit(SESSION_EVENT)
  return { ok: true }
}

export async function signOut() {
  await supabase().auth.signOut()
  emit(SESSION_EVENT)
}

export async function isSignedIn(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false
  hookAuth()
  const { data } = await supabase().auth.getSession()
  return !!data.session
}

// ── Profile ──────────────────────────────────────────────────
interface ProfileRpc {
  account_id: string
  full_name: string
  email: string
  member_code: string
  since: string
  plan_id: string | null
  status: string | null
  renews_on: string | null
  balance_cents: number
}

const CARD_KEY = 'sq-card-v1' // stays local until Stripe

export async function getProfile(): Promise<Profile | null> {
  if (!(await isSignedIn())) return null
  const { data, error } = await supabase().rpc('my_profile')
  if (error) {
    console.error('[session]', error.message)
    return null
  }
  const p = data as ProfileRpc | null
  if (!p) return null
  let card: ProfileCard | null = null
  try {
    const raw = window.localStorage.getItem(CARD_KEY)
    card = raw ? JSON.parse(raw) : null
  } catch { /* ignore */ }
  const live = p.status === 'active' || p.status === 'past_due'
  return {
    accountId: p.account_id,
    name: p.full_name,
    email: p.email,
    memberId: p.member_code,
    planId: p.plan_id && (live || p.status === 'canceling') ? p.plan_id : null,
    status: live ? 'active' : p.status === 'canceling' ? 'canceling' : 'none',
    since: p.since,
    renewsOn: p.renews_on ?? '—',
    balanceCents: p.balance_cents,
    card,
  }
}

export async function updateProfileName(name: string): Promise<boolean> {
  const { error } = await supabase().rpc('ensure_my_account', { p_full_name: name })
  if (error) return false
  emit(SESSION_EVENT)
  return true
}

export async function choosePlan(planId: string): Promise<boolean> {
  const { error } = await supabase().rpc('set_my_plan', { p_plan_id: planId })
  if (error) {
    console.error('[session]', error.message)
    return false
  }
  emit(SESSION_EVENT)
  return true
}

export async function cancelMembership() {
  await supabase().rpc('cancel_my_membership')
  emit(SESSION_EVENT)
  notify('membership.canceled', 'me') // only reached when Stripe isn't live
}

export async function resumeMembership() {
  await supabase().rpc('resume_my_membership')
  emit(SESSION_EVENT)
  notify('membership.resumed', 'me')
}

export function setCard(card: ProfileCard) {
  window.localStorage.setItem(CARD_KEY, JSON.stringify(card))
  emit(SESSION_EVENT)
}

// ── Member bookings ──────────────────────────────────────────
export interface MemberBooking {
  id: string
  code: string
  roomId: string
  title: string
  date: string
  startH: number
  hours: number
  priceCents: number
  paidCents: number
  depositCents: number | null
  status: string
  // null = still a reservation in review; undefined = 0033 not run yet
  approvedAt?: string | null
  note?: string | null
  // The booking's own page (agreement, card on file, pay) and whether a
  // card is on file — undefined before 0037/0053.
  payToken?: string
  cardOnFile?: boolean
  // Their rental agreement on this booking — signed online or uploaded by
  // staff (0059). undefined before 0053.
  agreementSigned?: boolean
  // A change they asked for that's waiting on our team (0057).
  pendingChange?: { newDuring: string | null; newRoomIds: string[] | null; newAddonIds: string[] | null } | null
  // Placed online but not sent yet — a card on file is needed first (0064).
  awaitingCard?: boolean
}

// Their change requests still waiting, keyed by booking. Empty before 0057.
async function myPendingChanges(): Promise<Map<string, NonNullable<MemberBooking['pendingChange']>>> {
  const out = new Map<string, NonNullable<MemberBooking['pendingChange']>>()
  const { data, error } = await supabase().from('booking_change_requests')
    .select('booking_id, new_during, new_room_ids, new_addon_ids, created_at')
    .eq('status', 'pending').order('created_at')
  if (error) return out
  for (const r of (data ?? []) as { booking_id: string; new_during: string | null; new_room_ids: string[] | null; new_addon_ids: string[] | null }[]) {
    const prev = out.get(r.booking_id)
    out.set(r.booking_id, {
      newDuring: r.new_during ?? prev?.newDuring ?? null,
      newRoomIds: r.new_room_ids ?? prev?.newRoomIds ?? null,
      newAddonIds: r.new_addon_ids ?? prev?.newAddonIds ?? null,
    })
  }
  return out
}

export async function getMyBookings(): Promise<MemberBooking[]> {
  // RLS scopes this to the member's own account.
  const sets = [
    'id, code, facility_id, title, during, price_cents, status, note, deposit_cents, approved_at, pay_token, card_last4, lead_booking_id, awaiting_card_since, payments(amount_cents, status, refunds(amount_cents))',
    'id, code, facility_id, title, during, price_cents, status, note, deposit_cents, approved_at, pay_token, card_last4, lead_booking_id, payments(amount_cents, status, refunds(amount_cents))',
    'id, code, facility_id, title, during, price_cents, status, note, deposit_cents, approved_at, pay_token, card_last4, payments(amount_cents, status, refunds(amount_cents))',
    'id, code, facility_id, title, during, price_cents, status, note, deposit_cents, approved_at, payments(amount_cents, status, refunds(amount_cents))',
    'id, code, facility_id, title, during, price_cents, status, note, deposit_cents, payments(amount_cents, status, refunds(amount_cents))',
    'id, code, facility_id, title, during, price_cents, status, payments(amount_cents, status, refunds(amount_cents))',
  ]
  interface Row {
    id: string; code: string; facility_id: string; title?: string; during: string
    price_cents: number; status: string; note?: string | null
    deposit_cents?: number | null; approved_at?: string | null
    pay_token?: string | null; card_last4?: string | null
    lead_booking_id?: string | null
    awaiting_card_since?: string | null
    payments: { amount_cents: number; status: string }[]
  }
  let rows: Row[] | null = null
  for (const cols of sets) {
    const res = await supabase().from('bookings').select(cols).order('during', { ascending: false }).limit(40)
    if (!res.error) { rows = res.data as unknown as Row[]; break }
  }
  if (!rows) throw new Error('bookings query failed')
  const pending = await myPendingChanges().catch(() => new Map())
  // Which of their bookings carry a signed agreement (member read own).
  const agRes = await supabase().from('rental_agreements').select('booking_id, snapshot')
  const signedSnaps = agRes.error ? null
    : new Map(((agRes.data ?? []) as { booking_id: string; snapshot: AgreementSnapshot | null }[]).map((r) => [r.booking_id, r.snapshot]))
  return rows.flatMap((r) => {
    // A package's extra rooms ride on its lead booking (0055) — the
    // member sees one booking, not one per room.
    if (r.lead_booking_id || (r.price_cents === 0 && (r.note ?? '').startsWith('Companion room hold'))) return []
    const m = /^[\[(]"?([^",]+)"?\s*,\s*"?([^")\]]+)"?[)\]]$/.exec(r.during)
    if (!m) return []
    const from = new Date(m[1])
    const to = new Date(m[2])
    return [{
      id: r.id,
      code: r.code,
      roomId: r.facility_id,
      title: r.title ?? 'Room rental',
      date: tulsaDayHour(from).dateIso,
      startH: tulsaDayHour(from).hour,
      hours: (to.getTime() - from.getTime()) / 3600_000,
      priceCents: r.price_cents,
      paidCents: netPaid(r.payments ?? []),
      depositCents: r.deposit_cents ?? null,
      status: r.status,
      approvedAt: 'approved_at' in r ? (r.approved_at ?? null) : undefined,
      note: r.note ?? null,
      payToken: r.pay_token ?? undefined,
      cardOnFile: 'card_last4' in r ? !!r.card_last4 : undefined,
      pendingChange: pending.get(r.id) ?? null,
      awaitingCard: r.status === 'hold' && !!r.awaiting_card_since,
      // Signed AND still describing this date and time.
      agreementSigned: signedSnaps ? (signedSnaps.has(r.id) && agreementMatchesTime(signedSnaps.get(r.id), from, to)) : undefined,
    }]
  })
}

// The member's own phone on file, to prefill the booking form. Null
// before 0049 or when they never gave one.
export async function getMyPhone(): Promise<string | null> {
  const { data: u } = await supabase().auth.getUser()
  if (!u.user) return null
  const res = await supabase().from('clients').select('phone').eq('user_id', u.user.id).maybeSingle()
  if (res.error) return null
  return (res.data as { phone?: string | null } | null)?.phone?.trim() || null
}

export async function requestMemberHold(roomId: string, title: string, date: string, startH: number, hours: number, priceCents: number, depositCents?: number | null, note?: string, addonIds?: string[], buffers?: { setupMin: number; cleanupMin: number }, phone?: string, opts?: { packageId?: string }):
  Promise<{ ok: true; code: string; id: string } | { ok: false; conflict: boolean; addonConflict?: boolean; message?: string }> {
  const profile = await getProfile()
  if (!profile) return { ok: false, conflict: false }
  const sb = supabase()
  const { data: org } = await sb.from('organizations').select('id').limit(1).single()
  const from = tulsaInstant(date, startH) // Tulsa time, whatever the browser's zone
  const to = new Date(from.getTime() + hours * 3600_000)
  const base = {
    org_id: (org as { id: string }).id,
    facility_id: roomId,
    account_id: profile.accountId,
    title,
    client_name: profile.name,
    during: `[${from.toISOString()},${to.toISOString()})`,
    status: 'hold',
    price_cents: priceCents,
    hold_expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
    ...(depositCents !== undefined ? { deposit_cents: depositCents } : {}),
    ...(note ? { note } : {}),
    // The room's unbilled setup/cleanup window (0039) — priced at zero,
    // guarded by the calendar.
    ...(buffers ? { setup_min: buffers.setupMin, cleanup_min: buffers.cleanupMin } : {}),
  }
  // The member's login email and phone ride on the booking itself
  // (0029/0050), so the desk sees who to reach without any lookup.
  const extras = {
    ...(addonIds && addonIds.length > 0 ? { addon_ids: addonIds } : {}),
    ...(profile.email ? { contact_email: profile.email } : {}),
    ...(phone?.trim() ? { contact_phone: phone.trim() } : {}),
    // A package request links the booking to the package it sells (0026)
    // so the desk sees which bundle was asked for and payouts follow it.
    ...(opts?.packageId ? { package_id: opts.packageId } : {}),
  }
  const hasExtras = Object.keys(extras).length > 0
  const payload = (hasExtras ? { ...base, ...extras } : base) as typeof base
  let res = await sb.from('bookings').insert(payload).select('id, code').single()
  // addon_ids / contact_email / contact_phone / package_id arrive with 0022/0029/0050/0026
  // — before those run, retry the plain insert.
  if (res.error && hasExtras && (res.error.code === '42703' || res.error.code === 'PGRST204')) {
    res = await sb.from('bookings').insert(base).select('id, code').single()
  }
  if (res.error) {
    const conflict = res.error.code === '23P01'
    if (!conflict) console.error('[session]', res.error.message)
    // The database's own words for a rule it enforces (notice window, room
    // not available, …) — said to the customer instead of nothing.
    const message = res.error.code === '22023' ? res.error.message : undefined
    return { ok: false, conflict, addonConflict: conflict && res.error.message.includes('addon_conflict'), message }
  }
  emit(SESSION_EVENT)
  const row = res.data as { id: string; code: string }
  // The server holds this until the card is on file (0064), or sends it
  // now when card payments aren't switched on. Never blocks the booking.
  notify('booking.hold', row.id)
  return { ok: true, code: row.code, id: row.id }
}

// Right after a request is placed: the secure card page (Stripe — nothing
// is charged). The request isn't sent to our team until a card is on file
// (0064). Returns where to send them, or that card payments are off (the
// request then goes straight through, as before).
export async function startCardStep(bookingId: string): Promise<{ url?: string; payToken?: string; cardsOff?: boolean; message?: string }> {
  let payToken: string | undefined
  try {
    const { data } = await supabase().from('bookings').select('pay_token').eq('id', bookingId).maybeSingle()
    payToken = (data as { pay_token?: string } | null)?.pay_token ?? undefined
  } catch { /* the booking page link comes by email too */ }
  if (!payToken) return {}
  try {
    const res = await fetch(`/api/pay/${payToken}/card`, { method: 'POST' })
    const json = (await res.json().catch(() => ({}))) as { url?: string; message?: string }
    if (res.status === 501) return { payToken, cardsOff: true }
    if (res.ok && json.url) return { url: json.url, payToken }
    return { payToken, message: json.message }
  } catch {
    return { payToken }
  }
}

// ── My bookings: cancel and move ─────────────────────────────

export async function cancelMyBooking(id: string): Promise<{ ok: boolean; error?: string }> {
  const { error } = await supabase().rpc('member_cancel_booking', { p_id: id })
  if (error) return { ok: false, error: error.message }
  emit(SESSION_EVENT)
  notify('booking.canceled', id)
  return { ok: true }
}

export async function rescheduleMyBooking(id: string, date: string, startH: number, hours: number):
  Promise<{ ok: boolean; conflict?: boolean; error?: string }> {
  const from = tulsaInstant(date, startH) // Tulsa time, whatever the browser's zone
  const to = new Date(from.getTime() + hours * 3600_000)
  const { error } = await supabase().rpc('member_reschedule_booking', {
    p_id: id, p_from: from.toISOString(), p_to: to.toISOString(),
  })
  if (error) {
    // The exclusion constraint means somebody else holds that slot.
    if (error.code === '23P01' || error.message.includes('conflict')) return { ok: false, conflict: true }
    return { ok: false, error: error.message }
  }
  emit(SESSION_EVENT)
  // Nothing moved yet (0057) — this files a request for our team.
  notify('booking.change_requested', id)
  return { ok: true }
}

// ── Waivers ──────────────────────────────────────────────────
export interface SignedWaiver {
  formId: string
  formName: string
  participant: string
  signedOn: string
}

export async function getMyWaivers(): Promise<SignedWaiver[]> {
  // form_name is the name we stored at signing (0034); the live form name
  // is the fallback for anything signed before that.
  const sets = [
    'form_id, participant, signed_at, form_name, forms(name)',
    'form_id, participant, signed_at, forms(name)',
  ]
  interface Row { form_id: string; participant: string; signed_at: string; form_name?: string | null; forms: { name: string } | null }
  let rows: Row[] | null = null
  for (const cols of sets) {
    const res = await supabase().from('form_submissions').select(cols).order('signed_at', { ascending: false })
    if (!res.error) { rows = res.data as unknown as Row[]; break }
  }
  if (!rows) throw new Error('waivers query failed')
  return rows.map((r) => ({
    formId: r.form_id,
    formName: r.form_name || r.forms?.name || r.form_id,
    participant: r.participant,
    signedOn: new Date(r.signed_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
  }))
}

export async function hasWaiver(formId: string): Promise<boolean> {
  const { data, error } = await supabase().from('form_submissions').select('id').eq('form_id', formId).limit(1)
  if (error) return false
  return (data as unknown[]).length > 0
}

// `snapshot` is the waiver exactly as it appeared on screen. Stored with
// the signature so the record survives later edits to the form — what they
// agreed to is what we keep.
export async function signWaiver(
  formId: string,
  signedBy: string,
  participant: string,
  responses?: Record<string, string[]>,
  snapshot?: { name: string; terms: string[] },
): Promise<boolean> {
  const profile = await getProfile()
  const base = {
    form_id: formId,
    account_id: profile?.accountId ?? null,
    signed_by: signedBy,
    participant,
    signature: signedBy,
  }
  const withResponses = responses && Object.keys(responses).length > 0
  // Each extra column arrives with its own migration (responses 0013,
  // the snapshot 0034); a missing one must never cost us a signature.
  const attempts = [
    {
      ...base,
      ...(withResponses ? { responses } : {}),
      ...(snapshot ? { form_name: snapshot.name, signed_terms: snapshot.terms } : {}),
    },
    { ...base, ...(withResponses ? { responses } : {}) },
    base,
  ]
  let error: { code?: string; message: string } | null = null
  for (const payload of attempts) {
    const res = await supabase().from('form_submissions').insert(payload as typeof base)
    error = res.error
    if (!error || (error.code !== 'PGRST204' && error.code !== '42703')) break
  }
  if (error) {
    console.error('[session]', error.message)
    return false
  }
  emit(SESSION_EVENT)
  return true
}

// ── Cart (device-local, as carts are) ────────────────────────
export interface CartItem {
  productId: string
  qty: number
}

const CART_KEY = 'sq-cart-v1'

export function getCart(): CartItem[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(CART_KEY)
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

function saveCart(cart: CartItem[]) {
  window.localStorage.setItem(CART_KEY, JSON.stringify(cart))
  emit(SESSION_EVENT)
}

export function addToCart(productId: string) {
  const cart = getCart()
  const hit = cart.find((c) => c.productId === productId)
  saveCart(hit
    ? cart.map((c) => (c.productId === productId ? { ...c, qty: c.qty + 1 } : c))
    : [...cart, { productId, qty: 1 }])
}

export function setCartQty(productId: string, qty: number) {
  const cart = getCart()
  saveCart(qty <= 0 ? cart.filter((c) => c.productId !== productId) : cart.map((c) => (c.productId === productId ? { ...c, qty } : c)))
}

export function clearCart() {
  saveCart([])
}
