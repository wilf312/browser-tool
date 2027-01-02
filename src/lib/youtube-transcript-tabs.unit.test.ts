import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeChrome, uninstallFakeChrome, type FakeChrome } from '../../tests/fake-chrome';
import { COPY_MESSAGE_TYPE } from './clipboard';
import {
  TOAST_ID,
  downloadTextInPage,
  fetchCaptionBodyInPage,
  fetchTextInPage,
  handleYouTubeTranscriptAction,
  readYouTubeCaptionContext,
  showToastInPage,
  type YouTubePageContext,
} from './youtube-transcript-tabs';

const SAMPLE_JSON3 = JSON.stringify({
  events: [
    { tStartMs: 2000, segs: [{ utf8: '次の発話' }] },
    { tStartMs: 500, segs: [{ utf8: '最初' }, { utf8: 'の発話' }] },
  ],
});

const SAMPLE_PLAYER_RESPONSE = {
  videoDetails: { videoId: 'vid123', title: 'テスト動画: Part 1/2' },
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [
        {
          baseUrl: 'https://www.youtube.com/api/timedtext?v=vid123&lang=en',
          languageCode: 'en',
          vssId: '.en',
          name: { simpleText: 'English' },
          isTranslatable: true,
        },
        {
          baseUrl: 'https://www.youtube.com/api/timedtext?v=vid123&lang=ja&kind=asr',
          languageCode: 'ja',
          vssId: 'a.ja',
          kind: 'asr',
          name: { simpleText: '日本語（自動生成）' },
          isTranslatable: true,
        },
      ],
      audioTracks: [{ defaultCaptionTrackIndex: 1, hasDefaultTrack: true }],
      defaultAudioTrackIndex: 0,
    },
  },
};

function makeContext(overrides: Partial<YouTubePageContext> = {}): YouTubePageContext {
  return {
    pageUrl: 'https://www.youtube.com/watch?v=vid123',
    pageTitle: 'テスト動画: Part 1/2 - YouTube',
    videoId: 'vid123',
    rawPlayerResponse: SAMPLE_PLAYER_RESPONSE,
    selectedTrack: null,
    tracklist: [],
    potParams: null,
    ...overrides,
  };
}

describe('readYouTubeCaptionContext (injected in MAIN world)', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    document.body.innerHTML = '';
    document.title = 'テスト動画 - YouTube';
    Reflect.deleteProperty(globalThis, 'ytInitialPlayerResponse');
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://www.youtube.com/watch?v=vid123'),
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
    Reflect.deleteProperty(globalThis, 'ytInitialPlayerResponse');
    vi.restoreAllMocks();
  });

  it('reads the active player response, selected track, tracklist, and PO token', () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    const ccBtn = document.createElement('button');
    ccBtn.className = 'ytp-subtitles-button';
    ccBtn.setAttribute('aria-pressed', 'true');
    player.append(ccBtn);
    document.body.append(player);

    Object.assign(player, {
      getPlayerResponse: () => SAMPLE_PLAYER_RESPONSE,
      getVideoData: () => ({ video_id: 'vid123' }),
      getOption: (mod: string, opt: string) => {
        if (mod === 'captions' && opt === 'track') {
          return {
            vss_id: '.en',
            languageCode: 'en',
            displayName: 'English',
            translationLanguage: { languageCode: 'ja' },
          };
        }
        if (mod === 'captions' && opt === 'tracklist') {
          return [{ vss_id: 'a.ja', languageCode: 'ja', kind: 'asr', is_default: true }];
        }
        return undefined;
      },
    });

    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      {
        name: 'https://www.youtube.com/api/timedtext?v=other&pot=wrong',
      } as PerformanceEntry,
      {
        name: 'https://www.youtube.com/api/timedtext?v=vid123&lang=en&pot=myPot&potc=1',
      } as PerformanceEntry,
    ]);

    const context = readYouTubeCaptionContext();
    expect(context.videoId).toBe('vid123');
    expect(context.selectedTrack).toEqual({
      vssId: '.en',
      languageCode: 'en',
      kind: undefined,
      name: 'English',
      translationLanguageCode: 'ja',
    });
    expect(context.tracklist).toEqual([
      { vssId: 'a.ja', languageCode: 'ja', kind: 'asr', name: undefined, isDefault: true },
    ]);
    expect(context.potParams).toEqual({ pot: 'myPot', potc: '1' });
    expect(context.rawPlayerResponse).toMatchObject({
      videoDetails: { videoId: 'vid123', title: 'テスト動画: Part 1/2' },
    });
  });

  it('ignores selected track when the player subtitles button is explicitly off', () => {
    const player = document.createElement('div');
    player.id = 'movie_player';
    const ccBtn = document.createElement('button');
    ccBtn.className = 'ytp-subtitles-button';
    ccBtn.setAttribute('aria-pressed', 'false');
    player.append(ccBtn);
    document.body.append(player);

    Object.assign(player, {
      getPlayerResponse: () => SAMPLE_PLAYER_RESPONSE,
      getOption: (_mod: string, opt: string) =>
        opt === 'track' ? { vssId: '.en', languageCode: 'en' } : [],
    });

    const context = readYouTubeCaptionContext();
    expect(context.selectedTrack).toBeNull();
  });

  it('ignores stale ytInitialPlayerResponse from a previous video after SPA navigation', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://www.youtube.com/watch?v=newVideo'),
    });
    Reflect.set(globalThis, 'ytInitialPlayerResponse', SAMPLE_PLAYER_RESPONSE);

    const context = readYouTubeCaptionContext();
    expect(context.videoId).toBe('newVideo');
    expect(context.rawPlayerResponse).toBeNull();
    expect(context.selectedTrack).toBeNull();
  });

  it('uses ytInitialPlayerResponse when its videoId matches the current video', () => {
    Reflect.set(globalThis, 'ytInitialPlayerResponse', SAMPLE_PLAYER_RESPONSE);

    const context = readYouTubeCaptionContext();
    expect(context.rawPlayerResponse).toMatchObject({
      videoDetails: { videoId: 'vid123' },
    });
  });

  it('finds the matching shorts player among multiple players on the page', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://www.youtube.com/shorts/short99'),
    });
    const stale = document.createElement('div');
    stale.className = 'html5-video-player';
    Object.assign(stale, {
      getPlayerResponse: () => ({ videoDetails: { videoId: 'oldShort' } }),
    });
    const activeWrapper = document.createElement('ytd-reel-video-renderer');
    activeWrapper.setAttribute('is-active', '');
    const active = document.createElement('div');
    active.id = 'shorts-player';
    Object.assign(active, {
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'short99', title: 'Short Title' },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {
                baseUrl: 'https://www.youtube.com/api/timedtext?v=short99&lang=ja&kind=asr',
                languageCode: 'ja',
                vssId: 'a.ja',
                kind: 'asr',
                name: { runs: [{ text: '日本語' }] },
              },
            ],
          },
        },
      }),
    });
    activeWrapper.append(active);
    document.body.append(stale, activeWrapper);

    const context = readYouTubeCaptionContext();
    expect(context.videoId).toBe('short99');
    expect(context.rawPlayerResponse).toMatchObject({
      videoDetails: { videoId: 'short99', title: 'Short Title' },
    });
  });

  it('supports /live URLs, ytd-player.getPlayer(), cc module fallback, and getVideoData matching', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://www.youtube.com/live/live77'),
    });
    const ytdPlayer = document.createElement('ytd-player');
    const innerPlayer = {
      getPlayerResponse: () => {
        throw new Error('stale');
      },
      getVideoData: () => ({ video_id: 'live77' }),
      getOption: (mod: string, opt: string) => {
        if (mod === 'captions') throw new Error('use cc');
        if (mod === 'cc' && opt === 'track') {
          return { language_code: 'en', name: 'English', translationLanguage: 'ja' };
        }
        if (mod === 'cc' && opt === 'tracklist') {
          return [{ language_code: 'en', name: 'English', isDefault: true }];
        }
        return undefined;
      },
    };
    Object.assign(ytdPlayer, { getPlayer: () => innerPlayer });
    document.body.append(ytdPlayer);

    const context = readYouTubeCaptionContext();
    expect(context.videoId).toBe('live77');
    expect(context.rawPlayerResponse).toBeNull();
    expect(context.selectedTrack).toEqual({
      vssId: undefined,
      languageCode: 'en',
      kind: undefined,
      name: 'English',
      translationLanguageCode: 'ja',
    });
    expect(context.tracklist).toEqual([
      { vssId: undefined, languageCode: 'en', kind: undefined, name: 'English', isDefault: true },
    ]);
  });
});

describe('fetchTextInPage & fetchCaptionBodyInPage (injected in ISOLATED world)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches text and returns null on non-OK or network errors', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }))
      .mockResolvedValueOnce(new Response('denied', { status: 403 }))
      .mockRejectedValueOnce(new Error('offline'));

    expect(await fetchTextInPage('https://www.youtube.com/watch?v=1')).toBe('<html>ok</html>');
    expect(await fetchTextInPage('https://www.youtube.com/watch?v=2')).toBeNull();
    expect(await fetchTextInPage('https://www.youtube.com/watch?v=3')).toBeNull();
  });

  it('skips empty bodies, HTML error pages, non-caption JSON/XML, and bad JSON before returning the first valid caption body', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response('{"error":"denied"}', { status: 200 }))
      .mockResolvedValueOnce(new Response('<!DOCTYPE html><html>err</html>', { status: 200 }))
      .mockResolvedValueOnce(new Response('<error>denied</error>', { status: 200 }))
      .mockResolvedValueOnce(new Response('{broken', { status: 200 }))
      .mockResolvedValueOnce(
        new Response('<transcript><text start="0">ok</text></transcript>', { status: 200 }),
      );

    const result = await fetchCaptionBodyInPage([
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3',
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3&pot=0',
      'https://www.youtube.com/api/timedtext?v=1&fmt=srv3',
      'https://www.youtube.com/api/timedtext?v=1&fmt=srv3&pot=0',
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3&pot=1',
      'https://www.youtube.com/api/timedtext?v=1',
    ]);

    expect(result).toEqual({
      ok: true,
      body: '<transcript><text start="0">ok</text></transcript>',
    });
  });

  it('returns ok: false when every candidate fails', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockRejectedValueOnce(new Error('network down'));

    expect(
      await fetchCaptionBodyInPage([
        'https://www.youtube.com/api/timedtext?v=1&fmt=json3',
        'https://www.youtube.com/api/timedtext?v=1',
      ]),
    ).toEqual({ ok: false });
  });
});

describe('downloadTextInPage & showToastInPage (injected in ISOLATED world)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('refuses to download an empty string and returns false if Blob URL creation throws', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(downloadTextInPage('video.txt', '')).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloadTextInPage('video.txt', 'hello')).toBe(false);
  });

  it('downloads a UTF-8 .txt Blob and revokes the object URL afterwards', async () => {
    vi.useFakeTimers();
    let capturedBlob: Blob | undefined;
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      capturedBlob = blob as Blob;
      return 'blob:youtube-transcript';
    });
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clicks: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push({ href: this.href, download: this.download });
    });

    expect(downloadTextInPage('タイトル.txt', '最初の発話\n次の発話')).toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(capturedBlob?.type).toBe('text/plain;charset=utf-8');
    expect(await capturedBlob?.text()).toBe('最初の発話\n次の発話');
    expect(clicks).toEqual([{ href: 'blob:youtube-transcript', download: 'タイトル.txt' }]);
    expect(document.querySelector('a')).toBeNull();

    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:youtube-transcript');
  });

  it('shows a Shadow DOM toast, replaces an earlier toast, and dismisses on click or timeout', () => {
    vi.useFakeTimers();

    showToastInPage('最初の通知', false);
    let host = document.getElementById(TOAST_ID);
    expect(host?.shadowRoot?.querySelector('.toast')?.textContent).toBe('最初の通知');
    expect(host?.shadowRoot?.querySelector('.toast')?.getAttribute('role')).toBe('status');

    // Second call replaces the first and resets the timer.
    showToastInPage('エラー通知', true);
    expect(document.querySelectorAll(`#${TOAST_ID}`)).toHaveLength(1);
    host = document.getElementById(TOAST_ID);
    const box = host?.shadowRoot?.querySelector('.toast') as HTMLElement;
    expect(box.textContent).toBe('エラー通知');
    expect(box.getAttribute('role')).toBe('alert');
    expect(box.classList.contains('error')).toBe(true);

    // Still present after 4s (error stays 6s), gone at 6s.
    vi.advanceTimersByTime(4000);
    expect(document.getElementById(TOAST_ID)).not.toBeNull();
    vi.advanceTimersByTime(2000);
    expect(document.getElementById(TOAST_ID)).toBeNull();

    // Clicking dismisses immediately.
    showToastInPage('コピーしました', false);
    const clickable = document
      .getElementById(TOAST_ID)
      ?.shadowRoot?.querySelector('.toast') as HTMLElement;
    clickable.click();
    expect(document.getElementById(TOAST_ID)).toBeNull();
  });
});

describe('handleYouTubeTranscriptAction', () => {
  let chrome: FakeChrome;
  let copied: string[];
  let downloads: Array<{ filename: string; text: string }>;
  let toasts: Array<{ message: string; isError: boolean }>;

  function wirePageScripts(options: {
    context?: YouTubePageContext;
    html?: string | null;
    captionBody?: { ok: boolean; body?: string };
    downloadOk?: boolean;
  }): { fetchedUrls: string[][] } {
    const fetchedUrls: string[][] = [];
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readYouTubeCaptionContext) {
        return [{ result: options.context ?? makeContext() }];
      }
      if (injection.func === fetchTextInPage) {
        return [{ result: options.html ?? null }];
      }
      if (injection.func === fetchCaptionBodyInPage) {
        fetchedUrls.push((injection.args?.[0] as string[]) ?? []);
        return [{ result: options.captionBody ?? { ok: true, body: SAMPLE_JSON3 } }];
      }
      if (injection.func === downloadTextInPage) {
        const [filename, text] = (injection.args ?? []) as [string, string];
        if (options.downloadOk === false) return [{ result: false }];
        downloads.push({ filename, text });
        return [{ result: true }];
      }
      if (injection.func === showToastInPage) {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });
    return { fetchedUrls };
  }

  function wireClipboard(ok: boolean): void {
    chrome.events.message.push((message, _sender, sendResponse) => {
      const msg = message as { type?: string; text?: string };
      if (msg.type !== COPY_MESSAGE_TYPE) return;
      if (ok && typeof msg.text === 'string') copied.push(msg.text);
      sendResponse({ ok });
    });
  }

  beforeEach(() => {
    chrome = installFakeChrome();
    copied = [];
    downloads = [];
    toasts = [];
  });

  afterEach(() => {
    uninstallFakeChrome();
    vi.restoreAllMocks();
  });

  it('produces the exact same timestamp-free transcript body for copy and save', async () => {
    wireClipboard(true);
    wirePageScripts({
      context: makeContext({ selectedTrack: { vssId: 'a.ja', languageCode: 'ja', kind: 'asr' } }),
    });

    const tab = {
      id: 10,
      url: 'https://www.youtube.com/watch?v=vid123',
      title: 'Ignored - YouTube',
    };
    await handleYouTubeTranscriptAction('copy', tab);
    await handleYouTubeTranscriptAction('save', tab);

    expect(copied).toEqual(['最初の発話\n次の発話']);
    expect(downloads).toEqual([
      { filename: 'テスト動画 Part 1 2.txt', text: '最初の発話\n次の発話' },
    ]);
    expect(copied[0]).toBe(downloads[0].text);
    expect(toasts).toEqual([
      { message: '文字起こし全文をコピーしました', isError: false },
      { message: '文字起こし全文をテキストで保存しました', isError: false },
    ]);
  });

  it('falls back to fetching the watch HTML after SPA navigation when playerResponse is stale', async () => {
    wireClipboard(true);
    const spaHtml = `<script>var ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: { videoId: 'spa456', title: 'SPA後の動画' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=spa456&lang=ja',
              languageCode: 'ja',
              vssId: '.ja',
            },
          ],
        },
      },
    })};</script>`;
    const { fetchedUrls } = wirePageScripts({
      context: makeContext({
        pageUrl: 'https://www.youtube.com/watch?v=spa456',
        videoId: 'spa456',
        // Stale playerResponse from previous video must be ignored.
        rawPlayerResponse: SAMPLE_PLAYER_RESPONSE,
      }),
      html: spaHtml,
    });

    await handleYouTubeTranscriptAction('save', { id: 11 });

    expect(fetchedUrls[0][0]).toContain('v=spa456');
    expect(downloads).toEqual([{ filename: 'SPA後の動画.txt', text: '最初の発話\n次の発話' }]);
  });

  it('shows an error and never touches clipboard or downloads when a video has no captions', async () => {
    wireClipboard(true);
    wirePageScripts({
      context: makeContext({
        rawPlayerResponse: {
          videoDetails: { videoId: 'vid123', title: '字幕なし動画' },
          captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
        },
      }),
    });

    await handleYouTubeTranscriptAction('copy', { id: 12 });
    await handleYouTubeTranscriptAction('save', { id: 12 });

    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(toasts).toEqual([
      { message: 'この動画には利用可能な字幕がありません', isError: true },
      { message: 'この動画には利用可能な字幕がありません', isError: true },
    ]);
  });

  it('shows an error and avoids empty files/clipboard writes when caption payload has only whitespace', async () => {
    wireClipboard(true);
    wirePageScripts({
      captionBody: {
        ok: true,
        body: JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: '\n' }] }] }),
      },
    });

    await handleYouTubeTranscriptAction('copy', { id: 13 });
    await handleYouTubeTranscriptAction('save', { id: 13 });

    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(toasts).toEqual([
      { message: 'この動画には利用可能な字幕がありません', isError: true },
      { message: 'この動画には利用可能な字幕がありません', isError: true },
    ]);
  });

  it('shows a fetch error without modifying clipboard or creating a file when caption fetch fails', async () => {
    wireClipboard(true);
    wirePageScripts({ captionBody: { ok: false } });

    await handleYouTubeTranscriptAction('copy', { id: 14 });
    await handleYouTubeTranscriptAction('save', { id: 14 });

    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(toasts).toEqual([
      { message: '文字起こしの取得に失敗しました', isError: true },
      { message: '文字起こしの取得に失敗しました', isError: true },
    ]);
  });

  it('shows copy-failed and save-failed notifications when output steps fail', async () => {
    wireClipboard(false);
    wirePageScripts({ downloadOk: false });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handleYouTubeTranscriptAction('copy', { id: 15 });
    await handleYouTubeTranscriptAction('save', { id: 15 });

    expect(logged).toHaveBeenCalledTimes(2);
    expect(toasts).toEqual([
      { message: '文字起こしのコピーに失敗しました', isError: true },
      { message: '文字起こしの保存に失敗しました', isError: true },
    ]);
  });

  it('does nothing when the tab has no id and handles non-video URLs gracefully', async () => {
    wirePageScripts({
      context: makeContext({
        pageUrl: 'https://www.youtube.com/',
        videoId: null,
        rawPlayerResponse: null,
      }),
    });

    await handleYouTubeTranscriptAction('copy', undefined);
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();

    await handleYouTubeTranscriptAction('copy', { id: 16 });
    expect(toasts).toEqual([{ message: '文字起こしの取得に失敗しました', isError: true }]);
  });

  it('logs instead of throwing when script injection itself fails', async () => {
    chrome.scripting.executeScript.mockRejectedValue(new Error('cannot script tab'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handleYouTubeTranscriptAction('copy', { id: 17 });
    expect(logged).toHaveBeenCalled();
  });

  it('handles HTML fallback failures, mismatched videoIds, caption fetch errors, and notification errors safely', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 1. HTML fetch returns null
    wirePageScripts({
      context: makeContext({ rawPlayerResponse: null }),
      html: null,
    });
    await handleYouTubeTranscriptAction('copy', { id: 18 });
    expect(toasts.at(-1)).toEqual({ message: '文字起こしの取得に失敗しました', isError: true });

    // 2. HTML fetch returns a different videoId
    wirePageScripts({
      context: makeContext({ videoId: 'expectedId', rawPlayerResponse: null }),
      html: `<script>var ytInitialPlayerResponse = ${JSON.stringify({
        videoDetails: { videoId: 'wrongId', title: 'Wrong' },
      })};</script>`,
    });
    await handleYouTubeTranscriptAction('copy', { id: 19 });
    expect(toasts.at(-1)).toEqual({ message: '文字起こしの取得に失敗しました', isError: true });

    // 3. fetchTextInPage rejects, fetchCaptionBodyInPage rejects, and showToastInPage rejects
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readYouTubeCaptionContext) {
        return [{ result: makeContext({ rawPlayerResponse: null }) }];
      }
      if (injection.func === fetchTextInPage) throw new Error('html injection failed');
      if (injection.func === showToastInPage) throw new Error('toast failed');
      return [];
    });
    await expect(handleYouTubeTranscriptAction('copy', { id: 20 })).resolves.toBeUndefined();

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readYouTubeCaptionContext) {
        return [{ result: makeContext() }];
      }
      if (injection.func === fetchCaptionBodyInPage) throw new Error('caption injection failed');
      if (injection.func === showToastInPage) {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });
    await handleYouTubeTranscriptAction('save', { id: 21 });
    expect(toasts.at(-1)).toEqual({ message: '文字起こしの取得に失敗しました', isError: true });
    expect(downloads).toEqual([]);
    expect(logged).toHaveBeenCalled();
  });

  it('falls back to cleaned pageTitle / tab.title when playerResponse has no title', async () => {
    wirePageScripts({
      context: makeContext({
        pageTitle: '(2) Page Title / Demo - YouTube',
        rawPlayerResponse: {
          videoDetails: { videoId: 'vid123' },
          captions: SAMPLE_PLAYER_RESPONSE.captions,
        },
      }),
    });

    await handleYouTubeTranscriptAction('save', { id: 22, title: 'Tab Fallback - YouTube' });
    expect(downloads).toEqual([{ filename: 'Page Title Demo.txt', text: '最初の発話\n次の発話' }]);
  });
});
