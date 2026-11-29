/** Messages to and from the extension's media vault (vault.ts). Types only, so content scripts can import it. */

export const VAULT_TAG = '__mdVault';

export type VaultRequest =
  | { id: number; op: 'put'; key: string; blob: Blob; title: string }
  | { id: number; op: 'get' | 'has' | 'delete'; key: string };

export interface VaultReply {
  id: number;
  ok: boolean;
  blob?: Blob;
  has?: boolean;
  error?: string;
}
