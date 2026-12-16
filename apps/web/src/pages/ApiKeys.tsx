/**
 * Connections to other systems: keys for the open API.
 *
 * A key reads receipts, invoices and credit notes and can change nothing. It is
 * shown once, here, when it is made; afterwards it can only be revoked.
 */

import { useState } from 'react';

import { api, ApiError, type ApiKey, type ApiScope } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { shortDateTime } from '../lib/buying.js';
import { Badge, Button, Card, Empty, ErrorNote, Spinner, useAsync } from '../lib/ui.js';

const field = 'border-ink-200 focus:border-accent-500 rounded-lg border bg-white px-2.5 py-1.5 text-[12.5px] outline-none';
const label = 'text-ink-600 mb-1 block text-[11px] font-medium uppercase tracking-wider';
const message = (e: unknown): string => (e instanceof ApiError ? e.message : String(e));

const DOCUMENTS: { scope: ApiScope; name: string; path: string; what: string }[] = [
  { scope: 'receipts', name: 'Receipts', path: 'receipts', what: 'sales paid in full at the till' },
  { scope: 'invoices', name: 'Invoices', path: 'invoices', what: 'sales charged to a customer’s account' },
  { scope: 'credit_notes', name: 'Credit notes', path: 'credit-notes', what: 'returns and wrong billing put right' },
];

export function ApiKeys() {
  const keys = useAsync(() => api.apiKeys(), []);
  const [adding, setAdding] = useState(false);
  const [made, setMade] = useState<{ name: string; key: string } | null>(null);
  const base = `${window.location.origin}/api/v1`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Connections (API keys)</h1>
          <p className="text-ink-500 mt-0.5 max-w-3xl text-[12.5px]">
            Let another system, such as your accounting package, read your receipts, invoices and credit notes. A key can only read: it cannot sell, change or
            delete anything, and it never shows what goods cost you.
          </p>
        </div>
        {!adding && (
          <Button
            variant="primary"
            onClick={() => {
              setAdding(true);
              setMade(null);
            }}
          >
            New key
          </Button>
        )}
      </div>

      {made !== null && <NewKey name={made.name} value={made.key} onDone={() => setMade(null)} />}

      {adding && (
        <CreateForm
          onCancel={() => setAdding(false)}
          onCreated={(name, key) => {
            setAdding(false);
            setMade({ name, key });
            keys.reload();
          }}
        />
      )}

      {keys.error !== undefined && <ErrorNote error={keys.error} />}
      <Card className="overflow-hidden">
        {keys.data === undefined ? (
          <div className="grid place-items-center py-10">
            <Spinner />
          </div>
        ) : keys.data.items.length === 0 ? (
          <Empty title="No keys yet" hint="Make one for each system you connect, so each can be switched off on its own." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]" data-testid="api-keys">
              <thead>
                <tr className="text-ink-500 border-ink-100 border-b text-left text-[11px] uppercase tracking-wider">
                  <th className="px-4 py-2 font-medium">Used by</th>
                  <th className="px-2 py-2 font-medium">May read</th>
                  <th className="px-2 py-2 font-medium">Branch</th>
                  <th className="px-2 py-2 font-medium">Made</th>
                  <th className="px-2 py-2 font-medium">Last used</th>
                  <th className="px-2 py-2 font-medium">Expires</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-ink-100 divide-y">
                {keys.data.items.map((k) => (
                  <Row key={k.id} k={k} onChanged={keys.reload} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="px-4 py-4">
        <h2 className="text-[13px] font-semibold tracking-tight">For the person connecting the other system</h2>
        <p className="text-ink-600 mt-1 text-[12.5px]">
          Send the key in the header <code className="font-mono">Authorization: Bearer YOUR_API_KEY</code>.
        </p>
        <ul className="mt-2 space-y-1 text-[12.5px]">
          {DOCUMENTS.map((d) => (
            <li key={d.scope}>
              <code className="font-mono break-all">
                {base}/{d.path}
              </code>{' '}
              <span className="text-ink-500">{d.what}</span>
            </li>
          ))}
        </ul>
        <pre className="bg-ink-50 mt-3 overflow-x-auto rounded-lg px-3 py-2 font-mono text-[11.5px]">{`curl -H "Authorization: Bearer YOUR_API_KEY" \\\n  "${base}/receipts?from=2026-01-01&limit=50"`}</pre>
        <p className="text-ink-500 mt-2 text-[12px]">
          The full description, for Postman or a developer’s tools, is at{' '}
          <a className="text-accent-700 underline" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
            /api/v1/openapi.json
          </a>
          . The user guide explains it under “API reference”.
        </p>
      </Card>
    </div>
  );
}

function NewKey({ name, value, onDone }: { name: string; value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-[12.5px] text-amber-900" role="status" data-testid="new-key">
      <p className="font-medium">The key for {name}. Copy it now: it will not be shown again.</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          readOnly
          value={value}
          aria-label="The new key"
          onFocus={(e) => e.target.select()}
          className="min-w-0 flex-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 font-mono text-[12px] text-black"
        />
        <Button
          variant="primary"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button onClick={onDone}>I have saved it</Button>
      </div>
      <p className="mt-2">Anyone holding this key can read these documents. Give it only to the person connecting the system, and not in a group chat.</p>
    </div>
  );
}

function CreateForm({ onCreated, onCancel }: { onCreated: (name: string, key: string) => void; onCancel: () => void }) {
  const { user } = useAuth();
  const scoped = (user?.branchIds ?? []).length > 0;
  const branches = useAsync(() => api.branches(), []);
  const mine = (branches.data ?? []).filter((b) => !scoped || user!.branchIds.includes(b.id));
  const [id] = useState(() => crypto.randomUUID());
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiScope[]>(DOCUMENTS.map((d) => d.scope));
  const [branchId, setBranchId] = useState('');
  const [expires, setExpires] = useState('365');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = name.trim().length >= 2 && scopes.length > 0 && (!scoped || branchId !== '');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.createApiKey({ id, name: name.trim(), scopes, branchId: branchId === '' ? null : branchId, expiresInDays: expires === '' ? null : Number(expires) });
      onCreated(name.trim(), r.key);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }

  return (
    <Card className="px-4 py-4">
      <form onSubmit={(e) => void submit(e)} className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block min-w-56 flex-1">
            <span className={label}>Which system will use it</span>
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="e.g. Accounting package" className={`${field} w-full`} />
          </label>
          <label className="block">
            <span className={label}>Branch</span>
            <select value={branchId} onChange={(e) => setBranchId(e.target.value)} className={field} aria-label="Branch the key may read">
              <option value="">{scoped ? 'Choose your branch…' : 'All branches'}</option>
              {mine.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={label}>Expires</span>
            <select value={expires} onChange={(e) => setExpires(e.target.value)} className={field} aria-label="Expires">
              <option value="30">After 30 days</option>
              <option value="365">After a year</option>
              <option value="">Never</option>
            </select>
          </label>
        </div>
        <fieldset>
          <legend className={label}>It may read</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            {DOCUMENTS.map((d) => (
              <label key={d.scope} className="flex items-center gap-2 text-[12.5px]">
                <input
                  type="checkbox"
                  className="accent-accent-600 size-3.5"
                  checked={scopes.includes(d.scope)}
                  onChange={(e) => setScopes((s) => (e.target.checked ? [...s, d.scope] : s.filter((x) => x !== d.scope)))}
                />
                <span>
                  {d.name} <span className="text-ink-500">({d.what})</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {error !== null && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12.5px] text-red-800">{error}</div>}
        <div className="flex gap-2">
          <Button type="submit" variant="primary" disabled={busy || !ready}>
            {busy ? <Spinner /> : null}
            Make the key
          </Button>
          <Button onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Card>
  );
}

function Row({ k, onChanged }: { k: ApiKey; onChanged: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function revoke() {
    setBusy(true);
    setError(null);
    try {
      await api.revokeApiKey(k.id);
      onChanged();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <tr className={k.status === 'active' ? '' : 'text-ink-400'}>
      <td className="px-4 py-2">
        <div className="font-medium">
          {k.name} {k.status !== 'active' && <Badge tone="neutral">{k.status}</Badge>}
        </div>
        <div className="text-ink-400 font-mono text-[11px]">{k.hint}…</div>
      </td>
      <td className="px-2 py-2">{DOCUMENTS.filter((d) => k.scopes.includes(d.scope)).map((d) => d.name).join(', ')}</td>
      <td className="px-2 py-2">{k.branchName ?? 'All branches'}</td>
      <td className="px-2 py-2">
        {shortDateTime(k.createdAt)}
        <div className="text-ink-400 text-[11px]">{k.createdBy}</div>
      </td>
      <td className="px-2 py-2">
        {k.lastUsedAt === null ? 'Never' : shortDateTime(k.lastUsedAt)}
        {k.requestCount > 0 && <div className="text-ink-400 text-[11px]">{k.requestCount.toLocaleString()} requests</div>}
      </td>
      <td className="px-2 py-2">{k.expiresAt === null ? 'Never' : shortDateTime(k.expiresAt)}</td>
      <td className="px-4 py-2 text-right whitespace-nowrap">
        {k.status === 'active' &&
          (asking ? (
            <span className="inline-flex items-center gap-2">
              <span className="text-ink-600">That system stops at once.</span>
              <Button variant="danger" onClick={() => void revoke()} disabled={busy}>
                Yes, revoke
              </Button>
              <Button onClick={() => setAsking(false)}>Keep</Button>
            </span>
          ) : (
            <Button onClick={() => setAsking(true)}>Revoke</Button>
          ))}
        {k.revokedAt !== null && (
          <span className="text-[11.5px]">
            Revoked {shortDateTime(k.revokedAt)} by {k.revokedBy}
          </span>
        )}
        {error !== null && <div className="text-[11.5px] text-red-700">{error}</div>}
      </td>
    </tr>
  );
}
