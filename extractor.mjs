// Re:Anime / Flixcloud stream extractor & decryption engine
import https from 'https';
import http from 'http';
import { URL } from 'url';
import crypto from 'crypto';
import dns from 'dns';

if (dns.setDefaultResultOrder) {
    dns.setDefaultResultOrder('ipv4first');
}

const REANIME_SITE = 'https://reanime.to';
const FLIXCLOUD_SITE = 'https://flixcloud.cc';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export function fetchUrl(url, options = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const protocol = u.protocol === 'https:' ? https : http;
        const headers = {
            'User-Agent': UA,
            ...options.headers,
        };

        const req = protocol.request(url, {
            method: options.method || 'GET',
            headers,
            timeout: 15000,
            family: 4,
            autoSelectFamily: false,
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const redirectUrl = new URL(res.headers.location, url).toString();
                return fetchUrl(redirectUrl, options).then(resolve, reject);
            }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buffer = Buffer.concat(chunks);
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    buffer,
                    text: () => buffer.toString('utf8'),
                    json: () => JSON.parse(buffer.toString('utf8')),
                });
            });
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Timeout fetching ${url}`));
        });
        if (options.body) req.write(options.body);
        req.end();
    });
}

function base64ToUint8(b64) {
    return new Uint8Array(Buffer.from(b64, 'base64'));
}

async function sha256Hex(str) {
    const encoder = new TextEncoder();
    const data = encoder.encode(str);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

async function deriveFields(seed) {
    let e = seed;
    for (let s = 0; s < 3; s++) e = await sha256Hex(e + s.toString());
    let a = e;
    for (let s = 0; s < 3; s++) a = await sha256Hex(a + s.toString());
    return {
        videoField: `vf_${e.substring(0, 8)}`,
        keyField: `kf_${e.substring(8, 16)}`,
        ivField: `ivf_${e.substring(16, 24)}`,
        containerName: `cd_${e.substring(24, 32)}`,
        arrayName: `ad_${e.substring(32, 40)}`,
        objectName: `od_${e.substring(40, 48)}`,
        tokenField: `${e.substring(48, 64)}_${e.substring(56, 64)}`,
        keyFrag2Field: `${a.substring(0, 16)}_${a.substring(16, 24)}`,
    };
}

function extractFromContainer(obfData, fields) {
    const container = obfData[fields.containerName];
    if (!container) throw new Error(`Container '${fields.containerName}' not found`);
    const arr = container[fields.arrayName];
    if (!arr || !Array.isArray(arr) || arr.length === 0) throw new Error(`Array '${fields.arrayName}' not found`);
    const obj = arr[0][fields.objectName];
    if (!obj) throw new Error(`Object '${fields.objectName}' not found`);
    const frag1_b64 = obj[fields.keyField];
    const iv_b64 = obj[fields.ivField];
    if (!frag1_b64 || !iv_b64) throw new Error('Missing frag1 or iv in obfuscated container');
    return { frag1_b64, iv_b64 };
}

async function executeWasm(wPayloadBase64, frag1Bytes, frag2Bytes, frag3Bytes, seedHexPrefix) {
    const wasmBytes = base64ToUint8(wPayloadBase64);
    const { instance } = await WebAssembly.instantiate(wasmBytes, {});
    const exports = instance.exports;
    const memory = exports.memory;
    if (memory.buffer.byteLength === 0) memory.grow(1);

    const memView = new Uint8Array(memory.buffer);
    const len = frag1Bytes.length;
    const offset1 = 1000;
    const offset2 = offset1 + len;
    const offset3 = offset2 + len;
    const offsetOut = offset3 + len;

    memView.set(frag1Bytes, offset1);
    memView.set(frag2Bytes, offset2);
    memView.set(frag3Bytes, offset3);

    exports._s(seedHexPrefix);
    exports._r(offset1, offset2, offset3, offsetOut, len);

    const derivedB = new Uint8Array(len);
    derivedB.set(memView.subarray(offsetOut, offsetOut + len));

    // _c() returns pointer to 32-byte playlist XOR key
    const pkOffset = exports._c();
    const pkBytes = new Uint8Array(memory.buffer).slice(pkOffset, pkOffset + 32);
    const pkBase64 = Buffer.from(pkBytes).toString('base64');

    return { derivedB, pkBase64, pkBytes };
}

export function descramblePlaylist(encryptedTextOrBuffer, pkBase64) {
    const pk = Buffer.from(pkBase64, 'base64');
    let str = typeof encryptedTextOrBuffer === 'string' ? encryptedTextOrBuffer : encryptedTextOrBuffer.toString('utf8');
    str = str.trim();
    const u = Buffer.from(str, 'base64');
    const out = new Uint8Array(u.length);
    for (let i = 0; i < u.length; i++) {
        out[i] = u[i] ^ pk[i % pk.length];
    }
    return new TextDecoder().decode(out);
}

export async function searchAnime(query, page = 1, limit = 20) {
    const offset = Math.max(0, (page - 1) * limit);
    const res = await fetchUrl(`${REANIME_SITE}/api/v1/search?q=${encodeURIComponent(query)}&limit=${limit}&offset=${offset}`, {
        headers: { Referer: REANIME_SITE + '/' },
    });
    return res.json();
}

export async function getAnimeDetail(slug) {
    const res = await fetchUrl(`${REANIME_SITE}/api/v1/anime/${encodeURIComponent(slug)}`, {
        headers: { Referer: REANIME_SITE + '/' },
    });
    return res.json();
}

export async function getAnimeEpisodes(slug) {
    const res = await fetchUrl(`${REANIME_SITE}/api/v1/anime/${encodeURIComponent(slug)}/episodes?limit=2000`, {
        headers: { Referer: REANIME_SITE + '/' },
    });
    return res.json();
}

export async function getFlixServers(anilistId, episodeNumber) {
    const res = await fetchUrl(`${REANIME_SITE}/api/flix/${anilistId}/${episodeNumber}`, {
        headers: { Referer: REANIME_SITE + '/' },
    });
    return res.json();
}

export async function resolveFlixEmbed(embedUrl) {
    const debugLogs = [];
    const log = (msg) => debugLogs.push(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

    log(`Fetching embed page: ${embedUrl}`);
    const embedRes = await fetchUrl(embedUrl, {
        headers: { Referer: REANIME_SITE + '/' },
    });
    const html = embedRes.text();

    const dataMatch = html.match(/data:\s*\[null,\s*null,\s*(\{type:"data",data:[\s\S]*?\})\s*\]\s*,\s*form:/);
    if (!dataMatch) {
        throw new Error('Could not find SvelteKit data payload in Flixcloud embed page');
    }

    const payload = eval('(' + dataMatch[1] + ')');
    const nData = payload.data;
    log(`Extracted SvelteKit payload (${Object.keys(nData).length} properties)`);

    const seed = nData.obfuscation_seed;
    const obfData = nData.obfuscated_crypto_data;
    const wPayload = nData.w_payload;
    if (!seed || !obfData || !wPayload) {
        throw new Error('Flixcloud payload missing seed, obfuscated_crypto_data, or w_payload');
    }

    log(`Obfuscation seed: ${seed}`);
    const fields = await deriveFields(seed);
    log(`Derived fields -> container: ${fields.containerName}, array: ${fields.arrayName}, object: ${fields.objectName}`);

    const { frag1_b64, iv_b64 } = extractFromContainer(obfData, fields);
    const keyFrag2 = nData[fields.keyFrag2Field];
    if (!keyFrag2 || typeof keyFrag2 !== 'string') {
        throw new Error(`Missing keyFrag2 at field '${fields.keyFrag2Field}'`);
    }

    let token = null;
    for (const [k, v] of Object.entries(nData)) {
        if (k === fields.tokenField && typeof v === 'string' && v.length > 0) {
            token = v;
            break;
        }
    }
    if (!token) throw new Error(`Missing token reference at field '${fields.tokenField}'`);
    log(`Token: ${token}`);

    const tokenUrl = `https://flixcloud.cc/api/m3u8/${token}`;
    log(`Requesting token exchange from ${tokenUrl}`);
    const tokenRes = await fetchUrl(tokenUrl, {
        headers: {
            Referer: embedUrl,
            'X-Requested-With': 'XMLHttpRequest',
        },
    });
    if (tokenRes.status !== 200) {
        throw new Error(`Token exchange failed with HTTP ${tokenRes.status}: ${tokenRes.text()}`);
    }

    const S = tokenRes.json();
    const vidKeyHash = (await sha256Hex(token + 'vid')).substring(0, 10);
    const keyKeyHash = (await sha256Hex(token + 'key')).substring(0, 10);
    const encCiphertext = S[vidKeyHash];
    const keyFrag3 = S[keyKeyHash];
    if (!encCiphertext || !keyFrag3) {
        throw new Error('Incomplete token response: missing encrypted ciphertext or keyFrag3');
    }
    log(`Obtained ciphertext (${encCiphertext.length} chars) & keyFrag3`);

    const frag1Bytes = base64ToUint8(frag1_b64);
    const frag2Bytes = base64ToUint8(keyFrag2);
    const frag3Bytes = base64ToUint8(keyFrag3);
    const seedPrefixInt = parseInt(seed.substring(0, 8), 16);

    log(`Instantiating WASM (${Math.round(wPayload.length * 0.75)} bytes) and running key synthesis...`);
    const { derivedB, pkBase64 } = await executeWasm(wPayload, frag1Bytes, frag2Bytes, frag3Bytes, seedPrefixInt);
    log(`WASM successfully synthesized key material B and playlist XOR key (${pkBase64.slice(0, 12)}...)`);

    // PBKDF2 deriveBits
    const keyMaterial = await crypto.subtle.importKey('raw', derivedB, { name: 'PBKDF2' }, false, ['deriveBits']);
    const derivedBits = await crypto.subtle.deriveBits({
        name: 'PBKDF2',
        salt: new TextEncoder().encode(seed),
        iterations: 1000,
        hash: 'SHA-256',
    }, keyMaterial, 256);

    const et = new Uint8Array(derivedBits);
    for (let d = 0; d < 32; d++) {
        et[d] ^= seed.charCodeAt(d % seed.length);
    }
    const finalKeyDigest = await crypto.subtle.digest('SHA-256', et);

    // AES-256-CBC decrypt
    const ivBytes = base64ToUint8(iv_b64);
    const cipherBytes = base64ToUint8(encCiphertext);
    const aesKey = await crypto.subtle.importKey('raw', finalKeyDigest, { name: 'AES-CBC' }, false, ['decrypt']);
    const decryptedArrayBuffer = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, aesKey, cipherBytes);
    const masterPlaylistUrl = new TextDecoder().decode(decryptedArrayBuffer).trim();

    log(`Successfully decrypted master.m3u8 URL: ${masterPlaylistUrl.slice(0, 70)}...`);

    return {
        streamUrl: masterPlaylistUrl,
        playlistKey: pkBase64,
        subtitles: nData.subtitles || [],
        chapters: nData.chapters || [],
        intro: nData.intro_chapter || null,
        outro: nData.outro_chapter || null,
        videoTitle: nData.video_title || '',
        thumbnail: nData.thumbnail || null,
        thumbnailsVtt: nData.thumbnails_vtt || null,
        debugLogs,
    };
}
