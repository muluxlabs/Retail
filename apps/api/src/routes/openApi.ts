/**
 * The open API: receipts, invoices and credit notes for other systems.
 *
 * Two halves that never mix. /api/api-keys is for a signed-in administrator
 * making and revoking keys. /api/v1 accepts ONLY a key - a signed-in session
 * does not open it, and a key opens nothing else in the system.
 */

import { DomainError } from '@retail-ops/domain';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { NotPermitted } from '../plugins/auth.js';
import { assertInScope, scopedBranchIds } from '../scope.js';
import { API_SCOPES, createApiKey, listApiKeys, RateLimited, resolveApiKey, revokeApiKey, type ApiCaller, type ApiScope } from '../services/apiKeys.js';
import { getNote, getSale, listNotes, listSales } from '../services/openDocuments.js';
import { parseBody, parseParams, parseQuery } from '../validation.js';
import { openApiSpec } from './openApiSpec.js';

declare module 'fastify' {
  interface FastifyRequest {
    apiCaller: ApiCaller | null;
  }
}

const createBody = z.object({
  id: z.uuid(),
  name: z.string().trim().min(2, 'Name the system that will use this key.').max(80),
  scopes: z.array(z.enum(API_SCOPES)).min(1, 'Choose at least one kind of document.').transform((s) => [...new Set(s)]),
  branchId: z.uuid().nullable().default(null),
  /** Null never expires. */
  expiresInDays: z.number().int().min(1).max(3650).nullable().default(null),
});
const idParams = z.object({ id: z.uuid() });

const day = z.string().refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'A day, as YYYY-MM-DD.');
const listQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  branch: z.string().trim().min(1).max(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(200).optional(),
});
const refParams = z.object({ ref: z.string().trim().min(1).max(64) });

export async function registerApiKeyRoutes(app: FastifyInstance): Promise<void> {
  const manage = { onRequest: [app.requirePermission('api.manage')] };

  app.get('/api-keys', manage, async (request) => ({ items: await listApiKeys(app.db, scopedBranchIds(request)) }));

  app.post('/api-keys', manage, async (request, reply) => {
    const b = parseBody(createBody, request.body);
    // Nobody can give away what they may not see themselves.
    if (!request.user!.permissions.has('sale.read')) throw new NotPermitted('sale.read');
    const scoped = scopedBranchIds(request);
    if (b.branchId !== null) assertInScope(request, b.branchId);
    else if (scoped !== null) throw new DomainError('OUTSIDE_BRANCH_SCOPE', 'Choose your branch: you cannot make a key for every branch.');
    const { key } = await createApiKey(app.db, {
      id: b.id,
      name: b.name,
      scopes: b.scopes,
      branchId: b.branchId,
      expiresAt: b.expiresInDays === null ? null : new Date(Date.now() + b.expiresInDays * 86_400_000),
      createdBy: request.user!.personId,
    });
    // The only time the key itself is ever sent.
    return reply.status(201).send({ id: b.id, key });
  });

  app.post('/api-keys/:id/revoke', manage, async (request, reply) => {
    const { id } = parseParams(idParams, request.params);
    const mine = (await listApiKeys(app.db, scopedBranchIds(request))) as { id?: unknown }[];
    if (!mine.some((k) => k.id === id)) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'No such key.' } });
    await revokeApiKey(app.db, id, request.user!.personId);
    return { ok: true };
  });
}

class InvalidApiKey extends DomainError {
  constructor(message: string) {
    super('INVALID_API_KEY', message);
  }
}

export async function registerOpenApiRoutes(app: FastifyInstance): Promise<void> {
  app.decorateRequest('apiCaller', null);

  app.get('/openapi.json', async () => openApiSpec);

  const allow = (scope: ApiScope) => ({
    onRequest: [
      async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
        const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.authorization ?? '');
        if (m === null) {
          reply.header('WWW-Authenticate', 'Bearer');
          throw new InvalidApiKey('Send your API key in the header “Authorization: Bearer YOUR_API_KEY”.');
        }
        try {
          request.apiCaller = await resolveApiKey(app.db, m[1]!);
        } catch (e) {
          if (e instanceof RateLimited) reply.header('Retry-After', String(e.retryAfterSeconds));
          throw e;
        }
        if (request.apiCaller === null) {
          reply.header('WWW-Authenticate', 'Bearer error="invalid_token"');
          throw new InvalidApiKey('That API key is not valid. It may have expired or been revoked.');
        }
        if (!request.apiCaller.scopes.has(scope)) throw new DomainError('NOT_PERMITTED', `This API key may not read ${scope.replace('_', ' ')}.`);
      },
    ],
  });
  const query = (request: FastifyRequest) => {
    const { branch, ...q } = parseQuery(listQuery, request.query);
    return { ...q, branchCode: branch, branchId: request.apiCaller!.branchId };
  };
  const missing = (what: string, refNo: string) => ({ error: { code: 'NOT_FOUND', message: `No ${what} ${refNo}.` } });

  for (const kind of ['receipt', 'invoice'] as const) {
    const scope = `${kind}s` as const;
    app.get(`/${scope}`, allow(scope), async (request) => listSales(app.db, kind, query(request)));
    app.get(`/${scope}/:ref`, allow(scope), async (request, reply) => {
      const { ref } = parseParams(refParams, request.params);
      const doc = await getSale(app.db, ref, request.apiCaller!.branchId);
      if (doc === null) return reply.status(404).send(missing(kind, ref));
      if (doc.type !== kind) {
        const hint = doc.type === 'invoice' ? `${doc.number} was sold on account, so it is an invoice: ask /invoices.` : `${doc.number} was paid in full, so it is a receipt: ask /receipts.`;
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: hint } });
      }
      return doc;
    });
  }

  app.get('/credit-notes', allow('credit_notes'), async (request) => listNotes(app.db, query(request)));
  app.get('/credit-notes/:ref', allow('credit_notes'), async (request, reply) => {
    const { ref } = parseParams(refParams, request.params);
    return (await getNote(app.db, ref, request.apiCaller!.branchId)) ?? reply.status(404).send(missing('credit note', ref));
  });
}
