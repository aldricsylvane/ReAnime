
const REANIME_SITE = 'https://reanime.to';
const FLIXCLOUD_SITE = 'https://flixcloud.cc';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36';

export async function fetchUrl(url, options = {}) {
  const response = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      'User-Agent': UA,
      ...(options.headers || {}),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });

  const buffer = new Uint8Array(await response.arrayBuffer());

  return {
    status: response.status,
    headers: response.headers,
    buffer,
    text: () => new TextDecoder().decode(buffer),
    json: () => JSON.parse(new TextDecoder().decode(buffer)),
  };
}

function base64ToUint8(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function uint8ToBase64(bytes) {
  let binary = '';

  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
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
  const container = obfData[fields.containerName];

  if (!container) {
    throw new Error('Flixcloud container not found');
  }

  const arr = container[fields.arrayName];

  if (!Array.isArray(arr) || !arr.length) {
    throw new Error('Flixcloud encryption array not found');
  }

  const obj = arr[0][fields.objectName];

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
        const next = source[i++];

        if (next === 'n') result += '\n';
        else if (next === 'r') result += '\r';
        else if (next === 't') result += '\t';
        else if (next === 'b') result += '\b';
        else if (next === 'f') result += '\f';
        else if (next === 'u') {
          const code = source.slice(i, i + 4);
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

  function value(depth = 0) {
    if (depth > 80) {
      throw new Error('Payload nesting too deep');
    }

    skip();
    const c = source[i];

    if (c === '"' || c === "'") return string();

    if (c === '{') {
      i++;
      const result = {};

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
      }
    }

    const word = identifier();

    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null' || word === 'undefined') return null;

    if (/^-?\d+(\.\d+)?$/.test(word)) {
      return Number(word);
    }

    throw new Error(`Unsupported payload value: ${word}`);
  }

  return value();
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
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});

  const exports = instance.exports;
  const memory = exports.memory;

  if (!memory) {
    throw new Error('WASM memory export missing');
  }

  const len = frag1Bytes.length;
  const offset1 = 1000;
  const offset2 = offset1 + len;
  const offset3 = offset2 + len;
  const offsetOut = offset3 + len;
  const required = offsetOut + len;

  if (memory.buffer.byteLength < required) {
    memory.grow(
      Math.ceil((required - memory.buffer.byteLength) / 65536)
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
    new Uint8Array(memory.buffer).subarray(offsetOut, offsetOut + len)
  );

  const pkOffset = exports._c();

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

export function descramblePlaylist(encryptedTextOrBuffer, pkBase64) {
  const pk = base64ToUint8(pkBase64);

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
  const offset = Math.max(0, (page - 1) * limit);

  const result = await fetchUrl(
    `${REANIME_SITE}/api/v1/search?q=${encodeURIComponent(query)}&limit=${limit}&offset=${offset}`,
    { headers: { Referer: `${REANIME_SITE}/` } }
  );

  if (result.status >= 400) {
    throw new Error(`ReAnime search failed: ${result.status}`);
  }

  return result.json();
}

export async function getAnimeDetail(slug) {
  const result = await fetchUrl(
    `${REANIME_SITE}/api/v1/anime/${encodeURIComponent(slug)}`,
    { headers: { Referer: `${REANIME_SITE}/` } }
  );

  if (result.status >= 400) {
    throw new Error(`Anime details failed: ${result.status}`);
  }

  return result.json();
}

export async function getAnimeEpisodes(slug) {
  const result = await fetchUrl(
    `${REANIME_SITE}/api/v1/anime/${encodeURIComponent(slug)}/episodes?limit=2000`,
    { headers: { Referer: `${REANIME_SITE}/` } }
  );

  if (result.status >= 400) {
    throw new Error(`Episode request failed: ${result.status}`);
  }

  return result.json();
}

export async function getFlixServers(anilistId, episodeNumber) {
  const result = await fetchUrl(
    `${REANIME_SITE}/api/flix/${anilistId}/${episodeNumber}`,
    { headers: { Referer: `${REANIME_SITE}/` } }
  );

  if (result.status >= 400) {
    throw new Error(`Server lookup failed: ${result.status}`);
  }

  return result.json();
}

export async function resolveFlixEmbed(embedUrl) {
  const embed = new URL(embedUrl);

  if (
    embed.protocol !== 'https:' ||
    !['flixcloud.cc', 'www.flixcloud.cc'].includes(embed.hostname)
  ) {
    throw new Error('Invalid Flixcloud embed URL');
  }

  const embedRes = await fetchUrl(embedUrl, {
    headers: { Referer: `${REANIME_SITE}/` },
  });

  if (embedRes.status >= 400) {
    throw new Error(`Flixcloud embed failed: ${embedRes.status}`);
  }

  const payload = extractSveltePayload(embedRes.text());
  const nData = payload.data;

  const seed = nData.obfuscation_seed;
  const obfData = nData.obfuscated_crypto_data;
  const wPayload = nData.w_payload;

  if (!seed || !obfData || !wPayload) {
    throw new Error('Flixcloud payload is missing required data');
  }

  const fields = await deriveFields(seed);

  const { frag1_b64, iv_b64 } = extractFromContainer(
    obfData,
    fields
  );

  const keyFrag2 = nData[fields.keyFrag2Field];
  const token = nData[fields.tokenField];

  if (!keyFrag2 || typeof keyFrag2 !== 'string') {
    throw new Error('Missing Flixcloud key fragment');
  }

  if (!token || typeof token !== 'string') {
    throw new Error('Missing Flixcloud token');
  }

  const tokenRes = await fetchUrl(
    `${FLIXCLOUD_SITE}/api/m3u8/${encodeURIComponent(token)}`,
    {
      headers: {
        Referer: embedUrl,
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

  const vidHash = (await sha256Hex(token + 'vid')).substring(0, 10);
  const keyHash = (await sha256Hex(token + 'key')).substring(0, 10);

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

  if (new URL(streamUrl).protocol !== 'https:') {
    throw new Error('Invalid decrypted stream URL');
  }

  return {
    streamUrl,
    playlistKey: pkBase64,
    subtitles: nData.subtitles || [],
    chapters: nData.chapters || [],
    intro: nData.intro_chapter || null,
    outro: nData.outro_chapter || null,
    videoTitle: nData.video_title || '',
    thumbnail: nData.thumbnail || null,
    thumbnailsVtt: nData.thumbnails_vtt || null,
    debugLogs: [],
  };
}
