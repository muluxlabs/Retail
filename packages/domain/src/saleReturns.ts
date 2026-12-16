/**
 * Giving money back on a receipt.
 *
 * The amounts are worked out CUMULATIVELY: what is due for everything returned
 * so far, less what was already given. Three separate returns of one tin from a
 * line of three therefore add up to exactly what the line cost, with no cent
 * gained or lost to rounding, and a line can never refund more than was paid.
 */

import { DomainError } from './errors.js';

export class InvalidReturn extends DomainError {
  constructor(message: string, detail: Record<string, unknown> = {}) {
    super('INVALID_RETURN', message, detail);
  }
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export interface SoldLine {
  name: string;
  /** Sold on the receipt, in base units, and what was charged for all of it. */
  soldBase: number;
  lineTotalCents: number;
  /** Already returned on earlier credit notes. */
  returnedBase: number;
  refundedCents: number;
}

export function remainingBase(line: SoldLine): number {
  return Math.max(0, round4(line.soldBase - line.returnedBase));
}

/** What to give back for `qtyBase` more of this line. */
export function refundForLine(line: SoldLine, qtyBase: number): number {
  if (!(qtyBase > 0)) throw new InvalidReturn(`Enter how many of “${line.name}” are coming back.`);
  const left = remainingBase(line);
  if (round4(qtyBase) > left) {
    throw new InvalidReturn(
      left === 0
        ? `All of “${line.name}” on this receipt has already been returned.`
        : `Only ${left} of “${line.name}” can still be returned on this receipt, not ${round4(qtyBase)}.`,
      { remaining: left, requested: round4(qtyBase) },
    );
  }
  const total = round4(line.returnedBase + qtyBase);
  const dueCents = total >= round4(line.soldBase) ? line.lineTotalCents : Math.round((line.lineTotalCents * total) / line.soldBase);
  return Math.max(0, dueCents - line.refundedCents);
}

export interface RefundSplit {
  accountCents: number;
  loyaltyCents: number;
  /** Handed back by cash, mobile money, card... */
  tenderCents: number;
}

/**
 * Money goes back where it came from. What the customer never paid (it is on
 * their account) comes off the account first; what was paid in points goes back
 * as points; only the rest is handed over. Otherwise a credit sale could be
 * turned into cash by returning it.
 */
export function splitRefund(refundCents: number, accountLeftCents: number, loyaltyLeftCents: number): RefundSplit {
  const accountCents = Math.min(refundCents, Math.max(0, accountLeftCents));
  const loyaltyCents = Math.min(refundCents - accountCents, Math.max(0, loyaltyLeftCents));
  return { accountCents, loyaltyCents, tenderCents: refundCents - accountCents - loyaltyCents };
}

/** A whole-number share of `points`, cumulative for the same reason as refunds. */
export function pointsShare(points: number, partCents: number, wholeCents: number): number {
  if (wholeCents <= 0 || points <= 0) return 0;
  if (partCents >= wholeCents) return points;
  return Math.floor((points * partCents) / wholeCents);
}
