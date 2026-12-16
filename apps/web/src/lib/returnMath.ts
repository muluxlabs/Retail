/**
 * What a return gives back, worked out as it is typed.
 *
 * Mirrors packages/domain/src/saleReturns.ts (the server's authority, which
 * recomputes it and refuses a mismatch); apps/web/test proves the two agree.
 */

import { fromCents, toCents } from './basketMath.js';

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export interface ReturnableLine {
  soldBase: number;
  returnedBase: number;
  remainingBase: number;
  lineTotal: number;
  refunded: number;
}

/** Cents to give back for `qtyBase` more of this line; null when that cannot be returned. */
export function refundCents(line: ReturnableLine, qtyBase: number): number | null {
  if (!(qtyBase > 0) || round4(qtyBase) > line.remainingBase) return null;
  const total = round4(line.returnedBase + qtyBase);
  const lineCents = toCents(line.lineTotal);
  const due = total >= round4(line.soldBase) ? lineCents : Math.round((lineCents * total) / line.soldBase);
  return Math.max(0, due - toCents(line.refunded));
}

export interface Split {
  account: number;
  loyalty: number;
  tender: number;
}

/** Off the account first, then back as points, and only the rest is handed over. */
export function splitRefund(cents: number, paid: { id: string; amount: number; refunded: number }[]): Split {
  const left = (id: string): number => {
    const p = paid.find((x) => x.id === id);
    return p === undefined ? 0 : Math.max(0, toCents(p.amount) - toCents(p.refunded));
  };
  const account = Math.min(cents, left('account'));
  const loyalty = Math.min(cents - account, left('loyalty'));
  return { account: fromCents(account), loyalty: fromCents(loyalty), tender: fromCents(cents - account - loyalty) };
}
