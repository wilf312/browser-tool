/**
 * Runs the YouTube transcript copy / save flow against the clicked tab.
 *
 * The injected functions below (`readCurrentPageUrlInPage`,
 * `readYouTubeCaptionContext`, `fetchTextInPage`, `fetchCaptionBodyInPage`,
 * `downloadTextInPage`, `showToastInPage`) are passed to
 * `chrome.scripting.executeScript({ func })`, so each one is completely
 * self-contained and never references module-level bindings or imports.
 *
 * Fetching captions and saving the UTF-8 `.txt` file inside the YouTube tab
 * keeps all requests same-origin and works under `activeTab` + `scripting`
 * without adding extra host or downloads permissions.
 */

import { writeToClipboard } from './clipboard';
import { t } from './i18n';
import {
  buildCaptionFetchUrls,
  buildTranscriptFilename,
  cleanYouTubePageTitle,
  extractPlayerResponseFromHtml,
  extractYouTubeVideoId,
  normalizePlayerResponse,
  parseTranscript,
  selectCaptionTrack,
  type YouTubeSelectedTrack,
  type YouTubeTracklistEntry,
  type YouTubeTranscriptAction,
} from './youtube-transcript';

export const TOAST_ID = 'nanatsudougu-youtube-transcript-toast';

export interface YouTubePageContext {
  pageUrl: string;
  pageTitle: string;
  panelText?: string;
  videoId: string | null;
  rawPlayerResponse: unknown;
  selectedTrack: YouTubeSelectedTrack | null;
  tracklist: YouTubeTracklistEntry[];
}

export interface CaptionFetchResult {
  ok: boolean;
  body?: string;
}

export interface ClickedTabInfo {
  id?: number;
  url?: string;
  title?: string;
}

/**
 * Injected into the tab's `ISOLATED` world to read the authoritative current
 * `location.href` without relying on page-world state. Self-contained.
 */
export function readCurrentPageUrlInPage(): string {
  return location.href;
}

/**
 * Injected into YouTube's `MAIN` world to read the live player state for the
 * currently displayed video. Must remain completely self-contained.
 */
export function readYouTubeCaptionContext(): YouTubePageContext {
  const pageUrl = location.href;
  const pageTitle = document.title;

  let videoId: string | null = null;
  try {
    const parsed = new URL(pageUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const path = parsed.pathname.replace(/\/+$/, '');
      if (path === '/watch') {
        const v = parsed.searchParams.get('v')?.trim();
        videoId = v ? v : null;
      } else {
        const segments = path.split('/').filter(Boolean);
        if (segments.length >= 2 && (segments[0] === 'shorts' || segments[0] === 'live')) {
          const id = segments[1]?.trim();
          videoId = id ? id : null;
        }
      }
    }
  } catch {
    videoId = null;
  }

  interface PlayerLike {
    getPlayerResponse?: () => unknown;
    getVideoData?: () => { video_id?: unknown } | undefined;
    getOption?: (moduleName: string, optionName: string) => unknown;
    querySelector?: (selector: string) => Element | null;
  }

  const candidates: PlayerLike[] = [];
  const pushCandidate = (candidate: unknown) => {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return;
    if (candidates.includes(candidate as PlayerLike)) return;
    candidates.push(candidate as PlayerLike);
  };

  pushCandidate(document.querySelector('ytd-reel-video-renderer[is-active] #shorts-player'));
  pushCandidate(document.getElementById('movie_player'));
  pushCandidate(document.getElementById('shorts-player'));
  const ytdPlayer = document.querySelector('ytd-player') as
    | (Element & { getPlayer?: () => unknown })
    | null;
  if (ytdPlayer && typeof ytdPlayer.getPlayer === 'function') {
    try {
      pushCandidate(ytdPlayer.getPlayer());
    } catch {
      // Ignore host getter failures.
    }
  }
  for (const element of document.querySelectorAll('.html5-video-player')) {
    pushCandidate(element);
  }

  let matchedPlayer: PlayerLike | null = null;
  let matchedResponse: unknown = null;

  for (const candidate of candidates) {
    let response: unknown;
    try {
      response =
        typeof candidate.getPlayerResponse === 'function'
          ? candidate.getPlayerResponse()
          : undefined;
    } catch {
      response = undefined;
    }

    let videoDataId: string | undefined;
    try {
      const data =
        typeof candidate.getVideoData === 'function' ? candidate.getVideoData() : undefined;
      if (
        typeof data === 'object' &&
        data !== null &&
        typeof data.video_id === 'string' &&
        data.video_id
      ) {
        videoDataId = data.video_id;
      }
    } catch {
      videoDataId = undefined;
    }

    const respObj =
      typeof response === 'object' && response !== null && !Array.isArray(response)
        ? (response as Record<string, unknown>)
        : null;
    const respDetails =
      respObj &&
      typeof respObj.videoDetails === 'object' &&
      respObj.videoDetails !== null &&
      !Array.isArray(respObj.videoDetails)
        ? (respObj.videoDetails as Record<string, unknown>)
        : null;
    const respVideoId = typeof respDetails?.videoId === 'string' ? respDetails.videoId : undefined;

    if (videoId && respVideoId === videoId) {
      matchedPlayer = candidate;
      matchedResponse = response;
      break;
    }
    if (videoId && !matchedPlayer && videoDataId === videoId) {
      matchedPlayer = candidate;
    }
  }

  let selectedTrack: YouTubeSelectedTrack | null = null;
  const tracklist: YouTubeTracklistEntry[] = [];

  if (matchedPlayer) {
    const subtitlesButton =
      typeof matchedPlayer.querySelector === 'function'
        ? matchedPlayer.querySelector('.ytp-subtitles-button')
        : null;
    const captionsExplicitlyOff = subtitlesButton?.getAttribute('aria-pressed') === 'false';

    if (typeof matchedPlayer.getOption === 'function') {
      if (!captionsExplicitlyOff) {
        for (const moduleName of ['captions', 'cc']) {
          try {
            const raw = matchedPlayer.getOption(moduleName, 'track');
            if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
            const rec = raw as Record<string, unknown>;
            const vssId =
              typeof rec.vssId === 'string' && rec.vssId
                ? rec.vssId
                : typeof rec.vss_id === 'string' && rec.vss_id
                  ? rec.vss_id
                  : undefined;
            const languageCode =
              typeof rec.languageCode === 'string' && rec.languageCode
                ? rec.languageCode
                : typeof rec.language_code === 'string' && rec.language_code
                  ? rec.language_code
                  : undefined;
            if (!vssId && !languageCode) continue;

            const kind = typeof rec.kind === 'string' ? rec.kind : undefined;
            const name =
              typeof rec.displayName === 'string' && rec.displayName
                ? rec.displayName
                : typeof rec.name === 'string' && rec.name
                  ? rec.name
                  : undefined;

            let translationLanguageCode: string | undefined;
            const tlang = rec.translationLanguage;
            if (typeof tlang === 'object' && tlang !== null && !Array.isArray(tlang)) {
              const tlangRec = tlang as Record<string, unknown>;
              if (typeof tlangRec.languageCode === 'string' && tlangRec.languageCode) {
                translationLanguageCode = tlangRec.languageCode;
              } else if (typeof tlangRec.language_code === 'string' && tlangRec.language_code) {
                translationLanguageCode = tlangRec.language_code;
              }
            } else if (typeof tlang === 'string' && tlang) {
              translationLanguageCode = tlang;
            }

            selectedTrack = { vssId, languageCode, kind, name, translationLanguageCode };
            break;
          } catch {
            // Try next caption module name.
          }
        }
      }

      for (const moduleName of ['captions', 'cc']) {
        try {
          const list = matchedPlayer.getOption(moduleName, 'tracklist');
          if (!Array.isArray(list)) continue;
          for (const entry of list) {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
            const rec = entry as Record<string, unknown>;
            const vssId =
              typeof rec.vssId === 'string' && rec.vssId
                ? rec.vssId
                : typeof rec.vss_id === 'string' && rec.vss_id
                  ? rec.vss_id
                  : undefined;
            const languageCode =
              typeof rec.languageCode === 'string' && rec.languageCode
                ? rec.languageCode
                : typeof rec.language_code === 'string' && rec.language_code
                  ? rec.language_code
                  : undefined;
            if (!vssId && !languageCode) continue;

            const kind = typeof rec.kind === 'string' ? rec.kind : undefined;
            const name =
              typeof rec.displayName === 'string' && rec.displayName
                ? rec.displayName
                : typeof rec.name === 'string' && rec.name
                  ? rec.name
                  : undefined;
            const isDefault =
              typeof rec.isDefault === 'boolean'
                ? rec.isDefault
                : typeof rec.is_default === 'boolean'
                  ? rec.is_default
                  : undefined;
            tracklist.push({ vssId, languageCode, kind, name, isDefault });
          }
          if (tracklist.length > 0) break;
        } catch {
          // Try next caption module name.
        }
      }
    }
  }

  let sourceResponse: unknown = matchedResponse;
  if (!sourceResponse && videoId) {
    const initial = Reflect.get(globalThis, 'ytInitialPlayerResponse');
    const initialObj =
      typeof initial === 'object' && initial !== null && !Array.isArray(initial)
        ? (initial as Record<string, unknown>)
        : null;
    const initialDetails =
      initialObj &&
      typeof initialObj.videoDetails === 'object' &&
      initialObj.videoDetails !== null &&
      !Array.isArray(initialObj.videoDetails)
        ? (initialObj.videoDetails as Record<string, unknown>)
        : null;
    if (typeof initialDetails?.videoId === 'string' && initialDetails.videoId === videoId) {
      sourceResponse = initial;
    }
  }

  // Project only the serializable slice we need so structured cloning never
  // trips on functions, DOM nodes, or large streaming payloads.
  let rawPlayerResponse: Record<string, unknown> | null = null;
  if (
    typeof sourceResponse === 'object' &&
    sourceResponse !== null &&
    !Array.isArray(sourceResponse)
  ) {
    const raw = sourceResponse as Record<string, unknown>;
    const details =
      typeof raw.videoDetails === 'object' &&
      raw.videoDetails !== null &&
      !Array.isArray(raw.videoDetails)
        ? (raw.videoDetails as Record<string, unknown>)
        : undefined;
    const captions =
      typeof raw.captions === 'object' && raw.captions !== null && !Array.isArray(raw.captions)
        ? (raw.captions as Record<string, unknown>)
        : undefined;
    const renderer =
      captions &&
      typeof captions.playerCaptionsTracklistRenderer === 'object' &&
      captions.playerCaptionsTracklistRenderer !== null &&
      !Array.isArray(captions.playerCaptionsTracklistRenderer)
        ? (captions.playerCaptionsTracklistRenderer as Record<string, unknown>)
        : undefined;

    const rawTracks = Array.isArray(renderer?.captionTracks) ? renderer.captionTracks : [];
    const captionTracks = rawTracks
      .filter(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null && !Array.isArray(item),
      )
      .map((item) => {
        let name: string | undefined;
        if (typeof item.name === 'string') {
          name = item.name;
        } else if (
          typeof item.name === 'object' &&
          item.name !== null &&
          !Array.isArray(item.name)
        ) {
          const nameObj = item.name as Record<string, unknown>;
          if (typeof nameObj.simpleText === 'string') {
            name = nameObj.simpleText;
          } else if (Array.isArray(nameObj.runs)) {
            name = nameObj.runs
              .map((run) =>
                typeof run === 'object' &&
                run !== null &&
                !Array.isArray(run) &&
                typeof (run as Record<string, unknown>).text === 'string'
                  ? ((run as Record<string, unknown>).text as string)
                  : '',
              )
              .join('');
          }
        }
        return {
          baseUrl: typeof item.baseUrl === 'string' ? item.baseUrl : '',
          languageCode: typeof item.languageCode === 'string' ? item.languageCode : '',
          vssId:
            typeof item.vssId === 'string'
              ? item.vssId
              : typeof item.vss_id === 'string'
                ? item.vss_id
                : undefined,
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          name,
          isTranslatable:
            typeof item.isTranslatable === 'boolean' ? item.isTranslatable : undefined,
        };
      });

    const rawAudio = Array.isArray(renderer?.audioTracks) ? renderer.audioTracks : [];
    const audioTracks = rawAudio
      .filter(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null && !Array.isArray(item),
      )
      .map((item) => ({
        captionTrackIndices: Array.isArray(item.captionTrackIndices)
          ? item.captionTrackIndices.filter((n): n is number => typeof n === 'number')
          : undefined,
        defaultCaptionTrackIndex:
          typeof item.defaultCaptionTrackIndex === 'number'
            ? item.defaultCaptionTrackIndex
            : undefined,
        hasDefaultTrack:
          typeof item.hasDefaultTrack === 'boolean' ? item.hasDefaultTrack : undefined,
      }));

    rawPlayerResponse = {
      videoDetails: {
        videoId: typeof details?.videoId === 'string' ? details.videoId : undefined,
        title: typeof details?.title === 'string' ? details.title : undefined,
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks,
          audioTracks,
          defaultAudioTrackIndex:
            typeof renderer?.defaultAudioTrackIndex === 'number'
              ? renderer.defaultAudioTrackIndex
              : undefined,
        },
      },
    };
  }

  // YouTube keeps collapsed panels in the DOM across watch-page navigations.
  const watch = document.querySelector('ytd-watch-flexy[video-id]');
  const panel = document.querySelector(
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"][visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]',
  );
  let panelText = '';
  if (
    panel &&
    !panel.closest('[hidden], [aria-hidden="true"]') &&
    (!watch || watch.getAttribute('video-id') === videoId) &&
    (matchedPlayer || watch)
  ) {
    const search = panel.querySelector<HTMLInputElement>('input');
    if (!search?.value.trim()) {
      const lines = panel.querySelectorAll<HTMLElement>(
        'ytd-transcript-segment-renderer .segment-text, yt-transcript-segment-view-model .yt-core-attributed-string',
      );
      panelText = Array.from(lines, (line) => (line.innerText ?? line.textContent).trim())
        .filter(Boolean)
        .join('\n');
    }
  }

  return {
    pageUrl,
    pageTitle,
    panelText,
    videoId,
    rawPlayerResponse,
    selectedTrack,
    tracklist,
  };
}

/**
 * Injected into the tab to fetch same-origin page HTML when SPA navigation left
 * the in-memory player response stale or absent. Self-contained.
 */
export async function fetchTextInPage(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      credentials: 'include',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

/**
 * Injected into the tab to fetch the first valid non-empty caption payload from
 * candidate HTTPS YouTube `/api/timedtext` URLs with `redirect: 'error'`,
 * rejecting HTML responses and truncated/malformed XML. Self-contained.
 */
export async function fetchCaptionBodyInPage(urls: string[]): Promise<CaptionFetchResult> {
  const tryIndex = async (index: number): Promise<CaptionFetchResult> => {
    if (index >= urls.length) return { ok: false };
    const url = urls[index];

    let allowed = false;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      const isYouTube =
        host === 'youtube.com' ||
        (host.endsWith('.youtube.com') &&
          host.length > '.youtube.com'.length &&
          !host.startsWith('.') &&
          !host.includes('..'));
      allowed =
        parsed.protocol === 'https:' &&
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.port === '' &&
        isYouTube &&
        parsed.pathname === '/api/timedtext';
    } catch {
      allowed = false;
    }
    if (!allowed) return tryIndex(index + 1);

    try {
      const response = await fetch(url, {
        credentials: 'include',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      const contentType = response.headers.get('content-type') ?? '';
      if (
        response.ok &&
        !response.redirected &&
        !/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)
      ) {
        const body = (await response.text()).trim();
        if (body) {
          const expectsJson = /[?&]fmt=json3(?:&|$)/.test(url);
          if (expectsJson) {
            if (body.startsWith('{')) {
              try {
                const parsed: unknown = JSON.parse(body);
                if (
                  typeof parsed === 'object' &&
                  parsed !== null &&
                  !Array.isArray(parsed) &&
                  Array.isArray((parsed as Record<string, unknown>).events)
                ) {
                  return { ok: true, body };
                }
              } catch {
                // Fall through to the next candidate.
              }
            }
          } else if (body.startsWith('<')) {
            const len = body.length;
            let pos = 0;
            let xmlValid = true;
            let seenXmlDecl = false;

            while (pos < len) {
              while (pos < len && /\s/.test(body[pos])) pos++;
              if (body.startsWith('<!--', pos)) {
                const end = body.indexOf('-->', pos + 4);
                if (end === -1) {
                  xmlValid = false;
                  break;
                }
                pos = end + 3;
              } else if (!seenXmlDecl && body.startsWith('<?xml', pos)) {
                const afterDecl = body[pos + 5];
                if (afterDecl !== '?' && !/\s/.test(afterDecl ?? '')) {
                  xmlValid = false;
                  break;
                }
                const end = body.indexOf('?>', pos + 5);
                if (end === -1) {
                  xmlValid = false;
                  break;
                }
                pos = end + 2;
                seenXmlDecl = true;
              } else {
                break;
              }
            }

            if (xmlValid && pos < len && body[pos] === '<') {
              const stack: string[] = [];
              let rootName: string | null = null;

              while (pos < len) {
                if (body[pos] !== '<') {
                  if (stack.length === 0) {
                    if (!/\s/.test(body[pos])) {
                      xmlValid = false;
                      break;
                    }
                    pos++;
                    continue;
                  }
                  const nextTag = body.indexOf('<', pos);
                  if (nextTag === -1) {
                    xmlValid = false;
                    break;
                  }
                  pos = nextTag;
                  continue;
                }

                if (body.startsWith('<!--', pos)) {
                  const end = body.indexOf('-->', pos + 4);
                  if (end === -1) {
                    xmlValid = false;
                    break;
                  }
                  pos = end + 3;
                  continue;
                }

                if (body.startsWith('<![CDATA[', pos)) {
                  if (stack.length === 0) {
                    xmlValid = false;
                    break;
                  }
                  const end = body.indexOf(']]>', pos + 9);
                  if (end === -1) {
                    xmlValid = false;
                    break;
                  }
                  pos = end + 3;
                  continue;
                }

                if (body.startsWith('<!', pos) || body.startsWith('<?', pos)) {
                  xmlValid = false;
                  break;
                }

                const isClose = body[pos + 1] === '/';
                let cursor = pos + (isClose ? 2 : 1);
                const nameStart = cursor;
                while (cursor < len && /[A-Za-z0-9_.:-]/.test(body[cursor])) cursor++;
                const tagName = body.slice(nameStart, cursor);
                if (!tagName || !/^[A-Za-z_]/.test(tagName)) {
                  xmlValid = false;
                  break;
                }

                if (isClose) {
                  while (cursor < len && /\s/.test(body[cursor])) cursor++;
                  if (
                    cursor >= len ||
                    body[cursor] !== '>' ||
                    stack.length === 0 ||
                    stack[stack.length - 1] !== tagName
                  ) {
                    xmlValid = false;
                    break;
                  }
                  stack.pop();
                  pos = cursor + 1;
                  continue;
                }

                if (
                  cursor < len &&
                  body[cursor] !== '>' &&
                  body[cursor] !== '/' &&
                  !/\s/.test(body[cursor])
                ) {
                  xmlValid = false;
                  break;
                }

                if (rootName !== null && stack.length === 0) {
                  xmlValid = false;
                  break;
                }
                if (rootName === null) {
                  if (tagName !== 'transcript' && tagName !== 'timedtext') {
                    xmlValid = false;
                    break;
                  }
                  rootName = tagName;
                }

                let quote: string | null = null;
                let selfClosing = false;
                while (cursor < len) {
                  const ch = body[cursor];
                  if (quote) {
                    if (ch === quote) quote = null;
                  } else if (ch === '"' || ch === "'") {
                    quote = ch;
                  } else if (ch === '<') {
                    xmlValid = false;
                    break;
                  } else if (ch === '/') {
                    if (body[cursor + 1] !== '>') {
                      xmlValid = false;
                      break;
                    }
                    selfClosing = true;
                    cursor++;
                    break;
                  } else if (ch === '>') {
                    break;
                  }
                  cursor++;
                }
                if (!xmlValid || quote !== null || cursor >= len || body[cursor] !== '>') {
                  xmlValid = false;
                  break;
                }
                if (!selfClosing) stack.push(tagName);
                pos = cursor + 1;
              }

              if (xmlValid && rootName !== null && stack.length === 0) {
                return { ok: true, body };
              }
            }
          }
        }
      }
    } catch {
      // Try the next candidate URL.
    }
    return tryIndex(index + 1);
  };

  return tryIndex(0);
}

/**
 * Injected into the tab to download a non-empty UTF-8 `.txt` file. Refuses to
 * create an empty file even if called directly. Self-contained.
 */
export function downloadTextInPage(filename: string, text: string): boolean {
  if (!text) return false;
  try {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    (document.body ?? document.documentElement).append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Injected into the tab to show a non-blocking Shadow DOM status/error toast
 * without using `innerHTML` (safe under YouTube's Trusted Types). Self-contained.
 */
export function showToastInPage(message: string, isError: boolean): void {
  const toastId = 'nanatsudougu-youtube-transcript-toast';
  const existing = document.getElementById(toastId);
  if (existing) {
    const previousTimer = Number(existing.dataset.dismissTimer);
    if (Number.isFinite(previousTimer)) clearTimeout(previousTimer);
    existing.remove();
  }

  const host = document.createElement('div');
  host.id = toastId;
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';

  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = [
    '.toast{box-sizing:border-box;max-width:340px;padding:12px 14px;border-radius:10px;',
    'background:#202124;color:#e8eaed;box-shadow:0 4px 16px rgb(0 0 0 / 35%);',
    'border-left:4px solid #8ab4f8;cursor:pointer;',
    'font:13px/1.5 system-ui,-apple-system,"Segoe UI","Hiragino Sans","Noto Sans JP",sans-serif;}',
    '.toast.error{border-left-color:#f28b82;}',
  ].join('');

  const box = document.createElement('div');
  box.className = isError ? 'toast error' : 'toast';
  box.setAttribute('role', isError ? 'alert' : 'status');
  box.setAttribute('aria-live', isError ? 'assertive' : 'polite');
  box.textContent = message;

  const dismiss = () => {
    const timer = Number(host.dataset.dismissTimer);
    if (Number.isFinite(timer)) clearTimeout(timer);
    host.remove();
  };

  box.addEventListener('click', dismiss);
  shadow.append(style, box);
  (document.body ?? document.documentElement).append(host);

  const dismissMs = isError ? 6000 : 4000;
  host.dataset.dismissTimer = String(setTimeout(dismiss, dismissMs));
}

async function runInTab<Args extends unknown[], Result>(
  tabId: number,
  world: 'MAIN' | 'ISOLATED',
  func: (...args: Args) => Result | Promise<Result>,
  args?: Args,
): Promise<Result | undefined> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func,
    ...(args !== undefined ? { args } : {}),
  });
  return results[0]?.result as Result | undefined;
}

async function notifyTab(tabId: number, message: string, isError: boolean): Promise<void> {
  try {
    await runInTab(tabId, 'ISOLATED', showToastInPage, [message, isError]);
  } catch (error) {
    console.error('[nanatsudougu] failed to show transcript notification', error);
  }
}

async function fetchTranscript(
  tabId: number,
  currentUrl: string,
  videoId: string,
  context: YouTubePageContext,
  isStaleCopy: () => boolean,
) {
  const inlineResponse = normalizePlayerResponse(context.rawPlayerResponse);
  let playerResponse = inlineResponse?.videoId === videoId ? inlineResponse : null;

  if (!playerResponse) {
    let html: string | null | undefined;
    try {
      html = await runInTab(tabId, 'ISOLATED', fetchTextInPage, [currentUrl]);
    } catch (error) {
      console.error('[nanatsudougu] failed to fetch YouTube watch page', error);
      if (!isStaleCopy()) await notifyTab(tabId, t('youtube_transcript_failed'), true);
      return;
    }

    if (isStaleCopy()) return;
    if (!html) {
      await notifyTab(tabId, t('youtube_transcript_failed'), true);
      return;
    }

    const fetchedResponse = extractPlayerResponseFromHtml(html);
    if (!fetchedResponse || fetchedResponse.videoId !== videoId) {
      await notifyTab(tabId, t('youtube_transcript_failed'), true);
      return;
    }
    playerResponse = fetchedResponse;
  }

  const selected = selectCaptionTrack(playerResponse, context.selectedTrack, context.tracklist);
  if (!selected) {
    await notifyTab(tabId, t('youtube_transcript_none'), true);
    return;
  }

  const urls = buildCaptionFetchUrls(selected.track.baseUrl, currentUrl, {
    translationLanguageCode: selected.translationLanguageCode,
  });
  if (urls.length === 0) {
    await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  let fetched: CaptionFetchResult | undefined;
  try {
    fetched = await runInTab(tabId, 'ISOLATED', fetchCaptionBodyInPage, [urls]);
  } catch (error) {
    console.error('[nanatsudougu] failed to fetch YouTube captions', error);
    if (!isStaleCopy()) await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  if (isStaleCopy()) return;
  if (!fetched?.ok || !fetched.body) {
    await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  const transcript = parseTranscript(fetched.body) ?? undefined;
  if (!transcript) {
    await notifyTab(tabId, t('youtube_transcript_none'), true);
    return;
  }

  return { transcript, title: playerResponse.title };
}

/**
 * Execute either the copy or save action for the current YouTube video tab.
 * Both actions use the exact same resolved transcript text and never mutate
 * the clipboard or download an empty file when captions are missing or fail.
 */
export async function handleYouTubeTranscriptAction(
  action: YouTubeTranscriptAction,
  tab: ClickedTabInfo | undefined,
  pageUrl?: string,
  isCurrentCopy: () => boolean = () => true,
): Promise<void> {
  const isStaleCopy = () => action === 'copy' && !isCurrentCopy();
  const tabId = tab?.id;
  if (tabId === undefined) return;

  const clickedUrl = pageUrl !== undefined ? pageUrl : tab?.url;
  const videoId = extractYouTubeVideoId(clickedUrl);
  if (!clickedUrl || !videoId) {
    if (!isStaleCopy()) await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  let currentUrl: string | undefined;
  try {
    currentUrl = await runInTab(tabId, 'ISOLATED', readCurrentPageUrlInPage);
  } catch (error) {
    console.error('[nanatsudougu] failed to read YouTube page URL', error);
    if (!isStaleCopy()) await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  if (isStaleCopy()) return;
  if (!currentUrl || extractYouTubeVideoId(currentUrl) !== videoId) {
    return;
  }

  let context: YouTubePageContext | undefined;
  try {
    context = await runInTab(tabId, 'MAIN', readYouTubeCaptionContext);
  } catch (error) {
    console.error('[nanatsudougu] failed to read YouTube caption context', error);
    if (!isStaleCopy()) await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  if (isStaleCopy()) return;
  if (!context) {
    await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  if (extractYouTubeVideoId(context.pageUrl) !== videoId || context.videoId !== videoId) {
    return;
  }

  const result = context.panelText?.trim()
    ? { transcript: context.panelText.trim(), title: undefined }
    : await fetchTranscript(tabId, currentUrl, videoId, context, isStaleCopy);
  if (!result || isStaleCopy()) return;
  const { transcript, title: videoTitle } = result;

  let latestUrl: string | undefined;
  try {
    latestUrl = await runInTab(tabId, 'ISOLATED', readCurrentPageUrlInPage);
  } catch (error) {
    console.error('[nanatsudougu] failed to re-check YouTube page URL', error);
    return;
  }

  if (isStaleCopy()) return;
  if (extractYouTubeVideoId(latestUrl) !== videoId) {
    return;
  }

  if (action === 'copy') {
    if (isStaleCopy()) return;
    try {
      await writeToClipboard(transcript);
    } catch (error) {
      console.error('[nanatsudougu] failed to copy YouTube transcript', error);
      if (!isStaleCopy()) await notifyTab(tabId, t('youtube_transcript_copy_failed'), true);
      return;
    }
    if (isStaleCopy()) return;
    await notifyTab(tabId, t('youtube_transcript_copied'), false);
    return;
  }

  const title =
    videoTitle || cleanYouTubePageTitle(context.pageTitle) || cleanYouTubePageTitle(tab?.title);
  const filename = buildTranscriptFilename(title);

  try {
    const saved = await runInTab(tabId, 'ISOLATED', downloadTextInPage, [filename, transcript]);
    if (!saved) throw new Error('the page could not start the transcript download');
  } catch (error) {
    console.error('[nanatsudougu] failed to save YouTube transcript', error);
    await notifyTab(tabId, t('youtube_transcript_save_failed'), true);
    return;
  }

  await notifyTab(tabId, t('youtube_transcript_saved'), false);
}
