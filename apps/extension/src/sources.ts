/**
 * Where the transcript comes from, per site. Every adapter returns timed cues;
 * nothing downstream knows which site it is on.
 *
 *  1. YouTube: the watch page's caption track (json3), else YouTube's own
 *     "Show transcript" panel.
 *  2. Any <video> with a captions/subtitles <track> (Loom, most LMS and
 *     self-hosted players, many meeting-recording pages).
 *  3. Loom's transcript list, when the track is missing.
 *  4. TED talks: the whole transcript from the talk page's own data (its
 *     subtitle track only holds what the player has buffered).
 *  5. A .vtt / .srt / timestamped .txt the learner picks (Zoom, Teams, Meet,
 *     Drive all let you download one) - handled by the panel.
 */

import { type Cue, parseClock, rowsToCues } from '@md/core';
import { streamTranscript } from './stream';
import { cuesFromTeams, isTeams, teamsVideo } from './teams';
import { isTed, loadTedTalk, markTedSoundTags, openTedTranscriptButton, tedAdShowing, tedCueEls, tedTalk } from './ted';

export { isTeams, isTed };

export type SourceKind = 'youtube' | 'captions' | 'loom' | 'stream' | 'ted' | 'file';

export interface Source {
  kind: SourceKind;
  label: string;
  cues: Cue[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(get: () => T | null | undefined, timeoutMs: number, everyMs = 200): Promise<T | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(everyMs);
  }
}

/** The main video: the largest one on screen that is a real recording, not a hover preview. */
export function findVideo(): HTMLVideoElement | null {
  // Teams' Recap plays the recording in a SharePoint frame; frame.ts drives it for us.
  if (isTeams()) return teamsVideo();
  const videos = [...document.querySelectorAll('video')];
  let best: HTMLVideoElement | null = null;
  let bestScore = -1;
  for (const v of videos) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    // A long recording always beats a short preview, even while hidden: Loom shows a looping
    // 5-second thumbnail video and keeps the real one at 0x0 until its play button is pressed.
    // A duration not loaded yet ranks between the two, so a big preview still loading never
    // beats a recording whose length is known.
    const known = Number.isFinite(v.duration) && v.readyState > 0;
    const rank = known ? (v.duration > 15 ? 2e9 : 0) : 1e9;
    const score = rank + area + (v.textTracks.length ? 1 : 0);
    if (score > bestScore) {
      best = v;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Loom keeps the real recording hidden behind its preview until the viewer
 * presses play. Press Loom's own play button once so its player is up, then
 * the caller seeks wherever it wants.
 */
export async function wakePlayer(video: HTMLVideoElement): Promise<void> {
  if (!isLoom()) return;
  const visible = () => {
    const r = video.getBoundingClientRect();
    return r.width * r.height > 0;
  };
  if (visible()) return;
  const button = [...document.querySelectorAll<HTMLElement>('button[aria-label^="Play the video" i]')].find(
    (b) => b.getBoundingClientRect().width > 0,
  );
  if (!button) return;
  button.click();
  await waitFor(() => (visible() ? true : null), 3000, 100);
}

export function isYouTube(): boolean {
  return /(^|\.)youtube\.com$/.test(location.hostname);
}

/** Microsoft Stream's player on SharePoint / OneDrive: where Teams meeting recordings are saved. */
export function isStream(): boolean {
  return /\.sharepoint\.com$/.test(location.hostname) && /\/_layouts\/15\/stream\.aspx$/i.test(location.pathname);
}

export function isLoom(): boolean {
  return /(^|\.)loom\.com$/.test(location.hostname);
}

export function youTubeVideoId(): string | null {
  const u = new URL(location.href);
  return u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/)?.[1] || null;
}

// ---------------------------------------------------------------- Microsoft Stream (Teams recordings)

/**
 * Stream lists only the transcript entries in view, so read the whole
 * transcript the way its player does: the item's API URL is in the page's
 * g_fileInfo script, and the request rides on the viewer's own sign-in.
 */
export async function cuesFromStream(): Promise<{ cues: Cue[]; ids: string[]; label: string } | null> {
  const item = streamItem();
  return item ? streamTranscript(item) : null;
}

/** The Stream page's recording as a drive item URL (`…/_api/v2.1/drives/<d>/items/<i>`), from its g_fileInfo script. */
export function streamItem(): string | null {
  if (!isStream()) return null;
  const pattern = /"\.spItemUrl"\s*:\s*"((?:[^"\\]|\\.)*)"/;
  let raw: string | undefined;
  for (const script of document.scripts) {
    raw = script.textContent?.match(pattern)?.[1];
    if (raw) break;
  }
  if (!raw) return null;
  return (JSON.parse(`"${raw}"`) as string).replace(':443/', '/').replace('/_api/v2.0/', '/_api/v2.1/').replace(/\?.*$/, '');
}

// ---------------------------------------------------------------- captions track

export async function cuesFromTracks(video: HTMLVideoElement): Promise<{ cues: Cue[]; label: string } | null> {
  const tracks = [...video.textTracks].filter((t) => t.kind === 'captions' || t.kind === 'subtitles');
  if (!tracks.length) return null;
  for (const t of tracks) if (t.mode === 'disabled') t.mode = 'hidden'; // loads the cues without drawing them
  const lang = (document.documentElement.lang || navigator.language || 'en').slice(0, 2);
  const ready = await waitFor(() => {
    const loaded = tracks.filter((t) => (t.cues?.length ?? 0) > 0);
    if (!loaded.length) return null;
    return loaded.find((t) => t.language?.startsWith('en')) ?? loaded.find((t) => t.language?.startsWith(lang)) ?? loaded[0];
  }, 6000);
  if (!ready?.cues) return null;
  const cues: Cue[] = [...ready.cues].map((c) => ({
    start: c.startTime,
    end: c.endTime,
    text: (c as VTTCue).text ?? '',
  }));
  return { cues, label: ready.label || ready.language || 'captions' };
}

// ---------------------------------------------------------------- YouTube

interface YtTrack {
  baseUrl: string;
  languageCode: string;
  kind?: string;
  name?: { simpleText?: string; runs?: { text: string }[] };
}

async function youTubeCaptionTracks(id: string): Promise<YtTrack[]> {
  const html = await fetch(`/watch?v=${encodeURIComponent(id)}`, { credentials: 'include' }).then((r) => r.text());
  const at = html.indexOf('"captionTracks":');
  if (at < 0) return [];
  // The array is JSON; find its end by bracket counting (string contents can hold "]").
  const startIdx = html.indexOf('[', at);
  let depth = 0;
  let inStr = false;
  for (let i = startIdx; i < html.length; i += 1) {
    const ch = html[i];
    if (inStr) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return JSON.parse(html.slice(startIdx, i + 1)) as YtTrack[];
    }
  }
  return [];
}

function pickYtTrack(tracks: YtTrack[]): YtTrack | undefined {
  const en = (t: YtTrack) => t.languageCode.startsWith('en');
  return (
    tracks.find((t) => en(t) && t.kind !== 'asr') ??
    tracks.find((t) => en(t)) ??
    tracks.find((t) => t.kind !== 'asr') ??
    tracks[0]
  );
}

async function cuesFromYouTubeApi(id: string): Promise<{ cues: Cue[]; label: string } | null> {
  const track = pickYtTrack(await youTubeCaptionTracks(id));
  if (!track) return null;
  const res = await fetch(`${track.baseUrl}&fmt=json3`, { credentials: 'include' });
  const body = await res.text();
  if (!body.trim()) return null; // YouTube now often wants a proof-of-origin token; fall back to the panel
  const data = JSON.parse(body) as { events?: { tStartMs: number; dDurationMs?: number; segs?: { utf8: string }[] }[] };
  const cues: Cue[] = (data.events ?? [])
    .filter((e) => e.segs)
    .map((e) => ({
      start: e.tStartMs / 1000,
      end: (e.tStartMs + (e.dDurationMs ?? 2000)) / 1000,
      text: e.segs!.map((s) => s.utf8).join('').replace(/\n/g, ' ').trim(),
    }))
    .filter((c) => c.text);
  if (!cues.length) return null;
  const name = track.name?.simpleText ?? track.name?.runs?.map((r) => r.text).join('') ?? track.languageCode;
  return { cues, label: `YouTube · ${name}` };
}

// YouTube ships two transcript panels: the classic one and the newer "In this video" view model.
const YT_ROW = 'ytd-transcript-segment-renderer, transcript-segment-view-model';
const YT_TIME = '.segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp';
const YT_TEXT = '.segment-text, transcript-segment-view-model > [role="text"], transcript-segment-view-model > .ytAttributedStringHost';

function ytPanelRows(): Element[] {
  return [...document.querySelectorAll(YT_ROW)];
}

function ytRow(row: Element): { start: number; textEl: HTMLElement | null } {
  return {
    start: parseClock(row.querySelector(YT_TIME)?.textContent ?? ''),
    textEl: row.querySelector<HTMLElement>(YT_TEXT),
  };
}

/** YouTube plays ads in the same <video>; its duration and time mean nothing then. */
export function youTubeAdShowing(): boolean {
  return !!document.querySelector('#movie_player.ad-showing, .html5-video-player.ad-showing');
}

/** An ad is playing instead of the recording (YouTube, TED): leave the player alone until it ends. */
export function adShowing(): boolean {
  if (isYouTube()) return youTubeAdShowing();
  if (isTed()) return tedAdShowing();
  return false;
}

async function openYouTubeTranscriptPanel(): Promise<boolean> {
  if (ytPanelRows().length) return true;
  const button =
    document.querySelector<HTMLElement>('ytd-video-description-transcript-section-renderer button') ??
    [...document.querySelectorAll<HTMLElement>('button, tp-yt-paper-item')].find((b) =>
      /show transcript/i.test(b.getAttribute('aria-label') ?? b.textContent ?? ''),
    );
  if (!button) {
    // The button lives in the collapsed description; expand it first.
    document.querySelector<HTMLElement>('#description-inline-expander #expand, tp-yt-paper-button#expand')?.click();
    await sleep(400);
  }
  (
    button ??
    document.querySelector<HTMLElement>('ytd-video-description-transcript-section-renderer button')
  )?.click();
  return !!(await waitFor(() => (ytPanelRows().length ? true : null), 6000));
}

async function cuesFromYouTubePanel(video: HTMLVideoElement | null): Promise<{ cues: Cue[]; label: string } | null> {
  if (!(await openYouTubeTranscriptPanel())) return null;
  const rows = ytPanelRows()
    .map((r) => {
      const { start, textEl } = ytRow(r);
      return { start, text: (textEl?.textContent ?? '').trim() };
    })
    .filter((r) => Number.isFinite(r.start) && r.text);
  if (!rows.length) return null;
  return { cues: rowsToCues(rows, youTubeAdShowing() ? undefined : video?.duration), label: 'YouTube transcript' };
}

// ---------------------------------------------------------------- Loom list

function loomRowEls(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid^="transcript-row-"]')];
}

/** Loom puts the speaker's name (bold) inside the same element as the words. */
function loomRow(row: HTMLElement): { start: number; textEl: HTMLElement | null; speaker?: string; text: string } {
  const textEl = row.querySelector<HTMLElement>('[dir="ltr"]');
  const name = textEl?.querySelector('span[font-weight="bold"], b, strong');
  const speaker = name?.textContent?.trim() || undefined;
  let text = '';
  textEl?.childNodes.forEach((n) => {
    if (n !== name) text += n.textContent ?? '';
  });
  return { start: parseClock(row.innerText.split('\n')[0] ?? ''), textEl, speaker, text: text.replace(/\s+/g, ' ').trim() };
}

async function openLoomTranscript(): Promise<boolean> {
  if (!loomRowEls().length) document.querySelector<HTMLElement>('[data-testid="sidebar-tab-Transcript"]')?.click();
  return !!(await waitFor(() => (loomRowEls().length ? true : null), 5000));
}

async function cuesFromLoomList(video: HTMLVideoElement | null): Promise<{ cues: Cue[]; label: string } | null> {
  await openLoomTranscript();
  let speaker: string | undefined;
  const rows = loomRowEls()
    .map((row) => {
      const r = loomRow(row);
      speaker = r.speaker ?? speaker;
      return { start: r.start, text: r.text, speaker };
    })
    .filter((r) => Number.isFinite(r.start) && r.text);
  if (!rows.length) return null;
  return { cues: rowsToCues(rows, video?.duration), label: 'Loom transcript' };
}

// ---------------------------------------------------------------- TED

async function cuesFromTed(video: HTMLVideoElement | null): Promise<{ cues: Cue[]; label: string } | null> {
  const talk = await loadTedTalk();
  if (!talk) return null;
  const rows = talk.cues.filter((c) => Number.isFinite(c.start) && c.text);
  if (!rows.length) return null;
  const duration = video && Number.isFinite(video.duration) && !tedAdShowing() ? video.duration : undefined;
  return { cues: rowsToCues(rows, duration), label: `TED · ${talk.speaker || talk.title}` };
}

function tedLines(): TranscriptLine[] {
  const talk = tedTalk();
  if (!talk) return [];
  return tedCueEls()
    .map((el) => {
      const cue = talk.cues[Number(el.dataset.cueIndex)];
      // The page may show a translation; the words to type are the speaker's own.
      const text = cue?.text || (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      return { el, start: cue?.start ?? Number.NaN, text, speakerShown: false };
    })
    .filter((r) => Number.isFinite(r.start));
}

async function openTedTranscript(): Promise<boolean> {
  const talk = await loadTedTalk();
  if (!talk) return false;
  if (!tedCueEls().length) openTedTranscriptButton()?.click();
  // TED draws the transcript in pieces: wait for every cue, or for the count to stop changing.
  let last = -1;
  let steady = 0;
  await waitFor(() => {
    const n = tedCueEls().length;
    steady = n && n === last ? steady + 1 : 0;
    last = n;
    return n >= talk.cues.length || steady >= 3 ? true : null;
  }, 6000);
  markTedSoundTags();
  return tedLines().length > 0;
}

// ---------------------------------------------------------------- entry

export async function detectSource(video: HTMLVideoElement | null): Promise<Source | null> {
  if (isTed()) {
    const ted = await cuesFromTed(video).catch(() => null);
    if (ted) return { kind: 'ted', ...ted };
  }
  if (isYouTube()) {
    const id = youTubeVideoId();
    if (id) {
      const api = await cuesFromYouTubeApi(id).catch(() => null);
      if (api) return { kind: 'youtube', ...api };
      const panel = await cuesFromYouTubePanel(video).catch(() => null);
      if (panel) return { kind: 'youtube', ...panel };
    }
  }
  if (isStream()) {
    const stream = await cuesFromStream().catch(() => null);
    if (stream) return { kind: 'stream', cues: stream.cues, label: stream.label };
  }
  if (isTeams()) {
    const teams = await cuesFromTeams().catch(() => null);
    if (teams) return { kind: 'stream', cues: teams.cues, label: teams.label };
  }
  if (video) {
    const tracks = await cuesFromTracks(video).catch(() => null);
    if (tracks) return { kind: 'captions', ...tracks };
  }
  if (isLoom()) {
    const list = await cuesFromLoomList(video).catch(() => null);
    if (list) return { kind: 'loom', ...list };
  }
  return null;
}

/** One line of the transcript the site itself shows next to the video. */
export interface TranscriptLine {
  /** The element holding the words (blurred, or swapped for blanks). */
  el: HTMLElement;
  start: number;
  /** When it is known (Teams); otherwise a line runs until the next one starts. */
  end?: number;
  /** The site's own id for the line, when it has one (Teams). */
  id?: string;
  text: string;
  speaker?: string;
  /** The speaker's name is printed on this line (a new speaker starts here). */
  speakerShown: boolean;
}

/**
 * Transcript rows the site shows next to the video, with their start times,
 * so a row can be un-blurred once dictated, or turned into blanks to type in.
 */
export function transcriptLines(): TranscriptLine[] {
  if (isLoom()) {
    let speaker: string | undefined;
    return loomRowEls()
      .map((row) => {
        const r = loomRow(row);
        speaker = r.speaker ?? speaker;
        return { el: r.textEl!, start: r.start, text: r.text, speaker, speakerShown: !!r.speaker };
      })
      .filter((r) => r.el && Number.isFinite(r.start));
  }
  if (isYouTube()) {
    return ytPanelRows()
      .map((row) => {
        const { start, textEl } = ytRow(row);
        return { el: textEl!, start, text: (textEl?.textContent ?? '').replace(/\s+/g, ' ').trim(), speakerShown: false };
      })
      .filter((r) => r.el && Number.isFinite(r.start));
  }
  if (isTed()) return tedLines();
  return [];
}

export const visibleTranscriptRows = transcriptLines;

/** Open the site's transcript list (Loom's tab, YouTube's panel, TED's transcript) if it has one. */
export async function openSiteTranscript(): Promise<boolean> {
  if (isLoom()) return openLoomTranscript();
  if (isYouTube()) return openYouTubeTranscriptPanel().catch(() => false);
  if (isTed()) return openTedTranscript().catch(() => false);
  return false;
}
