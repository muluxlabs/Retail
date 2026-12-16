/**
 * Returns from customers and wrong billing, starting from a receipt number.
 *
 * Giving money back needs sale.return; reading credit notes needs that or
 * sale.read. Everyone is held to the branches they may act at.
 */

import { isMoney } from '@retail-ops/domain';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { assertInScope, scopedBranchIds } from '../scope.js';
import { findReceipts, getCreditNote, listCreditNotes, returnable, returnSale } from '../services/saleReturns.js';
import { parseBody, parseParams, parseQuery } from '../validation.js';

const idParams = z.object({ id: z.uuid() });
const findQuery = z.object({ receiptNo: z.string().trim().min(1).max(40) });
const listQuery = z.object({
  branchId: z.uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  q: z.string().trim().min(1).max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const returnBody = z.object({
  /** Made by the screen before it sends, so a retry is the same return. */
  id: z.uuid(),
  saleId: z.uuid(),
  kind: z.enum(['customer_return', 'billing_error']),
  reason: z.string().trim().min(3, 'Say why the goods are coming back.').max(500),
  lines: z
    .array(
      z.object({
        saleLineId: z.uuid(),
        qtyBase: z.number().positive().max(10_000_000),
        condition: z.enum(['resaleable', 'damaged']).default('resaleable'),
      }),
    )
    .min(1, 'Choose at least one item to return.')
    .max(200),
  refundMethodId: z.string().trim().min(1).max(32).nullable().default(null),
  refundReference: z.string().trim().max(100).nullable().default(null),
  cashPointId: z.uuid().nullable().default(null),
  expectedTotal: z.number().nonnegative().refine(isMoney, 'An amount of money has at most two decimal places.'),
});

const notFound = (what: string) => ({ error: { code: 'NOT_FOUND', message: `No such ${what}.` } });

export async function registerSaleReturnRoutes(app: FastifyInstance): Promise<void> {
  const mayReturn = { onRequest: [app.requirePermission('sale.return')] };

  async function mayRead(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await app.requireAuth(request, reply);
    if (reply.sent) return;
    const p = request.user?.permissions;
    if (p === undefined || (!p.has('sale.return') && !p.has('sale.read'))) {
      await reply.status(403).send({
        error: { code: 'NOT_PERMITTED', message: 'Your role does not allow that action.', detail: { permission: 'sale.read' } },
      });
    }
  }

  async function branchOfSale(id: string): Promise<string | undefined> {
    return (await app.db.selectFrom('sale').select('branch_id').where('id', '=', id).executeTakeFirst())?.branch_id;
  }

  /** "KANA-000123", or just "123": the receipts it could be, at the caller's branches. */
  app.get('/sale-returns/find', mayReturn, async (request) => {
    const q = parseQuery(findQuery, request.query);
    return { items: await findReceipts(app.db, q.receiptNo, scopedBranchIds(request)) };
  });

  /** A receipt with everything on it, and how much of each item can still come back. */
  app.get('/sale-returns/receipt/:id', mayReturn, async (request, reply) => {
    const { id } = parseParams(idParams, request.params);
    const branchId = await branchOfSale(id);
    if (branchId === undefined) return reply.status(404).send(notFound('receipt'));
    assertInScope(request, branchId);
    return returnable(app.db, id);
  });

  app.post('/sale-returns', mayReturn, async (request, reply) => {
    const body = parseBody(returnBody, request.body);
    const branchId = await branchOfSale(body.saleId);
    if (branchId === undefined) return reply.status(404).send(notFound('receipt'));
    assertInScope(request, branchId);
    const r = await returnSale(app.db, { ...body, actorId: request.user!.personId });
    return reply.status(r.replayed ? 200 : 201).send({ creditNote: await getCreditNote(app.db, r.id), replayed: r.replayed });
  });

  app.get('/sale-returns', { onRequest: [mayRead] }, async (request) => {
    const q = parseQuery(listQuery, request.query);
    if (q.branchId !== undefined) assertInScope(request, q.branchId);
    const items = await listCreditNotes(app.db, {
      branchIds: scopedBranchIds(request),
      branchId: q.branchId,
      from: q.from,
      toExclusive: q.to === undefined ? undefined : new Date(q.to.getTime() + 86_400_000),
      q: q.q,
      limit: q.limit,
      offset: q.offset,
    });
    return { items, limit: q.limit, offset: q.offset };
  });

  app.get('/sale-returns/:id', { onRequest: [mayRead] }, async (request, reply) => {
    const { id } = parseParams(idParams, request.params);
    const note = await getCreditNote(app.db, id);
    if (note === undefined) return reply.status(404).send(notFound('credit note'));
    assertInScope(request, note.branch.id);
    return note;
  });
}
