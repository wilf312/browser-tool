import { describe, expect, it } from 'vitest';
import {
  COPY_YOUTUBE_TRANSCRIPT_MENU_ID,
  SAVE_YOUTUBE_TRANSCRIPT_MENU_ID,
  buildCaptionFetchUrls,
  buildTranscriptFilename,
  cleanYouTubePageTitle,
  decodeHtmlEntities,
  extractPlayerResponseFromHtml,
  extractYouTubeVideoId,
  isAllowedCaptionUrl,
  normalizePlayerResponse,
  parseJson3Transcript,
  parseTranscript,
  parseXmlTranscript,
  sanitizeFilenameBase,
  selectCaptionTrack,
  youtubeTranscriptAction,
  type YouTubeCaptionTrack,
} from './youtube-transcript';

function track(overrides: Partial<YouTubeCaptionTrack> = {}): YouTubeCaptionTrack {
  return {
    baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja',
    languageCode: 'ja',
    vssId: '.ja',
    ...overrides,
  };
}

describe('youtubeTranscriptAction', () => {
  it('recognizes the copy and save menu ids', () => {
    expect(youtubeTranscriptAction(COPY_YOUTUBE_TRANSCRIPT_MENU_ID)).toBe('copy');
    expect(youtubeTranscriptAction(SAVE_YOUTUBE_TRANSCRIPT_MENU_ID)).toBe('save');
  });

  it('ignores unrelated menu ids', () => {
    expect(youtubeTranscriptAction('copy-page-title')).toBeNull();
    expect(youtubeTranscriptAction(42)).toBeNull();
  });
});

describe('extractYouTubeVideoId', () => {
  it('extracts video ids from watch, shorts, and live URLs across YouTube hosts', () => {
    expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      'dQw4w9WgXcQ',
    );
    expect(extractYouTubeVideoId('https://m.youtube.com/watch?list=PL1&v=abc_123-XYZ&t=9s')).toBe(
      'abc_123-XYZ',
    );
    expect(extractYouTubeVideoId('https://youtube.com/shorts/shortId123?feature=share')).toBe(
      'shortId123',
    );
    expect(extractYouTubeVideoId('https://www.youtube.com/live/liveId999/')).toBe('liveId999');
    expect(extractYouTubeVideoId('https://music.youtube.com/watch?v=musicId1')).toBe('musicId1');
  });

  it('returns null for non-video pages, missing ids, or non-YouTube URLs', () => {
    expect(extractYouTubeVideoId(undefined)).toBeNull();
    expect(extractYouTubeVideoId('not a url')).toBeNull();
    expect(extractYouTubeVideoId('chrome://extensions')).toBeNull();
    expect(extractYouTubeVideoId('https://evil-youtube.com/watch?v=abc123')).toBeNull();
    expect(extractYouTubeVideoId('https://www.youtube.com/')).toBeNull();
    expect(extractYouTubeVideoId('https://www.youtube.com/watch')).toBeNull();
    expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=   ')).toBeNull();
    expect(extractYouTubeVideoId('https://www.youtube.com/shorts/')).toBeNull();
    expect(extractYouTubeVideoId('https://www.youtube.com/results?search_query=test')).toBeNull();
  });
});

describe('normalizePlayerResponse & extractPlayerResponseFromHtml', () => {
  it('normalizes video details, caption tracks (including ASR and runs names), and audio tracks', () => {
    const normalized = normalizePlayerResponse({
      videoDetails: { videoId: 'vid1', title: 'Sample Video' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=vid1&lang=en&kind=asr',
              languageCode: 'en',
              vssId: 'a.en',
              kind: 'asr',
              name: { simpleText: 'English (auto-generated)' },
              isTranslatable: true,
            },
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=vid1&lang=ja',
              languageCode: 'ja',
              vss_id: '.ja',
              name: { runs: [{ text: '日本' }, { text: '語' }] },
              isTranslatable: false,
            },
            // Missing required fields are dropped.
            { baseUrl: '', languageCode: 'fr' },
            'not-an-object',
          ],
          audioTracks: [
            {
              captionTrackIndices: [0, 1, 'bad'],
              defaultCaptionTrackIndex: 1,
              hasDefaultTrack: true,
            },
            'ignored',
          ],
          defaultAudioTrackIndex: 0,
        },
      },
    });

    expect(normalized).toEqual({
      videoId: 'vid1',
      title: 'Sample Video',
      captionTracks: [
        {
          baseUrl: 'https://www.youtube.com/api/timedtext?v=vid1&lang=en&kind=asr',
          languageCode: 'en',
          vssId: 'a.en',
          kind: 'asr',
          name: 'English (auto-generated)',
          isTranslatable: true,
        },
        {
          baseUrl: 'https://www.youtube.com/api/timedtext?v=vid1&lang=ja',
          languageCode: 'ja',
          vssId: '.ja',
          kind: undefined,
          name: '日本語',
          isTranslatable: false,
        },
      ],
      audioTracks: [
        { captionTrackIndices: [0, 1], defaultCaptionTrackIndex: 1, hasDefaultTrack: true },
      ],
      defaultAudioTrackIndex: 0,
    });
  });

  it('returns null for non-objects or completely empty objects', () => {
    expect(normalizePlayerResponse(null)).toBeNull();
    expect(normalizePlayerResponse([])).toBeNull();
    expect(normalizePlayerResponse({})).toBeNull();
  });

  it('extracts ytInitialPlayerResponse from HTML even when title contains braces and quotes', () => {
    const payload = {
      videoDetails: { videoId: 'vid2', title: 'Intro: {braces}; "quoted" \\ test' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: 'https://www.youtube.com/api/timedtext?v=vid2&lang=ja',
              languageCode: 'ja',
              vssId: '.ja',
              name: '日本語',
            },
          ],
        },
      },
    };
    const html = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(payload)};</script></html>`;

    const extracted = extractPlayerResponseFromHtml(html);
    expect(extracted?.videoId).toBe('vid2');
    expect(extracted?.title).toBe('Intro: {braces}; "quoted" \\ test');
    expect(extracted?.captionTracks).toHaveLength(1);
    expect(extracted?.captionTracks[0].name).toBe('日本語');
  });

  it('supports window["ytInitialPlayerResponse"] and skips malformed earlier matches', () => {
    const html = [
      '<script>var ytInitialPlayerResponse = {broken json};</script>',
      '<script>var ytInitialPlayerResponse = {unterminated</script>',
      '<script>window["ytInitialPlayerResponse"] = {"videoDetails":{"videoId":"vid3","title":"OK"}};</script>',
    ].join('');

    const extracted = extractPlayerResponseFromHtml(html);
    expect(extracted?.videoId).toBe('vid3');
    expect(extracted?.title).toBe('OK');
  });

  it('returns null when no valid player response exists in HTML', () => {
    expect(extractPlayerResponseFromHtml('<html><body>no data</body></html>')).toBeNull();
  });
});

describe('selectCaptionTrack', () => {
  const manualJa = track({
    vssId: '.ja',
    languageCode: 'ja',
    name: '日本語',
    isTranslatable: true,
  });
  const asrJa = track({
    baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=ja&kind=asr',
    vssId: 'a.ja',
    languageCode: 'ja',
    kind: 'asr',
    name: '日本語 (自動生成)',
    isTranslatable: true,
  });
  const manualEn = track({
    baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123&lang=en',
    vssId: '.en',
    languageCode: 'en',
    name: 'English',
    isTranslatable: true,
  });

  it('returns null when no caption tracks exist', () => {
    expect(selectCaptionTrack({ captionTracks: [], audioTracks: [] })).toBeNull();
  });

  it('prefers the currently selected track by vssId, distinguishing manual vs ASR', () => {
    const response = {
      captionTracks: [manualJa, asrJa, manualEn],
      audioTracks: [{ defaultCaptionTrackIndex: 0 }],
      defaultAudioTrackIndex: 0,
    };

    expect(
      selectCaptionTrack(response, { vssId: 'a.ja', languageCode: 'ja', kind: 'asr' }),
    ).toEqual({ track: asrJa, translationLanguageCode: undefined });
    expect(selectCaptionTrack(response, { vssId: '.en', languageCode: 'en' })).toEqual({
      track: manualEn,
      translationLanguageCode: undefined,
    });
  });

  it('matches selected track by languageCode, kind, and name when vssId is unavailable', () => {
    const enUs = track({
      baseUrl: 'https://www.youtube.com/api/timedtext?v=1&lang=en&name=CC',
      vssId: '.en.cc',
      languageCode: 'en',
      name: 'English (CC)',
    });
    const response = {
      captionTracks: [manualEn, enUs, asrJa],
      audioTracks: [],
    };

    expect(selectCaptionTrack(response, { languageCode: 'en', name: 'English (CC)' })?.track).toBe(
      enUs,
    );
    expect(selectCaptionTrack(response, { languageCode: 'ja', kind: 'asr' })?.track).toBe(asrJa);
    // Falls back to language match if kind does not match any track in that language.
    expect(selectCaptionTrack(response, { languageCode: 'en', kind: 'asr' })?.track).toBe(manualEn);
  });

  it('preserves active auto-translation language when the selected track is translatable', () => {
    const nonTranslatable = track({ ...manualEn, isTranslatable: false });
    const translatableResponse = { captionTracks: [manualEn], audioTracks: [] };
    const nonTranslatableResponse = { captionTracks: [nonTranslatable], audioTracks: [] };

    expect(
      selectCaptionTrack(translatableResponse, {
        vssId: '.en',
        languageCode: 'en',
        translationLanguageCode: 'ja',
      }),
    ).toEqual({ track: manualEn, translationLanguageCode: 'ja' });

    // Same language or non-translatable track drops tlang.
    expect(
      selectCaptionTrack(translatableResponse, {
        vssId: '.en',
        languageCode: 'en',
        translationLanguageCode: 'en',
      }),
    ).toEqual({ track: manualEn, translationLanguageCode: undefined });

    expect(
      selectCaptionTrack(nonTranslatableResponse, {
        vssId: '.en',
        languageCode: 'en',
        translationLanguageCode: 'ja',
      }),
    ).toEqual({ track: nonTranslatable, translationLanguageCode: undefined });
  });

  it('falls back to the default track from audioTracks when no track is selected', () => {
    const response = {
      captionTracks: [manualEn, manualJa, asrJa],
      audioTracks: [
        { defaultCaptionTrackIndex: 0 },
        { defaultCaptionTrackIndex: 1, hasDefaultTrack: true },
      ],
      defaultAudioTrackIndex: 1,
    };

    expect(selectCaptionTrack(response, null)).toEqual({ track: manualJa });
    expect(selectCaptionTrack(response, {})).toEqual({ track: manualJa });
    // Unknown selected track also falls back cleanly.
    expect(selectCaptionTrack(response, { languageCode: 'fr' })).toEqual({ track: manualJa });
  });

  it('uses audioTracks default when defaultAudioTrackIndex is omitted', () => {
    const response = {
      captionTracks: [manualEn, manualJa],
      audioTracks: [{ defaultCaptionTrackIndex: 1, hasDefaultTrack: true }],
    };
    expect(selectCaptionTrack(response)).toEqual({ track: manualJa });

    const fallbackAudio = {
      captionTracks: [manualEn, manualJa],
      audioTracks: [{ defaultCaptionTrackIndex: 1 }],
    };
    expect(selectCaptionTrack(fallbackAudio)).toEqual({ track: manualJa });
  });

  it('falls back to the player tracklist default when audioTracks has no default index', () => {
    const response = { captionTracks: [manualEn, manualJa], audioTracks: [] };
    const tracklist = [
      { vssId: '.en', languageCode: 'en', isDefault: false },
      { vssId: '.ja', languageCode: 'ja', isDefault: true },
    ];

    expect(selectCaptionTrack(response, null, tracklist)).toEqual({ track: manualJa });
  });

  it('falls back to the first track (including ASR-only videos) when no selected or default track exists', () => {
    const asrOnly = { captionTracks: [asrJa], audioTracks: [] };
    expect(selectCaptionTrack(asrOnly)).toEqual({ track: asrJa });

    const outOfRangeDefault = {
      captionTracks: [manualEn, manualJa],
      audioTracks: [{ defaultCaptionTrackIndex: 99 }],
      defaultAudioTrackIndex: 0,
    };
    expect(selectCaptionTrack(outOfRangeDefault)).toEqual({ track: manualEn });
  });
});

describe('isAllowedCaptionUrl & buildCaptionFetchUrls', () => {
  it('allows only HTTPS YouTube /api/timedtext URLs without credentials or custom ports', () => {
    expect(isAllowedCaptionUrl('https://www.youtube.com/api/timedtext?v=abc&lang=ja')).toBe(true);
    expect(isAllowedCaptionUrl('https://m.youtube.com/api/timedtext?v=abc')).toBe(true);
    expect(isAllowedCaptionUrl('https://youtube.com/api/timedtext?v=abc')).toBe(true);

    expect(isAllowedCaptionUrl('http://www.youtube.com/api/timedtext?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://evil.example/api/timedtext?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://evil-youtube.com/api/timedtext?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://youtube.com.evil.com/api/timedtext?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://www.youtube.com/watch?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://www.youtube.com/api/timedtext/extra?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://www.youtube.com/api/timedtext/?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://www.youtube.com:8443/api/timedtext?v=abc')).toBe(false);
    expect(isAllowedCaptionUrl('https://user:pass@www.youtube.com/api/timedtext?v=abc')).toBe(
      false,
    );
    expect(isAllowedCaptionUrl('not a url')).toBe(false);
  });

  it('prefers JSON3, then srv3, then raw XML', () => {
    const urls = buildCaptionFetchUrls(
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja',
      'https://www.youtube.com/watch?v=abc',
    );
    expect(urls).toEqual([
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&fmt=json3',
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&fmt=srv3',
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja',
    ]);
  });

  it('appends tlang when translationLanguageCode is provided', () => {
    const urls = buildCaptionFetchUrls(
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja',
      'https://www.youtube.com/watch?v=abc',
      { translationLanguageCode: 'en' },
    );

    expect(urls).toEqual([
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&tlang=en&fmt=json3',
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&tlang=en&fmt=srv3',
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&tlang=en',
    ]);
  });

  it('tries same-origin YouTube host first when baseUrl points at another YouTube subdomain', () => {
    const urls = buildCaptionFetchUrls(
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja',
      'https://m.youtube.com/watch?v=abc',
    );
    expect(urls[0]).toBe('https://m.youtube.com/api/timedtext?v=abc&lang=ja&fmt=json3');
    expect(urls).toContain('https://www.youtube.com/api/timedtext?v=abc&lang=ja&fmt=json3');
  });

  it('resolves relative /api/timedtext only on HTTPS YouTube pages and rejects disallowed caption URLs', () => {
    expect(
      buildCaptionFetchUrls('/api/timedtext?v=abc&lang=ja', 'https://www.youtube.com/watch?v=abc'),
    ).toEqual([
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&fmt=json3',
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja&fmt=srv3',
      'https://www.youtube.com/api/timedtext?v=abc&lang=ja',
    ]);

    expect(
      buildCaptionFetchUrls('/api/timedtext?v=abc&lang=ja', 'http://www.youtube.com/watch?v=abc'),
    ).toEqual([]);
    expect(
      buildCaptionFetchUrls(
        'http://www.youtube.com/api/timedtext?v=abc&lang=ja',
        'https://www.youtube.com/watch?v=abc',
      ),
    ).toEqual([]);
    expect(
      buildCaptionFetchUrls(
        'https://evil.example/api/timedtext?v=abc&lang=ja',
        'https://www.youtube.com/watch?v=abc',
      ),
    ).toEqual([]);
    expect(
      buildCaptionFetchUrls(
        'https://www.youtube.com/watch?v=abc',
        'https://www.youtube.com/watch?v=abc',
      ),
    ).toEqual([]);
    expect(
      buildCaptionFetchUrls(
        '//evil.example/api/timedtext?v=abc&lang=ja',
        'https://www.youtube.com/watch?v=abc',
      ),
    ).toEqual([]);
    expect(buildCaptionFetchUrls('http://[::1', 'not a url')).toEqual([]);
  });
});

describe('decodeHtmlEntities', () => {
  it('decodes named, decimal, and hex entities without corrupting unknown ones', () => {
    expect(
      decodeHtmlEntities('A &amp; B &lt;tag&gt; &quot;hi&quot; &#39;ok&#39;&#x21;&nbsp;&unknown;'),
    ).toBe('A & B <tag> "hi" \'ok\'! &unknown;');
    // Out-of-range numeric code points stay untouched.
    expect(decodeHtmlEntities('&#x99999999; &#999999999;')).toBe('&#x99999999; &#999999999;');
  });
});

describe('parseJson3Transcript / parseXmlTranscript / parseTranscript', () => {
  it('joins ASR segments, drops blank/append-newline cues, and sorts by spoken order without timestamps', () => {
    const json3 = JSON.stringify({
      wireMagic: 'pb3',
      events: [
        { tStartMs: 0, dDurationMs: 1000, wWinId: 1 },
        {
          tStartMs: 5000,
          dDurationMs: 2000,
          segs: [{ utf8: '二番目' }, { utf8: 'の発話' }],
        },
        {
          tStartMs: 1000,
          dDurationMs: 2500,
          segs: [{ utf8: '最初の ' }, { utf8: '  発話  ' }],
        },
        {
          tStartMs: 3500,
          dDurationMs: 500,
          aAppend: 1,
          segs: [{ utf8: '\n' }],
        },
        {
          // Same timestamp preserves original order; multiline cue preserves clean line break.
          tStartMs: 5000,
          dDurationMs: 1500,
          segs: [{ utf8: '同じ時刻の\r\n後続発話' }],
        },
        {
          // Missing tStartMs keeps previous order.
          segs: [{ utf8: '時刻省略の発話' }],
        },
      ],
    });

    const result = parseTranscript(json3);
    expect(result).toBe('最初の 発話\n二番目の発話\n同じ時刻の\n後続発話\n時刻省略の発話');
    expect(result).not.toMatch(/\d+:\d+/);
  });

  it('parses srv3 XML with <s> segments and classic <transcript><text> XML', () => {
    const srv3 = `
      <timedtext format="3">
        <body>
          <p t="2000" d="1000"><s>Hello</s><s> world</s></p>
          <p t="500" d="1000"><s>First &amp;amp; &quot;early&quot;</s></p>
          <p t="2500" d="500">   \n  </p>
          <p t="3000" d="1000">Plain text &#39;ok&#39;</p>
        </body>
      </timedtext>
    `;
    expect(parseTranscript(srv3)).toBe('First &amp; "early"\nHello world\nPlain text \'ok\'');

    // Text outside <s> inside <p> (prefix, spaces, punctuation, entities, suffix) is preserved,
    // and cues sharing a timestamp keep their original spoken order.
    const srv3Mixed = `
      <timedtext format="3">
        <body>
          <p t="2000">Before &amp; <s>middle</s> after</p>
          <p t="1000">Prefix: <s>Hello</s> <s>world</s>!</p>
          <p t="2000"><s>Line 1</s>&#10;<s>Line 2</s></p>
        </body>
      </timedtext>
    `;
    expect(parseTranscript(srv3Mixed)).toBe(
      'Prefix: Hello world!\nBefore & middle after\nLine 1\nLine 2',
    );

    const classic = `
      <?xml version="1.0" encoding="utf-8" ?>
      <transcript>
        <text start="4.5" dur="1.2">Second &lt;line&gt;</text>
        <text start="1.2" dur="2.0"><i>First</i> line&#10;continued</text>
        <text start="6.0" dur="1.0">   </text>
      </transcript>
    `;
    expect(parseTranscript(classic)).toBe('First line\ncontinued\nSecond <line>');
  });

  it('returns null on empty, whitespace-only, malformed, or non-caption payloads', () => {
    expect(parseTranscript('')).toBeNull();
    expect(parseTranscript('   \n  ')).toBeNull();
    expect(parseTranscript('plain text')).toBeNull();
    expect(parseJson3Transcript('{invalid')).toBeNull();
    expect(parseJson3Transcript('{"events":[]}')).toBeNull();
    expect(
      parseJson3Transcript('{"events":[{"tStartMs":0,"segs":[{"utf8":"  \\n  "}]}]}'),
    ).toBeNull();
    expect(parseXmlTranscript('not xml')).toBeNull();
    expect(parseXmlTranscript('<transcript></transcript>')).toBeNull();
  });

  it('rejects HTML pages and truncated or malformed XML', () => {
    expect(
      parseTranscript('<!DOCTYPE html><html><body><p>Sign in required</p></body></html>'),
    ).toBeNull();
    expect(parseTranscript('<html><body><p>Access denied</p></body></html>')).toBeNull();
    expect(
      parseTranscript('<!-- <transcript> --><html><body><p>Blocked</p></body></html>'),
    ).toBeNull();
    expect(parseXmlTranscript('<p t="0">Fragment</p>')).toBeNull();
    expect(parseXmlTranscript('<svg><text start="0">Logo</text></svg>')).toBeNull();
    // Truncated srv3 / classic XML payloads must not become partial transcripts.
    expect(parseXmlTranscript('<timedtext format="3"><body><p t="0"><s>Hello</s></p>')).toBeNull();
    expect(
      parseXmlTranscript('<timedtext format="3"><body><p t="0"><s>Hello</s></p><p t="1000"><s>Cut'),
    ).toBeNull();
    expect(
      parseXmlTranscript('<timedtext format="3"><body><p t="0"><s>Mismatch</p></body></timedtext>'),
    ).toBeNull();
    expect(parseXmlTranscript('<transcript><text start="0">Hello</text>')).toBeNull();
    expect(
      parseXmlTranscript('<transcript><text start="0">Hello</text><text start="1">Cut'),
    ).toBeNull();
    expect(
      parseXmlTranscript('<transcript><text start="0">Hello</text></transcript>trailing'),
    ).toBeNull();
  });
});

describe('cleanYouTubePageTitle, sanitizeFilenameBase & buildTranscriptFilename', () => {
  it('strips notification counts and the trailing YouTube suffix from tab titles', () => {
    expect(cleanYouTubePageTitle('(3) TypeScript入門 - YouTube')).toBe('TypeScript入門');
    expect(cleanYouTubePageTitle('My Video - YouTube')).toBe('My Video');
    expect(cleanYouTubePageTitle('YouTube')).toBe('');
    expect(cleanYouTubePageTitle(undefined)).toBe('');
  });

  it('sanitizes forbidden path/Windows chars, control chars, dots, reserved names, and long UTF-8 titles', () => {
    expect(buildTranscriptFilename('第1回: TypeScript/React入門? <保存>')).toBe(
      '第1回 TypeScript React入門 保存.txt',
    );
    expect(buildTranscriptFilename('a\u0000b\u001fc\u007fd|e*f"g\\h')).toBe('a b c d e f g h.txt');
    expect(buildTranscriptFilename('...hidden...')).toBe('hidden.txt');
    expect(buildTranscriptFilename('   ...   ')).toBe('youtube-transcript.txt');
    expect(buildTranscriptFilename('')).toBe('youtube-transcript.txt');
    expect(buildTranscriptFilename(undefined)).toBe('youtube-transcript.txt');
    expect(buildTranscriptFilename('CON')).toBe('CON_.txt');
    expect(buildTranscriptFilename('nul')).toBe('nul_.txt');
    expect(buildTranscriptFilename('COM1.log')).toBe('COM1_.log.txt');
    expect(buildTranscriptFilename('console')).toBe('console.txt');

    // Long Japanese + emoji title stays under byte limit without splitting surrogate pairs.
    const longTitle = '🎥日本語タイトル'.repeat(30);
    const filename = buildTranscriptFilename(longTitle);
    expect(filename.endsWith('.txt')).toBe(true);
    const base = filename.slice(0, -4);
    expect(new TextEncoder().encode(base).length).toBeLessThanOrEqual(180);
    expect(sanitizeFilenameBase(longTitle)).toBe(base);
    // No broken lone UTF-16 surrogates.
    expect(base).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});
