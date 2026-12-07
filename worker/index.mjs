
import {
  searchAnime,
  getAnimeDetail,
  getAnimeEpisodes,
  getFlixServers,
  resolveFlixEmbed,
  fetchUrl,
  descramblePlaylist,
} from './extractor.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS, HEAD',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });

function safeUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Only HTTPS URLs are allowed');
  }
  if (
    ['localhost', '127.0.0.1', '::1'].includes(url.hostname) ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname)
  ) {
    throw new Error('Private network URLs are not allowed');
  }
  return url;
}

async function handle(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  const q = url.searchParams;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (!['GET', 'HEAD'].includes(request.method)) {
    return json({ error: 'Method not allowed' }, 405);
  }

  if (path === '/health') {
    return json({ ok: true, service: 'reanimes-worker' });
  }

  if (path === '/api/search') {
    return json(await searchAnime(q.get('q') || '', Number(q.get('page') || 1)));
  }

  if (path.startsWith('/api/anime/')) {
    return json(await getAnimeDetail(decodeURIComponent(path.slice(11))));
  }

  if (path.startsWith('/api/episodes/')) {
    return json(await getAnimeEpisodes(decodeURIComponent(path.slice(14))));
  }

  if (path.startsWith('/api/servers/')) {
    const [id, ep] = path.slice(13).split('/').map(Number);
    if (!Number.isFinite(id) || !Number.isFinite(ep)) {
      return json({ error: 'Invalid ID or episode' }, 400);
    }
    return json(await getFlixServers(id, ep));
  }

  if (path === '/api/resolve') {
    const embed = q.get('embed');
    if (!embed) return json({ error: 'Missing embed URL' }, 400);

    const result = await resolveFlixEmbed(embed);

    return json({
      success: true,
      ...result,
      hlsProxyUrl: `/api/m3u8?url=${encodeURIComponent(result.streamUrl)}&pk=${encodeURIComponent(result.playlistKey)}`,
    });
  }

  if (path === '/api/m3u8') {
    const target = q.get('url');
    const pk = q.get('pk');
    if (!target || !pk) return json({ error: 'Missing URL or key' }, 400);

    const targetUrl = safeUrl(target);
    const upstream = await fetchUrl(targetUrl.toString());
    let playlist = upstream.text();

    if (!playlist.startsWith('#EXTM3U')) {
      playlist = descramblePlaylist(upstream.buffer, pk);
    }

    playlist = playlist.split(/\r?\n/).map(line => {
      const value = line.trim();
      if (!value) return line;

      if (value.startsWith('#EXT-X-KEY:') && value.includes('URI=')) {
        return value.replace(/URI="([^"]+)"/, (_, uri) =>
          `URI="/api/proxy?url=${encodeURIComponent(new URL(uri, targetUrl).toString())}"`
        );
      }

      if (value.startsWith('#')) return line;

      const resolved = new URL(value, targetUrl).toString();

      if (resolved.includes('.m3u8')) {
        return `/api/m3u8?url=${encodeURIComponent(resolved)}&pk=${encodeURIComponent(pk)}`;
      }

      return `/api/proxy?url=${encodeURIComponent(resolved)}`;
    }).join('\n');

    return new Response(request.method === 'HEAD' ? null : playlist, {
      headers: {
        ...CORS,
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (path === '/api/proxy') {
    const target = q.get('url');
    if (!target) return json({ error: 'Missing URL' }, 400);

    const targetUrl = safeUrl(target);
    const headers = new Headers({
      Referer: 'https://flixcloud.cc/',
      Origin: 'https://flixcloud.cc',
    });

    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);

    const upstream = await fetch(targetUrl.toString(), {
      headers,
      redirect: 'follow',
    });

    const responseHeaders = new Headers(CORS);

    for (const key of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
    ]) {
      const value = upstream.headers.get(key);
      if (value) responseHeaders.set(key, value);
    }

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  if (path === '/api/subtitles') {
    const target = q.get('url');
    if (!target) return json({ error: 'Missing subtitle URL' }, 400);

    const upstream = await fetchUrl(safeUrl(target).toString());
    let text = upstream.text();

    if (target.toLowerCase().endsWith('.srt')) {
      text = 'WEBVTT\n\n' + text.replace(
        /(\d{2}:\d{2}:\d{2}),(\d{3})/g,
        '$1.$2'
      );
    }

    return new Response(request.method === 'HEAD' ? null : text, {
      headers: { ...CORS, 'Content-Type': 'text/vtt; charset=utf-8' },
    });
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request) {
    try {
      return await handle(request);
    } catch (error) {
      return json({ error: error.message || 'Internal server error' }, 500);
    }
  },
};
