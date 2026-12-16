/**
 * Keys for the open API (/api/v1).
 *
 * A key is opaque and random; the database holds only its SHA-256 digest. The
 * key is returned once, by createApiKey, and can never be read again.
 */

import type { Database } from '@retail-ops/db';
import { DomainError } from '@retail-ops/domain';
import { createHash, randomBytes } from 'node:crypto';
import { sql, type Kysely } from 'kysely';

type Db = Kysely<Database>;

export const API_SCOPES = ['receipts', 'invoices', 'credit_notes'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Per key. Enough to page through a year of receipts quickly; not enough to swamp the tills. */
export const REQUESTS_PER_MINUTE = 120;

const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');

export interface ApiCaller {
  keyId: string;
  scopes: Set<string>;
  /** The one branch the key may read, or null for all. */
  branchId: string | null;
}

export class RateLimited extends DomainError {
  constructor(readonly retryAfterSeconds: number) {
    super('RATE_LIMITED', `Too many requests: at most ${REQUESTS_PER_MINUTE} a minute. Try again in ${retryAfterSeconds} seconds.`, { retryAfterSeconds });
  }
}

export async function createApiKey(
  db: Db,
  input: { id: string; name: string; scopes: ApiScope[]; branchId: string | null; expiresAt: Date | null; createdBy: string },
): Promise<{ key: string }> {
  const key = `retail_${randomBytes(32).toString('base64url')}`;
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto('api_key')
      .values({
        id: input.id,
        name: input.name,
        hint: key.slice(0, 11),
        key_hash: hashKey(key),
        scopes: input.scopes,
        branch_id: input.branchId,
        created_by: input.createdBy,
        expires_at: input.expiresAt,
      })
      .execute();
    await audit(tx, 'API_KEY_CREATED', input.createdBy, input.branchId, input.id, { name: input.name, documents: input.scopes.join(', '), expires: input.expiresAt?.toISOString() ?? 'never' });
  });
  return { key };
}

/** Revoking twice is the same as revoking once. */
export async function revokeApiKey(db: Db, id: string, actorId: string): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const row = await tx
      .updateTable('api_key')
      .set({ revoked_at: new Date(), revoked_by: actorId })
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .returning(['name', 'branch_id'])
      .executeTakeFirst();
    if (row !== undefined) await audit(tx, 'API_KEY_REVOKED', actorId, row.branch_id, id, { name: row.name });
  });
}

async function audit(tx: Db, action: string, actorId: string, branchId: string | null, entityId: string, after: Record<string, unknown>): Promise<void> {
  await tx
    .insertInto('audit_log')
    .values({
      event_id: crypto.randomUUID(),
      action_code: action,
      actor_id: actorId,
      terminal_id: null,
      branch_id: branchId,
      entity_type: 'api_key',
      entity_id: entityId,
      state_before: null,
      state_after: JSON.stringify(after),
      occurred_at: new Date(),
    })
    .execute();
}

export async function listApiKeys(db: Db, branchIds: string[] | null) {
  const r = await sql<Record<string, unknown>>`
    SELECT k.id, k.name, k.hint, k.scopes, k.branch_id AS "branchId", b.name AS "branchName", pe.full_name AS "createdBy", k.created_at AS "createdAt",
           k.expires_at AS "expiresAt", k.revoked_at AS "revokedAt", rb.full_name AS "revokedBy", k.last_used_at AS "lastUsedAt", k.request_count AS "requestCount",
           CASE WHEN k.revoked_at IS NOT NULL THEN 'revoked' WHEN k.expires_at <= now() THEN 'expired' ELSE 'active' END AS status
    FROM api_key k JOIN person pe ON pe.id = k.created_by LEFT JOIN person rb ON rb.id = k.revoked_by LEFT JOIN branch b ON b.id = k.branch_id
    ${branchIds === null ? sql`` : sql`WHERE k.branch_id IN (${sql.join(branchIds)})`}
    ORDER BY (k.revoked_at IS NULL) DESC, k.created_at DESC`.execute(db);
  return r.rows.map((x) => ({ ...x, requestCount: Number(x['requestCount']) }));
}

/** Who is calling, or null. Counts the request; over the limit it throws RateLimited. */
export async function resolveApiKey(db: Db, key: string): Promise<ApiCaller | null> {
  const r = await sql<{ id: string; scopes: string[]; branch_id: string | null; window_count: number; retry: number }>`
    UPDATE api_key SET
      last_used_at = now(),
      request_count = request_count + 1,
      window_count = CASE WHEN window_start > now() - interval '1 minute' THEN window_count + 1 ELSE 1 END,
      window_start = CASE WHEN window_start > now() - interval '1 minute' THEN window_start ELSE now() END
    WHERE key_hash = ${hashKey(key)} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
    RETURNING id, scopes, branch_id, window_count,
      greatest(1, ceil(extract(epoch FROM window_start + interval '1 minute' - now())))::int AS retry`.execute(db);
  const k = r.rows[0];
  if (k === undefined) return null;
  if (k.window_count > REQUESTS_PER_MINUTE) throw new RateLimited(k.retry);
  return { keyId: k.id, scopes: new Set(k.scopes), branchId: k.branch_id };
}
