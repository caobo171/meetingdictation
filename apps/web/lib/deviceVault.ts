/**
 * The extension's media vault, from the website. A recording saved with the
 * extension's "Save offline" keeps its video on the learner's computer, in the
 * extension; this asks for it through a hidden frame of the extension's
 * vault page (the extension's site content script says where that is).
 * Browser only.
 */

const TAG = '__mdVault';

/** The vault page's URL, or null when the extension is not installed (or too old). */
function vaultUrl(timeoutMs = 1500): Promise<string | null> {
  return new Promise((resolve) => {
    const done = (url: string | null) => {
      clearTimeout(timer);
      window.removeEventListener('md-vault-url', onUrl);
      resolve(url);
    };
    const onUrl = (e: Event) => {
      const url = (e as CustomEvent<unknown>).detail;
      if (typeof url === 'string' && url.startsWith('chrome-extension://')) done(url);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    window.addEventListener('md-vault-url', onUrl);
    window.dispatchEvent(new Event('md-vault-ask'));
  });
}

interface Reply {
  id: number;
  ok: boolean;
  blob?: Blob;
  error?: string;
}

export type DeviceMedia = { blob: Blob } | { missing: 'no-extension' | 'not-on-device' | 'error'; error?: string };

/** The recording saved under `key` on this computer. */
export async function deviceMedia(key: string): Promise<DeviceMedia> {
  const url = await vaultUrl();
  if (!url) return { missing: 'no-extension' };
  const origin = new URL(url).origin;
  const frame = document.createElement('iframe');
  frame.src = url;
  frame.hidden = true;
  const id = Math.floor(Math.random() * 1e9) + 1;
  try {
    const reply = await new Promise<Reply | null>((resolve) => {
      const timer = setTimeout(() => finish(null), 20_000);
      function finish(r: Reply | null) {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolve(r);
      }
      function onMessage(e: MessageEvent) {
        if (e.source !== frame.contentWindow || e.origin !== origin) return;
        const r = (e.data as Record<string, unknown> | null)?.[TAG] as Reply | undefined;
        if (!r) return;
        if (r.id === 0) frame.contentWindow?.postMessage({ [TAG]: { id, op: 'get', key } }, origin);
        else if (r.id === id) finish(r);
      }
      window.addEventListener('message', onMessage);
      document.body.appendChild(frame);
    });
    if (!reply) return { missing: 'error', error: 'The extension did not answer.' };
    if (reply.ok && reply.blob instanceof Blob) return { blob: reply.blob };
    return reply.error === 'not-found' ? { missing: 'not-on-device' } : { missing: 'error', error: reply.error };
  } finally {
    frame.remove();
  }
}
