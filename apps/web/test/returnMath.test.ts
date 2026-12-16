import { refundForLine, splitRefund as domainSplit } from '../../../packages/domain/src/saleReturns.js';
import { describe, expect, it } from 'vitest';

import { refundCents, splitRefund } from '../src/lib/returnMath.js';

describe('the refund shown is the refund the server works out', () => {
  it('agrees for every quantity of awkwardly priced lines, returned one at a time or together', () => {
    for (const [soldBase, lineTotal] of [
      [3, 10],
      [7, 9.99],
      [24, 100.01],
      [6, 0.05],
      [1, 12.5],
      [12, 0],
    ] as const) {
      for (const step of [1, 2, 3]) {
        let returnedBase = 0;
        let refunded = 0;
        while (returnedBase + step <= soldBase) {
          const line = { soldBase, returnedBase, remainingBase: soldBase - returnedBase, lineTotal, refunded };
          const cents = refundCents(line, step)!;
          expect(cents).toBe(
            refundForLine(
              { name: 'x', soldBase, lineTotalCents: Math.round(lineTotal * 100), returnedBase, refundedCents: Math.round(refunded * 100) },
              step,
            ),
          );
          returnedBase += step;
          refunded = (Math.round(refunded * 100) + cents) / 100;
        }
        if (returnedBase === soldBase) expect(refunded).toBe(lineTotal);
      }
    }
  });

  it('refuses nothing, less than nothing, and more than is left', () => {
    const line = { soldBase: 5, returnedBase: 3, remainingBase: 2, lineTotal: 50, refunded: 30 };
    expect(refundCents(line, 0)).toBeNull();
    expect(refundCents(line, -1)).toBeNull();
    expect(refundCents(line, 3)).toBeNull();
    expect(refundCents(line, Number.NaN)).toBeNull();
    expect(refundCents(line, 2)).toBe(2000);
  });

  it('splits between account, points and money the same way', () => {
    const paid = [
      { id: 'cash', amount: 30, refunded: 0 },
      { id: 'loyalty', amount: 5, refunded: 1 },
      { id: 'account', amount: 20, refunded: 7.5 },
    ];
    for (const total of [0.01, 12.5, 12.51, 16.5, 16.51, 40]) {
      const cents = Math.round(total * 100);
      const ruled = domainSplit(cents, 1250, 400);
      expect(splitRefund(cents, paid)).toEqual({
        account: ruled.accountCents / 100,
        loyalty: ruled.loyaltyCents / 100,
        tender: ruled.tenderCents / 100,
      });
    }
  });
});
