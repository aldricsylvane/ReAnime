
const MAX_REDIRECTS = 5;

class WasmReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  byte() {
    if (this.offset >= this.bytes.length) {
      throw new Error('Unexpected end of WASM data');
    }

    return this.bytes[this.offset++];
  }

  u32() {
    let result = 0;
    let shift = 0;

    while (shift < 35) {
      const value = this.byte();
      result |= (value & 0x7f) << shift;

      if ((value & 0x80) === 0) {
        return result >>> 0;
      }

      shift += 7;
    }

    throw new Error('Invalid WASM integer');
  }

  bytesOf(length) {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      this.offset + length > this.bytes.length
    ) {
      throw new Error('Invalid WASM section length');
    }

    const result = this.bytes.slice(
      this.offset,
      this.offset + length
    );

    this.offset += length;
    return result;
  }

  name() {
    const length = this.u32();
    return new TextDecoder().decode(this.bytesOf(length));
  }

  done() {
    return this.offset >= this.bytes.length;
  }
}

const VALUE_TYPES = {
  0x7f: 'i32',
  0x7e: 'i64',
  0x7d: 'f32',
  0x7c: 'f64',
  0x7b: 'v128',
  0x70: 'funcref',
  0x6f: 'externref',
};

function readLimits(reader) {
  const flags = reader.u32();
  const minimum = reader.u32();
  const maximum = flags & 1 ? reader.u32() : null;

  return { minimum, maximum, flags };
}

function readVector(reader, callback) {
  const count = reader.u32();
  const values = [];

  if (count > 10000) {
    throw new Error('WASM vector is too large');
  }

  for (let i = 0; i < count; i++) {
    values.push(callback(reader));
  }

  return values;
}

function parseWasm(bytes) {
  if (
    bytes.length < 8 ||
    bytes[0] !== 0 ||
    bytes[1] !== 97 ||
    bytes[2] !== 115 ||
    bytes[3] !== 109
  ) {
    throw new Error('Invalid WASM magic bytes');
  }

  const version = Array.from(bytes.slice(4, 8));

  const reader = new WasmReader(bytes.slice(8));

  const sections = [];
  const types = [];
  const imports = [];
  const functionTypes = [];
  const exports = [];
  const codeBodies = [];

  while (!reader.done()) {
    const id = reader.byte();
    const size = reader.u32();
    const sectionBytes = reader.bytesOf(size);
    const section = new WasmReader(sectionBytes);

    sections.push({
      id,
      name: ({
        0: 'custom',
        1: 'type',
        2: 'import',
        3: 'function',
        4: 'table',
        5: 'memory',
        6: 'global',
        7: 'export',
        8: 'start',
        9: 'element',
        10: 'code',
        11: 'data',
        12: 'data-count',
        13: 'tag',
      })[id] || 'unknown',
      bytes: size,
    });

    if (id === 1) {
      types.push(
        ...readVector(section, (r) => {
          const form = r.byte();

          if (form !== 0x60) {
            throw new Error('Unsupported WASM type form');
          }

          const params = readVector(
            r,
            (reader) =>
              VALUE_TYPES[reader.byte()] || 'unknown'
          );

          const results = readVector(
            r,
            (reader) =>
              VALUE_TYPES[reader.byte()] || 'unknown'
          );

          return { params, results };
        })
      );
    }

    if (id === 2) {
      imports.push(
        ...readVector(section, (r) => {
          const module = r.name();
          const name = r.name();
          const kind = r.byte();

          let descriptor;

          if (kind === 0) {
            descriptor = {
              type: 'function',
              typeIndex: r.u32(),
            };
          } else if (kind === 1) {
            const elementType =
              VALUE_TYPES[r.byte()] || 'unknown';

            descriptor = {
              type: 'table',
              elementType,
              limits: readLimits(r),
            };
          } else if (kind === 2) {
            descriptor = {
              type: 'memory',
              limits: readLimits(r),
            };
          } else if (kind === 3) {
            descriptor = {
              type: 'global',
              valueType:
                VALUE_TYPES[r.byte()] || 'unknown',
              mutable: r.byte() !== 0,
            };
          } else if (kind === 4) {
            descriptor = {
              type: 'tag',
              attribute: r.byte(),
              typeIndex: r.u32(),
            };
          } else {
            throw new Error('Unknown WASM import kind');
          }

          return { module, name, ...descriptor };
        })
      );
    }

    if (id === 3) {
      functionTypes.push(
        ...readVector(section, (r) => r.u32())
      );
    }

    if (id === 7) {
      exports.push(
        ...readVector(section, (r) => ({
          name: r.name(),
          kind: r.byte(),
          index: r.u32(),
        }))
      );
    }

    if (id === 10) {
      codeBodies.push(
        ...readVector(section, (r) => {
          const bodySize = r.u32();
          const bodyBytes = r.bytesOf(bodySize);
          const body = new WasmReader(bodyBytes);

          const locals = readVector(body, (reader) => ({
            count: reader.u32(),
            type:
              VALUE_TYPES[reader.byte()] || 'unknown',
          }));

          const instructions = body.bytesOf(
            bodyBytes.length - body.offset
          );

          return {
            bodyBytes: bodySize,
            locals,
            instructionBytes: instructions.length,
            opcodesHex: Array.from(instructions)
              .map((byte) =>
                byte.toString(16).padStart(2, '0')
              )
              .join(' '),
          };
        })
      );
    }

    if (!section.done()) {
      throw new Error(
        `WASM section ${id} was not fully parsed`
      );
    }
  }

  const importedFunctions = imports.filter(
    (item) => item.type === 'function'
  );

  const describedImports = imports.map((item) => {
    if (item.type !== 'function') return item;

    return {
      ...item,
      signature: types[item.typeIndex] || null,
    };
  });

  const describedExports = exports.map((item) => {
    let typeIndex = null;

    if (item.kind === 0) {
      if (item.index < importedFunctions.length) {
        typeIndex =
          importedFunctions[item.index].typeIndex;
      } else {
        typeIndex =
          functionTypes[
            item.index - importedFunctions.length
          ];
      }
    }

    return {
      ...item,
      kindName:
        ['function', 'table', 'memory', 'global', 'tag'][
          item.kind
        ] || 'unknown',
      typeIndex,
      signature:
        typeIndex === null
          ? null
          : types[typeIndex] || null,
    };
  });

  return {
    version,
    sections,
    types,
    imports: describedImports,
    exports: describedExports,
    functionCount: functionTypes.length,
    codeBodies,
  };
}

export async function inspectFlixWasm(embedUrl) {
  let current;

  try {
    current = new URL(embedUrl);
  } catch {
    throw new Error('Invalid embed URL');
  }

  if (
    current.protocol !== 'https:' ||
    !['flixcloud.cc', 'www.flixcloud.cc'].includes(
      current.hostname.toLowerCase()
    )
  ) {
    throw new Error('Only FlixCloud embed URLs are allowed');
  }

  let response;

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    response = await fetch(current.toString(), {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
        Referer: 'https://reanime.to/',
      },
      redirect: 'manual',
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');

      if (!location || i === MAX_REDIRECTS) {
        throw new Error('FlixCloud redirect failed');
      }

      current = new URL(location, current);

      if (
        current.protocol !== 'https:' ||
        !['flixcloud.cc', 'www.flixcloud.cc'].includes(
          current.hostname.toLowerCase()
        )
      ) {
        throw new Error('Unexpected FlixCloud redirect host');
      }

      continue;
    }

    break;
  }

  if (!response?.ok) {
    throw new Error(
      `FlixCloud page request failed: ${response?.status || 'unknown'}`
    );
  }

  const html = await response.text();

  const matches = [
    ...html.matchAll(
      /["']?w_payload["']?\s*:\s*["']([A-Za-z0-9+/=_-]+)["']/g
    ),
  ];

  if (!matches.length) {
    throw new Error('Could not find the WASM payload');
  }

  const payload = matches[0][1]
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  const binary = Uint8Array.from(
    atob(payload),
    (character) => character.charCodeAt(0)
  );

  const digest = await crypto.subtle.digest(
    'SHA-256',
    binary
  );

  const sha256 = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

  return {
    success: true,
    wasmBytes: binary.length,
    sha256,
    payloadCount: matches.length,
    analysis: parseWasm(binary),
  };
}
