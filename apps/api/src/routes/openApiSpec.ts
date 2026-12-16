/**
 * The machine-readable description of /api/v1 (OpenAPI 3.1), served without a
 * key at /api/v1/openapi.json so a partner can load it into Postman, Swagger or
 * a code generator. It describes shapes only, never anyone's data.
 */

import { REQUESTS_PER_MINUTE } from '../services/apiKeys.js';
import { SETTLE_SECONDS } from '../services/openDocuments.js';

type Schema = Record<string, unknown>;

const str = (description?: string): Schema => ({ type: 'string', ...(description === undefined ? {} : { description }) });
const money = (description?: string): Schema => ({ type: 'number', ...(description === undefined ? {} : { description }) });
const num = (description?: string): Schema => ({ type: 'number', ...(description === undefined ? {} : { description }) });
const orNull = (s: Schema): Schema => ({ anyOf: [s, { type: 'null' }] });
const list = (items: Schema): Schema => ({ type: 'array', items });
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
/** Every property is always present unless named in `optional`. */
const obj = (properties: Record<string, Schema>, optional: string[] = []): Schema => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
});

const common = {
  id: { type: 'string', format: 'uuid' },
  number: str('The number printed on the document. Gapless per branch, never reused.'),
  issuedAt: { type: 'string', format: 'date-time' },
  date: { type: 'string', format: 'date', description: 'The calendar day in the business’s own time zone.' },
  currency: str('ISO 4217, e.g. USD'),
  seller: ref('Seller'),
  branch: obj({ code: str(), name: str() }),
  till: orNull(str()),
  customer: orNull(obj({ code: str(), name: str() })),
};

const sale = {
  ...common,
  cashier: str(),
  lines: list(
    obj({
      lineNo: { type: 'integer' }, sku: str(), description: str(), unit: str('The pack sold, e.g. "case of 24"'), quantity: num('In that pack'),
      unitPrice: money('Per pack, as charged'), discount: money('Off the whole line'), total: money('quantity × unitPrice − discount, rounded to the cent'),
    }),
  ),
  gross: money('Before discounts'),
  discount: money(),
  total: money('What the customer was charged. Prices include any tax; tax is not recorded separately.'),
  payments: list(ref('Payment')),
  creditNotes: list(obj({ number: str(), total: money() })),
};

const documents: { path: string; schema: string; summary: string; one: string; example: string }[] = [
  { path: 'receipts', schema: 'Receipt', summary: 'Sales paid in full at the till', one: 'receipt', example: 'SHOP-000123' },
  { path: 'invoices', schema: 'Invoice', summary: 'Sales charged, in whole or part, to a customer’s account', one: 'invoice', example: 'SHOP-000124' },
  { path: 'credit-notes', schema: 'CreditNote', summary: 'Goods returned by customers, and wrong billing put right', one: 'credit note', example: 'SHOP-CN-000007' },
];

const error = (description: string) => ({ description, content: { 'application/json': { schema: ref('Error') } } });
const refusals = {
  '401': error('No key, or the key is wrong, expired or revoked'),
  '403': error('The key may not read this kind of document'),
  '429': error(`More than ${REQUESTS_PER_MINUTE} requests in a minute. Wait for the number of seconds in Retry-After.`),
};

export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Receipts, invoices and credit notes',
    version: '1.0.0',
    description:
      'Read-only. Send your key as `Authorization: Bearer YOUR_API_KEY`. Every sale is exactly one document: an invoice when any of it was charged to a customer’s account, otherwise a receipt, so importing both lists counts each sale once. Documents are never changed after they are issued; a correction is a credit note.',
  },
  servers: [{ url: '/api/v1' }],
  security: [{ key: [] }],
  paths: Object.fromEntries(
    documents.flatMap((d) => [
      [
        `/${d.path}`,
        {
          get: {
            operationId: `list${d.schema}s`,
            summary: d.summary,
            description: `Oldest first. To keep another system up to date, store \`nextCursor\` and send it as \`cursor\` next time: you get only what is new. A document appears in this list about ${SETTLE_SECONDS} seconds after it is issued.`,
            parameters: [
              { name: 'from', in: 'query', schema: { type: 'string', format: 'date' }, description: 'First day, in the business’s time zone' },
              { name: 'to', in: 'query', schema: { type: 'string', format: 'date' }, description: 'Last day, inclusive' },
              { name: 'branch', in: 'query', schema: { type: 'string' }, description: 'A branch code' },
              { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
              { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'nextCursor from the previous page' },
            ],
            responses: {
              '200': {
                description: 'A page of documents',
                content: {
                  'application/json': {
                    schema: obj({ items: list(ref(d.schema)), nextCursor: orNull(str('Null only when nothing has been found yet')), hasMore: { type: 'boolean' } }),
                  },
                },
              },
              ...refusals,
              '422': error('A date, limit or cursor is not valid'),
            },
          },
        },
      ],
      [
        `/${d.path}/{number}`,
        {
          get: {
            operationId: `get${d.schema}`,
            summary: `One ${d.one}, by its number or id`,
            parameters: [{ name: 'number', in: 'path', required: true, schema: { type: 'string' }, example: d.example }],
            responses: {
              '200': { description: `The ${d.one}`, content: { 'application/json': { schema: ref(d.schema) } } },
              ...refusals,
              '404': error(`No such ${d.one} at the branches this key may read`),
            },
          },
        },
      ],
    ]),
  ) as Record<string, unknown>,
  components: {
    securitySchemes: { key: { type: 'http', scheme: 'bearer' } },
    schemas: {
      Seller: obj({ name: str(), address: orNull(str()), phone: orNull(str()), taxNumber: orNull(str()) }),
      Payment: obj({ method: str('cash, mobile_money, card, account, loyalty…'), name: str(), amount: money(), reference: orNull(str()) }),
      Receipt: obj({ type: { const: 'receipt' }, ...sale }),
      Invoice: obj(
        {
          type: { const: 'invoice' },
          ...sale,
          chargedToAccount: money('The part put on the customer’s account; the rest was paid at the till'),
          dueDate: { type: 'string', format: 'date' },
          outstanding: money('Still owed on it now. Only when one invoice is asked for, not in the list.'),
        },
        ['outstanding'],
      ),
      CreditNote: obj({
        type: { const: 'credit_note' },
        ...common,
        issuedBy: str(),
        corrects: obj({ type: { enum: ['receipt', 'invoice'] }, id: { type: 'string', format: 'uuid' }, number: str(), issuedAt: { type: 'string', format: 'date-time' } }),
        kind: { enum: ['customer_return', 'billing_error'] },
        reason: str(),
        lines: list(
          obj({
            lineNo: { type: 'integer' }, correctsLineNo: { type: 'integer', description: 'The line on the document it corrects' }, sku: str(), description: str(),
            unit: str('Single units, not packs'), quantity: num(), total: money('Given back'), condition: { enum: ['resaleable', 'damaged'] },
          }),
        ),
        total: money('A positive amount, given back to the customer'),
        refunds: list(ref('Payment')),
      }),
      Error: obj({ error: obj({ code: str(), message: str(), detail: { type: 'object' } }, ['detail']) }),
    },
  },
};
