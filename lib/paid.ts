// What a customer has actually paid on a booking: every payment that went
// through, less whatever was refunded from it. One definition for every
// balance, deposit check, email, and page — a refund must lower "paid so
// far", or a booking refunded back to its deposit would still read as
// paid in full.
//
// Queries embed refunds under payments to feed this:
//   payments(amount_cents, status, refunds(amount_cents))

export interface PaidRow {
  amount_cents: number
  status: string
  refunds?: { amount_cents: number }[] | null
}

export function netOf(p: PaidRow): number {
  if (p.status !== 'paid') return 0
  const back = (p.refunds ?? []).reduce((n, r) => n + r.amount_cents, 0)
  return Math.max(0, p.amount_cents - back)
}

export function netPaid(rows: PaidRow[] | null | undefined): number {
  return (rows ?? []).reduce((n, p) => n + netOf(p), 0)
}
