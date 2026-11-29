/**
 * Keeping a Teams recording on the learner's computer, so it can be practised
 * later without the meeting. Runs on SharePoint, where the viewer's sign-in
 * can download the file: the Stream page itself, or Recap's player frame.
 * The file goes into the extension's vault (vault.ts); nothing is uploaded.
 */
import { VAULT_TAG, type VaultReply, type VaultRequest } from './vaultProtocol';

export type SaveProgress = (loaded: number, total: number) => void;

type Ask = VaultRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;

/** One request to the vault, in a hidden frame made for it. */
export async function askVault(req: Ask, timeoutMs = 20_000): Promise<VaultReply> {
  const url = chrome.runtime.getURL('vault.html');
  const origin = new URL(url).origin;
  const frame = document.createElement('iframe');
  frame.src = url;
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none';
  const id = Math.floor(Math.random() * 1e9) + 1;
  try {
    return await new Promise<VaultReply>((resolve) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMessage);
        resolve({ id, ok: false, error: 'The extension storage did not answer.' });
      }, timeoutMs);
      function onMessage(e: MessageEvent) {
        if (e.source !== frame.contentWindow || e.origin !== origin) return;
        const r = (e.data as Record<string, unknown> | null)?.[VAULT_TAG] as VaultReply | undefined;
        if (!r) return;
        if (r.id === 0) {
          frame.contentWindow?.postMessage({ [VAULT_TAG]: { ...req, id } }, origin);
        } else if (r.id === id) {
          clearTimeout(timer);
          window.removeEventListener('message', onMessage);
          resolve(r);
        }
      }
      window.addEventListener('message', onMessage);
      (document.body ?? document.documentElement).appendChild(frame);
    });
  } finally {
    frame.remove();
  }
}

/** The recording file behind a Stream drive item (`…/_api/v2.1/drives/<d>/items/<i>`). */
async function download(item: string, progress: SaveProgress): Promise<Blob> {
  const res = await fetch(`${item}/content`, { credentials: 'include' });
  if (res.status === 401 || res.status === 403) {
    throw new Error('The meeting organiser has blocked downloading this recording, so it cannot be saved. You can still practise it here.');
  }
  if (!res.ok || !res.body) throw new Error(`The recording could not be downloaded (${res.status}).`);
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  // Fold the chunks into a Blob as they come: the browser can keep a big Blob on disk, not in memory.
  let blob = new Blob([]);
  let parts: BlobPart[] = [];
  let held = 0;
  let loaded = 0;
  let last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value as Uint8Array<ArrayBuffer>);
    held += value.byteLength;
    loaded += value.byteLength;
    if (held > 16 * 1024 * 1024) {
      blob = new Blob([blob, ...parts]);
      parts = [];
      held = 0;
    }
    if (performance.now() - last > 250) {
      last = performance.now();
      progress(loaded, total);
    }
  }
  progress(loaded, total);
  return new Blob([blob, ...parts], { type: /^(audio|video)\//.test(type) ? type : 'video/mp4' });
}

/** Download the recording and keep it in the vault under `key`. Throws with a message for the learner. */
export async function saveToDevice(item: string, key: string, title: string, progress: SaveProgress): Promise<{ type: string; size: number }> {
  const blob = await download(item, progress);
  const r = await askVault({ op: 'put', key, blob, title });
  if (!r.ok) throw new Error(`The recording downloaded but could not be stored: ${r.error ?? 'unknown error'}.`);
  return { type: blob.type, size: blob.size };
}
