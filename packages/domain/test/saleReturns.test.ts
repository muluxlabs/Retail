import { describe, expect, it } from 'vitest';

import { InvalidReturn, pointsShare, refundForLine, remainingBase, splitRefund } from '../src/index.js';

const line = { name: 'Sugar', soldBase: 3, lineTotalCents: 1_000, returnedBase: 0, refundedCents: 0 };

describe('refundForLine', () => {
  it('gives back exactly what was charged for a full return', () => {
    expect(refundForLine(line, 3)).toBe(1_000);
  });
  it('three returns of one add up to the line, to the cent', () => {
    let returnedBase = 0;
    let refundedCents = 0;
    const each: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const c = refundForLine({ ...line, returnedBase, refundedCents }, 1);
      each.push(c);
      returnedBase += 1;
      refundedCents += c;
    }
    expect(each).toEqual([333, 334, 333]);
    expect(refundedCents).toBe(1_000);
  });
  it('refuses more than was sold, or than is left', () => {
    expect(() => refundForLine(line, 4)).toThrow(InvalidReturn);
    expect(() => refundForLine({ ...line, returnedBase: 2, refundedCents: 667 }, 2)).toThrow('Only 1 of');
    expect(() => refundForLine({ ...line, returnedBase: 3, refundedCents: 1_000 }, 1)).toThrow('already been returned');
  });
  it('refuses nothing and less than nothing', () => {
    expect(() => refundForLine(line, 0)).toThrow(InvalidReturn);
    expect(() => refundForLine(line, -1)).toThrow(InvalidReturn);
    expect(() => refundForLine(line, Number.NaN)).toThrow(InvalidReturn);
  });
  it('handles weighed goods', () => {
    expect(remainingBase({ ...line, soldBase: 0.75, returnedBase: 0.25 })).toBe(0.5);
    expect(refundForLine({ ...line, soldBase: 0.75, lineTotalCents: 450 }, 0.25)).toBe(150);
  });
});

describe('splitRefund', () => {
  it('takes it off the account first, then points, then hands over the rest', () => {
    expect(splitRefund(1_000, 600, 300)).toEqual({ accountCents: 600, loyaltyCents: 300, tenderCents: 100 });
  });
  it('never hands cash back for a sale that was never paid', () => {
    expect(splitRefund(1_000, 1_000, 0).tenderCents).toBe(0);
  });
  it('is all tender for a cash sale', () => {
    expect(splitRefund(1_000, 0, 0)).toEqual({ accountCents: 0, loyaltyCents: 0, tenderCents: 1_000 });
  });
});

describe('pointsShare', () => {
  it('is whole points, and all of them for a full return', () => {
    expect(pointsShare(7, 500, 1_000)).toBe(3);
    expect(pointsShare(7, 1_000, 1_000)).toBe(7);
    expect(pointsShare(7, 0, 0)).toBe(0);
  });
});
