
const MAX_REDIRECTS = 5;

class Reader {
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
      result |= (value & 127) << shift;
      if (!(value & 128)) return result >>> 0;
      shift += 7;
    }

    throw new Error('Invalid WASM integer');
  }

  take(length) {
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
    return new TextDecoder().decode(this.take(this.u32()));
  }

  vector(callback) {
    const count = this.u32();

    if (count > 10000) {
      throw new Error('WASM vector too large');
    }

    return Array.from({ length: count }, () => callback(this));
  }

  hex(bytes) {
    return Array.from(bytes)
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join(' ');
  }

  expression() {
    const start = this.offset;

    while (this.offset < this.bytes.length) {
      if (this.byte() === 0x0b) {
        return this.bytes.slice(start, this.offset);
      }
    }

    throw new Error('Unterminated WASM expression');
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

function limits(reader) {
  const flags = reader.u32();
  const min = reader.u32();
  const max = flags & 1 ? reader.u32() : null;
  return { min, max, flags };
}

function parseWasm(bytes) {
  if (
    bytes.length < 8 ||
    bytes[0] !== 0 ||
    bytes[1] !== 97 ||
    bytes[2] !== 115 ||
    bytes[3] !== 109
  ) {
    throw new Error('Invalid WASM binary');
  }

  const reader = new Reader(bytes.slice(8));
  const sections = [];
  const types = [];
  const imports = [];
  const functionTypes = [];
  const exports = [];
  const codeBodies = [];
  const globals = [];
  const dataSegments = [];

  const names = {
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
  };

  while (reader.offset < reader.bytes.length) {
    const id = reader.byte();
    const size = reader.u32();
    const data = reader.take(size);
    const section = new Reader(data);

    const entry = {
      id,
      name: names[id] || 'unknown',
      bytes: size,
    };

    sections.push(entry);

    try {
      if (id === 1) {
        types.push(...section.vector(r => {
          if (r.byte() !== 0x60) {
            throw new Error('Unsupported function type');
          }

          return {
            params: r.vector(
              reader => VALUE_TYPES[reader.byte()] || 'unknown'
            ),
            results: r.vector(
              reader => VALUE_TYPES[reader.byte()] || 'unknown'
            ),
          };
        }));
      } else if (id === 2) {
        imports.push(...section.vector(r => {
          const module = r.name();
          const name = r.name();
          const kind = r.byte();

          if (kind === 0) {
            return {
              module,
              name,
              type: 'function',
              typeIndex: r.u32(),
            };
          }

          if (kind === 1) {
            return {
              module,
              name,
              type: 'table',
              elementType:
                VALUE_TYPES[r.byte()] || 'unknown',
              limits: limits(r),
            };
          }

          if (kind === 2) {
            return {
              module,
              name,
              type: 'memory',
              limits: limits(r),
            };
          }

          if (kind === 3) {
            return {
              module,
              name,
              type: 'global',
              valueType:
                VALUE_TYPES[r.byte()] || 'unknown',
              mutable: r.byte() !== 0,
            };
          }

          if (kind === 4) {
            return {
              module,
              name,
              type: 'tag',
              attribute: r.byte(),
              typeIndex: r.u32(),
            };
          }

          throw new Error('Unknown import kind');
        }));
      } else if (id === 3) {
        functionTypes.push(
          ...section.vector(r => r.u32())
        );
      } else if (id === 6) {
        globals.push(...section.vector(r => {
          const valueType =
            VALUE_TYPES[r.byte()] || 'unknown';
          const mutable = r.byte() !== 0;
          const init = r.expression();

          return {
            valueType,
            mutable,
            initializerHex: r.hex(init),
          };
        }));
      } else if (id === 7) {
        exports.push(...section.vector(r => ({
          name: r.name(),
          kind: r.byte(),
          index: r.u32(),
        })));
      } else if (id === 10) {
        codeBodies.push(...section.vector(r => {
          const body = new Reader(r.take(r.u32()));

          const locals = body.vector(reader => ({
            count: reader.u32(),
            type:
              VALUE_TYPES[reader.byte()] || 'unknown',
          }));

          const instructions = body.take(
            body.bytes.length - body.offset
          );

          return {
            bodyBytes: body.bytes.length,
            locals,
            instructionBytes: instructions.length,
            opcodesHex: body.hex(instructions),
          };
        }));
      } else if (id === 11) {
        dataSegments.push(...section.vector(r => {
          const flags = r.u32();
          let memoryIndex = 0;
          let offsetExpression = null;

          if (flags === 0) {
            offsetExpression = r.expression();
          } else if (flags === 2) {
            memoryIndex = r.u32();
            offsetExpression = r.expression();
          } else if (flags !== 1) {
            throw new Error('Unsupported data segment flags');
          }

          const segmentBytes = r.take(r.u32());

          return {
            flags,
            memoryIndex,
            offsetExpressionHex: offsetExpression
              ? r.hex(offsetExpression)
              : null,
            byteLength: segmentBytes.length,
            dataHex: r.hex(segmentBytes),
          };
        }));
      }

      entry.parsed = true;
    } catch (error) {
      entry.parseError = error.message;
    }
  }

  const importedFunctions = imports.filter(
    item => item.type === 'function'
  );

  return {
    sections,
    types,
    imports: imports.map(item => ({
      ...item,
      signature:
        item.type === 'function'
          ? types[item.typeIndex] || null
          : undefined,
    })),
    exports: exports.map(item => {
      let typeIndex = null;

      if (item.kind === 0) {
        typeIndex =
          item.index < importedFunctions.length
            ? importedFunctions[item.index].typeIndex
            : functionTypes[
                item.index - importedFunctions.length
              ];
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
    }),
    globals,
    functionCount: functionTypes.length,
    codeBodies,
    dataSegments,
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
    character => character.charCodeAt(0)
  );

  const digest = await crypto.subtle.digest(
    'SHA-256',
    binary
  );

  const sha256 = Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

  return {
    success: true,
    wasmBytes: binary.length,
    sha256,
    payloadCount: matches.length,
    analysis: parseWasm(binary),
  };
}
