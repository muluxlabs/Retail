/**
 * Domain errors to HTTP, in one place only.
 *
 * HANDOFF section 8 is explicit that this mapping lives at the edge and
 * nowhere else. Route handlers throw domain errors and never think about
 * status codes; this plugin turns them into responses.
 *
 * The status codes are chosen so a client can act on them without parsing
 * prose, and the machine-readable `code` is always the domain's own, so the
 * offline POS and the web app branch on the same identifier.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@retail-ops/domain';
import { ZodError } from 'zod';

const STATUS_BY_CODE: Record<string, number> = {
  // We do not know who you are.
  NOT_AUTHENTICATED: 401,
  // We know who you are, and your role does not allow this.
  NOT_PERMITTED: 403,
  // A seeded or reset password must be replaced before the system is usable.
  PASSWORD_CHANGE_REQUIRED: 403,
  // The stock guard fired. Not the caller's fault, not a validation error:
  // it is a conflict with the current state of the ledger.
  NEGATIVE_STOCK_BLOCKED: 409,
  // The cash equivalent - moving more out of a custody point than it holds.
  INSUFFICIENT_CASH: 409,
  // Scanned something not in the master. Genuinely absent.
  UNLISTED_BARCODE: 404,
  // Archived from the item master: kept for history, not sold.
  ITEM_ARCHIVED: 409,
  // Someone tried to mutate history. The method is not allowed, ever.
  LEDGER_IMMUTABLE: 405,
  // Master data that would reintroduce a known defect.
  INVALID_MASTER_DATA: 422,
  // Merged during cleanse; it keeps its history but accepts no movements.
  PRODUCT_MERGED: 409,
  INVALID_MOVEMENT: 422,
  UNKNOWN_MOVEMENT: 404,
  // A transfer id that does not exist.
  TRANSFER_NOT_FOUND: 404,
  // The transfer exists, but is not in the state the request needs it to be
  // in - already received, already cancelled. A conflict, not a 404.
  TRANSFER_NOT_OPEN: 409,
  // A reset was reviewed against stock that has since moved.
  STOCK_RESET_STALE: 409,
  // The typed confirmation did not match the branch.
  CONFIRMATION_MISMATCH: 422,
  // Scoped to one branch, reaching for another.
  OUTSIDE_BRANCH_SCOPE: 403,
  // The basket or the payments are not a valid sale.
  INVALID_BASKET: 422,
  PAYMENT_MISMATCH: 422,
  // Nothing to charge: the product has no selling price.
  PRICE_MISSING: 422,
  // A price or discount away from the list, without the authority to give one.
  PRICE_OVERRIDE_REQUIRED: 403,
  // A branch with tills must say which one took the cash.
  TILL_REQUIRED: 422,
  // Buying: an order, delivery or payment that is not valid as asked.
  INVALID_PURCHASE: 422,
  PURCHASE_ORDER_NOT_OPEN: 409,
  // The same supplier invoice, entered a second time.
  INVOICE_ALREADY_RECEIVED: 409,
  PAYMENT_ALREADY_VOIDED: 409,
  PURCHASING_DOCUMENT_NOT_FOUND: 404,
  PROOF_REJECTED: 422,
  // Opening stock: not a valid document, or items that already have stock.
  INVALID_OPENING_STOCK: 422,
  OPENING_STOCK_NOT_EMPTY: 409,
  // End of day: a till not counted, or a count that is not a till here.
  INVALID_DAY_CLOSE: 422,
  // Customers on credit.
  INVALID_CUSTOMER: 422,
  CREDIT_LIMIT_EXCEEDED: 409,
  // Shifts: not valid as asked; the till needs an open shift; one is already open.
  INVALID_SHIFT: 422,
  SHIFT_REQUIRED: 409,
  SHIFT_ALREADY_OPEN: 409,
  SHIFTS_STILL_OPEN: 409,
  // Loyalty: not valid as asked (switched off, not whole points); not enough points.
  INVALID_LOYALTY: 422,
  NOT_ENOUGH_POINTS: 409,
  // A return that does not fit its receipt: more than was sold, or already returned.
  INVALID_RETURN: 422,
  // The open API: no key or a bad one; too many requests; a cursor we never gave.
  INVALID_API_KEY: 401,
  RATE_LIMITED: 429,
  INVALID_CURSOR: 422,
  // Supplier price lists: nothing usable to read; a price would be below its cost.
  INVALID_PRICE_LIST: 422,
  PRICE_BELOW_COST: 422,
  // Item import: e.g. stock in the file but no branch chosen.
  INVALID_ITEM_IMPORT: 422,
};

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    detail?: Record<string, unknown>;
  };
}

export function statusForDomainError(error: DomainError): number {
  return STATUS_BY_CODE[error.code] ?? 400;
}

/**
 * Postgres error codes we can explain better than "internal error".
 * Chiefly the append-only trigger, which raises when anything tries to
 * UPDATE or DELETE the ledger.
 */
function translatePostgres(error: { code?: string; message?: string }): {
  status: number;
  body: ErrorBody;
} | null {
  const message = error.message ?? '';
  if (message.includes('append-only')) {
    return {
      status: 405,
      body: {
        error: {
          code: 'LEDGER_IMMUTABLE',
          message:
            'The stock ledger is append-only. Post a reversing movement instead.',
        },
      },
    };
  }
  const detail = `${message} ${(error as { constraint?: string }).constraint ?? ''}`;
  if (error.code === '23505' && detail.includes('barcode_pkey')) {
    return { status: 409, body: { error: { code: 'DUPLICATE_BARCODE', message: 'That barcode is already on another item or pack.' } } };
  }
  if (error.code === '23514' && detail.includes('barcode_shape')) {
    return { status: 422, body: { error: { code: 'INVALID_BARCODE', message: 'An EAN-13 barcode has exactly 13 digits.' } } };
  }
  if (error.code === '23514' && detail.includes('barcode_no_negatives')) {
    return { status: 422, body: { error: { code: 'INVALID_BARCODE', message: 'A barcode cannot start with a minus sign.' } } };
  }
  switch (error.code) {
    case '23505': // unique_violation
      return {
        status: 409,
        body: { error: { code: 'DUPLICATE', message: 'That record already exists.' } },
      };
    case '22003': // numeric_value_out_of_range
      return {
        status: 422,
        body: { error: { code: 'NUMBER_TOO_LARGE', message: 'A number is too large to store. Check for a value in the wrong column.' } },
      };
    case '23503': // foreign_key_violation
      return {
        status: 422,
        body: {
          error: { code: 'UNKNOWN_REFERENCE', message: 'A referenced record does not exist.' },
        },
      };
    case '23514': // check_violation
      return {
        status: 422,
        body: {
          error: {
            code: 'CONSTRAINT_VIOLATION',
            message: `A database constraint rejected this write: ${message}`,
          },
        },
      };
    case '42P01': // undefined_table
    case '42703': // undefined_column
      // The single most common way to reach this in a fresh deployment: the
      // database is real and reachable, but `npm run db:migrate` was never
      // run against it. Migrations do not run automatically on Vercel - see
      // docs/01-deployment.md section 3. Surfaced as 503, not 500: the
      // service is not broken, it is not yet provisioned.
      return {
        status: 503,
        body: {
          error: {
            code: 'SCHEMA_NOT_MIGRATED',
            message:
              'The database is reachable but its schema is missing or out of date. ' +
              'Run `npm run db:migrate` against it, then `npm run db:seed`.',
          },
        },
      };
    default:
      return null;
  }
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof DomainError) {
      const status = statusForDomainError(error);
      // A blocked sale is normal operation, not a server fault. Log at info so
      // the error log stays a place where real faults are visible.
      request.log.info({ code: error.code, detail: error.detail }, 'domain rule refused');
      return reply.status(status).send({
        error: { code: error.code, message: error.message, detail: error.detail },
      } satisfies ErrorBody);
    }

    if (error instanceof ZodError) {
      return reply.status(422).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Request did not match the expected shape.',
          detail: { issues: error.issues },
        },
      } satisfies ErrorBody);
    }

    if (typeof error === 'object' && error !== null) {
      const translated = translatePostgres(error as { code?: string; message?: string });
      if (translated !== null) {
        request.log.warn({ err: error }, 'database constraint rejected a write');
        return reply.status(translated.status).send(translated.body);
      }
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (typeof statusCode === 'number' && statusCode < 500) {
        return reply.status(statusCode).send({
          error: {
            code: (error as { code?: string }).code ?? 'BAD_REQUEST',
            message: (error as { message?: string }).message ?? 'Bad request',
          },
        } satisfies ErrorBody);
      }
    }

    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({
      error: { code: 'INTERNAL', message: 'Something went wrong on our side.' },
    } satisfies ErrorBody);
  });

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `No route for ${request.method} ${request.url}` },
    } satisfies ErrorBody),
  );
}
