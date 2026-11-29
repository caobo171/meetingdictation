/**
 * The extension's media store, in vault.html. Recordings saved for practice
 * without the meeting live here, in the extension's own IndexedDB, on the
 * learner's computer; nothing is uploaded.
 *
 * Pages reach it by putting vault.html in a hidden frame and posting to it
 * (a Blob crosses postMessage, unlike chrome.runtime messages):
 *   SharePoint (where the recording downloads) → put
 *   the MeetingDictation website (where it is practised) → get, has, delete
 * Every reply goes back to the asking window and origin only.
 */
import { APP_ORIGINS } from './config';
import { VAULT_TAG, type VaultReply, type VaultRequest } from './vaultProtocol';

interface Stored {
  key: string;
  blob: Blob;
  type: string;
  size: number;
  title: string;
  savedAt: number;
}

const isSharePoint = (origin: string) => {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && /\.sharepoint\.com$/.test(u.hostname);
  } catch {
    return false;
  }
};

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('md-vault', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('media', { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('media', mode);
      const req = fn(tx.objectStore('media'));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function handle(msg: VaultRequest, origin: string): Promise<Omit<VaultReply, 'id'>> {
  if (typeof msg.key !== 'string' || !msg.key) return { ok: false, error: 'No key.' };
  if (msg.op === 'put') {
    if (!isSharePoint(origin) && !APP_ORIGINS.includes(origin)) return { ok: false, error: 'Not allowed.' };
    if (!(msg.blob instanceof Blob) || !msg.blob.size) return { ok: false, error: 'Nothing to save.' };
    const row: Stored = { key: msg.key, blob: msg.blob, type: msg.blob.type, size: msg.blob.size, title: String(msg.title ?? ''), savedAt: Date.now() };
    await run('readwrite', (s) => s.put(row));
    return { ok: true };
  }
  // Reading is for the website only: a recording may be a private meeting.
  if (!APP_ORIGINS.includes(origin)) return { ok: false, error: 'Not allowed.' };
  if (msg.op === 'delete') {
    await run('readwrite', (s) => s.delete(msg.key));
    return { ok: true };
  }
  const row = await run<Stored | undefined>('readonly', (s) => s.get(msg.key));
  if (msg.op === 'has') return { ok: true, has: !!row };
  return row ? { ok: true, blob: row.blob } : { ok: false, error: 'not-found' };
}

window.addEventListener('message', (e: MessageEvent) => {
  const msg = (e.data as Record<string, unknown> | null)?.[VAULT_TAG] as VaultRequest | undefined;
  if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number' || !e.source || e.source !== window.parent) return;
  const answer = (r: Omit<VaultReply, 'id'>) =>
    (e.source as Window).postMessage({ [VAULT_TAG]: { id: msg.id, ...r } satisfies VaultReply }, e.origin);
  handle(msg, e.origin).then(answer, (err: unknown) => answer({ ok: false, error: err instanceof Error ? err.message : String(err) }));
});

// Ask for storage that the browser will not clear on its own when space runs low.
void navigator.storage?.persist?.().catch(() => {});
window.parent.postMessage({ [VAULT_TAG]: { id: 0, ok: true } satisfies VaultReply }, '*');
