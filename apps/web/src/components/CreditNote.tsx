/**
 * A credit note: on screen, and on paper at the width of the till roll, the
 * same way a receipt is. It names the receipt it corrects.
 */

import { useEffect } from 'react';
import { createPortal } from 'react-dom';

import type { CreditNote } from '../lib/api.js';
import { Button, money, qty } from '../lib/ui.js';
import { printReceipt } from './Receipt.js';

const when = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function Row({ k, v, bold = false }: { k: string; v: string; bold?: boolean }) {
  return (
    <div className="flex justify-between gap-2">
      <span>{k}</span>
      <span className={`text-right ${bold ? 'font-bold' : ''}`}>{v}</span>
    </div>
  );
}

export function CreditNoteSheet({ note }: { note: CreditNote }) {
  const b = note.business;
  return (
    <div
      className="receipt-sheet bg-white font-mono text-[11.5px] leading-snug text-black"
      style={{ width: `${b.widthMm}mm` }}
      data-testid="credit-note"
    >
      <div className="text-center">
        <div className="text-[14px] font-bold uppercase">{b.name}</div>
        {b.address !== '' && <div>{b.address}</div>}
        {b.phone !== '' && <div>Tel {b.phone}</div>}
        {b.tin !== '' && <div>TIN {b.tin}</div>}
        <div className="mt-1">{note.branch.name}</div>
        <div className="mt-1 text-[13px] font-bold">CREDIT NOTE</div>
      </div>

      <div className="my-2 border-y border-dashed border-black py-1">
        <Row k="Credit note" v={note.creditNoteNo} bold />
        <Row k="Date" v={when(note.occurredAt)} />
        <Row k="For receipt" v={note.sale.receiptNo} />
        <Row k="Sold" v={when(note.sale.occurredAt)} />
        <Row k="Given by" v={note.returnedBy} />
        {note.customer !== null && <Row k="Customer" v={`${note.customer.name} (${note.customer.code})`} />}
        <div className="mt-0.5">{note.kind === 'billing_error' ? 'Billing corrected' : 'Goods returned'}: {note.reason}</div>
      </div>

      <table className="w-full">
        <tbody>
          {note.lines.map((l) => (
            <tr key={l.lineNo} className="align-top">
              <td className="py-0.5 pr-1">
                <div>{l.name}</div>
                <div className="text-[10.5px]">
                  {l.qtyBase % l.packBase === 0 ? `${qty(l.qtyBase / l.packBase)} ${l.packLabel}` : `${qty(l.qtyBase)} ${l.baseUom} (from ${l.packLabel})`}
                  {l.condition === 'damaged' && ' · damaged'}
                </div>
              </td>
              <td className="tnum py-0.5 text-right whitespace-nowrap">{money(l.refund)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-1 border-t border-dashed border-black pt-1">
        <div className="flex justify-between text-[14px] font-bold">
          <span>REFUND ({note.currency})</span>
          <span className="tnum">{money(note.total)}</span>
        </div>
        {note.refunds.map((r) => (
          <div key={r.typeId}>
            <Row k={r.typeId === 'account' ? 'Off the customer’s account' : r.typeId === 'loyalty' ? 'Back as points' : `Given back: ${r.type}`} v={money(r.amount)} />
            {r.reference !== null && <div className="text-[10.5px]">Ref {r.reference}</div>}
          </div>
        ))}
      </div>
      <div className="mt-4 border-t border-black pt-0.5 text-[10.5px]">Customer’s signature</div>
    </div>
  );
}

export function CreditNoteDialog({ note, onClose }: { note: CreditNote; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div
      className="receipt-portal fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4"
      role="dialog"
      aria-label="Credit note"
    >
      <div className="my-auto flex flex-col items-center gap-3">
        <div className="rounded-sm p-3 shadow-xl" style={{ background: '#fff' }}>
          <CreditNoteSheet note={note} />
        </div>
        <div className="no-print flex gap-2">
          <Button variant="primary" onClick={() => printReceipt(note.business.widthMm)}>
            Print credit note
          </Button>
          <Button onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
