/**
 * The service worker has no exports: it wires itself up when it is imported.
 * Every test therefore re-imports it against a freshly installed fake chrome.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { STORAGE_KEY } from './lib/storage';
import { RELOAD_JOBS_KEY, reloadAlarmName } from './lib/reload-jobs';
import { COPY_TITLE_MENU_ID, COPY_URL_MENU_ID } from './lib/page-copy';
import { PATH_REPLACE_STORAGE_KEY } from './lib/path-replace-storage';
import {
  COPY_YOUTUBE_TRANSCRIPT_MENU_ID,
  SAVE_YOUTUBE_TRANSCRIPT_MENU_ID,
  YOUTUBE_MENU_CONTEXTS,
  YOUTUBE_VIDEO_URL_PATTERNS,
} from './lib/youtube-transcript';
import { installFakeChrome, uninstallFakeChrome, type FakeChrome } from '../tests/fake-chrome';

const RULES = [{ id: '1', from: 'a.atlassian.net', to: 'b.atlassian.net', enabled: true }];

/** A timer that started a minute ago and has an hour left to run. */
function runningJob() {
  const startedAt = Date.now() - 60_000;
  return { tabId: 7, intervalSeconds: 60, startedAt, endsAt: startedAt + 60 * 60_000 };
}

let chrome: FakeChrome;

/** Boot the worker and wait for the sync it kicks off on its own. */
async function boot(): Promise<void> {
  vi.resetModules();
  await import('./background');
  await vi.waitFor(() => expect(chrome.dnr.updateDynamicRules).toHaveBeenCalled());
}

/** Boot the worker next to the offscreen document, and record what reaches the clipboard. */
async function bootWithOffscreen(): Promise<string[]> {
  await boot();
  await import('./offscreen/main');
  const copied: string[] = [];
  document.execCommand = vi.fn(() => {
    copied.push(document.querySelector('textarea')?.value ?? '');
    return true;
  });
  return copied;
}

function addedHosts(call: number): unknown[] {
  const [options] = chrome.dnr.updateDynamicRules.mock.calls[call];
  return (options.addRules as Array<{ action: { redirect: { transform: { host: string } } } }>).map(
    (rule) => rule.action.redirect.transform.host,
  );
}

function stubCaptionTab(videoId: string, text: string, defer: boolean) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  return {
    url,
    playerResponse: {
      videoDetails: { videoId, title: `Title ${videoId}` },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: `https://www.youtube.com/api/timedtext?v=${videoId}&lang=ja`,
              languageCode: 'ja',
              vssId: '.ja',
            },
          ],
        },
      },
    },
    body: JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: text }] }] }),
    defer,
  };
}

beforeEach(() => {
  chrome = installFakeChrome({ storage: { [STORAGE_KEY]: RULES }, dynamicRules: [{ id: 3 }] });
});

afterEach(() => {
  uninstallFakeChrome();
});

describe('background service worker', () => {
  it('mirrors the stored rules into the dynamic rules as soon as it wakes up', async () => {
    await boot();

    expect(chrome.sync.get).toHaveBeenCalledWith(STORAGE_KEY);
    const [options] = chrome.dnr.updateDynamicRules.mock.calls[0];
    expect(options.removeRuleIds).toEqual([3]);
    expect(addedHosts(0)).toEqual(['b.atlassian.net']);
  });

  it('registers for the install and the startup events', async () => {
    await boot();

    // One for the redirect rules, one for the page copy menu.
    expect(chrome.runtime.installed).toHaveLength(2);
    expect(chrome.runtime.startup).toHaveLength(2);
  });

  it('re-syncs when the browser installs the extension', async () => {
    await boot();

    chrome.emitRuntime('installed');
    await vi.waitFor(() => expect(chrome.dnr.updateDynamicRules).toHaveBeenCalledTimes(2));
  });

  it('re-syncs when the browser starts up', async () => {
    await boot();

    chrome.emitRuntime('startup');
    await vi.waitFor(() => expect(chrome.dnr.updateDynamicRules).toHaveBeenCalledTimes(2));
  });

  it('re-syncs when the rules are edited in another context', async () => {
    await boot();

    chrome.emitChange(STORAGE_KEY, [
      { id: '9', from: 'x.atlassian.net', to: 'y.atlassian.net', enabled: true },
    ]);

    await vi.waitFor(() => expect(chrome.dnr.updateDynamicRules).toHaveBeenCalledTimes(2));
    expect(addedHosts(1)).toEqual(['y.atlassian.net']);
  });

  it('ignores rule changes in another storage area', async () => {
    await boot();

    chrome.emitChange(STORAGE_KEY, [], 'local');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chrome.dnr.updateDynamicRules).toHaveBeenCalledTimes(1);
  });

  it('logs instead of throwing when the initial sync fails', async () => {
    const error = new Error('no dynamic rules today');
    chrome.dnr.getDynamicRules.mockRejectedValue(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.resetModules();
    await import('./background');

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(logged.mock.calls[0]).toContain(error);
  });

  it('logs instead of throwing when a sync triggered by an edit fails', async () => {
    await boot();
    const error = new Error('quota exceeded');
    chrome.dnr.updateDynamicRules.mockRejectedValue(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    chrome.emitChange(STORAGE_KEY, RULES);

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(logged.mock.calls[0]).toContain(error);
  });
});

describe('reload timers', () => {
  it('reloads the tab when its alarm fires', async () => {
    chrome = installFakeChrome({
      storage: { [STORAGE_KEY]: RULES },
      session: { [RELOAD_JOBS_KEY]: { 7: runningJob() } },
    });
    await boot();

    chrome.emitAlarm(reloadAlarmName(7));

    await vi.waitFor(() => expect(chrome.tabs.reload).toHaveBeenCalledWith(7));
  });

  it('leaves alarms that are not reload timers alone', async () => {
    await boot();

    chrome.emitAlarm('something-else');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
  });

  it('stops the timer of a tab the user closed', async () => {
    chrome = installFakeChrome({
      storage: { [STORAGE_KEY]: RULES },
      session: { [RELOAD_JOBS_KEY]: { 7: runningJob() } },
    });
    await boot();

    chrome.emitTabRemoved(7);

    await vi.waitFor(() => expect(chrome.sessionStore[RELOAD_JOBS_KEY]).toEqual({}));
    expect(chrome.alarms.clear).toHaveBeenCalledWith(reloadAlarmName(7));
  });

  it('logs instead of throwing when the timer of a closed tab cannot be stopped', async () => {
    chrome = installFakeChrome({
      storage: { [STORAGE_KEY]: RULES },
      session: { [RELOAD_JOBS_KEY]: { 7: runningJob() } },
    });
    await boot();
    const error = new Error('alarms are unavailable');
    chrome.alarms.clear.mockRejectedValue(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    chrome.emitTabRemoved(7);

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(logged.mock.calls[0]).toContain(error);
  });

  it('logs instead of throwing when a reload fails', async () => {
    chrome = installFakeChrome({
      storage: { [STORAGE_KEY]: RULES },
      session: { [RELOAD_JOBS_KEY]: { 7: runningJob() } },
    });
    await boot();
    const error = new Error('session storage is gone');
    chrome.session.get.mockRejectedValue(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    chrome.emitAlarm(reloadAlarmName(7));

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(logged.mock.calls[0]).toContain(error);
  });
});

describe('page copy menu', () => {
  const TAB = { id: 7, title: 'XAPP-134 - Jira', url: 'https://b.atlassian.net/browse/XAPP-134' };

  afterEach(() => {
    Reflect.deleteProperty(document, 'execCommand');
  });

  it('adds the page copy and YouTube transcript items when the extension is installed', async () => {
    await boot();

    chrome.emitRuntime('installed');

    await vi.waitFor(() => expect(chrome.contextMenus.create).toHaveBeenCalledTimes(4));
    expect(chrome.contextMenus.removeAll).toHaveBeenCalledBefore(chrome.contextMenus.create);
    expect(chrome.contextMenus.create).toHaveBeenCalledWith({
      id: COPY_TITLE_MENU_ID,
      title: 'ページのタイトルをコピー',
      contexts: ['all'],
    });
    expect(chrome.contextMenus.create).toHaveBeenCalledWith({
      id: COPY_URL_MENU_ID,
      title: 'ページの URL をコピー',
      contexts: ['all'],
    });
    expect(chrome.contextMenus.create).toHaveBeenCalledWith({
      id: COPY_YOUTUBE_TRANSCRIPT_MENU_ID,
      title: '文字起こし全文をコピー',
      contexts: [...YOUTUBE_MENU_CONTEXTS],
      documentUrlPatterns: [...YOUTUBE_VIDEO_URL_PATTERNS],
    });
    expect(chrome.contextMenus.create).toHaveBeenCalledWith({
      id: SAVE_YOUTUBE_TRANSCRIPT_MENU_ID,
      title: '文字起こし全文をテキストで保存',
      contexts: [...YOUTUBE_MENU_CONTEXTS],
      documentUrlPatterns: [...YOUTUBE_VIDEO_URL_PATTERNS],
    });
  });

  it('builds the items again when the browser starts up', async () => {
    await boot();

    chrome.emitRuntime('startup');

    await vi.waitFor(() => expect(chrome.contextMenus.create).toHaveBeenCalledTimes(4));
    expect(chrome.contextMenus.removeAll).toHaveBeenCalledTimes(1);
  });

  it('logs instead of throwing when the items cannot be set up', async () => {
    await boot();
    const error = new Error('menus are unavailable');
    chrome.contextMenus.removeAll.mockRejectedValue(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    chrome.emitRuntime('installed');

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(logged.mock.calls[0]).toContain(error);
    expect(chrome.contextMenus.create).not.toHaveBeenCalled();
  });

  it('copies the title of the tab', async () => {
    const copied = await bootWithOffscreen();

    chrome.emitMenuClick({ menuItemId: COPY_TITLE_MENU_ID, pageUrl: TAB.url }, TAB);

    await vi.waitFor(() => expect(copied).toEqual(['XAPP-134 - Jira']));
    await vi.waitFor(() => expect(chrome.offscreenOpen).toBe(false));
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('copies the URL of the tab', async () => {
    const copied = await bootWithOffscreen();

    chrome.emitMenuClick({ menuItemId: COPY_URL_MENU_ID, pageUrl: TAB.url }, TAB);

    await vi.waitFor(() => expect(copied).toEqual([TAB.url]));
  });

  it('falls back to the URL of the page when the tab does not tell it', async () => {
    const copied = await bootWithOffscreen();

    chrome.emitMenuClick({ menuItemId: COPY_URL_MENU_ID, pageUrl: TAB.url }, { id: 7 });

    await vi.waitFor(() => expect(copied).toEqual([TAB.url]));
  });

  it('leaves the clipboard alone when the page has no title', async () => {
    await bootWithOffscreen();

    chrome.emitMenuClick({ menuItemId: COPY_TITLE_MENU_ID, pageUrl: TAB.url }, { id: 7 });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it('logs instead of throwing when the copy fails', async () => {
    await bootWithOffscreen();
    document.execCommand = vi.fn(() => false);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    chrome.emitMenuClick({ menuItemId: COPY_URL_MENU_ID, pageUrl: TAB.url }, TAB);

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(String(logged.mock.calls[0][1])).toContain('could not copy');
  });
});

describe('path replace', () => {
  const pathRule = {
    id: 'p',
    pattern: '*.example.com/docs/*',
    from: 'old',
    to: 'new',
    mode: 'always',
  };

  beforeEach(() => {
    chrome = installFakeChrome({
      storage: { [STORAGE_KEY]: RULES, [PATH_REPLACE_STORAGE_KEY]: [pathRule] },
    });
  });

  it('replaces the path of a tab that opens a matching page', async () => {
    await boot();

    chrome.emitTabUpdated(5, { status: 'loading', url: 'https://a.example.com/docs/old' });

    await vi.waitFor(() => expect(chrome.scripting.executeScript).toHaveBeenCalled());
    const [injection] = chrome.scripting.executeScript.mock.calls[0];
    expect(injection.target).toEqual({ tabId: 5 });
    expect(injection.args).toEqual([
      'https://a.example.com/docs/old',
      'https://a.example.com/docs/new',
      null,
    ]);
  });

  it('logs instead of throwing when the page cannot be scripted', async () => {
    await boot();
    const error = new Error('Cannot access contents of the page');
    chrome.scripting.executeScript.mockRejectedValue(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    chrome.emitTabUpdated(6, { url: 'https://a.example.com/docs/old' });

    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(logged.mock.calls[0]).toContain(error);
  });
});

describe('YouTube transcript menu', () => {
  const YT_TAB = {
    id: 21,
    title: 'TypeScript/入門? - YouTube',
    url: 'https://www.youtube.com/watch?v=abc123',
  };

  afterEach(() => {
    Reflect.deleteProperty(document, 'execCommand');
  });

  it('copies and saves the exact same transcript body for the selected track', async () => {
    const copied = await bootWithOffscreen();
    const downloads: Array<{ filename: string; text: string }> = [];
    const toasts: Array<{ message: string; isError: boolean }> = [];
    const requestedUrls: string[][] = [];
    const readWorlds: Array<string | undefined> = [];
    const urlWorlds: Array<string | undefined> = [];

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        urlWorlds.push(injection.world);
        return [{ result: YT_TAB.url }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        readWorlds.push(injection.world);
        return [
          {
            result: {
              pageUrl: YT_TAB.url,
              pageTitle: YT_TAB.title,
              videoId: 'abc123',
              rawPlayerResponse: {
                videoDetails: { videoId: 'abc123', title: 'TypeScript/入門: 第1回?' },
                captions: {
                  playerCaptionsTracklistRenderer: {
                    captionTracks: [
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja',
                        languageCode: 'ja',
                        vssId: '.ja',
                      },
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=en&kind=asr',
                        languageCode: 'en',
                        vssId: 'a.en',
                        kind: 'asr',
                      },
                    ],
                    audioTracks: [{ defaultCaptionTrackIndex: 0 }],
                    defaultAudioTrackIndex: 0,
                  },
                },
              },
              selectedTrack: { vssId: 'a.en', languageCode: 'en', kind: 'asr' },
              tracklist: [],
            },
          },
        ];
      }
      if (injection.func.name === 'fetchCaptionBodyInPage') {
        requestedUrls.push((injection.args?.[0] as string[]) ?? []);
        return [
          {
            result: {
              ok: true,
              body: JSON.stringify({
                events: [
                  { tStartMs: 4000, segs: [{ utf8: 'Second line' }] },
                  { tStartMs: 1000, segs: [{ utf8: 'First' }, { utf8: ' line' }] },
                ],
              }),
            },
          },
        ];
      }
      if (injection.func.name === 'downloadTextInPage') {
        const [filename, text] = (injection.args ?? []) as [string, string];
        downloads.push({ filename, text });
        return [{ result: true }];
      }
      if (injection.func.name === 'showToastInPage') {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });

    chrome.emitMenuClick(
      { menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );
    await vi.waitFor(() => expect(copied).toEqual(['First line\nSecond line']));

    chrome.emitMenuClick(
      { menuItemId: SAVE_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );
    await vi.waitFor(() => expect(downloads).toHaveLength(1));

    expect(readWorlds).toEqual(['MAIN', 'MAIN']);
    expect(urlWorlds).toEqual(['ISOLATED', 'ISOLATED', 'ISOLATED', 'ISOLATED']);
    expect(requestedUrls[0][0]).toContain('lang=en');
    expect(requestedUrls[0][0]).toContain('kind=asr');
    expect(downloads[0]).toEqual({
      filename: 'TypeScript 入門 第1回.txt',
      text: copied[0],
    });
    expect(toasts).toEqual([
      { message: '文字起こし全文をコピーしました', isError: false },
      { message: '文字起こし全文をテキストで保存しました', isError: false },
    ]);
  });

  it('handles SPA navigation by refetching the current video page and never mutating clipboard on missing captions', async () => {
    await bootWithOffscreen();
    const toasts: Array<{ message: string; isError: boolean }> = [];
    const nextUrl = 'https://www.youtube.com/watch?v=nextVid';

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        return [{ result: nextUrl }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        return [
          {
            result: {
              pageUrl: nextUrl,
              pageTitle: 'Next Video - YouTube',
              videoId: 'nextVid',
              // Stale response from previous video.
              rawPlayerResponse: {
                videoDetails: { videoId: 'oldVid', title: 'Old Video' },
                captions: {
                  playerCaptionsTracklistRenderer: {
                    captionTracks: [
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=oldVid&lang=ja',
                        languageCode: 'ja',
                      },
                    ],
                  },
                },
              },
              selectedTrack: null,
              tracklist: [],
            },
          },
        ];
      }
      if (injection.func.name === 'fetchTextInPage') {
        return [
          {
            result: `<script>var ytInitialPlayerResponse = ${JSON.stringify({
              videoDetails: { videoId: 'nextVid', title: 'Next Video' },
              captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
            })};</script>`,
          },
        ];
      }
      if (injection.func.name === 'showToastInPage') {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });

    chrome.emitMenuClick(
      { menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: nextUrl },
      { id: 22, url: nextUrl },
    );

    await vi.waitFor(() =>
      expect(toasts).toEqual([
        {
          message:
            '動画の概要欄で「文字起こしを表示」を押し、本文が出てからもう一度お試しください。',
          isError: true,
        },
      ]),
    );
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it('falls back to the default track and then to the first ASR track when no track is selected', async () => {
    const copied = await bootWithOffscreen();
    const requestedUrls: string[][] = [];

    // Case 1: No selected track, defaultCaptionTrackIndex points to index 1.
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        return [{ result: YT_TAB.url }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        return [
          {
            result: {
              pageUrl: YT_TAB.url,
              pageTitle: YT_TAB.title,
              videoId: 'abc123',
              rawPlayerResponse: {
                videoDetails: { videoId: 'abc123', title: 'Default Track Video' },
                captions: {
                  playerCaptionsTracklistRenderer: {
                    captionTracks: [
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=en',
                        languageCode: 'en',
                        vssId: '.en',
                      },
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja',
                        languageCode: 'ja',
                        vssId: '.ja',
                      },
                    ],
                    audioTracks: [{ defaultCaptionTrackIndex: 1, hasDefaultTrack: true }],
                    defaultAudioTrackIndex: 0,
                  },
                },
              },
              selectedTrack: null,
              tracklist: [],
            },
          },
        ];
      }
      if (injection.func.name === 'fetchCaptionBodyInPage') {
        requestedUrls.push((injection.args?.[0] as string[]) ?? []);
        return [
          {
            result: {
              ok: true,
              body: '<transcript><text start="1.0">既定トラックの字幕</text></transcript>',
            },
          },
        ];
      }
      return [{ result: undefined }];
    });

    chrome.emitMenuClick(
      { menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );
    await vi.waitFor(() => expect(copied).toEqual(['既定トラックの字幕']));
    expect(requestedUrls[0][0]).toContain('lang=ja');

    // Case 2: No selected track and no default -> falls back to first (ASR) track.
    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        return [{ result: YT_TAB.url }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        return [
          {
            result: {
              pageUrl: YT_TAB.url,
              pageTitle: YT_TAB.title,
              videoId: 'abc123',
              rawPlayerResponse: {
                videoDetails: { videoId: 'abc123', title: 'ASR Only Video' },
                captions: {
                  playerCaptionsTracklistRenderer: {
                    captionTracks: [
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja&kind=asr',
                        languageCode: 'ja',
                        vssId: 'a.ja',
                        kind: 'asr',
                      },
                    ],
                  },
                },
              },
              selectedTrack: null,
              tracklist: [],
            },
          },
        ];
      }
      if (injection.func.name === 'fetchCaptionBodyInPage') {
        requestedUrls.push((injection.args?.[0] as string[]) ?? []);
        return [
          {
            result: {
              ok: true,
              body: JSON.stringify({
                events: [{ tStartMs: 0, segs: [{ utf8: '自動字幕の本文' }] }],
              }),
            },
          },
        ];
      }
      return [{ result: undefined }];
    });

    chrome.emitMenuClick(
      { menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );
    await vi.waitFor(() => expect(copied).toEqual(['既定トラックの字幕', '自動字幕の本文']));
    expect(requestedUrls[1][0]).toContain('kind=asr');
  });

  it('aborts without touching the clipboard when the tab switches video before output', async () => {
    const copied = await bootWithOffscreen();
    const urls = [YT_TAB.url, 'https://www.youtube.com/watch?v=switched999'];
    let urlReads = 0;

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        urlReads++;
        return [{ result: urls.shift() }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        return [
          {
            result: {
              pageUrl: YT_TAB.url,
              pageTitle: YT_TAB.title,
              videoId: 'abc123',
              rawPlayerResponse: {
                videoDetails: { videoId: 'abc123', title: 'Initial Video' },
                captions: {
                  playerCaptionsTracklistRenderer: {
                    captionTracks: [
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja',
                        languageCode: 'ja',
                        vssId: '.ja',
                      },
                    ],
                  },
                },
              },
              selectedTrack: null,
              tracklist: [],
            },
          },
        ];
      }
      if (injection.func.name === 'fetchCaptionBodyInPage') {
        return [
          {
            result: {
              ok: true,
              body: JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: 'stale' }] }] }),
            },
          },
        ];
      }
      return [{ result: undefined }];
    });

    chrome.emitMenuClick(
      { menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );

    await vi.waitFor(() => expect(urlReads).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(copied).toEqual([]);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it('invalidates an in-flight transcript copy when a newer copy action (title, URL, or transcript) runs', async () => {
    const copied = await bootWithOffscreen();
    const toasts: Array<{ message: string; isError: boolean }> = [];
    const deferredFetches: Array<() => void> = [];

    const tabs = new Map([
      [101, stubCaptionTab('slowA', 'stale transcript A', true)],
      [102, stubCaptionTab('slowB', 'stale transcript B', true)],
      [103, stubCaptionTab('slowC', 'stale transcript C', true)],
      [104, stubCaptionTab('fastD', 'fresh transcript D', false)],
    ]);

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      const entry = tabs.get(injection.target.tabId);
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        return [{ result: entry?.url }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        return [
          {
            result: entry
              ? {
                  pageUrl: entry.url,
                  pageTitle: `${entry.playerResponse.videoDetails.title} - YouTube`,
                  videoId: entry.playerResponse.videoDetails.videoId,
                  rawPlayerResponse: entry.playerResponse,
                  selectedTrack: null,
                  tracklist: [],
                }
              : undefined,
          },
        ];
      }
      if (injection.func.name === 'fetchCaptionBodyInPage') {
        if (entry?.defer) {
          await new Promise<void>((resolve) => {
            deferredFetches.push(resolve);
          });
        }
        return [{ result: { ok: true, body: entry?.body } }];
      }
      if (injection.func.name === 'showToastInPage') {
        const [message, isError] = (injection.args ?? []) as [string, boolean];
        toasts.push({ message, isError });
        return [{ result: undefined }];
      }
      return [];
    });

    // 1. Copy page title invalidates an in-flight transcript copy.
    const tabA = { id: 101, url: tabs.get(101)!.url, title: 'Video A - YouTube' };
    chrome.emitMenuClick({ menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: tabA.url }, tabA);
    await vi.waitFor(() => expect(deferredFetches).toHaveLength(1));

    chrome.emitMenuClick({ menuItemId: COPY_TITLE_MENU_ID, pageUrl: tabA.url }, tabA);
    await vi.waitFor(() => expect(copied).toEqual(['Video A - YouTube']));

    deferredFetches.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(copied).toEqual(['Video A - YouTube']);
    expect(toasts).toEqual([]);

    // 2. Copy page URL invalidates an in-flight transcript copy.
    const tabB = { id: 102, url: tabs.get(102)!.url, title: 'Video B - YouTube' };
    chrome.emitMenuClick({ menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: tabB.url }, tabB);
    await vi.waitFor(() => expect(deferredFetches).toHaveLength(1));

    chrome.emitMenuClick({ menuItemId: COPY_URL_MENU_ID, pageUrl: tabB.url }, tabB);
    await vi.waitFor(() => expect(copied).toEqual(['Video A - YouTube', tabB.url]));

    deferredFetches.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(copied).toEqual(['Video A - YouTube', tabB.url]);
    expect(toasts).toEqual([]);

    // 3. A newer transcript copy invalidates an older in-flight transcript copy.
    const tabC = { id: 103, url: tabs.get(103)!.url, title: 'Video C - YouTube' };
    const tabD = { id: 104, url: tabs.get(104)!.url, title: 'Video D - YouTube' };
    chrome.emitMenuClick({ menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: tabC.url }, tabC);
    await vi.waitFor(() => expect(deferredFetches).toHaveLength(1));

    chrome.emitMenuClick({ menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: tabD.url }, tabD);
    await vi.waitFor(() =>
      expect(copied).toEqual(['Video A - YouTube', tabB.url, 'fresh transcript D']),
    );

    deferredFetches.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(copied).toEqual(['Video A - YouTube', tabB.url, 'fresh transcript D']);
    expect(toasts).toEqual([{ message: '文字起こし全文をコピーしました', isError: false }]);
  });

  it('does not invalidate an in-flight transcript copy when saving a transcript', async () => {
    const copied = await bootWithOffscreen();
    const downloads: Array<{ filename: string; text: string }> = [];
    let releaseCopyFetch!: () => void;
    let copyFetchStarted = false;

    chrome.scripting.executeScript.mockImplementation(async (injection) => {
      if (injection.func.name === 'readCurrentPageUrlInPage') {
        return [{ result: YT_TAB.url }];
      }
      if (injection.func.name === 'readYouTubeCaptionContext') {
        return [
          {
            result: {
              pageUrl: YT_TAB.url,
              pageTitle: YT_TAB.title,
              videoId: 'abc123',
              rawPlayerResponse: {
                videoDetails: { videoId: 'abc123', title: 'Keep Copy' },
                captions: {
                  playerCaptionsTracklistRenderer: {
                    captionTracks: [
                      {
                        baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja',
                        languageCode: 'ja',
                        vssId: '.ja',
                      },
                    ],
                  },
                },
              },
              selectedTrack: null,
              tracklist: [],
            },
          },
        ];
      }
      if (injection.func.name === 'fetchCaptionBodyInPage') {
        if (!copyFetchStarted) {
          copyFetchStarted = true;
          await new Promise<void>((resolve) => {
            releaseCopyFetch = resolve;
          });
        }
        return [
          {
            result: {
              ok: true,
              body: JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: 'still copied' }] }] }),
            },
          },
        ];
      }
      if (injection.func.name === 'downloadTextInPage') {
        const [filename, text] = (injection.args ?? []) as [string, string];
        downloads.push({ filename, text });
        return [{ result: true }];
      }
      return [{ result: undefined }];
    });

    chrome.emitMenuClick(
      { menuItemId: COPY_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );
    await vi.waitFor(() => expect(copyFetchStarted).toBe(true));

    chrome.emitMenuClick(
      { menuItemId: SAVE_YOUTUBE_TRANSCRIPT_MENU_ID, pageUrl: YT_TAB.url },
      YT_TAB,
    );
    await vi.waitFor(() => expect(downloads).toHaveLength(1));

    releaseCopyFetch();
    await vi.waitFor(() => expect(copied).toEqual(['still copied']));
  });
});
