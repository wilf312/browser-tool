import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeChrome, uninstallFakeChrome, type FakeChrome } from '../../tests/fake-chrome';
import { COPY_MESSAGE_TYPE } from './clipboard';
import {
  TOAST_ID,
  downloadTextInPage,
  fetchCaptionBodyInPage,
  fetchTextInPage,
  handleYouTubeTranscriptAction,
  readCurrentPageUrlInPage,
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

  it('reads only the expanded current video transcript without timestamps', () => {
    document.body.innerHTML = `
      <ytd-watch-flexy video-id="vid123">
        <ytd-engagement-panel-section-list-renderer target-id="engagement-panel-searchable-transcript" visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED">
          <ytd-transcript-segment-renderer><span>0:01</span><span class="segment-text"> 最初 </span></ytd-transcript-segment-renderer>
          <ytd-transcript-segment-renderer><span class="segment-text">最後</span></ytd-transcript-segment-renderer>
        </ytd-engagement-panel-section-list-renderer>
      </ytd-watch-flexy>`;
    expect(readYouTubeCaptionContext().panelText).toBe('最初\n最後');
    document.querySelector('ytd-watch-flexy')?.setAttribute('video-id', 'other');
    expect(readYouTubeCaptionContext().panelText).toBeFalsy();
    document.querySelector('ytd-watch-flexy')?.setAttribute('video-id', 'vid123');
    document
      .querySelector('[target-id]')
      ?.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
    expect(readYouTubeCaptionContext().panelText).toBeFalsy();
  });

  it('reads the active player response, selected track, and tracklist without touching performance entries', () => {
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

    const perfSpy = vi.spyOn(performance, 'getEntriesByType');

    const context = readYouTubeCaptionContext();
    expect(readCurrentPageUrlInPage()).toBe('https://www.youtube.com/watch?v=vid123');
    expect(perfSpy).not.toHaveBeenCalled();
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

  it('fetches text with AbortSignal.timeout(8000) and returns null on non-OK, timeout, or network errors', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }))
      .mockResolvedValueOnce(new Response('denied', { status: 403 }))
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockRejectedValueOnce(new Error('offline'));

    expect(await fetchTextInPage('https://www.youtube.com/watch?v=1')).toBe('<html>ok</html>');
    expect(await fetchTextInPage('https://www.youtube.com/watch?v=2')).toBeNull();
    expect(await fetchTextInPage('https://www.youtube.com/watch?v=3')).toBeNull();
    expect(await fetchTextInPage('https://www.youtube.com/watch?v=4')).toBeNull();

    expect(timeoutSpy).toHaveBeenCalledTimes(4);
    for (const [ms] of timeoutSpy.mock.calls) {
      expect(ms).toBe(8000);
    }
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init).toEqual({
        credentials: 'include',
        signal: expect.any(AbortSignal),
      });
    }
  });

  it('skips disallowed URLs, redirect errors, HTML responses, truncated XML, and bad JSON before returning the first valid caption body', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('redirect blocked'))
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response('{"error":"denied"}', { status: 200 }))
      .mockResolvedValueOnce(
        new Response('<html><body><p>Login</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<timedtext format="3"><body><p t="0"><s>cut', { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response('<transcript><text start="0">unclosed</text>', { status: 200 }),
      )
      .mockResolvedValueOnce(new Response('{broken', { status: 200 }))
      .mockResolvedValueOnce(
        new Response('<transcript><text start="0">ok</text></transcript>', { status: 200 }),
      );

    const result = await fetchCaptionBodyInPage([
      'http://www.youtube.com/api/timedtext?v=1&fmt=json3',
      'https://evil.example/api/timedtext?v=1&fmt=json3',
      'https://www.youtube.com/watch?v=1',
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3&try=redirect',
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3&try=empty',
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3&try=noevents',
      'https://www.youtube.com/api/timedtext?v=1&fmt=srv3&try=html',
      'https://www.youtube.com/api/timedtext?v=1&fmt=srv3&try=truncated-srv3',
      'https://www.youtube.com/api/timedtext?v=1&try=truncated-classic',
      'https://www.youtube.com/api/timedtext?v=1&fmt=json3&try=badjson',
      'https://www.youtube.com/api/timedtext?v=1',
    ]);

    expect(result).toEqual({
      ok: true,
      body: '<transcript><text start="0">ok</text></transcript>',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(8);
    expect(timeoutSpy).toHaveBeenCalledTimes(8);
    for (const [ms] of timeoutSpy.mock.calls) {
      expect(ms).toBe(8000);
    }
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/(?:[^/]+\.)?youtube\.com\/api\/timedtext\?/);
      expect(init).toEqual({
        credentials: 'include',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      });
    }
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
    currentUrls?: string[];
    html?: string | null;
    captionBody?: { ok: boolean; body?: string };
    downloadOk?: boolean;
  }): { fetchedUrls: string[][]; urlCheckWorlds: Array<string | undefined> } {
    const fetchedUrls: string[][] = [];
    const urlCheckWorlds: Array<string | undefined> = [];
    const context = options.context ?? makeContext();
    const urlQueue = options.currentUrls ? [...options.currentUrls] : [];
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readCurrentPageUrlInPage) {
        urlCheckWorlds.push(injection.world);
        const nextUrl = urlQueue.length > 0 ? urlQueue.shift() : context.pageUrl;
        return [{ result: nextUrl }];
      }
      if (injection.func === readYouTubeCaptionContext) {
        return [{ result: context }];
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
    return { fetchedUrls, urlCheckWorlds };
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

  it('copies and saves the open panel without requesting captions', async () => {
    wireClipboard(true);
    const { fetchedUrls } = wirePageScripts({
      context: makeContext({ panelText: '冒頭\n末尾', rawPlayerResponse: null }),
      captionBody: { ok: false },
    });
    const tab = { id: 10, url: 'https://www.youtube.com/watch?v=vid123' };
    await handleYouTubeTranscriptAction('copy', tab, tab.url);
    await handleYouTubeTranscriptAction('save', tab, tab.url);
    expect(copied).toEqual(['冒頭\n末尾']);
    expect(downloads[0]).toMatchObject({ text: copied[0] });
    expect(fetchedUrls).toEqual([]);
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
    await handleYouTubeTranscriptAction('copy', tab, tab.url);
    await handleYouTubeTranscriptAction('save', tab, tab.url);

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

    await handleYouTubeTranscriptAction(
      'save',
      { id: 11, url: 'https://www.youtube.com/watch?v=spa456' },
      'https://www.youtube.com/watch?v=spa456',
    );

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

    await handleYouTubeTranscriptAction(
      'copy',
      { id: 12 },
      'https://www.youtube.com/watch?v=vid123',
    );
    await handleYouTubeTranscriptAction(
      'save',
      { id: 12 },
      'https://www.youtube.com/watch?v=vid123',
    );

    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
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

    await handleYouTubeTranscriptAction(
      'copy',
      { id: 13 },
      'https://www.youtube.com/watch?v=vid123',
    );
    await handleYouTubeTranscriptAction(
      'save',
      { id: 13 },
      'https://www.youtube.com/watch?v=vid123',
    );

    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
    ]);
  });

  it('shows a fetch error without modifying clipboard or creating a file when caption fetch fails', async () => {
    wireClipboard(true);
    wirePageScripts({ captionBody: { ok: false } });

    await handleYouTubeTranscriptAction(
      'copy',
      { id: 14 },
      'https://www.youtube.com/watch?v=vid123',
    );
    await handleYouTubeTranscriptAction(
      'save',
      { id: 14 },
      'https://www.youtube.com/watch?v=vid123',
    );

    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
    ]);
  });

  it('shows copy-failed and save-failed notifications when output steps fail', async () => {
    wireClipboard(false);
    wirePageScripts({ downloadOk: false });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handleYouTubeTranscriptAction(
      'copy',
      { id: 15 },
      'https://www.youtube.com/watch?v=vid123',
    );
    await handleYouTubeTranscriptAction(
      'save',
      { id: 15 },
      'https://www.youtube.com/watch?v=vid123',
    );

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

    await handleYouTubeTranscriptAction('copy', { id: 16 }, 'https://www.youtube.com/');
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
    ]);
  });

  it('attempts notifyTab and logs instead of throwing when initial URL or context injection fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 1. Both initial URL injection and fallback toast fail -> logs without throwing.
    chrome.scripting.executeScript.mockRejectedValue(new Error('cannot script tab'));
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 17 },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ func: showToastInPage }),
    );
    expect(logged).toHaveBeenCalled();

    // 2. Initial URL injection rejects while toast injection succeeds -> shows failure toast.
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readCurrentPageUrlInPage) throw new Error('url read failed');
      if (injection.func === showToastInPage) {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 17 },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
    ]);

    // 3. MAIN world context injection rejects while ISOLATED toast succeeds -> shows failure toast.
    toasts = [];
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readCurrentPageUrlInPage) {
        return [{ result: 'https://www.youtube.com/watch?v=vid123' }];
      }
      if (injection.func === readYouTubeCaptionContext) throw new Error('main world failed');
      if (injection.func === showToastInPage) {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 17 },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
    ]);
  });

  it('aborts copy without touching clipboard or toast when invalidated mid-flight', async () => {
    wireClipboard(true);
    let current = true;
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readCurrentPageUrlInPage) {
        return [{ result: 'https://www.youtube.com/watch?v=vid123' }];
      }
      if (injection.func === readYouTubeCaptionContext) {
        return [{ result: makeContext() }];
      }
      if (injection.func === fetchCaptionBodyInPage) {
        current = false;
        return [{ result: { ok: true, body: SAMPLE_JSON3 } }];
      }
      if (injection.func === showToastInPage) {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });

    await handleYouTubeTranscriptAction(
      'copy',
      { id: 40 },
      'https://www.youtube.com/watch?v=vid123',
      () => current,
    );

    expect(copied).toEqual([]);
    expect(toasts).toEqual([]);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it('aborts when clicked pageUrl videoId disagrees with the live ISOLATED URL or when video switches before output', async () => {
    wireClipboard(true);

    // 1. Clicked pageUrl videoId != actual ISOLATED location.href videoId
    const mismatch = wirePageScripts({
      context: makeContext({
        pageUrl: 'https://www.youtube.com/watch?v=otherVid',
        videoId: 'otherVid',
      }),
      currentUrls: ['https://www.youtube.com/watch?v=otherVid'],
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 30, url: 'https://www.youtube.com/watch?v=vid123' },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(mismatch.urlCheckWorlds).toEqual(['ISOLATED']);
    expect(mismatch.fetchedUrls).toEqual([]);
    expect(copied).toEqual([]);
    expect(downloads).toEqual([]);
    expect(toasts).toEqual([]);

    // 2. Video switches before clipboard write (copy)
    const copySwitch = wirePageScripts({
      currentUrls: [
        'https://www.youtube.com/watch?v=vid123',
        'https://www.youtube.com/watch?v=nextVid',
      ],
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 31, url: 'https://www.youtube.com/watch?v=vid123' },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(copySwitch.urlCheckWorlds).toEqual(['ISOLATED', 'ISOLATED']);
    expect(copied).toEqual([]);
    expect(toasts).toEqual([]);

    // 3. Video switches before file download (save)
    const saveSwitch = wirePageScripts({
      currentUrls: [
        'https://www.youtube.com/watch?v=vid123',
        'https://www.youtube.com/shorts/anotherVid',
      ],
    });
    await handleYouTubeTranscriptAction(
      'save',
      { id: 32, url: 'https://www.youtube.com/watch?v=vid123' },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(saveSwitch.urlCheckWorlds).toEqual(['ISOLATED', 'ISOLATED']);
    expect(downloads).toEqual([]);
    expect(toasts).toEqual([]);

    // 4. Disallowed caption baseUrl is rejected before any caption fetch runs
    const disallowed = wirePageScripts({
      context: makeContext({
        rawPlayerResponse: {
          videoDetails: { videoId: 'vid123', title: 'Bad Track' },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: 'https://evil.example/api/timedtext?v=vid123&lang=ja',
                  languageCode: 'ja',
                  vssId: '.ja',
                },
              ],
            },
          },
        },
      }),
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 33, url: 'https://www.youtube.com/watch?v=vid123' },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(disallowed.fetchedUrls).toEqual([]);
    expect(copied).toEqual([]);
    expect(toasts).toEqual([
      {
        message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
        isError: true,
      },
    ]);
  });

  it('handles HTML fallback failures, missing or mismatched HTML videoIds, caption fetch errors, and notification errors safely', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 1. HTML fetch returns null
    wirePageScripts({
      context: makeContext({ rawPlayerResponse: null }),
      html: null,
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 18 },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(toasts.at(-1)).toEqual({
      message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
      isError: true,
    });

    // 2. HTML fetch returns a different videoId
    wirePageScripts({
      context: makeContext({
        pageUrl: 'https://www.youtube.com/watch?v=expectedId',
        videoId: 'expectedId',
        rawPlayerResponse: null,
      }),
      html: `<script>var ytInitialPlayerResponse = ${JSON.stringify({
        videoDetails: { videoId: 'wrongId', title: 'Wrong' },
      })};</script>`,
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 19 },
      'https://www.youtube.com/watch?v=expectedId',
    );
    expect(toasts.at(-1)).toEqual({
      message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
      isError: true,
    });

    // 2b. HTML fetch omits videoId entirely (must also be rejected)
    wirePageScripts({
      context: makeContext({
        pageUrl: 'https://www.youtube.com/watch?v=expectedId',
        videoId: 'expectedId',
        rawPlayerResponse: null,
      }),
      html: `<script>var ytInitialPlayerResponse = ${JSON.stringify({
        videoDetails: { title: 'No Video ID' },
        captions: SAMPLE_PLAYER_RESPONSE.captions,
      })};</script>`,
    });
    await handleYouTubeTranscriptAction(
      'copy',
      { id: 23 },
      'https://www.youtube.com/watch?v=expectedId',
    );
    expect(copied).toEqual([]);
    expect(toasts.at(-1)).toEqual({
      message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
      isError: true,
    });

    // 3. fetchTextInPage rejects, fetchCaptionBodyInPage rejects, and showToastInPage rejects
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readCurrentPageUrlInPage) {
        return [{ result: 'https://www.youtube.com/watch?v=vid123' }];
      }
      if (injection.func === readYouTubeCaptionContext) {
        return [{ result: makeContext({ rawPlayerResponse: null }) }];
      }
      if (injection.func === fetchTextInPage) throw new Error('html injection failed');
      if (injection.func === showToastInPage) throw new Error('toast failed');
      return [];
    });
    await expect(
      handleYouTubeTranscriptAction('copy', { id: 20 }, 'https://www.youtube.com/watch?v=vid123'),
    ).resolves.toBeUndefined();

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func === readCurrentPageUrlInPage) {
        return [{ result: 'https://www.youtube.com/watch?v=vid123' }];
      }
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
    await handleYouTubeTranscriptAction(
      'save',
      { id: 21 },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(toasts.at(-1)).toEqual({
      message: '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
      isError: true,
    });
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

    await handleYouTubeTranscriptAction(
      'save',
      { id: 22, title: 'Tab Fallback - YouTube' },
      'https://www.youtube.com/watch?v=vid123',
    );
    expect(downloads).toEqual([{ filename: 'Page Title Demo.txt', text: '最初の発話\n次の発話' }]);
  });
});
