
import {
  searchAnime,
  getAnimeDetail,
  getAnimeEpisodes,
  getFlixServers,
  resolveFlixEmbed,
  descramblePlaylist,
} from './extractor.mjs';

import {
  getTopAnime,
  getLatestAired,
  getPopularAnime,
  getScheduleAnime,
} from './discovery.mjs';

import { inspectFlixWasm } from './wasm-check.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Accept-Ranges',
};

const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });

function safeUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid URL');
  }

  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !url.hostname
  ) {
    throw new Error('Only HTTPS URLs are allowed');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^0\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  ) {
    throw new Error('Private network URLs are not allowed');
  }

  return url;
}

async function safeFetch(input, options = {}) {
  let current = safeUrl(input);
  const method = options.method || 'GET';
  const headers = new Headers(options.headers || {});

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const response = await fetch(current.toString(), {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');

      if (!location) return response;

      if (i === MAX_REDIRECTS) {
        throw new Error('Too many upstream redirects');
      }

      current = safeUrl(new URL(location, current).toString());
      continue;
    }

    return response;
  }

  throw new Error('Unable to fetch upstream URL');
}

function absoluteApiUrl(request, path, params = {}) {
  const result = new URL(path, request.url);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      result.searchParams.set(key, String(value));
    }
  }

  return result.toString();
}

function proxyUrl(request, target) {
  return absoluteApiUrl(request, '/api/proxy', { url: target });
}

function playlistUrl(request, target, pk) {
  return absoluteApiUrl(request, '/api/m3u8', {
    url: target,
    pk,
  });
}

function isPlaylistUrl(value) {
  try {
    return /\.m3u8?$/i.test(new URL(value).pathname);
  } catch {
    return /\.m3u8?([?#]|$)/i.test(value);
  }
}

function rewritePlaylist(playlist, baseUrl, request, pk) {
  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();

      if (!trimmed) return line;

      if (trimmed.startsWith('#') && /URI="([^"]+)"/i.test(trimmed)) {
        return trimmed.replace(/URI="([^"]+)"/gi, (_match, uri) => {
          const absolute = new URL(uri, baseUrl).toString();

          if (isPlaylistUrl(absolute)) {
            return `URI="${playlistUrl(request, absolute, pk)}"`;
          }

          return `URI="${proxyUrl(request, absolute)}"`;
        });
      }

      if (trimmed.startsWith('#')) return line;

      const absolute = new URL(trimmed, baseUrl).toString();

      if (isPlaylistUrl(absolute)) {
        return playlistUrl(request, absolute, pk);
      }

      return proxyUrl(request, absolute);
    })
    .join('\n');
}

async function readLimited(response, maxBytes, label) {
  if (!response.ok) {
    throw new Error(`${label} request failed: ${response.status}`);
  }

  const declaredLength = Number(
    response.headers.get('Content-Length') || 0
  );

  if (declaredLength > maxBytes) {
    throw new Error(`${label} is too large`);
  }

  const buffer = await response.arrayBuffer();

  if (buffer.byteLength > maxBytes) {
    throw new Error(`${label} is too large`);
  }

  return new Uint8Array(buffer);
}

// Convert ASS timestamps such as 0:01:23.45 to WebVTT timestamps.
function assTimeToVtt(value) {
  const match = String(value || '').trim().match(
    /^(\d+):(\d{2}):(\d{2})\.(\d{1,2})$/
  );

  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const centiseconds = Number(match[4].padEnd(2, '0'));

  if (
    !Number.isFinite(hours) ||
    minutes > 59 ||
    seconds > 59
  ) {
    return null;
  }

  const milliseconds = centiseconds * 10;

  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')}.` +
    `${String(milliseconds).padStart(3, '0')}`
  );
}

// Convert ASS dialogue text into readable subtitle text.
function cleanAssText(value) {
  return String(value || '')
    // Remove ASS override blocks.
    .replace(/\{[^}]*\}/g, '')
    // Convert ASS line breaks.
    .replace(/\\[Nn]/g, '\n')
    // Convert hard spaces.
    .replace(/\\h/g, ' ')
    // Remove remaining ASS formatting commands.
    .replace(/\\[a-zA-Z]+\d*/g, '')
    // Remove ASS drawing commands.
    .replace(/<[^>]*>/g, '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function splitAssDialogue(line, fieldCount) {
  const values = [];
  let remaining = line;

  for (let i = 0; i < fieldCount - 1; i++) {
    const comma = remaining.indexOf(',');

    if (comma === -1) return null;

    values.push(remaining.slice(0, comma).trim());
    remaining = remaining.slice(comma + 1);
  }

  values.push(remaining.trim());

  return values;
}

// Convert ASS/SSA subtitles to WebVTT.
function convertAssToVtt(input) {
  const source = String(input || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const lines = source.split('\n');

  let inEvents = false;
  let format = [];
  const cues = [];

  for (const originalLine of lines) {
    const line = originalLine.trim();

    if (!line) continue;

    if (/^\[Events\]$/i.test(line)) {
      inEvents = true;
      continue;
    }

    if (/^\[.+\]$/.test(line)) {
      inEvents = false;
      continue;
    }

    if (!inEvents) continue;

    if (/^Format\s*:/i.test(line)) {
      format = line
        .slice(line.indexOf(':') + 1)
        .split(',')
        .map((field) => field.trim().toLowerCase());

      continue;
    }

    if (!/^Dialogue\s*:/i.test(line)) continue;

    const dialogue = line.slice(line.indexOf(':') + 1).trim();

    const fields = format.length
      ? format
      : [
          'layer',
          'start',
          'end',
          'style',
          'name',
          'marginl',
          'marginr',
          'marginv',
          'effect',
          'text',
        ];

    const values = splitAssDialogue(dialogue, fields.length);

    if (!values) continue;

    const startIndex = fields.indexOf('start');
    const endIndex = fields.indexOf('end');
    const textIndex = fields.indexOf('text');

    if (startIndex === -1 || endIndex === -1 || textIndex === -1) {
      continue;
    }

    const start = assTimeToVtt(values[startIndex]);
    const end = assTimeToVtt(values[endIndex]);
    const text = cleanAssText(values[textIndex]);

    if (!start || !end || !text) continue;

    // Skip ASS vector drawing commands rather than displaying their data.
    if (/\\p[1-9]/i.test(values[textIndex])) continue;

    cues.push({
      start,
      end,
      text,
    });
  }

  if (!cues.length) {
    throw new Error('ASS subtitle contains no readable dialogue cues');
  }

  return (
    'WEBVTT\n\n' +
    cues
      .map((cue) => `${cue.start} --> ${cue.end}\n${cue.text}`)
      .join('\n\n') +
    '\n'
  );
}

function isAssSubtitle(target, subtitle) {
  let pathname = '';

  try {
    pathname = new URL(target).pathname;
  } catch {
    pathname = target;
  }

  return (
    /\.ass$/i.test(pathname) ||
    /\.ssa$/i.test(pathname) ||
    /^\s*\[Script Info\]/i.test(subtitle) ||
    /^\s*\[Events\]/im.test(subtitle)
  );
}

async function handle(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  const q = url.searchParams;
  const isHead = request.method === 'HEAD';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (!['GET', 'HEAD'].includes(request.method)) {
    return json({ error: 'Method not allowed' }, 405);
  }

  if (path === '/health') {
    return json({ ok: true, service: 'reanimes-worker' });
  }

  // Discovery: daily, weekly, or monthly top anime.
  if (path === '/api/top') {
    const period = q.get('period') || 'week';
    const limit = Number(q.get('limit') || 20);

    if (!['day', 'week', 'month'].includes(period)) {
      return json(
        { error: 'Invalid period. Use day, week, or month.' },
        400
      );
    }

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      return json(
        { error: 'Invalid limit. Use a number from 1 to 50.' },
        400
      );
    }

    return json(await getTopAnime(period, limit));
  }

  // Discovery: latest aired anime.
  if (path === '/api/latest-aired') {
    const limit = Number(q.get('limit') || 20);

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      return json(
        { error: 'Invalid limit. Use a number from 1 to 50.' },
        400
      );
    }

    return json(await getLatestAired(limit));
  }

  // Discovery: popular anime catalogue.
  if (path === '/api/popular') {
    const limit = Number(q.get('limit') || 20);
    const offset = Number(q.get('offset') || 0);

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      return json(
        { error: 'Invalid limit. Use a number from 1 to 50.' },
        400
      );
    }

    if (!Number.isSafeInteger(offset) || offset < 0) {
      return json({ error: 'Invalid offset' }, 400);
    }

    return json(await getPopularAnime(limit, offset));
  }

  // Discovery: upcoming anime / weekly airing schedule.
  if (path === '/api/schedule') {
    return json(await getScheduleAnime());
  }

  if (path === '/api/search') {
    const page = Number(q.get('page') || 1);

    if (!Number.isSafeInteger(page) || page < 1) {
      return json({ error: 'Invalid page number' }, 400);
    }

    return json(await searchAnime(q.get('q') || '', page));
  }

  if (path.startsWith('/api/anime/')) {
    const slug = decodeURIComponent(path.slice('/api/anime/'.length));
    return json(await getAnimeDetail(slug));
  }

  if (path.startsWith('/api/episodes/')) {
    const slug = decodeURIComponent(
      path.slice('/api/episodes/'.length)
    );

    return json(await getAnimeEpisodes(slug));
  }

  if (path.startsWith('/api/servers/')) {
    const parts = path.slice('/api/servers/'.length).split('/');

    if (parts.length !== 2) {
      return json({ error: 'Invalid server request' }, 400);
    }

    const id = Number(parts[0]);
    const episode = Number(parts[1]);

    if (
      !Number.isSafeInteger(id) ||
      !Number.isFinite(episode) ||
      id <= 0 ||
      episode <= 0
    ) {
      return json({ error: 'Invalid ID or episode' }, 400);
    }

    return json(await getFlixServers(id, episode));
  }

  if (path === '/api/wasm-check') {
    const embed = q.get('embed');

    if (!embed) {
      return json({ error: 'Missing embed URL' }, 400);
    }

    return json(await inspectFlixWasm(embed));
  }

  if (path === '/api/resolve') {
    const embed = q.get('embed');

    if (!embed) {
      return json({ error: 'Missing embed URL' }, 400);
    }

    const result = await resolveFlixEmbed(embed);
    const streamUrl = safeUrl(result.streamUrl).toString();

    return json({
      success: true,
      ...result,
      streamUrl,
      hlsProxyUrl: playlistUrl(
        request,
        streamUrl,
        result.playlistKey
      ),
    });
  }

  if (path === '/api/m3u8') {
    const target = q.get('url');
    const pk = q.get('pk');

    if (!target || !pk) {
      return json({ error: 'Missing URL or key' }, 400);
    }

    const targetUrl = safeUrl(target);

    const upstream = await safeFetch(targetUrl.toString(), {
      headers: {
        Referer: 'https://flixcloud.cc/',
        Origin: 'https://flixcloud.cc',
      },
    });

    const bytes = await readLimited(
      upstream,
      MAX_PLAYLIST_BYTES,
      'Playlist'
    );

    let playlist = new TextDecoder().decode(bytes);

    if (!playlist.trimStart().startsWith('#EXTM3U')) {
      playlist = descramblePlaylist(bytes, pk);
    }

    if (!playlist.trimStart().startsWith('#EXTM3U')) {
      throw new Error('Invalid HLS playlist');
    }

    const rewritten = rewritePlaylist(
      playlist,
      targetUrl,
      request,
      pk
    );

    return new Response(isHead ? null : rewritten, {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (path === '/api/proxy') {
    const target = q.get('url');

    if (!target) {
      return json({ error: 'Missing URL' }, 400);
    }

    const headers = new Headers({
      Referer: 'https://flixcloud.cc/',
      Origin: 'https://flixcloud.cc',
    });

    const range = request.headers.get('Range');

    if (range) headers.set('Range', range);

    const upstream = await safeFetch(safeUrl(target).toString(), {
      method: request.method,
      headers,
    });

    const responseHeaders = new Headers(CORS);

    for (const key of [
      'Content-Type',
      'Content-Length',
      'Content-Range',
      'Accept-Ranges',
      'Cache-Control',
      'Last-Modified',
      'ETag',
    ]) {
      const value = upstream.headers.get(key);

      if (value) responseHeaders.set(key, value);
    }

    return new Response(isHead ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  if (path === '/api/subtitles') {
    const target = q.get('url');

    if (!target) {
      return json({ error: 'Missing subtitle URL' }, 400);
    }

    const targetUrl = safeUrl(target);

    const upstream = await safeFetch(targetUrl.toString(), {
      headers: {
        Referer: 'https://flixcloud.cc/',
        Origin: 'https://flixcloud.cc',
        Accept: 'text/vtt, text/plain, */*',
      },
    });

    const bytes = await readLimited(
      upstream,
      MAX_SUBTITLE_BYTES,
      'Subtitle'
    );

    let subtitle = new TextDecoder().decode(bytes);

    // Convert ASS and SSA to WebVTT.
    if (isAssSubtitle(target, subtitle)) {
      subtitle = convertAssToVtt(subtitle);
    } else if (
      /\.srt(?:$|[?#])/i.test(target) ||
      /^\uFEFF?\s*\d+\r?\n\d{2}:\d{2}:\d{2},\d{3}/.test(subtitle)
    ) {
      subtitle =
        'WEBVTT\n\n' +
        subtitle
          .replace(/^\uFEFF/, '')
          .replace(
            /(\d{2}:\d{2}:\d{2}),(\d{3})/g,
            '$1.$2'
          );
    }

    if (!subtitle.trimStart().startsWith('WEBVTT')) {
      return json(
        { error: 'Subtitle is not valid WebVTT, SRT, ASS or SSA' },
        415
      );
    }

    return new Response(isHead ? null : subtitle, {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request) {
    try {
      return await handle(request);
    } catch (error) {
      return json(
        { error: error?.message || 'Internal server error' },
        500
      );
    }
  },
};
