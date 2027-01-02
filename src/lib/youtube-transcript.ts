/**
 * Pure logic for the YouTube transcript context menu actions.
 *
 * Everything that does not touch the page DOM or Chrome APIs lives here:
 * matching YouTube video URLs, extracting player responses from HTML after SPA
 * navigations, choosing the active / default / first caption track (including
 * auto-generated ASR tracks), parsing JSON3 and XML timedtext payloads into
 * timestamp-free text in spoken order, and building safe UTF-8 `.txt` filenames.
 */

export const COPY_YOUTUBE_TRANSCRIPT_MENU_ID = 'copy-youtube-transcript';
export const SAVE_YOUTUBE_TRANSCRIPT_MENU_ID = 'save-youtube-transcript';

/** Context menu patterns limited to YouTube video pages. */
export const YOUTUBE_VIDEO_URL_PATTERNS: readonly string[] = [
  'https://*.youtube.com/watch*',
  'https://*.youtube.com/shorts/*',
  'https://*.youtube.com/live/*',
];

/** Document contexts where right-clicking a YouTube video page shows the items. */
export const YOUTUBE_MENU_CONTEXTS = [
  'page',
  'frame',
  'selection',
  'link',
  'editable',
  'image',
  'video',
  'audio',
] as const;

export type YouTubeTranscriptAction = 'copy' | 'save';

export interface YouTubeCaptionTrack {
  baseUrl: string;
  languageCode: string;
  vssId?: string;
  kind?: string;
  name?: string;
  isTranslatable?: boolean;
}

export interface YouTubeAudioTrack {
  captionTrackIndices?: number[];
  defaultCaptionTrackIndex?: number;
  hasDefaultTrack?: boolean;
}

export interface YouTubePlayerResponse {
  videoId?: string;
  title?: string;
  captionTracks: YouTubeCaptionTrack[];
  audioTracks: YouTubeAudioTrack[];
  defaultAudioTrackIndex?: number;
}

export interface YouTubeSelectedTrack {
  vssId?: string;
  languageCode?: string;
  kind?: string;
  name?: string;
  translationLanguageCode?: string;
}

export interface YouTubeTracklistEntry {
  vssId?: string;
  languageCode?: string;
  kind?: string;
  name?: string;
  isDefault?: boolean;
}

export interface SelectedCaptionTrackResult {
  track: YouTubeCaptionTrack;
  translationLanguageCode?: string;
}

const DEFAULT_FILENAME_BASE = 'youtube-transcript';
const MAX_FILENAME_BASE_BYTES = 180;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const FORBIDDEN_FILENAME_CHARS = /[<>:"/\\|?*]/g;
const ATTR_T_PATTERN = /\bt\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const ATTR_START_PATTERN = /\bstart\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const utf8Encoder = new TextEncoder();

/** Map a context menu id to a YouTube transcript action, or `null` if unrelated. */
export function youtubeTranscriptAction(
  menuItemId: string | number,
): YouTubeTranscriptAction | null {
  if (menuItemId === COPY_YOUTUBE_TRANSCRIPT_MENU_ID) return 'copy';
  if (menuItemId === SAVE_YOUTUBE_TRANSCRIPT_MENU_ID) return 'save';
  return null;
}

function isYouTubeHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'youtube.com' ||
    (lower.endsWith('.youtube.com') &&
      lower.length > '.youtube.com'.length &&
      !lower.startsWith('.') &&
      !lower.includes('..'))
  );
}

function isAllowedCaptionParsedUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.port !== '') return false;
  if (!isYouTubeHost(parsed.hostname)) return false;
  return parsed.pathname === '/api/timedtext';
}

/** Allow only HTTPS YouTube `/api/timedtext` endpoints without credentials or custom ports. */
export function isAllowedCaptionUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return isAllowedCaptionParsedUrl(parsed);
}

/**
 * Extract the current video id from a YouTube watch, shorts, or live URL.
 * Returns `null` on non-video pages or non-YouTube hosts.
 */
export function extractYouTubeVideoId(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!isYouTubeHost(parsed.hostname)) return null;

  const path = parsed.pathname.replace(/\/+$/, '');
  if (path === '/watch') {
    const id = parsed.searchParams.get('v')?.trim();
    return id ? id : null;
  }

  const segments = path.split('/').filter(Boolean);
  if (segments.length >= 2 && (segments[0] === 'shorts' || segments[0] === 'live')) {
    const id = segments[1]?.trim();
    return id ? id : null;
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTrackName(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw || undefined;
  if (!isRecord(raw)) return undefined;
  if (typeof raw.simpleText === 'string' && raw.simpleText) return raw.simpleText;
  if (Array.isArray(raw.runs)) {
    const joined = raw.runs
      .map((run) => (isRecord(run) && typeof run.text === 'string' ? run.text : ''))
      .join('');
    return joined || undefined;
  }
  return undefined;
}

/** Normalize a raw YouTube `playerResponse` object into the slice we use. */
export function normalizePlayerResponse(raw: unknown): YouTubePlayerResponse | null {
  if (!isRecord(raw)) return null;

  const videoDetails = isRecord(raw.videoDetails) ? raw.videoDetails : undefined;
  const videoId =
    typeof videoDetails?.videoId === 'string' && videoDetails.videoId
      ? videoDetails.videoId
      : undefined;
  const title =
    typeof videoDetails?.title === 'string' && videoDetails.title ? videoDetails.title : undefined;

  const captions = isRecord(raw.captions) ? raw.captions : undefined;
  const renderer = isRecord(captions?.playerCaptionsTracklistRenderer)
    ? captions.playerCaptionsTracklistRenderer
    : undefined;

  const rawTracks = Array.isArray(renderer?.captionTracks) ? renderer.captionTracks : [];
  const captionTracks: YouTubeCaptionTrack[] = [];
  for (const item of rawTracks) {
    if (!isRecord(item)) continue;
    const baseUrl = typeof item.baseUrl === 'string' ? item.baseUrl.trim() : '';
    const languageCode = typeof item.languageCode === 'string' ? item.languageCode.trim() : '';
    if (!baseUrl || !languageCode) continue;

    const vssId =
      typeof item.vssId === 'string' && item.vssId
        ? item.vssId
        : typeof item.vss_id === 'string' && item.vss_id
          ? item.vss_id
          : undefined;
    const kind = typeof item.kind === 'string' && item.kind ? item.kind : undefined;
    const name = readTrackName(item.name);
    const isTranslatable =
      typeof item.isTranslatable === 'boolean' ? item.isTranslatable : undefined;

    captionTracks.push({ baseUrl, languageCode, vssId, kind, name, isTranslatable });
  }

  const rawAudioTracks = Array.isArray(renderer?.audioTracks) ? renderer.audioTracks : [];
  const audioTracks: YouTubeAudioTrack[] = [];
  for (const item of rawAudioTracks) {
    if (!isRecord(item)) continue;
    const captionTrackIndices = Array.isArray(item.captionTrackIndices)
      ? item.captionTrackIndices.filter(
          (index): index is number => typeof index === 'number' && Number.isInteger(index),
        )
      : undefined;
    const defaultCaptionTrackIndex =
      typeof item.defaultCaptionTrackIndex === 'number' &&
      Number.isInteger(item.defaultCaptionTrackIndex)
        ? item.defaultCaptionTrackIndex
        : undefined;
    const hasDefaultTrack =
      typeof item.hasDefaultTrack === 'boolean' ? item.hasDefaultTrack : undefined;

    audioTracks.push({ captionTrackIndices, defaultCaptionTrackIndex, hasDefaultTrack });
  }

  const defaultAudioTrackIndex =
    typeof renderer?.defaultAudioTrackIndex === 'number' &&
    Number.isInteger(renderer.defaultAudioTrackIndex)
      ? renderer.defaultAudioTrackIndex
      : undefined;

  if (!videoId && !title && captionTracks.length === 0 && audioTracks.length === 0) return null;

  return { videoId, title, captionTracks, audioTracks, defaultAudioTrackIndex };
}

/**
 * Find the balanced `{...}` JSON object starting at `openBraceIndex`, respecting
 * string literals and escape sequences so titles containing `}` or `;` do not
 * break extraction.
 */
function sliceBalancedJsonObject(source: string, openBraceIndex: number): string | null {
  if (source[openBraceIndex] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = openBraceIndex; index < source.length; index++) {
    const ch = source[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(openBraceIndex, index + 1);
    }
  }
  return null;
}

const PLAYER_RESPONSE_ASSIGNMENT =
  /(?:(?:var|let|const)\s+ytInitialPlayerResponse|window(?:\.ytInitialPlayerResponse|\[['"]ytInitialPlayerResponse['"]\])|\bytInitialPlayerResponse)\s*=\s*/g;

/** Extract `ytInitialPlayerResponse` from a YouTube video page's HTML. */
export function extractPlayerResponseFromHtml(html: string): YouTubePlayerResponse | null {
  PLAYER_RESPONSE_ASSIGNMENT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAYER_RESPONSE_ASSIGNMENT.exec(html)) !== null) {
    const start = match.index + match[0].length;
    const jsonText = sliceBalancedJsonObject(html, start);
    if (!jsonText) continue;
    try {
      const normalized = normalizePlayerResponse(JSON.parse(jsonText));
      if (normalized) return normalized;
    } catch {
      // Keep scanning in case an earlier mention was inside text or malformed.
    }
  }
  return null;
}

function isAsrKind(kind: string | undefined): boolean {
  return kind === 'asr';
}

function matchTrack(
  tracks: readonly YouTubeCaptionTrack[],
  candidate: { vssId?: string; languageCode?: string; kind?: string; name?: string },
): YouTubeCaptionTrack | null {
  const vssId = candidate.vssId?.trim();
  if (vssId) {
    const byVss = tracks.find((track) => track.vssId === vssId);
    if (byVss) return byVss;
  }

  const languageCode = candidate.languageCode?.trim();
  if (!languageCode) return null;

  const langMatches = tracks.filter(
    (track) => track.languageCode.toLowerCase() === languageCode.toLowerCase(),
  );
  if (langMatches.length === 0) return null;

  const wantAsr = isAsrKind(candidate.kind);
  const kindMatches =
    candidate.kind !== undefined
      ? langMatches.filter((track) => isAsrKind(track.kind) === wantAsr)
      : langMatches;
  const pool = kindMatches.length > 0 ? kindMatches : langMatches;

  const name = candidate.name?.trim();
  if (name) {
    const byName = pool.find((track) => track.name?.trim() === name);
    if (byName) return byName;
  }

  return pool[0];
}

/**
 * Pick the caption track to fetch:
 * 1. Currently selected track in the player (respecting automatic translation if active)
 * 2. Default caption track (from `audioTracks` or `tracklist`)
 * 3. First available caption track (including auto-generated ASR tracks)
 */
export function selectCaptionTrack(
  response: Pick<YouTubePlayerResponse, 'captionTracks' | 'audioTracks' | 'defaultAudioTrackIndex'>,
  selectedTrack?: YouTubeSelectedTrack | null,
  tracklist?: readonly YouTubeTracklistEntry[] | null,
): SelectedCaptionTrackResult | null {
  const { captionTracks, audioTracks, defaultAudioTrackIndex } = response;
  if (captionTracks.length === 0) return null;

  // 1. Currently selected track in the player.
  if (selectedTrack && (selectedTrack.vssId || selectedTrack.languageCode)) {
    const matched = matchTrack(captionTracks, selectedTrack);
    if (matched) {
      const tlang = selectedTrack.translationLanguageCode?.trim();
      const translationLanguageCode =
        tlang &&
        tlang.toLowerCase() !== matched.languageCode.toLowerCase() &&
        matched.isTranslatable !== false
          ? tlang
          : undefined;
      return { track: matched, translationLanguageCode };
    }
  }

  // 2. Default track announced by audioTracks.
  const audioTrack =
    defaultAudioTrackIndex !== undefined &&
    defaultAudioTrackIndex >= 0 &&
    defaultAudioTrackIndex < audioTracks.length
      ? audioTracks[defaultAudioTrackIndex]
      : (audioTracks.find(
          (item) => item.hasDefaultTrack && item.defaultCaptionTrackIndex !== undefined,
        ) ?? audioTracks.find((item) => item.defaultCaptionTrackIndex !== undefined));

  const defaultIndex = audioTrack?.defaultCaptionTrackIndex;
  if (defaultIndex !== undefined && defaultIndex >= 0 && defaultIndex < captionTracks.length) {
    return { track: captionTracks[defaultIndex] };
  }

  // 2b. Default track marked in the player's tracklist.
  const defaultEntry = tracklist?.find((entry) => entry.isDefault);
  if (defaultEntry) {
    const matched = matchTrack(captionTracks, defaultEntry);
    if (matched) return { track: matched };
  }

  // 3. First available track.
  return { track: captionTracks[0] };
}

function withParams(
  base: URL,
  params: Record<string, string | undefined>,
  originOverride?: string,
): string {
  const next = new URL(base.href);
  if (originOverride) {
    const target = new URL(originOverride);
    next.protocol = target.protocol;
    next.host = target.host;
  }
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) next.searchParams.delete(key);
    else next.searchParams.set(key, value);
  }
  return next.href;
}

/**
 * Build candidate URLs for fetching the selected caption track in priority order.
 * Prefers JSON3 (rich UTF-8 without HTML entities) and falls back to XML. When
 * the current page is on a sibling YouTube subdomain (e.g. `m.youtube.com` while
 * `baseUrl` points at `www.youtube.com`), tries the same-origin variant first so
 * page-context `fetch` stays same-origin.
 */
export function buildCaptionFetchUrls(
  baseUrl: string,
  pageUrl: string,
  options: {
    translationLanguageCode?: string;
  } = {},
): string[] {
  let parsedBase: URL;
  let parsedPage: URL;
  try {
    parsedPage = new URL(pageUrl);
    parsedBase = new URL(baseUrl, parsedPage);
  } catch {
    return [];
  }

  if (!isAllowedCaptionParsedUrl(parsedBase)) return [];

  if (options.translationLanguageCode) {
    parsedBase.searchParams.set('tlang', options.translationLanguageCode);
  }

  const canUsePageOrigin =
    parsedPage.protocol === 'https:' &&
    parsedPage.username === '' &&
    parsedPage.password === '' &&
    parsedPage.port === '' &&
    isYouTubeHost(parsedPage.hostname);

  const sameOriginOverride =
    canUsePageOrigin && parsedBase.origin !== parsedPage.origin ? parsedPage.origin : undefined;

  const origins: Array<string | undefined> = sameOriginOverride
    ? [sameOriginOverride, undefined]
    : [undefined];

  const seen = new Set<string>();
  const urls: string[] = [];
  const push = (url: string) => {
    if (!isAllowedCaptionUrl(url) || seen.has(url)) return;
    seen.add(url);
    urls.push(url);
  };

  for (const origin of origins) {
    push(withParams(parsedBase, { fmt: 'json3' }, origin));
    push(withParams(parsedBase, { fmt: 'srv3' }, origin));
    push(withParams(parsedBase, { fmt: undefined }, origin));
  }

  return urls;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Decode standard XML / HTML entities without touching DOM APIs (worker-safe). */
export function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
    (whole, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : whole;
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : whole;
      }
      return NAMED_ENTITIES[(named ?? '').toLowerCase()] ?? whole;
    },
  );
}

function normalizeCueText(raw: string): string {
  const lines = raw
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);
  return lines.join('\n');
}

interface Cue {
  orderMs: number;
  index: number;
  text: string;
}

function sortCues(cues: readonly Cue[]): Cue[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target lacks Array#toSorted; copy preserves immutability
  return [...cues].sort((a, b) => a.orderMs - b.orderMs || a.index - b.index);
}

function formatCues(cues: readonly Cue[]): string | null {
  if (cues.length === 0) return null;
  return sortCues(cues)
    .map((cue) => cue.text)
    .join('\n');
}

/** Parse a YouTube `fmt=json3` payload into timestamp-free text in spoken order. */
export function parseJson3Transcript(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.events)) return null;

  const cues: Cue[] = [];
  let lastOrderMs = 0;

  for (let index = 0; index < parsed.events.length; index++) {
    const event = parsed.events[index];
    if (!isRecord(event) || !Array.isArray(event.segs)) continue;

    const orderMs =
      typeof event.tStartMs === 'number' && Number.isFinite(event.tStartMs)
        ? event.tStartMs
        : lastOrderMs;
    lastOrderMs = orderMs;

    const joined = event.segs
      .map((seg) => (isRecord(seg) && typeof seg.utf8 === 'string' ? seg.utf8 : ''))
      .join('');
    const text = normalizeCueText(joined);
    if (!text) continue;

    cues.push({ orderMs, index, text });
  }

  return formatCues(cues);
}

function readNumericAttribute(attrs: string, pattern: RegExp): number | null {
  const match = pattern.exec(attrs);
  if (!match) return null;
  const value = Number.parseFloat(match[1] ?? match[2] ?? '');
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse a well-formed YouTube timedtext XML payload (`<transcript><text>` or
 * `<timedtext><body><p><s>`) without relying on `DOMParser`. Rejects HTML,
 * other XML document types, and truncated or malformed XML.
 */
export function parseXmlTranscript(raw: string): string | null {
  const source = raw.trim();
  if (!source.startsWith('<')) return null;

  const len = source.length;
  let pos = 0;

  const skipWhitespace = () => {
    while (pos < len && /\s/.test(source[pos])) pos++;
  };

  // Allow optional leading XML declaration and comments only.
  let seenXmlDecl = false;
  while (pos < len) {
    skipWhitespace();
    if (source.startsWith('<!--', pos)) {
      const end = source.indexOf('-->', pos + 4);
      if (end === -1) return null;
      pos = end + 3;
    } else if (!seenXmlDecl && source.startsWith('<?xml', pos)) {
      const afterDecl = source[pos + 5];
      if (afterDecl !== '?' && !/\s/.test(afterDecl ?? '')) return null;
      const end = source.indexOf('?>', pos + 5);
      if (end === -1) return null;
      pos = end + 2;
      seenXmlDecl = true;
    } else {
      break;
    }
  }

  if (pos >= len || source[pos] !== '<') return null;

  const stack: string[] = [];
  let rootName: 'transcript' | 'timedtext' | null = null;

  const cues: Cue[] = [];
  let lastOrderMs = 0;
  let cueIndex = 0;

  let cueDepth: number | null = null;
  let cueOrderMs = 0;
  let cueBuf: string[] = [];

  const pushText = (text: string) => {
    if (cueDepth === null || !text) return;
    cueBuf.push(text);
  };

  const finishCue = () => {
    const text = normalizeCueText(cueBuf.join(''));
    if (text) cues.push({ orderMs: cueOrderMs, index: cueIndex, text });
    cueIndex++;
    cueDepth = null;
    cueBuf = [];
  };

  while (pos < len) {
    if (source[pos] !== '<') {
      if (stack.length === 0) {
        if (!/\s/.test(source[pos])) return null;
        pos++;
        continue;
      }
      const nextTag = source.indexOf('<', pos);
      if (nextTag === -1) return null;
      const rawText = source.slice(pos, nextTag);
      if (cueDepth !== null) pushText(decodeHtmlEntities(rawText));
      pos = nextTag;
      continue;
    }

    if (source.startsWith('<!--', pos)) {
      const end = source.indexOf('-->', pos + 4);
      if (end === -1) return null;
      pos = end + 3;
      continue;
    }

    if (source.startsWith('<![CDATA[', pos)) {
      if (stack.length === 0) return null;
      const end = source.indexOf(']]>', pos + 9);
      if (end === -1) return null;
      if (cueDepth !== null) pushText(source.slice(pos + 9, end));
      pos = end + 3;
      continue;
    }

    if (source.startsWith('<!', pos) || source.startsWith('<?', pos)) {
      return null;
    }

    const isClose = source[pos + 1] === '/';
    let cursor = pos + (isClose ? 2 : 1);
    const nameStart = cursor;
    while (cursor < len && /[A-Za-z0-9_.:-]/.test(source[cursor])) cursor++;
    const tagName = source.slice(nameStart, cursor);
    if (!tagName || !/^[A-Za-z_]/.test(tagName)) return null;

    if (isClose) {
      while (cursor < len && /\s/.test(source[cursor])) cursor++;
      if (cursor >= len || source[cursor] !== '>') return null;
      if (stack.length === 0 || stack[stack.length - 1] !== tagName) return null;

      if (cueDepth !== null && stack.length === cueDepth) {
        finishCue();
      }

      stack.pop();
      pos = cursor + 1;
      continue;
    }

    if (
      cursor < len &&
      source[cursor] !== '>' &&
      source[cursor] !== '/' &&
      !/\s/.test(source[cursor])
    ) {
      return null;
    }

    if (rootName !== null && stack.length === 0) return null;
    if (rootName === null) {
      if (tagName !== 'transcript' && tagName !== 'timedtext') return null;
      rootName = tagName;
    }

    const attrsStart = cursor;
    let quote: string | null = null;
    let selfClosing = false;
    while (cursor < len) {
      const ch = source[cursor];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '<') {
        return null;
      } else if (ch === '/') {
        if (source[cursor + 1] !== '>') return null;
        selfClosing = true;
        cursor++;
        break;
      } else if (ch === '>') {
        break;
      }
      cursor++;
    }
    if (quote !== null || cursor >= len || source[cursor] !== '>') return null;

    const attrs = source.slice(attrsStart, selfClosing ? cursor - 1 : cursor);

    if (!selfClosing) {
      stack.push(tagName);
      if (
        cueDepth === null &&
        rootName === 'transcript' &&
        tagName === 'text' &&
        stack.length === 2
      ) {
        const startSec = readNumericAttribute(attrs, ATTR_START_PATTERN);
        cueOrderMs = startSec !== null ? Math.round(startSec * 1000) : lastOrderMs;
        lastOrderMs = cueOrderMs;
        cueDepth = stack.length;
      } else if (
        cueDepth === null &&
        rootName === 'timedtext' &&
        tagName === 'p' &&
        stack.includes('body')
      ) {
        const tMs = readNumericAttribute(attrs, ATTR_T_PATTERN);
        cueOrderMs = tMs ?? lastOrderMs;
        lastOrderMs = cueOrderMs;
        cueDepth = stack.length;
      }
    }

    pos = cursor + 1;
  }

  if (rootName === null || stack.length !== 0) return null;

  return formatCues(cues);
}

/** Parse either a JSON3 or XML timedtext response into the final transcript body. */
export function parseTranscript(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return parseJson3Transcript(trimmed);
  if (trimmed.startsWith('<')) return parseXmlTranscript(trimmed);
  return null;
}

/** Strip YouTube's unread badge prefix `(3) ` and trailing ` - YouTube` from a tab title. */
export function cleanYouTubePageTitle(rawTitle: string | undefined): string {
  if (!rawTitle) return '';
  let title = rawTitle.trim();
  title = title.replace(/^\(\d+\)\s+/, '');
  title = title.replace(/\s*-\s*YouTube$/i, '').trim();
  if (title.toLowerCase() === 'youtube') return '';
  return title;
}

/** Truncate to at most `maxBytes` UTF-8 bytes on whole Unicode code point boundaries. */
function truncateUtf8Bytes(input: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const ch of input) {
    const length = utf8Encoder.encode(ch).length;
    if (bytes + length > maxBytes) break;
    bytes += length;
    result += ch;
  }
  return result;
}

function replaceAsciiControlChars(input: string): string {
  let out = '';
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index);
    out += code <= 0x1f || code === 0x7f ? ' ' : input[index];
  }
  return out;
}

/** Turn an arbitrary video title into a cross-platform safe filename stem (without `.txt`). */
export function sanitizeFilenameBase(rawTitle: string | undefined): string {
  if (!rawTitle) return DEFAULT_FILENAME_BASE;

  let base = replaceAsciiControlChars(rawTitle)
    // Replace path separators and Windows-forbidden characters.
    .replace(FORBIDDEN_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Leading dots create hidden files on Unix; trailing dots/spaces fail on Windows.
  base = base.replace(/^[.\s]+|[.\s]+$/g, '');

  // Keep well under the 255-byte filesystem limit even with multibyte UTF-8 characters.
  base = truncateUtf8Bytes(base, MAX_FILENAME_BASE_BYTES).replace(/[.\s]+$/g, '');

  if (!base) return DEFAULT_FILENAME_BASE;
  if (WINDOWS_RESERVED_NAME.test(base)) base = base.replace(/^([^.]+)/, '$1_');

  return base;
}

/** Build the UTF-8 `.txt` filename for a video transcript. */
export function buildTranscriptFilename(rawTitle: string | undefined): string {
  const base = sanitizeFilenameBase(rawTitle);
  return `${base}.txt`;
}
