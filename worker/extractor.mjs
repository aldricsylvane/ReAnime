
const REANIME_SITE = 'https://reanime.to';
const FLIXCLOUD_SITE = 'https://flixcloud.cc';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36';

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

function safePublicUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid upstream URL');
  }

  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !url.hostname
  ) {
    throw new Error('Only public HTTPS URLs are allowed');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::' ||
    host === '::1' ||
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

export async function fetchUrl(url, options = {}) {
  let current = safePublicUrl(url);

  const method = options.method || 'GET';
  const headers = new Headers({
    'User-Agent': UA,
    ...(options.headers || {}),
  });

  const maxBytes = options.maxBytes || MAX_RESPONSE_BYTES;

  let response;

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    response = await fetch(current.toString(), {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');

      if (!location) break;

      if (i === MAX_REDIRECTS) {
        throw new Error('Too many upstream redirects');
      }

      current = safePublicUrl(
        new URL(location, current).toString()
      );

      continue;
    }

    break;
  }

  if (!response) {
    throw new Error('Upstream request failed');
  }

  const declaredLength = Number(
    response.headers.get('Content-Length') || 0
  );

  if (declaredLength > maxBytes) {
    throw new Error('Upstream response is too large');
  }

  const buffer = new Uint8Array(
    await response.arrayBuffer()
  );

  if (buffer.byteLength > maxBytes) {
    throw new Error('Upstream response is too large');
  }

  return {
    status: response.status,
    headers: response.headers,
    buffer,
    text: () => new TextDecoder().decode(buffer),
    json: () => JSON.parse(new TextDecoder().decode(buffer)),
  };
}

function base64ToUint8(value) {
  if (typeof value !== 'string' || !value.length) {
    throw new Error('Invalid Base64 value');
  }

  const binary = atob(value);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function uint8ToBase64(bytes) {
  let binary = '';

  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + 8192)
    );
  }

  return btoa(binary);
}

async function sha256Hex(value) {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value)
  );

  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function deriveFields(seed) {
  let e = seed;

  for (let s = 0; s < 3; s++) {
    e = await sha256Hex(e + s.toString());
  }

  let a = e;

  for (let s = 0; s < 3; s++) {
    a = await sha256Hex(a + s.toString());
  }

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
  const container = obfData?.[fields.containerName];

  if (!container) {
    throw new Error('Flixcloud container not found');
  }

  const arr = container[fields.arrayName];

  if (!Array.isArray(arr) || !arr.length) {
    throw new Error('Flixcloud encryption array not found');
  }

  const obj = arr[0]?.[fields.objectName];

  if (!obj) {
    throw new Error('Flixcloud encryption object not found');
  }

  const frag1_b64 = obj[fields.keyField];
  const iv_b64 = obj[fields.ivField];

  if (!frag1_b64 || !iv_b64) {
    throw new Error('Missing encryption key or IV');
  }

  return { frag1_b64, iv_b64 };
}

// Safe parser replacing eval() from the original extractor.
function parseObjectLiteral(source) {
  let i = 0;

  function skip() {
    while (/\s/.test(source[i] || '')) i++;
  }

  function string() {
    const quote = source[i++];
    let result = '';

    while (i < source.length) {
      const c = source[i++];

      if (c === quote) return result;

      if (c === '\\') {
        if (i >= source.length) {
          throw new Error('Invalid string escape');
        }

        const next = source[i++];

        if (next === 'n') result += '\n';
        else if (next === 'r') result += '\r';
        else if (next === 't') result += '\t';
        else if (next === 'b') result += '\b';
        else if (next === 'f') result += '\f';
        else if (next === 'u') {
          const code = source.slice(i, i + 4);

          if (!/^[0-9a-fA-F]{4}$/.test(code)) {
            throw new Error('Invalid Unicode escape');
          }

          result += String.fromCharCode(parseInt(code, 16));
          i += 4;
        } else {
          result += next;
        }
      } else {
        result += c;
      }
    }

    throw new Error('Unterminated string in Flixcloud payload');
  }

  function identifier() {
    const start = i;

    while (/[A-Za-z0-9_$]/.test(source[i] || '')) i++;

    if (start === i) {
      throw new Error('Unexpected token in Flixcloud payload');
    }

    return source.slice(start, i);
  }

  function number() {
    const match = source.slice(i).match(
      /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/
    );

    if (!match) return null;

    i += match[0].length;
    return Number(match[0]);
  }

  function value(depth = 0) {
    if (depth > 80) {
      throw new Error('Payload nesting too deep');
    }

    skip();

    const c = source[i];

    if (c === '"' || c === "'") {
      return string();
    }

    if (c === '{') {
      i++;

      const result = Object.create(null);

      while (true) {
        skip();

        if (source[i] === '}') {
          i++;
          return result;
        }

        const key =
          source[i] === '"' || source[i] === "'"
            ? string()
            : identifier();

        skip();

        if (source[i++] !== ':') {
          throw new Error('Invalid object in Flixcloud payload');
        }

        result[key] = value(depth + 1);

        skip();

        if (source[i] === '}') {
          i++;
          return result;
        }

        if (source[i] !== ',') {
          throw new Error('Invalid object separator');
        }

        i++;
        skip();

        if (source[i] === '}') {
          i++;
          return result;
        }
      }
    }

    if (c === '[') {
      i++;

      const result = [];

      while (true) {
        skip();

        if (source[i] === ']') {
          i++;
          return result;
        }

        result.push(value(depth + 1));

        skip();

        if (source[i] === ']') {
          i++;
          return result;
        }

        if (source[i] !== ',') {
          throw new Error('Invalid array separator');
        }

        i++;
        skip();

        if (source[i] === ']') {
          i++;
          return result;
        }
      }
    }

    if (source.startsWith('true', i)) {
      i += 4;
      return true;
    }

    if (source.startsWith('false', i)) {
      i += 5;
      return false;
    }

    if (source.startsWith('null', i)) {
      i += 4;
      return null;
    }

    if (source.startsWith('undefined', i)) {
      i += 9;
      return null;
    }

    const numeric = number();

    if (numeric !== null) {
      if (!Number.isFinite(numeric)) {
        throw new Error('Invalid numeric value');
      }

      return numeric;
    }

    throw new Error('Unsupported value in Flixcloud payload');
  }

  const result = value();

  skip();

  if (i !== source.length) {
    throw new Error('Unexpected trailing data in Flixcloud payload');
  }

  return result;
}

function extractSveltePayload(html) {
  const match = html.match(
    /data:\s*\[null,\s*null,\s*(\{type:"data",data:[\s\S]*?\})\s*\]\s*,\s*form:/
  );

  if (!match) {
    throw new Error('Could not find SvelteKit data payload');
  }

  return parseObjectLiteral(match[1]);
}

async function executeWasm(
  wPayloadBase64,
  frag1Bytes,
  frag2Bytes,
  frag3Bytes,
  seedHexPrefix
) {
  const wasmBytes = base64ToUint8(wPayloadBase64);

  const { instance } = await WebAssembly.instantiate(
    wasmBytes,
    {}
  );

  const exports = instance.exports;
  const memory = exports.memory;

  if (
    !memory ||
    typeof exports._s !== 'function' ||
    typeof exports._r !== 'function' ||
    typeof exports._c !== 'function'
  ) {
    throw new Error('Flixcloud WASM exports are incomplete');
  }

  if (
    frag1Bytes.length !== frag2Bytes.length ||
    frag1Bytes.length !== frag3Bytes.length
  ) {
    throw new Error('Flixcloud key fragments have different lengths');
  }

  const len = frag1Bytes.length;

  if (!len || len > 65536) {
    throw new Error('Invalid Flixcloud key fragment length');
  }

  const offset1 = 1000;
  const offset2 = offset1 + len;
  const offset3 = offset2 + len;
  const offsetOut = offset3 + len;
  const required = offsetOut + len;

  if (memory.buffer.byteLength < required) {
    memory.grow(
      Math.ceil(
        (required - memory.buffer.byteLength) / 65536
      )
    );
  }

  const memView = new Uint8Array(memory.buffer);

  memView.set(frag1Bytes, offset1);
  memView.set(frag2Bytes, offset2);
  memView.set(frag3Bytes, offset3);

  exports._s(seedHexPrefix);
  exports._r(offset1, offset2, offset3, offsetOut, len);

  const derivedB = new Uint8Array(len);

  derivedB.set(
    new Uint8Array(memory.buffer).subarray(
      offsetOut,
      offsetOut + len
    )
  );

  const pkOffset = exports._c();

  if (
    !Number.isInteger(pkOffset) ||
    pkOffset < 0 ||
    pkOffset + 32 > memory.buffer.byteLength
  ) {
    throw new Error('Invalid Flixcloud playlist key offset');
  }

  const pkBytes = new Uint8Array(memory.buffer).slice(
    pkOffset,
    pkOffset + 32
  );

  return {
    derivedB,
    pkBase64: uint8ToBase64(pkBytes),
    pkBytes,
  };
}

export function descramblePlaylist(
  encryptedTextOrBuffer,
  pkBase64
) {
  const pk = base64ToUint8(pkBase64);

  if (!pk.length) {
    throw new Error('Invalid playlist key');
  }

  const str =
    typeof encryptedTextOrBuffer === 'string'
      ? encryptedTextOrBuffer
      : new TextDecoder().decode(encryptedTextOrBuffer);

  const encrypted = base64ToUint8(str.trim());
  const output = new Uint8Array(encrypted.length);

  for (let i = 0; i < encrypted.length; i++) {
    output[i] = encrypted[i] ^ pk[i % pk.length];
  }

  return new TextDecoder().decode(output);
}

export async function searchAnime(query, page = 1, limit = 20) {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));
  const offset = (safePage - 1) * safeLimit;

  const result = await fetchUrl(
    `${REANIME_SITE}/api/v1/search?q=${encodeURIComponent(query)}&limit=${safeLimit}&offset=${offset}`,
    {
      headers: {
        Referer: `${REANIME_SITE}/`,
      },
    }
  );

  if (result.status >= 400) {
    throw new Error(`ReAnime search failed: ${result.status}`);
  }

  return result.json();
}

export async function getAnimeDetail(slug) {
  const result = await fetchUrl(
    `${REANIME_SITE}/api/v1/anime/${encodeURIComponent(slug)}`,
    {
      headers: {
        Referer: `${REANIME_SITE}/`,
      },
    }
  );

  if (result.status >= 400) {
    throw new Error(`Anime details failed: ${result.status}`);
  }

  return result.json();
}

export async function getAnimeEpisodes(slug) {
  const result = await fetchUrl(
    `${REANIME_SITE}/api/v1/anime/${encodeURIComponent(slug)}/episodes?limit=2000`,
    {
      headers: {
        Referer: `${REANIME_SITE}/`,
      },
    }
  );

  if (result.status >= 400) {
    throw new Error(`Episode request failed: ${result.status}`);
  }

  return result.json();
}

export async function getFlixServers(anilistId, episodeNumber) {
  const result = await fetchUrl(
    `${REANIME_SITE}/api/flix/${anilistId}/${episodeNumber}`,
    {
      headers: {
        Referer: `${REANIME_SITE}/`,
      },
    }
  );

  if (result.status >= 400) {
    throw new Error(`Server lookup failed: ${result.status}`);
  }

  return result.json();
}

export async function resolveFlixEmbed(embedUrl) {
  const embed = safePublicUrl(embedUrl);

  if (
    !['flixcloud.cc', 'www.flixcloud.cc'].includes(
      embed.hostname.toLowerCase()
    )
  ) {
    throw new Error('Invalid Flixcloud embed URL');
  }

  const embedRes = await fetchUrl(embed.toString(), {
    headers: {
      Referer: `${REANIME_SITE}/`,
    },
  });

  if (embedRes.status >= 400) {
    throw new Error(`Flixcloud embed failed: ${embedRes.status}`);
  }

  const payload = extractSveltePayload(embedRes.text());
  const nData = payload?.data;

  if (!nData || typeof nData !== 'object') {
    throw new Error('Flixcloud data payload is invalid');
  }

  const seed = nData.obfuscation_seed;
  const obfData = nData.obfuscated_crypto_data;
  const wPayload = nData.w_payload;

  if (
    typeof seed !== 'string' ||
    !obfData ||
    typeof wPayload !== 'string'
  ) {
    throw new Error('Flixcloud payload is missing required data');
  }

  const fields = await deriveFields(seed);

  const { frag1_b64, iv_b64 } = extractFromContainer(
    obfData,
    fields
  );

  const keyFrag2 = nData[fields.keyFrag2Field];
  const token = nData[fields.tokenField];

  if (typeof keyFrag2 !== 'string' || !keyFrag2) {
    throw new Error('Missing Flixcloud key fragment');
  }

  if (typeof token !== 'string' || !token) {
    throw new Error('Missing Flixcloud token');
  }

  const tokenRes = await fetchUrl(
    `${FLIXCLOUD_SITE}/api/m3u8/${encodeURIComponent(token)}`,
    {
      headers: {
        Referer: embed.toString(),
        'X-Requested-With': 'XMLHttpRequest',
      },
    }
  );

  if (tokenRes.status !== 200) {
    throw new Error(
      `Flixcloud token exchange failed: ${tokenRes.status}`
    );
  }

  const tokenData = tokenRes.json();

  const vidHash = (
    await sha256Hex(token + 'vid')
  ).substring(0, 10);

  const keyHash = (
    await sha256Hex(token + 'key')
  ).substring(0, 10);

  const ciphertext = tokenData[vidHash];
  const keyFrag3 = tokenData[keyHash];

  if (!ciphertext || !keyFrag3) {
    throw new Error('Incomplete Flixcloud token response');
  }

  const { derivedB, pkBase64 } = await executeWasm(
    wPayload,
    base64ToUint8(frag1_b64),
    base64ToUint8(keyFrag2),
    base64ToUint8(keyFrag3),
    parseInt(seed.substring(0, 8), 16)
  );

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    derivedB,
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: new TextEncoder().encode(seed),
      iterations: 1000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );

  const mixed = new Uint8Array(derivedBits);

  for (let d = 0; d < 32; d++) {
    mixed[d] ^= seed.charCodeAt(d % seed.length);
  }

  const finalKeyDigest = await crypto.subtle.digest(
    'SHA-256',
    mixed
  );

  const aesKey = await crypto.subtle.importKey(
    'raw',
    finalKeyDigest,
    { name: 'AES-CBC' },
    false,
    ['decrypt']
  );

  const decrypted = await crypto.subtle.decrypt(
    {
      name: 'AES-CBC',
      iv: base64ToUint8(iv_b64),
    },
    aesKey,
    base64ToUint8(ciphertext)
  );

  const streamUrl = new TextDecoder().decode(decrypted).trim();
  const safeStreamUrl = safePublicUrl(streamUrl);

  return {
    streamUrl: safeStreamUrl.toString(),
    playlistKey: pkBase64,
    subtitles: Array.isArray(nData.subtitles)
      ? nData.subtitles
      : [],
    chapters: Array.isArray(nData.chapters)
      ? nData.chapters
      : [],
    intro: nData.intro_chapter || null,
    outro: nData.outro_chapter || null,
    videoTitle: nData.video_title || '',
    thumbnail: nData.thumbnail || null,
    thumbnailsVtt: nData.thumbnails_vtt || null,
    debugLogs: [],
  };
}
