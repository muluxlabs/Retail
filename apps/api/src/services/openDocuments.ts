/**
 * Receipts, invoices and credit notes as other systems read them (/api/v1).
 *
 * Every sale is exactly one document: an INVOICE when any of it was charged to a
 * customer's account, otherwise a RECEIPT. The two lists never overlap, so an
 * accounting system that imports both counts each sale once. Credit notes name
 * the receipt or invoice they correct.
 *
 * Costs, margins, phone numbers and internal notes are never included.
 *
 * Lists run oldest first from a cursor, so a system can come back each night and
 * carry on where it stopped. The time on a document is taken just before it is
 * saved, so a list leaves out the last SETTLE_SECONDS: otherwise a sale saved
 * slowly could land behind a cursor that has already passed it and be missed.
 */

import type { Database } from '@retail-ops/db';
import { DomainError } from '@retail-ops/domain';
import { sql, type Kysely, type RawBuilder } from 'kysely';

import { customerAccount } from './customers.js';
import { businessTimezone, dayIn } from './purchasing.js';

type Db = Kysely<Database>;

export const SETTLE_SECONDS = 35;
export type DocumentKind = 'receipt' | 'invoice' | 'credit_note';

export class InvalidCursor extends DomainError {
  constructor() {
    super('INVALID_CURSOR', 'That cursor is not one this API gave out. Start again without it.');
  }
}

export interface DocumentQuery {
  /** The only branch the key may read, or null for all. */
  branchId: string | null;
  branchCode?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit: number;
}

const n = (v: unknown): number => Number(v ?? 0);
const iso = (v: unknown): string => new Date(v as Date).toISOString();
const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

const encode = (us: string, id: string): string => Buffer.from(`${us}.${id}`).toString('base64url');
function decode(cursor: string): { us: string; id: string } {
  const m = /^(\d{1,17})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (m === null) throw new InvalidCursor();
  return { us: m[1]!, id: m[2]! };
}

async function seller(db: Db) {
  const rows = await db
    .selectFrom('system_setting')
    .select(['key', 'value'])
    .where('key', 'in', ['business_name', 'business_address', 'business_phone', 'business_tin'])
    .execute();
  const s = new Map(rows.map((r) => [r.key, r.value]));
  return { name: s.get('business_name') ?? '', address: text(s.get('business_address')), phone: text(s.get('business_phone')), taxNumber: text(s.get('business_tin')) };
}

/** `d` is the alias of the document table: sale or sale_return. */
function filters(q: DocumentQuery, tz: string): RawBuilder<unknown> {
  const c = q.cursor === undefined ? null : decode(q.cursor);
  return sql`
    ${q.branchId === null ? sql`` : sql`AND d.branch_id = ${q.branchId}::uuid`}
    ${q.branchCode === undefined ? sql`` : sql`AND upper(b.code) = upper(${q.branchCode})`}
    ${q.from === undefined ? sql`` : sql`AND d.occurred_at >= (${q.from}::date)::timestamp AT TIME ZONE ${tz}`}
    ${q.to === undefined ? sql`` : sql`AND d.occurred_at < (${q.to}::date + 1)::timestamp AT TIME ZONE ${tz}`}
    ${c === null ? sql`` : sql`AND ((extract(epoch FROM d.occurred_at) * 1000000)::bigint, d.id) > (${c.us}::bigint, ${c.id}::uuid)`}`;
}

const settled = sql`AND d.occurred_at <= now() - make_interval(secs => ${SETTLE_SECONDS})`;
const US = sql`(extract(epoch FROM d.occurred_at) * 1000000)::bigint`;

type Row = Record<string, unknown>;

function page<T>(rows: Row[], limit: number, items: T[], before: string | undefined) {
  const last = rows[Math.min(rows.length, limit) - 1];
  return {
    items,
    /** Keep this: the next call with it starts after the last document here. */
    nextCursor: last === undefined ? (before ?? null) : encode(String(last['us']), String(last['id'])),
    hasMore: rows.length > limit,
  };
}

// -- receipts and invoices ----------------------------------------------------------------------------

const onAccount = sql`EXISTS (SELECT 1 FROM sale_payment ap WHERE ap.sale_id = d.id AND ap.payment_type_id = 'account')`;

const saleHead = sql`
  SELECT d.id, ${US} AS us, d.receipt_no AS number, d.occurred_at AS at, d.currency, d.gross_total AS gross, d.discount_total AS discount, d.net_total AS net,
         b.code AS "branchCode", b.name AS "branchName", cp.name AS till, pe.full_name AS cashier,
         c.id AS "customerId", c.code AS "customerCode", c.name AS "customerName", c.credit_days AS "creditDays",
         ${onAccount} AS "isInvoice"
  FROM sale d JOIN branch b ON b.id = d.branch_id JOIN person pe ON pe.id = d.cashier_id
  LEFT JOIN cash_point cp ON cp.id = d.cash_point_id LEFT JOIN customer c ON c.id = d.customer_id`;

async function saleDocuments(db: Db, heads: Row[], tz: string) {
  if (heads.length === 0) return [];
  const ids = sql.join(heads.map((h) => sql`${String(h['id'])}::uuid`));
  const [biz, lines, payments, credits] = await Promise.all([
    seller(db),
    sql<Row>`
      SELECT l.sale_id AS doc, l.line_no AS "lineNo", p.sku, p.name, pk.label AS unit, l.qty_packs AS quantity, l.unit_price AS "unitPrice", l.discount, l.line_total AS total
      FROM sale_line l JOIN product p ON p.id = l.product_id JOIN product_pack pk ON pk.id = l.pack_id
      WHERE l.sale_id IN (${ids}) ORDER BY l.sale_id, l.line_no`.execute(db),
    sql<Row>`
      SELECT sp.sale_id AS doc, t.id AS method, t.name, sp.amount, sp.reference
      FROM sale_payment sp JOIN payment_type t ON t.id = sp.payment_type_id WHERE sp.sale_id IN (${ids}) ORDER BY sp.sale_id, t.sort_order`.execute(db),
    sql<Row>`SELECT sale_id AS doc, credit_note_no AS number, total FROM sale_return WHERE sale_id IN (${ids}) ORDER BY occurred_at, id`.execute(db),
  ]);
  const of = (rows: Row[], id: unknown) => rows.filter((r) => r['doc'] === id);
  return heads.map((h) => {
    const invoice = h['isInvoice'] === true;
    const paid = of(payments.rows, h['id']);
    const day = dayIn(tz, new Date(h['at'] as Date));
    const charged = paid.filter((p) => p['method'] === 'account').reduce((s, p) => s + n(p['amount']), 0);
    return {
      type: invoice ? ('invoice' as const) : ('receipt' as const),
      id: String(h['id']),
      number: String(h['number']),
      issuedAt: iso(h['at']),
      date: day,
      currency: String(h['currency']),
      seller: biz,
      branch: { code: String(h['branchCode']), name: String(h['branchName']) },
      till: text(h['till']),
      cashier: String(h['cashier']),
      customer: h['customerId'] === null ? null : { code: String(h['customerCode']), name: String(h['customerName']) },
      lines: of(lines.rows, h['id']).map((l) => ({
        lineNo: n(l['lineNo']),
        sku: String(l['sku']),
        description: String(l['name']),
        unit: String(l['unit']),
        quantity: n(l['quantity']),
        unitPrice: n(l['unitPrice']),
        discount: n(l['discount']),
        total: n(l['total']),
      })),
      gross: n(h['gross']),
      discount: n(h['discount']),
      total: n(h['net']),
      payments: paid.map((p) => ({ method: String(p['method']), name: String(p['name']), amount: n(p['amount']), reference: text(p['reference']) })),
      creditNotes: of(credits.rows, h['id']).map((c) => ({ number: String(c['number']), total: n(c['total']) })),
      ...(invoice
        ? {
            chargedToAccount: charged,
            dueDate: new Date(Date.parse(`${day}T00:00:00Z`) + n(h['creditDays']) * 86_400_000).toISOString().slice(0, 10),
          }
        : {}),
    };
  });
}

export async function listSales(db: Db, kind: 'receipt' | 'invoice', q: DocumentQuery) {
  const tz = await businessTimezone(db);
  const r = await sql<Row>`
    ${saleHead}
    WHERE ${kind === 'invoice' ? onAccount : sql`NOT ${onAccount}`} ${settled} ${filters(q, tz)}
    ORDER BY ${US}, d.id LIMIT ${q.limit + 1}`.execute(db);
  return page(r.rows, q.limit, await saleDocuments(db, r.rows.slice(0, q.limit), tz), q.cursor);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One sale by its number or id, at the branches the key may read. The caller checks which kind it is. */
export async function getSale(db: Db, ref: string, branchId: string | null) {
  const tz = await businessTimezone(db);
  const r = await sql<Row>`
    ${saleHead}
    WHERE ${UUID.test(ref) ? sql`d.id = ${ref}::uuid` : sql`d.receipt_no = upper(${ref})`}
      ${branchId === null ? sql`` : sql`AND d.branch_id = ${branchId}::uuid`}`.execute(db);
  const head = r.rows[0];
  if (head === undefined) return null;
  const doc = (await saleDocuments(db, [head], tz))[0]!;
  if (doc.type === 'receipt') return doc;
  // What is still owed on it, on the same basis as the customer's statement:
  // payments settle the oldest invoice first, a credit note settles its own.
  const account = await customerAccount(db, String(head['customerId']));
  return { ...doc, outstanding: account.ageing.items.find((i) => i.saleId === doc.id)?.outstanding ?? 0 };
}

// -- credit notes -------------------------------------------------------------------------------------

const noteHead = sql`
  SELECT d.id, ${US} AS us, d.credit_note_no AS number, d.occurred_at AS at, d.currency, d.total, d.kind, d.reason,
         b.code AS "branchCode", b.name AS "branchName", cp.name AS till, pe.full_name AS "issuedBy",
         c.id AS "customerId", c.code AS "customerCode", c.name AS "customerName",
         s.id AS "saleId", s.receipt_no AS "saleNo", s.occurred_at AS "saleAt",
         EXISTS (SELECT 1 FROM sale_payment ap WHERE ap.sale_id = s.id AND ap.payment_type_id = 'account') AS "isInvoice"
  FROM sale_return d JOIN sale s ON s.id = d.sale_id JOIN branch b ON b.id = d.branch_id JOIN person pe ON pe.id = d.returned_by
  LEFT JOIN cash_point cp ON cp.id = d.cash_point_id LEFT JOIN customer c ON c.id = d.customer_id`;

async function noteDocuments(db: Db, heads: Row[], tz: string) {
  if (heads.length === 0) return [];
  const ids = sql.join(heads.map((h) => sql`${String(h['id'])}::uuid`));
  const [biz, lines, refunds] = await Promise.all([
    seller(db),
    sql<Row>`
      SELECT l.return_id AS doc, l.line_no AS "lineNo", p.sku, p.name, p.base_uom AS unit, l.qty_base AS quantity, l.refund_total AS total, l.condition, sl.line_no AS "saleLineNo"
      FROM sale_return_line l JOIN product p ON p.id = l.product_id JOIN sale_line sl ON sl.id = l.sale_line_id
      WHERE l.return_id IN (${ids}) ORDER BY l.return_id, l.line_no`.execute(db),
    sql<Row>`
      SELECT rp.return_id AS doc, t.id AS method, t.name, rp.amount, rp.reference
      FROM sale_return_payment rp JOIN payment_type t ON t.id = rp.payment_type_id WHERE rp.return_id IN (${ids}) ORDER BY rp.return_id, t.sort_order`.execute(db),
  ]);
  return heads.map((h) => ({
    type: 'credit_note' as const,
    id: String(h['id']),
    number: String(h['number']),
    issuedAt: iso(h['at']),
    date: dayIn(tz, new Date(h['at'] as Date)),
    currency: String(h['currency']),
    seller: biz,
    branch: { code: String(h['branchCode']), name: String(h['branchName']) },
    till: text(h['till']),
    issuedBy: String(h['issuedBy']),
    customer: h['customerId'] === null ? null : { code: String(h['customerCode']), name: String(h['customerName']) },
    corrects: { type: h['isInvoice'] === true ? ('invoice' as const) : ('receipt' as const), id: String(h['saleId']), number: String(h['saleNo']), issuedAt: iso(h['saleAt']) },
    kind: String(h['kind']),
    reason: String(h['reason']),
    lines: lines.rows
      .filter((l) => l['doc'] === h['id'])
      .map((l) => ({
        lineNo: n(l['lineNo']),
        correctsLineNo: n(l['saleLineNo']),
        sku: String(l['sku']),
        description: String(l['name']),
        unit: String(l['unit']),
        quantity: n(l['quantity']),
        total: n(l['total']),
        condition: String(l['condition']),
      })),
    total: n(h['total']),
    refunds: refunds.rows
      .filter((r) => r['doc'] === h['id'])
      .map((r) => ({ method: String(r['method']), name: String(r['name']), amount: n(r['amount']), reference: text(r['reference']) })),
  }));
}

export async function listNotes(db: Db, q: DocumentQuery) {
  const tz = await businessTimezone(db);
  const r = await sql<Row>`${noteHead} WHERE true ${settled} ${filters(q, tz)} ORDER BY ${US}, d.id LIMIT ${q.limit + 1}`.execute(db);
  return page(r.rows, q.limit, await noteDocuments(db, r.rows.slice(0, q.limit), tz), q.cursor);
}

export async function getNote(db: Db, ref: string, branchId: string | null) {
  const tz = await businessTimezone(db);
  const r = await sql<Row>`
    ${noteHead}
    WHERE ${UUID.test(ref) ? sql`d.id = ${ref}::uuid` : sql`d.credit_note_no = upper(${ref})`}
      ${branchId === null ? sql`` : sql`AND d.branch_id = ${branchId}::uuid`}`.execute(db);
  return r.rows[0] === undefined ? null : (await noteDocuments(db, [r.rows[0]], tz))[0]!;
}
