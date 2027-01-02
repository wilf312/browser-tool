/**
 * Service worker: mirrors the stored rules into declarativeNetRequest so the
 * redirect happens before the retired domain is ever requested, runs the
 * reload timers whose alarms wake it back up, replaces the path of the pages
 * a path replace rule matches, and answers the context menu
 * items that copy the page's title and URL.
 */

import { loadRules, onRulesChanged } from './lib/storage';
import { syncDynamicRules } from './lib/dnr-sync';
import { runReloadAlarm, stopReloadJob } from './lib/reload-jobs';
import { COPY_TITLE_MENU_ID, COPY_URL_MENU_ID, textToCopy } from './lib/page-copy';
import { writeToClipboard } from './lib/clipboard';
import { t } from './lib/i18n';
import { forgetTab, handleTabUpdated } from './lib/path-replace-tabs';
import {
  COPY_YOUTUBE_TRANSCRIPT_MENU_ID,
  SAVE_YOUTUBE_TRANSCRIPT_MENU_ID,
  YOUTUBE_MENU_CONTEXTS,
  YOUTUBE_VIDEO_URL_PATTERNS,
  youtubeTranscriptAction,
} from './lib/youtube-transcript';
import { handleYouTubeTranscriptAction } from './lib/youtube-transcript-tabs';

async function refresh(): Promise<void> {
  try {
    await syncDynamicRules(await loadRules());
  } catch (error) {
    console.error('[nanatsudougu] failed to sync redirect rules', error);
  }
}

chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);

onRulesChanged((rules) => {
  syncDynamicRules(rules).catch((error: unknown) => {
    console.error('[nanatsudougu] failed to sync redirect rules', error);
  });
});

// The reload timers live in alarms, so this is where they are run: the worker is
// shut down between two reloads and started again by the alarm that is due.
chrome.alarms.onAlarm.addListener((alarm) => {
  runReloadAlarm(alarm.name).catch((error: unknown) => {
    console.error('[nanatsudougu] failed to run the reload timer', error);
  });
});

// A closed tab cannot be reloaded; its timer goes with it.
chrome.tabs.onRemoved.addListener((tabId) => {
  forgetTab(tabId);
  stopReloadJob(tabId).catch((error: unknown) => {
    console.error('[nanatsudougu] failed to stop the reload timer', error);
  });
});

// The path replace rules: the worker only hears the URL of the hosts the user
// granted, so nothing else is ever looked at.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  handleTabUpdated(tabId, change, tab).catch((error: unknown) => {
    console.error('[nanatsudougu] failed to replace the path', error);
  });
});

// Menu items outlive the worker, so they are created when the extension is
// installed or updated — after clearing the old ones, whose ids would clash.
// Startup builds them again so a change of browser language reaches the labels.
async function setUpContextMenus(): Promise<void> {
  try {
    await chrome.contextMenus.removeAll();
    // `all` includes the toolbar icon's own menu.
    chrome.contextMenus.create({
      id: COPY_TITLE_MENU_ID,
      title: t('menu_copy_page_title'),
      contexts: ['all'],
    });
    chrome.contextMenus.create({
      id: COPY_URL_MENU_ID,
      title: t('menu_copy_page_url'),
      contexts: ['all'],
    });
    chrome.contextMenus.create({
      id: COPY_YOUTUBE_TRANSCRIPT_MENU_ID,
      title: t('menu_copy_youtube_transcript'),
      contexts: [...YOUTUBE_MENU_CONTEXTS],
      documentUrlPatterns: [...YOUTUBE_VIDEO_URL_PATTERNS],
    });
    chrome.contextMenus.create({
      id: SAVE_YOUTUBE_TRANSCRIPT_MENU_ID,
      title: t('menu_save_youtube_transcript'),
      contexts: [...YOUTUBE_MENU_CONTEXTS],
      documentUrlPatterns: [...YOUTUBE_VIDEO_URL_PATTERNS],
    });
  } catch (error) {
    console.error('[nanatsudougu] failed to set up the context menu', error);
  }
}

chrome.runtime.onInstalled.addListener(setUpContextMenus);
chrome.runtime.onStartup.addListener(setUpContextMenus);

let clipboardCopyGeneration = 0;

// Picking a menu item grants activeTab, which is what lets the tab's title be
// read and YouTube transcript helpers be run without the `tabs` permission.
chrome.contextMenus.onClicked.addListener((info, tab) => {
  const transcriptAction = youtubeTranscriptAction(info.menuItemId);
  if (transcriptAction !== null) {
    let isCurrentCopy: (() => boolean) | undefined;
    if (transcriptAction === 'copy') {
      const generation = ++clipboardCopyGeneration;
      isCurrentCopy = () => generation === clipboardCopyGeneration;
    }
    handleYouTubeTranscriptAction(transcriptAction, tab, info.pageUrl, isCurrentCopy).catch(
      (error: unknown) => {
        console.error('[nanatsudougu] failed to export the YouTube transcript', error);
      },
    );
    return;
  }

  const text = textToCopy(info.menuItemId, { title: tab?.title, url: tab?.url ?? info.pageUrl });
  if (text === null) return;
  clipboardCopyGeneration++;
  writeToClipboard(text).catch((error: unknown) => {
    console.error('[nanatsudougu] failed to copy to the clipboard', error);
  });
});

// The worker also wakes up on its own; re-sync so a restart never loses the rules.
refresh();
