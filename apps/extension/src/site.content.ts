/**
 * Runs on the MeetingDictation website's /app pages. A recording saved with
 * "Save offline" keeps its media in the extension (vault.ts); the practice
 * page asks here where the vault is, then talks to it in a hidden frame.
 *   page → window event "md-vault-ask"   here → "md-vault-url" { detail: url }
 */
import { APP_ORIGINS } from './config';

if (APP_ORIGINS.includes(location.origin)) {
  const answer = () => window.dispatchEvent(new CustomEvent('md-vault-url', { detail: chrome.runtime.getURL('vault.html') }));
  window.addEventListener('md-vault-ask', answer);
  answer();
}
