/**
 * Runs the YouTube transcript copy / save flow against the clicked tab.
 *
 * The injected functions below (`readYouTubeCaptionContext`, `fetchTextInPage`,
 * `fetchCaptionBodyInPage`, `downloadTextInPage`, `showToastInPage`) are passed
 * to `chrome.scripting.executeScript({ func })`, so each one is completely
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
  type YouTubePotParams,
  type YouTubeSelectedTrack,
  type YouTubeTracklistEntry,
  type YouTubeTranscriptAction,
} from './youtube-transcript';

export const TOAST_ID = 'nanatsudougu-youtube-transcript-toast';

export interface YouTubePageContext {
  pageUrl: string;
  pageTitle: string;
  videoId: string | null;
  rawPlayerResponse: unknown;
  selectedTrack: YouTubeSelectedTrack | null;
  tracklist: YouTubeTracklistEntry[];
  potParams: YouTubePotParams | null;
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

  let potParams: YouTubePotParams | null = null;
  if (videoId && typeof performance?.getEntriesByType === 'function') {
    const entries = performance.getEntriesByType('resource');
    for (let index = entries.length - 1; index >= 0; index--) {
      const name = entries[index]?.name;
      if (!name || !name.includes('/api/timedtext')) continue;
      try {
        const parsed = new URL(name);
        if (parsed.searchParams.get('v') !== videoId) continue;
        const pot = parsed.searchParams.get('pot');
        if (!pot) continue;
        const potc = parsed.searchParams.get('potc') ?? undefined;
        potParams = potc ? { pot, potc } : { pot };
        break;
      } catch {
        // Ignore malformed resource names.
      }
    }
  }

  return {
    pageUrl,
    pageTitle,
    videoId,
    rawPlayerResponse,
    selectedTrack,
    tracklist,
    potParams,
  };
}

/**
 * Injected into the tab to fetch same-origin page HTML when SPA navigation left
 * the in-memory player response stale or absent. Self-contained.
 */
export async function fetchTextInPage(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

/**
 * Injected into the tab to fetch the first valid non-empty caption payload from
 * candidate timedtext URLs (handling empty PO-token responses and format
 * fallbacks in one round trip). Self-contained.
 */
export async function fetchCaptionBodyInPage(urls: string[]): Promise<CaptionFetchResult> {
  const tryIndex = async (index: number): Promise<CaptionFetchResult> => {
    if (index >= urls.length) return { ok: false };
    const url = urls[index];
    try {
      const response = await fetch(url, { credentials: 'include' });
      if (response.ok) {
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
          } else if (
            body.startsWith('<') &&
            !/^<!doctype\s+html|^<html\b/i.test(body) &&
            /<(?:transcript|timedtext)\b/i.test(body)
          ) {
            return { ok: true, body };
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

/**
 * Execute either the copy or save action for the current YouTube video tab.
 * Both actions use the exact same resolved transcript text and never mutate
 * the clipboard or download an empty file when captions are missing or fail.
 */
export async function handleYouTubeTranscriptAction(
  action: YouTubeTranscriptAction,
  tab: ClickedTabInfo | undefined,
  pageUrl?: string,
): Promise<void> {
  const tabId = tab?.id;
  if (tabId === undefined) return;

  let context: YouTubePageContext | undefined;
  try {
    context = await runInTab(tabId, 'MAIN', readYouTubeCaptionContext);
  } catch (error) {
    console.error('[nanatsudougu] failed to read YouTube caption context', error);
    return;
  }

  const resolvedUrl = context?.pageUrl || tab?.url || pageUrl;
  const videoId = context?.videoId ?? extractYouTubeVideoId(resolvedUrl);
  if (!context || !resolvedUrl || !videoId) {
    await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  const inlineResponse = normalizePlayerResponse(context.rawPlayerResponse);
  let playerResponse = inlineResponse?.videoId === videoId ? inlineResponse : null;

  if (!playerResponse) {
    let html: string | null | undefined;
    try {
      html = await runInTab(tabId, 'ISOLATED', fetchTextInPage, [resolvedUrl]);
    } catch (error) {
      console.error('[nanatsudougu] failed to fetch YouTube watch page', error);
      await notifyTab(tabId, t('youtube_transcript_failed'), true);
      return;
    }

    if (!html) {
      await notifyTab(tabId, t('youtube_transcript_failed'), true);
      return;
    }

    const fetchedResponse = extractPlayerResponseFromHtml(html);
    if (!fetchedResponse || (fetchedResponse.videoId && fetchedResponse.videoId !== videoId)) {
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

  const urls = buildCaptionFetchUrls(selected.track.baseUrl, resolvedUrl, {
    translationLanguageCode: selected.translationLanguageCode,
    potParams: context.potParams,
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
    await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  if (!fetched?.ok || !fetched.body) {
    await notifyTab(tabId, t('youtube_transcript_failed'), true);
    return;
  }

  const transcript = parseTranscript(fetched.body);
  if (!transcript) {
    await notifyTab(tabId, t('youtube_transcript_none'), true);
    return;
  }

  if (action === 'copy') {
    try {
      await writeToClipboard(transcript);
    } catch (error) {
      console.error('[nanatsudougu] failed to copy YouTube transcript', error);
      await notifyTab(tabId, t('youtube_transcript_copy_failed'), true);
      return;
    }
    await notifyTab(tabId, t('youtube_transcript_copied'), false);
    return;
  }

  const title =
    playerResponse.title ||
    cleanYouTubePageTitle(context.pageTitle) ||
    cleanYouTubePageTitle(tab?.title);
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
