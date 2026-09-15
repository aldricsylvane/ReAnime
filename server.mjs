import http from 'http';
import fs from 'fs';
import path from 'path';
import dns from 'dns';
import { fileURLToPath } from 'url';

if (dns.setDefaultResultOrder) {
    dns.setDefaultResultOrder('ipv4first');
}
import {
    fetchUrl,
    searchAnime,
    getAnimeDetail,
    getAnimeEpisodes,
    getFlixServers,
    resolveFlixEmbed,
    descramblePlaylist,
} from './extractor.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 8730;

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

function sendJson(res, data, status = 200) {
    setCorsHeaders(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
}

function sendError(res, message, status = 500) {
    setCorsHeaders(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: message, success: false }));
}

// Convert ASS subtitles to WebVTT for native video player support
function assToVtt(assText) {
    const lines = assText.split('\n');
    let vtt = 'WEBVTT\n\n';
    let inEvents = false;
    let formatFields = [];

    for (let rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith('[Events]')) {
            inEvents = true;
            continue;
        }
        if (!inEvents) continue;
        if (line.startsWith('Format:')) {
            formatFields = line.substring(7).split(',').map(f => f.trim().toLowerCase());
            continue;
        }
        if (line.startsWith('Dialogue:')) {
            const parts = line.substring(9).split(',');
            const fieldsCount = formatFields.length || 10;
            const startIdx = formatFields.indexOf('start') !== -1 ? formatFields.indexOf('start') : 1;
            const endIdx = formatFields.indexOf('end') !== -1 ? formatFields.indexOf('end') : 2;
            const textIdx = formatFields.indexOf('text') !== -1 ? formatFields.indexOf('text') : fieldsCount - 1;

            const start = (parts[startIdx] || '').trim();
            const end = (parts[endIdx] || '').trim();
            // Text may contain commas
            const text = parts.slice(textIdx).join(',')
                .replace(/\{[^}]+\}/g, '') // remove ASS style tags like {\b1}, {\pos(...)}
                .replace(/\\N/gi, '\n')
                .trim();

            if (start && end && text) {
                // ASS format: 0:01:23.45 -> VTT: 00:01:23.450
                const formatTime = (t) => {
                    const p = t.split(':');
                    let h = '00', m = '00', s = '00.000';
                    if (p.length === 3) {
                        h = p[0].padStart(2, '0');
                        m = p[1].padStart(2, '0');
                        const secP = p[2].split('.');
                        s = secP[0].padStart(2, '0') + '.' + (secP[1] || '0').padEnd(3, '0').slice(0, 3);
                    }
                    return `${h}:${m}:${s}`;
                };

                vtt += `${formatTime(start)} --> ${formatTime(end)}\n${text}\n\n`;
            }
        }
    }
    return vtt;
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
        setCorsHeaders(res);
        res.writeHead(204);
        res.end();
        return;
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const query = parsedUrl.searchParams;

    try {
        // --- API ROUTES ---

        if (pathname === '/api/search') {
            const q = query.get('q') || '';
            const page = parseInt(query.get('page') || '1', 10);
            const data = await searchAnime(q, page);
            return sendJson(res, data);
        }

        if (pathname.startsWith('/api/anime/')) {
            const slug = decodeURIComponent(pathname.replace('/api/anime/', ''));
            const data = await getAnimeDetail(slug);
            return sendJson(res, data);
        }

        if (pathname.startsWith('/api/episodes/')) {
            const slug = decodeURIComponent(pathname.replace('/api/episodes/', ''));
            const data = await getAnimeEpisodes(slug);
            return sendJson(res, data);
        }

        if (pathname.startsWith('/api/servers/')) {
            const parts = pathname.replace('/api/servers/', '').split('/');
            const anilistId = parseInt(parts[0], 10);
            const ep = parseInt(parts[1], 10);
            const data = await getFlixServers(anilistId, ep);
            return sendJson(res, data);
        }

        if (pathname === '/api/resolve') {
            const embed = query.get('embed');
            if (!embed) return sendError(res, 'Missing embed URL', 400);

            const result = await resolveFlixEmbed(embed);
            const hlsProxyUrl = `/api/m3u8?url=${encodeURIComponent(result.streamUrl)}&pk=${encodeURIComponent(result.playlistKey)}`;

            return sendJson(res, {
                success: true,
                ...result,
                hlsProxyUrl,
            });
        }

        // --- HLS PLAYLIST DE-SCRAMBLER & REWRITER ---
        if (pathname === '/api/m3u8') {
            const targetUrl = query.get('url');
            const pk = query.get('pk');
            if (!targetUrl || !pk) return sendError(res, 'Missing target url or pk', 400);

            const upstream = await fetchUrl(targetUrl, {
                headers: { Referer: 'https://flixcloud.cc/' },
            });

            let content = upstream.buffer.toString('utf8');
            if (!content.startsWith('#EXTM3U')) {
                content = descramblePlaylist(upstream.buffer, pk);
            }

            // Rewrite sub-playlist and relative paths
            const lines = content.split('\n');
            const rewritten = [];

            for (let line of lines) {
                const trimmed = line.trim();
                if (!trimmed) {
                    rewritten.push(line);
                    continue;
                }

                if (trimmed.startsWith('#EXT-X-MEDIA:') && trimmed.includes('URI=')) {
                    // Audio or subtitle track URI
                    const rewrittenLine = trimmed.replace(/URI="([^"]+)"/, (_, uri) => {
                        const resolved = new URL(uri, targetUrl).toString();
                        return `URI="/api/m3u8?url=${encodeURIComponent(resolved)}&pk=${encodeURIComponent(pk)}"`;
                    });
                    rewritten.push(rewrittenLine);
                } else if (trimmed.startsWith('#EXT-X-KEY:') && trimmed.includes('URI=')) {
                    // AES-128 encryption key
                    const rewrittenLine = trimmed.replace(/URI="([^"]+)"/, (_, uri) => {
                        const resolved = new URL(uri, targetUrl).toString();
                        return `URI="/api/proxy?url=${encodeURIComponent(resolved)}"`;
                    });
                    rewritten.push(rewrittenLine);
                } else if (!trimmed.startsWith('#')) {
                    // Either a sub-variant playlist (.m3u8) or a video segment
                    const resolved = new URL(trimmed, targetUrl).toString();
                    if (resolved.includes('.m3u8')) {
                        rewritten.push(`/api/m3u8?url=${encodeURIComponent(resolved)}&pk=${encodeURIComponent(pk)}`);
                    } else {
                        // Segment URL: route through proxy to ensure correct CDN Referer and Range headers
                        rewritten.push(`/api/proxy?url=${encodeURIComponent(resolved)}`);
                    }
                } else {
                    rewritten.push(line);
                }
            }

            setCorsHeaders(res);
            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Cache-Control': 'no-cache, no-store',
            });
            return res.end(rewritten.join('\n'));
        }

        // --- STREAM & KEY PROXY ---
        if (pathname === '/api/proxy') {
            const targetUrl = query.get('url');
            if (!targetUrl) return sendError(res, 'Missing proxy url', 400);

            const headers = {
                Referer: 'https://flixcloud.cc/',
                Origin: 'https://flixcloud.cc',
            };
            if (req.headers.range) {
                headers['Range'] = req.headers.range;
            }

            const upstream = await fetchUrl(targetUrl, { headers });

            setCorsHeaders(res);
            const outHeaders = {
                'Content-Type': upstream.headers['content-type'] || 'application/octet-stream',
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'public, max-age=3600',
            };
            if (upstream.headers['content-length']) outHeaders['Content-Length'] = upstream.headers['content-length'];
            if (upstream.headers['content-range']) outHeaders['Content-Range'] = upstream.headers['content-range'];

            res.writeHead(upstream.status, outHeaders);
            return res.end(upstream.buffer);
        }

        // --- SUBTITLES CONVERTER ---
        if (pathname === '/api/subtitles') {
            const subUrl = query.get('url');
            if (!subUrl) return sendError(res, 'Missing subtitle url', 400);

            const upstream = await fetchUrl(subUrl, {
                headers: { Referer: 'https://flixcloud.cc/' },
            });
            const text = upstream.buffer.toString('utf8');

            let vtt = text;
            if (subUrl.endsWith('.ass') || text.includes('[Script Info]') || text.includes('[Events]')) {
                vtt = assToVtt(text);
            } else if (subUrl.endsWith('.srt') || text.match(/^\d+\r?\n\d\d:\d\d:\d\d/m)) {
                vtt = 'WEBVTT\n\n' + text.replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2');
            }

            setCorsHeaders(res);
            res.writeHead(200, {
                'Content-Type': 'text/vtt; charset=utf-8',
                'Cache-Control': 'public, max-age=86400',
            });
            return res.end(vtt);
        }

        // --- STATIC FILE SERVING ---
        let filePath = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
        if (!fs.existsSync(filePath)) {
            filePath = path.join(__dirname, 'index.html');
        }

        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.mjs': 'application/javascript; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.svg': 'image/svg+xml',
            '.ico': 'image/x-icon',
        };

        const contentType = mimeTypes[ext] || 'application/octet-stream';
        const fileContent = fs.readFileSync(filePath);
        setCorsHeaders(res);
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(fileContent);

    } catch (err) {
        console.error('Server error:', err);
        return sendError(res, err.message || 'Internal Server Error', 500);
    }
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`Re:Anime Demo Server running at http://localhost:${PORT}`);
});
