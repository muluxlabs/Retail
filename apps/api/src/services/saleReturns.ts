/**
 * Returns from customers and wrong billing: the credit note.
 *
 * One transaction: the stock comes back, the refund goes out, the customer's
 * account and points are put right, and the numbered document is written - all
 * of it or none of it. The receipt is locked for the whole of it, so two tills
 * cannot refund the same goods. The rules on amounts are in
 * packages/domain/src/saleReturns.ts.
 */

import {
  fromCents,
  InsufficientCash,
  InvalidReturn,
  pointsShare,
  refundForLine,
  remainingBase,
  ShiftRequired,
  splitRefund,
  TillRequired,
  toCents,
  type SoldLine,
} from '@retail-ops/domain';
import type { Database } from '@retail-ops/db';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';

import { onHand as cashOnHand, post as postCash } from './cash.js';
import { getReceipt } from './checkout.js';
import { pointsBalance } from './loyalty.js';
import { branchNumber } from './purchasing.js';
import { shiftsRequired } from './shifts.js';
import { postMovementInTx } from './stock.js';

type Db = Kysely<Database>;
type Tx = Transaction<Database>;

const n = (v: unknown): number => Number(v ?? 0);

interface LineState extends SoldLine {
  saleLineId: string;
  lineNo: number;
  productId: string;
  packId: string;
  sku: string;
  packLabel: string;
  packBase: number;
  baseUom: string;
  isWeighed: boolean;
  unitPrice: number;
  unitCost: number | null;
}

/** Each line of the receipt, with what has already come back. */
async function lineStates(db: Db | Tx, saleId: string): Promise<LineState[]> {
  const r = await sql<Record<string, unknown>>`
    SELECT l.id, l.line_no, l.product_id, l.pack_id, l.qty_base, l.line_total, l.unit_price, l.unit_cost,
           p.name, p.sku, p.base_uom, p.is_weighed, pk.label, pk.qty_base AS pack_base,
           coalesce((SELECT sum(x.qty_base) FROM sale_return_line x WHERE x.sale_line_id = l.id), 0) AS returned,
           coalesce((SELECT sum(x.refund_total) FROM sale_return_line x WHERE x.sale_line_id = l.id), 0) AS refunded
    FROM sale_line l JOIN product p ON p.id = l.product_id JOIN product_pack pk ON pk.id = l.pack_id
    WHERE l.sale_id = ${saleId}::uuid ORDER BY l.line_no`.execute(db);
  return r.rows.map((l) => ({
    saleLineId: String(l['id']),
    lineNo: n(l['line_no']),
    productId: String(l['product_id']),
    packId: String(l['pack_id']),
    sku: String(l['sku']),
    name: String(l['name']),
    packLabel: String(l['label']),
    packBase: n(l['pack_base']),
    baseUom: String(l['base_uom']),
    isWeighed: l['is_weighed'] === true,
    unitPrice: n(l['unit_price']),
    unitCost: l['unit_cost'] === null ? null : n(l['unit_cost']),
    soldBase: n(l['qty_base']),
    lineTotalCents: toCents(n(l['line_total'])),
    returnedBase: n(l['returned']),
    refundedCents: toCents(n(l['refunded'])),
  }));
}

/** What was paid by each method on the receipt, and what of it has already gone back. */
async function paidStates(db: Db | Tx, saleId: string) {
  const r = await sql<{ id: string; name: string; isCash: boolean; paid: number; refunded: number }>`
    SELECT t.id, t.name, t.is_cash AS "isCash", sum(p.amount) AS paid,
           coalesce((SELECT sum(rp.amount) FROM sale_return sr JOIN sale_return_payment rp ON rp.return_id = sr.id
                     WHERE sr.sale_id = ${saleId}::uuid AND rp.payment_type_id = t.id), 0) AS refunded
    FROM sale_payment p JOIN payment_type t ON t.id = p.payment_type_id
    WHERE p.sale_id = ${saleId}::uuid GROUP BY t.id, t.name, t.is_cash, t.sort_order ORDER BY t.sort_order`.execute(db);
  return r.rows.map((p) => ({ id: p.id, name: p.name, isCash: p.isCash, paidCents: toCents(n(p.paid)), refundedCents: toCents(n(p.refunded)) }));
}
type Paid = Awaited<ReturnType<typeof paidStates>>;
const leftOf = (paid: Paid, id: string): number => {
  const p = paid.find((x) => x.id === id);
  return p === undefined ? 0 : p.paidCents - p.refundedCents;
};

/** Receipts matching what was typed: the whole number, or just its digits. */
export async function findReceipts(db: Db, typed: string, branchIds: string[] | null) {
  const text = typed.trim().toUpperCase();
  const digits = /^\d{1,12}$/.test(text) ? Number(text) : null;
  const r = await sql<{ id: string; receiptNo: string; occurredAt: Date; branchName: string; net: number }>`
    SELECT s.id, s.receipt_no AS "receiptNo", s.occurred_at AS "occurredAt", b.name AS "branchName", s.net_total AS net
    FROM sale s JOIN branch b ON b.id = s.branch_id
    WHERE ${digits === null ? sql`upper(s.receipt_no) = ${text}` : sql`substring(s.receipt_no from '(\\d+)$')::bigint = ${digits}`}
      ${branchIds === null ? sql`` : sql`AND s.branch_id IN (${sql.join(branchIds)})`}
    ORDER BY s.occurred_at DESC LIMIT 30`.execute(db);
  return r.rows.map((x) => ({ ...x, net: n(x.net) }));
}

/** The receipt as it stands now: what can still come back, and how it was paid. */
export async function returnable(db: Db, saleId: string) {
  const [receipt, lines, paid, tills, notes, methods] = await Promise.all([
    getReceipt(db, saleId),
    lineStates(db, saleId),
    paidStates(db, saleId),
    sql<{ id: string; name: string }>`
      SELECT c.id, c.name FROM cash_point c JOIN sale s ON s.branch_id = c.branch_id
      WHERE s.id = ${saleId}::uuid AND c.kind = 'till' AND c.is_active ORDER BY c.name`.execute(db),
    sql<{ id: string; creditNoteNo: string; occurredAt: Date; total: number }>`
      SELECT id, credit_note_no AS "creditNoteNo", occurred_at AS "occurredAt", total
      FROM sale_return WHERE sale_id = ${saleId}::uuid ORDER BY occurred_at`.execute(db),
    sql<{ id: string; name: string; isCash: boolean }>`
      SELECT id, name, is_cash AS "isCash" FROM payment_type
      WHERE is_active AND at_till AND id NOT IN ('account', 'loyalty') ORDER BY sort_order`.execute(db),
  ]);
  return {
    sale: {
      id: receipt.id,
      receiptNo: receipt.receiptNo,
      occurredAt: receipt.occurredAt,
      branch: receipt.branch,
      cashier: receipt.cashier,
      till: receipt.till,
      customer: receipt.customer,
      net: receipt.net,
      currency: receipt.currency,
    },
    lines: lines.map((l) => ({
      saleLineId: l.saleLineId,
      lineNo: l.lineNo,
      productId: l.productId,
      sku: l.sku,
      name: l.name,
      packLabel: l.packLabel,
      packBase: l.packBase,
      baseUom: l.baseUom,
      isWeighed: l.isWeighed,
      unitPrice: l.unitPrice,
      soldBase: l.soldBase,
      returnedBase: l.returnedBase,
      remainingBase: remainingBase(l),
      lineTotal: fromCents(l.lineTotalCents),
      refunded: fromCents(l.refundedCents),
    })),
    paid: paid.map((p) => ({ id: p.id, name: p.name, isCash: p.isCash, amount: fromCents(p.paidCents), refunded: fromCents(p.refundedCents) })),
    tills: tills.rows,
    refundMethods: methods.rows,
    creditNotes: notes.rows.map((c) => ({ ...c, total: n(c.total) })),
  };
}

export interface ReturnInput {
  id: string;
  saleId: string;
  kind: 'customer_return' | 'billing_error';
  reason: string;
  lines: { saleLineId: string; qtyBase: number; condition: 'resaleable' | 'damaged' }[];
  /** How the part not going back to an account or to points is given. Required when there is any. */
  refundMethodId?: string | null | undefined;
  refundReference?: string | null | undefined;
  cashPointId?: string | null | undefined;
  /** What the screen showed. Refused if it no longer matches, so nobody hands over a figure the books do not record. */
  expectedTotal: number;
  actorId: string;
}

export async function returnSale(db: Db, input: ReturnInput): Promise<{ id: string; replayed: boolean }> {
  const done = () => db.selectFrom('sale_return').select('id').where('id', '=', input.id).executeTakeFirst();
  if ((await done()) !== undefined) return { id: input.id, replayed: true };
  try {
    await db.transaction().execute((tx) => runReturn(tx, input));
    return { id: input.id, replayed: false };
  } catch (error) {
    // The same return sent twice at once: the second waited on the receipt's
    // lock, and by then the goods were already back.
    if ((await done()) !== undefined) return { id: input.id, replayed: true };
    throw error;
  }
}

interface LockedSale {
  id: string;
  receiptNo: string;
  branchId: string;
  branchCode: string;
  customerId: string | null;
  cashier: string;
  net: number;
}

async function runReturn(tx: Tx, input: ReturnInput): Promise<void> {
  if (input.lines.length === 0) throw new InvalidReturn('Choose at least one item to return.');
  const locked = await sql<LockedSale>`
    SELECT s.id, s.receipt_no AS "receiptNo", s.branch_id AS "branchId", b.code AS "branchCode", s.customer_id AS "customerId",
           p.full_name AS cashier, s.net_total AS net
    FROM sale s JOIN branch b ON b.id = s.branch_id JOIN person p ON p.id = s.cashier_id
    WHERE s.id = ${input.saleId}::uuid FOR UPDATE OF s`.execute(tx);
  const sale = locked.rows[0];
  if (sale === undefined) throw new InvalidReturn('No such receipt.');

  // -- what comes back, and what it is worth ------------------------------------------------
  const states = new Map((await lineStates(tx, sale.id)).map((l) => [l.saleLineId, l]));
  if (new Set(input.lines.map((l) => l.saleLineId)).size !== input.lines.length) throw new InvalidReturn('An item is listed twice.');
  const working = input.lines.map((l) => {
    const line = states.get(l.saleLineId);
    if (line === undefined) throw new InvalidReturn(`That item is not on receipt ${sale.receiptNo}.`);
    if (!line.isWeighed && Number.isInteger(line.soldBase) && !Number.isInteger(l.qtyBase)) {
      throw new InvalidReturn(`“${line.name}” is sold in whole units.`);
    }
    if (input.kind === 'billing_error' && l.condition === 'damaged') {
      throw new InvalidReturn('Goods billed by mistake never left the shop: they cannot come back damaged.');
    }
    return { ...l, line, refundCents: refundForLine(line, l.qtyBase) };
  });
  const totalCents = working.reduce((s, w) => s + w.refundCents, 0);
  if (toCents(input.expectedTotal) !== totalCents) {
    throw new InvalidReturn(
      `The refund comes to ${fromCents(totalCents).toFixed(2)}, not ${input.expectedTotal.toFixed(2)}. Open the receipt again: part of it may have been returned meanwhile.`,
      { total: fromCents(totalCents) },
    );
  }

  // -- how the money goes back ------------------------------------------------------------------
  if (sale.customerId !== null) await sql`SELECT id FROM customer WHERE id = ${sale.customerId}::uuid FOR UPDATE`.execute(tx);
  const paid = await paidStates(tx, sale.id);
  const split = splitRefund(totalCents, leftOf(paid, 'account'), leftOf(paid, 'loyalty'));
  const at = new Date();
  const refunds: { typeId: string; cents: number; reference: string | null }[] = [];
  if (split.accountCents > 0) refunds.push({ typeId: 'account', cents: split.accountCents, reference: null });
  if (split.loyaltyCents > 0) refunds.push({ typeId: 'loyalty', cents: split.loyaltyCents, reference: null });

  let cashPointId: string | null = null;
  let shiftId: string | null = null;
  if (split.tenderCents > 0) {
    const method = await tx
      .selectFrom('payment_type')
      .select(['id', 'is_cash', 'is_active', 'at_till'])
      .where('id', '=', input.refundMethodId ?? '-')
      .executeTakeFirst();
    if (method === undefined || !method.is_active || !method.at_till || method.id === 'account' || method.id === 'loyalty') {
      throw new InvalidReturn('Choose how the money is given back.');
    }
    const reference = (input.refundReference ?? '').trim();
    refunds.push({ typeId: method.id, cents: split.tenderCents, reference: reference === '' ? null : reference });

    if (method.is_cash) {
      const tills = await tx
        .selectFrom('cash_point')
        .select(['id', 'name'])
        .where('branch_id', '=', sale.branchId)
        .where('kind', '=', 'till')
        .where('is_active', '=', true)
        .execute();
      if ((input.cashPointId ?? null) === null) {
        if (tills.length > 0) throw new TillRequired();
      } else {
        const till = tills.find((t) => t.id === input.cashPointId);
        if (till === undefined) throw new InvalidReturn(`That till is not at the branch that issued ${sale.receiptNo}.`);
        // Held, so two refunds cannot both spend the last of the drawer.
        await sql`SELECT id FROM cash_point WHERE id = ${till.id}::uuid FOR UPDATE`.execute(tx);
        const held = toCents(await cashOnHand(tx, till.id));
        if (held < split.tenderCents) throw new InsufficientCash(fromCents(held), fromCents(split.tenderCents));
        cashPointId = till.id;
        // Whoever's shift is on that till sees the refund in their cash-up. Unlike a
        // sale it is given by a supervisor, so it need not be the supervisor's own shift.
        const open = await tx
          .selectFrom('shift')
          .select('id')
          .where('cash_point_id', '=', till.id)
          .where('closed_at', 'is', null)
          .executeTakeFirst();
        if (open === undefined && (await shiftsRequired(tx))) throw new ShiftRequired(till.name);
        shiftId = open?.id ?? null;
      }
    }
  }

  // -- the goods, in the same fixed order as a sale ----------------------------------------------
  const posted = new Map<string, { movementSeq: number; writeOffSeq: number | null }>();
  for (const w of [...working].sort((a, b) => a.line.productId.localeCompare(b.line.productId))) {
    const base = {
      productId: w.line.productId,
      branchId: sale.branchId,
      actorId: input.actorId,
      unitCost: w.line.unitCost,
      docType: 'SALE_RETURN',
      docId: input.id,
      occurredAt: at,
    };
    const back = await postMovementInTx(tx, { ...base, qtyBase: w.qtyBase, reason: 'sale_refund' });
    // Damaged goods did come back, so the books say so; then they are written off.
    const off =
      w.condition === 'damaged'
        ? await postMovementInTx(tx, { ...base, qtyBase: -w.qtyBase, reason: 'write_off', allowNegative: true })
        : null;
    posted.set(w.saleLineId, { movementSeq: back.seq, writeOffSeq: off?.seq ?? null });
  }

  // -- the document: its number last, and gapless --------------------------------------------------
  const creditNoteNo = await branchNumber(tx, sale.branchId, 'CN', sale.branchCode);
  await tx
    .insertInto('sale_return')
    .values({
      id: input.id,
      credit_note_no: creditNoteNo,
      sale_id: sale.id,
      branch_id: sale.branchId,
      customer_id: sale.customerId,
      kind: input.kind,
      reason: input.reason.trim(),
      returned_by: input.actorId,
      cash_point_id: cashPointId,
      shift_id: shiftId,
      total: fromCents(totalCents),
      occurred_at: at,
    })
    .execute();
  await tx
    .insertInto('sale_return_line')
    .values(
      working.map((w, i) => ({
        return_id: input.id,
        line_no: i + 1,
        sale_line_id: w.saleLineId,
        product_id: w.line.productId,
        pack_id: w.line.packId,
        qty_base: w.qtyBase,
        refund_total: fromCents(w.refundCents),
        unit_cost: w.line.unitCost,
        condition: w.condition,
        movement_seq: posted.get(w.saleLineId)!.movementSeq,
        write_off_seq: posted.get(w.saleLineId)!.writeOffSeq,
      })),
    )
    .execute();
  if (refunds.length > 0) {
    await tx
      .insertInto('sale_return_payment')
      .values(refunds.map((r) => ({ return_id: input.id, payment_type_id: r.typeId, amount: fromCents(r.cents), reference: r.reference })))
      .execute();
  }
  if (cashPointId !== null) {
    await postCash(tx, {
      cashPointId,
      amount: -fromCents(split.tenderCents),
      reason: 'customer_refund',
      actorId: input.actorId,
      docType: 'SALE_RETURN',
      docId: input.id,
      occurredAt: at,
    });
  }
  if (sale.customerId !== null) {
    await putPointsRight(tx, {
      saleId: sale.id,
      customerId: sale.customerId,
      branchId: sale.branchId,
      actorId: input.actorId,
      creditNoteNo,
      netCents: toCents(n(sale.net)),
      paid,
      refundCents: totalCents,
      loyaltyCents: split.loyaltyCents,
      at,
    });
  }

  // -- seen by someone else -------------------------------------------------------------------------
  const summary = {
    creditNoteNo,
    returnId: input.id,
    receiptNo: sale.receiptNo,
    saleId: sale.id,
    kind: input.kind,
    reason: input.reason.trim(),
    soldBy: sale.cashier,
    total: fromCents(totalCents),
    items: working.map((w) => ({ name: w.line.name, qty: w.qtyBase, condition: w.condition })),
  };
  await tx
    .insertInto('exception_event')
    .values({
      event_id: crypto.randomUUID(),
      kind: 'sale_return',
      branch_id: sale.branchId,
      terminal_id: null,
      actor_id: input.actorId,
      product_id: null,
      detail: JSON.stringify(summary),
      value_impact: -fromCents(totalCents),
      currency: 'USD',
      occurred_at: at,
    })
    .execute();
  await tx
    .insertInto('audit_log')
    .values({
      event_id: crypto.randomUUID(),
      action_code: 'SALE_RETURNED',
      actor_id: input.actorId,
      terminal_id: null,
      branch_id: sale.branchId,
      entity_type: 'sale_return',
      entity_id: input.id,
      state_before: null,
      state_after: JSON.stringify(summary),
      occurred_at: at,
    })
    .execute();
}

/**
 * Points spent on the goods go back; points earned on them are taken away - but
 * never below zero, as the customer may have spent them since.
 */
async function putPointsRight(
  tx: Tx,
  q: {
    saleId: string;
    customerId: string;
    branchId: string;
    actorId: string;
    creditNoteNo: string;
    netCents: number;
    paid: Paid;
    refundCents: number;
    loyaltyCents: number;
    at: Date;
  },
): Promise<void> {
  const r = await sql<{ earned: number; spent: number; refundedNow: number }>`
    SELECT coalesce((SELECT sum(points) FROM loyalty_movement WHERE sale_id = ${q.saleId}::uuid AND reason = 'earn'), 0)::int AS earned,
           coalesce((SELECT -sum(points) FROM loyalty_movement WHERE sale_id = ${q.saleId}::uuid AND reason = 'redeem'), 0)::int AS spent,
           coalesce((SELECT sum(total) FROM sale_return WHERE sale_id = ${q.saleId}::uuid), 0) AS "refundedNow"`.execute(tx);
  const earned = n(r.rows[0]?.earned);
  const spent = n(r.rows[0]?.spent);
  if (earned === 0 && spent === 0) return;

  const points = q.paid.find((p) => p.id === 'loyalty');
  const paidPoints = points?.paidCents ?? 0;
  const before = points?.refundedCents ?? 0;
  const giveBack = pointsShare(spent, before + q.loyaltyCents, paidPoints) - pointsShare(spent, before, paidPoints);

  // Points are earned on the part not paid with points. This return's own row is
  // already written, so refundedNow includes it.
  const eligible = q.netCents - paidPoints;
  const eligibleNow = toCents(n(r.rows[0]?.refundedNow)) - (before + q.loyaltyCents);
  const eligibleBefore = eligibleNow - (q.refundCents - q.loyaltyCents);
  const takeBack = pointsShare(earned, eligibleNow, eligible) - pointsShare(earned, eligibleBefore, eligible);

  const change = Math.max(giveBack - takeBack, -(await pointsBalance(tx, q.customerId)));
  if (change === 0) return;
  await tx
    .insertInto('loyalty_movement')
    .values({
      event_id: crypto.randomUUID(),
      customer_id: q.customerId,
      points: change,
      reason: 'adjust',
      sale_id: null,
      branch_id: q.branchId,
      note: `Goods returned, ${q.creditNoteNo}`,
      actor_id: q.actorId,
      occurred_at: q.at,
    })
    .execute();
}

// -- reading credit notes back -----------------------------------------------------------------------

export async function getCreditNote(db: Db, id: string) {
  const head = await sql<Record<string, unknown>>`
    SELECT r.id, r.credit_note_no AS "creditNoteNo", r.sale_id AS "saleId", r.kind, r.reason, r.total, r.currency, r.occurred_at AS "occurredAt",
           pe.full_name AS "returnedBy", cp.name AS till
    FROM sale_return r JOIN person pe ON pe.id = r.returned_by LEFT JOIN cash_point cp ON cp.id = r.cash_point_id
    WHERE r.id = ${id}::uuid`.execute(db);
  const h = head.rows[0];
  if (h === undefined) return undefined;
  const [receipt, lines, refunds] = await Promise.all([
    getReceipt(db, String(h['saleId'])),
    sql<Record<string, unknown>>`
      SELECT l.line_no AS "lineNo", l.product_id AS "productId", p.sku, p.name, p.base_uom AS "baseUom", pk.label AS "packLabel",
             pk.qty_base AS "packBase", l.qty_base AS "qtyBase", l.refund_total AS refund, l.condition
      FROM sale_return_line l JOIN product p ON p.id = l.product_id JOIN product_pack pk ON pk.id = l.pack_id
      WHERE l.return_id = ${id}::uuid ORDER BY l.line_no`.execute(db),
    sql<Record<string, unknown>>`
      SELECT t.id, t.name AS type, t.is_cash AS "isCash", rp.amount, rp.reference
      FROM sale_return_payment rp JOIN payment_type t ON t.id = rp.payment_type_id
      WHERE rp.return_id = ${id}::uuid ORDER BY t.sort_order`.execute(db),
  ]);
  return {
    id: String(h['id']),
    creditNoteNo: String(h['creditNoteNo']),
    occurredAt: new Date(h['occurredAt'] as Date).toISOString(),
    kind: h['kind'] as 'customer_return' | 'billing_error',
    reason: String(h['reason']),
    total: n(h['total']),
    currency: String(h['currency']),
    returnedBy: String(h['returnedBy']),
    till: (h['till'] as string | null) ?? null,
    branch: receipt.branch,
    customer: receipt.customer,
    business: receipt.business,
    sale: { id: receipt.id, receiptNo: receipt.receiptNo, occurredAt: receipt.occurredAt, net: receipt.net, cashier: receipt.cashier.name },
    lines: lines.rows.map((l) => ({
      lineNo: n(l['lineNo']),
      productId: String(l['productId']),
      sku: String(l['sku']),
      name: String(l['name']),
      baseUom: String(l['baseUom']),
      packLabel: String(l['packLabel']),
      packBase: n(l['packBase']),
      qtyBase: n(l['qtyBase']),
      refund: n(l['refund']),
      condition: l['condition'] as 'resaleable' | 'damaged',
    })),
    refunds: refunds.rows.map((r) => ({
      typeId: String(r['id']),
      type: String(r['type']),
      isCash: r['isCash'] === true,
      amount: n(r['amount']),
      reference: (r['reference'] as string | null) ?? null,
    })),
  };
}

export async function listCreditNotes(
  db: Db,
  q: {
    branchIds: string[] | null;
    branchId?: string | undefined;
    from?: Date | undefined;
    toExclusive?: Date | undefined;
    q?: string | undefined;
    limit: number;
    offset: number;
  },
) {
  const like = q.q === undefined ? null : `%${q.q}%`;
  const r = await sql<Record<string, unknown>>`
    SELECT r.id, r.credit_note_no AS "creditNoteNo", r.occurred_at AS "occurredAt", r.kind, r.reason, r.total,
           s.id AS "saleId", s.receipt_no AS "receiptNo", b.code AS "branchCode", b.name AS "branchName", pe.full_name AS "returnedBy",
           (SELECT count(*)::int FROM sale_return_line l WHERE l.return_id = r.id) AS "itemCount",
           (SELECT string_agg(t.name, ' + ' ORDER BY t.sort_order) FROM sale_return_payment rp
              JOIN payment_type t ON t.id = rp.payment_type_id WHERE rp.return_id = r.id) AS "refundedBy"
    FROM sale_return r JOIN sale s ON s.id = r.sale_id JOIN branch b ON b.id = r.branch_id JOIN person pe ON pe.id = r.returned_by
    WHERE true
      ${q.branchIds === null ? sql`` : sql`AND r.branch_id IN (${sql.join(q.branchIds)})`}
      ${q.branchId === undefined ? sql`` : sql`AND r.branch_id = ${q.branchId}`}
      ${q.from === undefined ? sql`` : sql`AND r.occurred_at >= ${q.from}`}
      ${q.toExclusive === undefined ? sql`` : sql`AND r.occurred_at < ${q.toExclusive}`}
      ${like === null ? sql`` : sql`AND (r.credit_note_no ILIKE ${like} OR s.receipt_no ILIKE ${like})`}
    ORDER BY r.occurred_at DESC, r.id LIMIT ${q.limit} OFFSET ${q.offset}`.execute(db);
  return r.rows.map((x) => ({ ...x, total: n(x['total']) }));
}
