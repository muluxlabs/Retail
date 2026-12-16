/**
 * Returns from customers, and wrong billing.
 *
 * Enter a receipt number and the whole receipt opens: every item on it, what
 * has already come back, and a box to say how many are coming back now. The
 * refund is worked out as it is typed; posting it puts the stock back, gives
 * the money back the way it was paid, and issues a numbered credit note.
 */

import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { CreditNoteDialog } from '../components/CreditNote.js';
import { ReportTabs } from '../components/ReportTabs.js';
import { api, ApiError, type CreditNote, type ReturnableReceipt } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { fromCents } from '../lib/basketMath.js';
import { shortDateTime } from '../lib/buying.js';
import { refundCents, splitRefund } from '../lib/returnMath.js';
import { Badge, Button, Card, Empty, ErrorNote, money, qty, Spinner, useAsync } from '../lib/ui.js';

const field = 'border-ink-200 focus:border-accent-500 rounded-lg border bg-white px-2.5 py-1.5 text-[12.5px] outline-none';
const label = 'text-ink-600 mb-1 block text-[11px] font-medium uppercase tracking-wider';
const message = (e: unknown): string => (e instanceof ApiError ? e.message : String(e));

export function CustomerReturns() {
  const { can } = useAuth();
  const mayGive = can('sale.return');
  const [params, setParams] = useSearchParams();
  const saleId = params.get('sale');
  const [typed, setTyped] = useState('');
  const [matches, setMatches] = useState<{ id: string; receiptNo: string; occurredAt: string; branchName: string; net: number }[] | null>(null);
  const [finding, setFinding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<CreditNote | null>(null);
  const [q, setQ] = useState('');

  const receipt = useAsync(() => (saleId === null || !mayGive ? Promise.resolve(null) : api.returnableReceipt(saleId)), [saleId]);
  const list = useAsync(() => api.creditNotes({ ...(q.trim() === '' ? {} : { q: q.trim() }), limit: 50 }), [q]);

  function choose(id: string) {
    setMatches(null);
    setParams({ sale: id });
  }

  async function find(event: React.FormEvent) {
    event.preventDefault();
    if (typed.trim() === '') return;
    setFinding(true);
    setError(null);
    setMatches(null);
    try {
      const { items } = await api.findReceipt(typed.trim());
      if (items.length === 0) {
        setParams({});
        setError(`No receipt “${typed.trim()}” at your branches. Check the number printed at the top of the receipt.`);
      } else if (items.length === 1) choose(items[0]!.id);
      else {
        setParams({});
        setMatches(items);
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setFinding(false);
    }
  }

  async function openNote(id: string) {
    setError(null);
    try {
      setNote(await api.creditNote(id));
    } catch (e) {
      setError(message(e));
    }
  }

  return (
    <div className="space-y-4">
      <ReportTabs />
      <div>
        <h1 className="text-lg font-semibold tracking-tight">Returns from customers</h1>
        <p className="text-ink-500 mt-0.5 max-w-3xl text-[12.5px]">
          Goods brought back, or a receipt that was billed wrong. Enter the receipt number, choose what is coming back, and a credit note is issued: the stock
          goes back and the customer gets their money back.
        </p>
      </div>

      {mayGive && (
        <Card className="px-4 py-3">
          <form onSubmit={(e) => void find(e)} className="flex flex-wrap items-end gap-2">
            <label className="block">
              <span className={label}>Receipt number</span>
              <input
                autoFocus
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder="e.g. SHOP-000123, or 123"
                className={`${field} w-60 font-mono`}
              />
            </label>
            <Button type="submit" variant="primary" disabled={finding || typed.trim() === ''}>
              {finding ? <Spinner /> : null}
              Open receipt
            </Button>
          </form>
          {matches !== null && (
            <div className="mt-3">
              <p className="text-ink-600 text-[12.5px]">More than one receipt has that number. Which one?</p>
              <ul className="border-ink-200 divide-ink-100 mt-1 max-w-xl divide-y rounded-lg border" data-testid="receipt-matches">
                {matches.map((m) => (
                  <li key={m.id}>
                    <button type="button" onClick={() => choose(m.id)} className="hover:bg-ink-50 flex w-full flex-wrap justify-between gap-2 px-3 py-2 text-left text-[12.5px]">
                      <span className="font-mono font-medium">{m.receiptNo}</span>
                      <span className="text-ink-600">{m.branchName}</span>
                      <span className="text-ink-500">{shortDateTime(m.occurredAt)}</span>
                      <span className="tnum font-medium">{money(m.net)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}

      {error !== null && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12.5px] text-red-800">{error}</div>}
      {receipt.error !== undefined && <ErrorNote error={receipt.error} />}
      {saleId !== null && mayGive && receipt.loading && (
        <div className="grid place-items-center py-10">
          <Spinner />
        </div>
      )}
      {saleId !== null && !receipt.loading && receipt.data !== undefined && receipt.data !== null && (
        <ReturnForm
          key={`${receipt.data.sale.id}-${receipt.data.creditNotes.length}`}
          r={receipt.data}
          onOpenNote={(id) => void openNote(id)}
          onStale={() => receipt.reload()}
          onDone={(n) => {
            setNote(n);
            setTyped('');
            setParams({});
            list.reload();
          }}
        />
      )}

      <Card className="overflow-hidden">
        <div className="border-ink-100 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
          <h2 className="text-[13px] font-semibold tracking-tight">Credit notes</h2>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Credit note or receipt no." aria-label="Search credit notes" className={`${field} w-52 font-mono`} />
        </div>
        {list.error !== undefined && <ErrorNote error={list.error} />}
        {(list.data?.items ?? []).length === 0 ? (
          list.loading ? (
            <div className="grid place-items-center py-10">
              <Spinner />
            </div>
          ) : (
            <Empty title={q.trim() === '' ? 'No returns yet' : 'No credit notes match'} />
          )
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]" data-testid="credit-notes">
              <thead>
                <tr className="text-ink-500 border-ink-100 border-b text-left text-[11px] uppercase tracking-wider">
                  <th className="px-4 py-2 font-medium">Credit note</th>
                  <th className="px-2 py-2 font-medium">When</th>
                  <th className="px-2 py-2 font-medium">Receipt</th>
                  <th className="px-2 py-2 font-medium">Why</th>
                  <th className="px-2 py-2 font-medium">Given by</th>
                  <th className="px-2 py-2 font-medium">Given back as</th>
                  <th className="px-4 py-2 text-right font-medium">Refund</th>
                </tr>
              </thead>
              <tbody className="divide-ink-100 divide-y">
                {(list.data?.items ?? []).map((c) => (
                  <tr key={c.id} className="hover:bg-ink-50/60">
                    <td className="px-4 py-2">
                      <button className="hover:text-accent-700 font-mono font-medium hover:underline" onClick={() => void openNote(c.id)}>
                        {c.creditNoteNo}
                      </button>
                    </td>
                    <td className="text-ink-600 px-2 py-2 whitespace-nowrap">{shortDateTime(c.occurredAt)}</td>
                    <td className="px-2 py-2 font-mono">{c.receiptNo}</td>
                    <td className="max-w-64 px-2 py-2">
                      {c.kind === 'billing_error' && <Badge tone="warn">wrong billing</Badge>} {c.reason}
                    </td>
                    <td className="text-ink-600 px-2 py-2">{c.returnedBy}</td>
                    <td className="text-ink-600 px-2 py-2">{c.refundedBy ?? '—'}</td>
                    <td className="tnum px-4 py-2 text-right font-medium">{money(c.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {note !== null && <CreditNoteDialog note={note} onClose={() => setNote(null)} />}
    </div>
  );
}

function ReturnForm({
  r,
  onDone,
  onStale,
  onOpenNote,
}: {
  r: ReturnableReceipt;
  onDone: (note: CreditNote) => void;
  onStale: () => void;
  onOpenNote: (id: string) => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [kind, setKind] = useState<'customer_return' | 'billing_error'>('customer_return');
  const [back, setBack] = useState<Record<string, string>>({});
  const [damaged, setDamaged] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState('');
  const usual = r.paid.find((p) => r.refundMethods.some((m) => m.id === p.id))?.id ?? 'cash';
  const [methodId, setMethodId] = useState(usual);
  const [reference, setReference] = useState('');
  const [tillId, setTillId] = useState(r.tills.find((t) => t.name === r.sale.till)?.id ?? (r.tills.length === 1 ? r.tills[0]!.id : ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (kind === 'billing_error') setDamaged({});
  }, [kind]);

  const rows = r.lines.map((l) => {
    const text = (back[l.saleLineId] ?? '').trim();
    const n = text === '' ? 0 : Number(text);
    const wholeOnly = !l.isWeighed && Number.isInteger(l.soldBase);
    const cents = n === 0 ? 0 : refundCents(l, n);
    const problem =
      text === '' || n === 0
        ? null
        : !(n > 0)
          ? 'Enter a number above zero.'
          : n > l.remainingBase
            ? `Only ${qty(l.remainingBase)} can come back.`
            : wholeOnly && !Number.isInteger(n)
              ? 'Whole units only.'
              : null;
    return { l, n, cents: problem === null ? (cents ?? 0) : 0, problem };
  });
  const chosen = rows.filter((x) => x.n > 0 && x.problem === null);
  const totalCents = chosen.reduce((s, x) => s + x.cents, 0);
  const split = splitRefund(totalCents, r.paid);
  const method = r.refundMethods.find((m) => m.id === methodId);
  const needsTill = split.tender > 0 && method?.isCash === true && r.tills.length > 0;
  const nothingLeft = r.lines.every((l) => l.remainingBase === 0);
  const missing =
    rows.some((x) => x.problem !== null)
      ? 'Correct the quantities marked in red.'
      : chosen.length === 0
        ? 'Enter how many of each item are coming back.'
        : reason.trim().length < 3
          ? 'Say why.'
          : needsTill && tillId === ''
            ? 'Choose the till the cash comes out of.'
            : null;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const done = await api.giveReturn({
        id,
        saleId: r.sale.id,
        kind,
        reason: reason.trim(),
        lines: chosen.map((x) => ({ saleLineId: x.l.saleLineId, qtyBase: x.n, condition: damaged[x.l.saleLineId] === true ? 'damaged' : 'resaleable' })),
        refundMethodId: split.tender > 0 ? methodId : null,
        refundReference: split.tender > 0 && reference.trim() !== '' ? reference.trim() : null,
        cashPointId: needsTill ? tillId : null,
        expectedTotal: fromCents(totalCents),
      });
      onDone(done.creditNote);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }

  return (
    <Card className="px-4 py-4" data-testid="return-form">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className="text-[14px] font-semibold tracking-tight">
          Receipt <span className="font-mono">{r.sale.receiptNo}</span>
        </h2>
        <div className="text-ink-500 flex flex-wrap gap-x-4 text-[12px]">
          <span>{r.sale.branch.name}</span>
          <span>{shortDateTime(r.sale.occurredAt)}</span>
          <span>Cashier {r.sale.cashier.name}</span>
          {r.sale.customer !== null && <span>Customer {r.sale.customer.name}</span>}
          <span>
            Paid by {r.paid.map((p) => p.name).join(' + ')}: <b className="text-ink-800">{money(r.sale.net)}</b>
          </span>
        </div>
      </div>

      {r.creditNotes.length > 0 && (
        <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900">
          Part of this receipt has already been returned:{' '}
          {r.creditNotes.map((c, i) => (
            <span key={c.id}>
              {i > 0 && ', '}
              <button type="button" className="font-mono underline" onClick={() => onOpenNote(c.id)}>
                {c.creditNoteNo}
              </button>{' '}
              ({money(c.total)})
            </span>
          ))}
          .
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(
          [
            ['customer_return', 'Goods brought back'],
            ['billing_error', 'Billed by mistake'],
          ] as const
        ).map(([value, text]) => (
          <button
            key={value}
            type="button"
            aria-pressed={kind === value}
            onClick={() => setKind(value)}
            className={`rounded-lg px-3 py-1.5 text-[12.5px] font-medium ring-1 ring-inset ${kind === value ? 'bg-ink-900 ring-ink-900 text-white' : 'ring-ink-200 text-ink-600 hover:bg-ink-50 bg-white'}`}
          >
            {text}
          </button>
        ))}
        <span className="text-ink-500 text-[12px]">
          {kind === 'customer_return' ? 'The customer has brought the goods back to the shop.' : 'The goods never left: they were scanned twice, or it was the wrong item.'}
        </span>
        {!nothingLeft && (
          <button
            type="button"
            className="text-accent-700 ml-auto text-[12.5px] font-medium hover:underline"
            onClick={() => setBack(Object.fromEntries(r.lines.filter((l) => l.remainingBase > 0).map((l) => [l.saleLineId, String(l.remainingBase)])))}
          >
            Return everything
          </button>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]" data-testid="return-lines">
          <thead>
            <tr className="text-ink-500 border-ink-100 border-b text-left text-[11px] uppercase tracking-wider">
              <th className="py-2 pr-2 font-medium">Item</th>
              <th className="px-2 py-2 text-right font-medium">Sold</th>
              <th className="px-2 py-2 text-right font-medium">Charged</th>
              <th className="px-2 py-2 text-right font-medium">Already back</th>
              <th className="px-2 py-2 text-right font-medium">Coming back</th>
              {kind === 'customer_return' && <th className="px-2 py-2 font-medium">Condition</th>}
              <th className="py-2 pl-2 text-right font-medium">Refund</th>
            </tr>
          </thead>
          <tbody className="divide-ink-100 divide-y">
            {rows.map(({ l, n, cents, problem }) => (
              <tr key={l.saleLineId} className={l.remainingBase === 0 ? 'opacity-50' : ''} data-testid="return-line">
                <td className="py-2 pr-2">
                  <div className="font-medium">{l.name}</div>
                  <div className="text-ink-400 text-[11px]">
                    {l.sku} · {l.packLabel} at {money(l.unitPrice)}
                  </div>
                </td>
                <td className="tnum px-2 py-2 text-right whitespace-nowrap">
                  {qty(l.soldBase)} {l.baseUom}
                  {l.packBase !== 1 && <div className="text-ink-400 text-[11px]">{qty(l.soldBase / l.packBase)} × {l.packLabel}</div>}
                </td>
                <td className="tnum px-2 py-2 text-right">{money(l.lineTotal)}</td>
                <td className="tnum px-2 py-2 text-right">{l.returnedBase === 0 ? '—' : qty(l.returnedBase)}</td>
                <td className="px-2 py-2 text-right">
                  {l.remainingBase === 0 ? (
                    <span className="text-ink-400">all returned</span>
                  ) : (
                    <>
                      <input
                        type="number"
                        min="0"
                        max={l.remainingBase}
                        step="any"
                        value={back[l.saleLineId] ?? ''}
                        onChange={(e) => setBack((b) => ({ ...b, [l.saleLineId]: e.target.value }))}
                        placeholder="0"
                        aria-label={`How many of ${l.name} are coming back`}
                        className={`${field} tnum w-20 text-right ${problem === null ? '' : 'border-red-400'}`}
                      />
                      <span className="text-ink-400 ml-1 text-[11px]">of {qty(l.remainingBase)}</span>
                      {problem !== null && <div className="mt-0.5 text-[11px] text-red-700">{problem}</div>}
                    </>
                  )}
                </td>
                {kind === 'customer_return' && (
                  <td className="px-2 py-2">
                    {l.remainingBase > 0 && (
                      <select
                        value={damaged[l.saleLineId] === true ? 'damaged' : 'resaleable'}
                        onChange={(e) => setDamaged((d) => ({ ...d, [l.saleLineId]: e.target.value === 'damaged' }))}
                        aria-label={`Condition of ${l.name}`}
                        disabled={n === 0}
                        className={`${field} disabled:opacity-50`}
                      >
                        <option value="resaleable">Good: back on the shelf</option>
                        <option value="damaged">Damaged: written off</option>
                      </select>
                    )}
                  </td>
                )}
                <td className="tnum py-2 pl-2 text-right font-medium">{n > 0 && problem === null ? money(fromCents(cents)) : '—'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-ink-200 border-t font-semibold">
              <td className="py-2" colSpan={kind === 'customer_return' ? 6 : 5}>
                Refund
              </td>
              <td className="tnum py-2 pl-2 text-right text-[14px]" data-testid="refund-total">
                {money(fromCents(totalCents))}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      {!nothingLeft && (
        <>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="block min-w-64 flex-1">
              <span className={label}>Why</span>
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                aria-label="Why"
                placeholder={kind === 'customer_return' ? 'e.g. Wrong size, expired, faulty' : 'e.g. Scanned twice'}
                className={`${field} w-full`}
              />
            </label>
            {split.tender > 0 && (
              <>
                <label className="block">
                  <span className={label}>Give back by</span>
                  <select value={methodId} onChange={(e) => setMethodId(e.target.value)} aria-label="Give back by" className={field}>
                    {r.refundMethods.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                {needsTill && (
                  <label className="block">
                    <span className={label}>Cash out of</span>
                    <select value={tillId} onChange={(e) => setTillId(e.target.value)} aria-label="Cash out of" className={field}>
                      <option value="">Choose a till…</option>
                      {r.tills.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {method?.isCash === false && (
                  <label className="block">
                    <span className={label}>Reference (optional)</span>
                    <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} aria-label="Refund reference" className={field} />
                  </label>
                )}
              </>
            )}
          </div>

          {totalCents > 0 && (
            <ul className="text-ink-600 mt-3 text-[12.5px]" data-testid="refund-split">
              {split.account > 0 && <li>{money(split.account)} comes off what {r.sale.customer?.name ?? 'the customer'} owes. No money is handed over for it.</li>}
              {split.loyalty > 0 && <li>{money(split.loyalty)} goes back as loyalty points.</li>}
              {split.tender > 0 && (
                <li>
                  Give the customer <b>{money(split.tender)}</b> by {method?.name.toLowerCase() ?? '…'}.
                </li>
              )}
            </ul>
          )}

          {error !== null && (
            <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12.5px] text-red-800">
              {error}{' '}
              <button type="button" className="underline" onClick={onStale}>
                Reload the receipt
              </button>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button variant="primary" onClick={() => void submit()} disabled={busy || missing !== null}>
              {busy ? <Spinner /> : null}
              Refund {money(fromCents(totalCents))} and issue credit note
            </Button>
            {missing !== null && <span className="text-ink-500 text-[12px]">{missing}</span>}
          </div>
        </>
      )}
    </Card>
  );
}
