
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  byte() {
    if (this.offset >= this.bytes.length) {
      throw new Error('Unexpected end of WASM binary');
    }
    return this.bytes[this.offset++];
  }

  u32() {
    let value = 0;
    let shift = 0;

    while (shift < 35) {
      const b = this.byte();
      value |= (b & 127) << shift;

      if (!(b & 128)) return value >>> 0;
      shift += 7;
    }

    throw new Error('Invalid unsigned LEB128');
  }

  s32() {
    let value = 0;
    let shift = 0;
    let b;

    do {
      b = this.byte();
      value |= (b & 127) << shift;
      shift += 7;
    } while (b & 128);

    if (shift < 32 && (b & 64)) {
      value |= (~0 << shift);
    }

    return value | 0;
  }

  take(length) {
    if (
      !Number.isInteger(length) ||
      length < 0 ||
      this.offset + length > this.bytes.length
    ) {
      throw new Error('Invalid WASM section length');
    }

    const result = this.bytes.subarray(
      this.offset,
      this.offset + length
    );

    this.offset += length;
    return result;
  }

  vector(callback) {
    const count = this.u32();

    if (count > 10000) {
      throw new Error('WASM vector too large');
    }

    return Array.from(
      { length: count },
      () => callback(this)
    );
  }

  name() {
    return new TextDecoder().decode(
      this.take(this.u32())
    );
  }
}

class BranchSignal {
  constructor(depth) {
    this.depth = depth;
  }
}

function readExpression(reader) {
  const instructions = [];

  while (reader.offset < reader.bytes.length) {
    const opcode = reader.byte();

    if (opcode === 0x0b) {
      return instructions;
    }

    if (opcode === 0x02 || opcode === 0x03) {
      const blockType = reader.byte();

      if (blockType !== 0x40) {
        throw new Error('Unsupported WASM block type');
      }

      instructions.push({
        op: opcode === 0x02 ? 'block' : 'loop',
        body: readExpression(reader),
      });

      continue;
    }

    const instruction = { opcode };

    switch (opcode) {
      case 0x0c:
      case 0x0d:
      case 0x20:
      case 0x21:
      case 0x22:
      case 0x23:
      case 0x24:
        instruction.index = reader.u32();
        break;

      case 0x28:
      case 0x2d:
      case 0x36:
      case 0x3a:
        instruction.align = reader.u32();
        instruction.offset = reader.u32();
        break;

      case 0x41:
        instruction.value = reader.s32();
        break;
    }

    instructions.push(instruction);
  }

  throw new Error('Unterminated WASM expression');
}

function parseModule(base64) {
  const binary = Uint8Array.from(
    atob(base64),
    c => c.charCodeAt(0)
  );

  if (
    binary.length < 8 ||
    binary[0] !== 0 ||
    binary[1] !== 97 ||
    binary[2] !== 115 ||
    binary[3] !== 109 ||
    binary[4] !== 1
  ) {
    throw new Error('Invalid WASM module');
  }

  const reader = new Reader(binary.subarray(8));

  const module = {
    types: [],
    functionTypes: [],
    exports: {},
    memoryExport: null,
    bodies: [],
    globals: [],
    data: [],
    memoryPages: 1,
  };

  while (reader.offset < reader.bytes.length) {
    const id = reader.byte();
    const section = new Reader(
      reader.take(reader.u32())
    );

    if (id === 1) {
      module.types = section.vector(r => {
        if (r.byte() !== 0x60) {
          throw new Error('Unsupported WASM type');
        }

        const params = r.vector(x => x.byte());
        const results = r.vector(x => x.byte());

        return { params, results };
      });
    } else if (id === 2) {
      const count = section.u32();

      if (count !== 0) {
        throw new Error('WASM imports are not supported');
      }
    } else if (id === 3) {
      module.functionTypes = section.vector(
        r => r.u32()
      );
    } else if (id === 5) {
      const count = section.u32();

      if (count !== 1) {
        throw new Error('Expected one WASM memory');
      }

      const flags = section.u32();
      module.memoryPages = section.u32();

      if (flags & 1) {
        section.u32();
      }

      if (module.memoryPages < 1 || module.memoryPages > 64) {
        throw new Error('Unsupported WASM memory size');
      }
    } else if (id === 6) {
      module.globals = section.vector(r => {
        const type = r.byte();
        const mutable = r.byte() !== 0;
        const expression = readExpression(r);

        if (
          type !== 0x7f ||
          expression.length !== 1 ||
          expression[0].opcode !== 0x41
        ) {
          throw new Error('Unsupported WASM global initializer');
        }

        return {
          value: expression[0].value | 0,
          mutable,
        };
      });
    } else if (id === 7) {
      const entries = section.vector(r => ({
        name: r.name(),
        kind: r.byte(),
        index: r.u32(),
      }));

      for (const entry of entries) {
        if (entry.kind === 0) {
          module.exports[entry.name] = entry.index;
        } else if (entry.kind === 2) {
          module.memoryExport = entry.index;
        }
      }
    } else if (id === 10) {
      module.bodies = section.vector(r => {
        const body = new Reader(r.take(r.u32()));

        const locals = body.vector(x => ({
          count: x.u32(),
          type: x.byte(),
        }));

        const instructions = readExpression(body);

        if (body.offset !== body.bytes.length) {
          throw new Error('Invalid WASM function body');
        }

        return { locals, instructions };
      });
    } else if (id === 11) {
      module.data = section.vector(r => {
        const flags = r.u32();

        if (flags === 1) {
          throw new Error('Passive data segments are unsupported');
        }

        let memoryIndex = 0;

        if (flags === 2) {
          memoryIndex = r.u32();
        }

        if (flags !== 0 && flags !== 2) {
          throw new Error('Unsupported data segment');
        }

        const offsetExpression = readExpression(r);

        if (
          offsetExpression.length !== 1 ||
          offsetExpression[0].opcode !== 0x41
        ) {
          throw new Error('Unsupported data offset');
        }

        const bytes = r.take(r.u32()).slice();

        return {
          memoryIndex,
          offset: offsetExpression[0].value >>> 0,
          bytes,
        };
      });
    }

    if (section.offset !== section.bytes.length) {
      throw new Error(`Invalid WASM section ${id}`);
    }
  }

  if (module.memoryExport !== 0) {
    throw new Error('WASM memory export missing');
  }

  for (const name of ['_s', '_r', '_c']) {
    if (module.exports[name] === undefined) {
      throw new Error(`WASM export ${name} missing`);
    }
  }

  if (module.bodies.length !== module.functionTypes.length) {
    throw new Error('WASM function count mismatch');
  }

  return module;
}

function executeInstructions(instructions, frame) {
  const stack = frame.stack;
  const locals = frame.locals;
  const globals = frame.globals;
  const memory = frame.memory;

  const pop = () => {
    if (!stack.length) {
      throw new Error('WASM stack underflow');
    }

    return stack.pop() | 0;
  };

  for (const instruction of instructions) {
    if (instruction.op === 'block') {
      try {
        executeInstructions(instruction.body, frame);
      } catch (error) {
        if (!(error instanceof BranchSignal)) throw error;

        if (error.depth !== 0) {
          throw new BranchSignal(error.depth - 1);
        }
      }

      continue;
    }

    if (instruction.op === 'loop') {
      let iterations = 0;

      while (true) {
        if (++iterations > 1000000) {
          throw new Error('WASM loop limit exceeded');
        }

        try {
          executeInstructions(instruction.body, frame);
          break;
        } catch (error) {
          if (!(error instanceof BranchSignal)) throw error;

          if (error.depth !== 0) {
            throw new BranchSignal(error.depth - 1);
          }
        }
      }

      continue;
    }

    switch (instruction.opcode) {
      case 0x0b:
        return;

      case 0x0c:
        throw new BranchSignal(instruction.index);

      case 0x0d:
        if (pop() !== 0) {
          throw new BranchSignal(instruction.index);
        }
        break;

      case 0x20:
        stack.push(locals[instruction.index] | 0);
        break;

      case 0x21:
        locals[instruction.index] = pop();
        break;

      case 0x22: {
        const value = stack[stack.length - 1] | 0;
        locals[instruction.index] = value;
        break;
      }

      case 0x23:
        stack.push(globals[instruction.index] | 0);
        break;

      case 0x24:
        globals[instruction.index] = pop();
        break;

      case 0x41:
        stack.push(instruction.value | 0);
        break;

      case 0x2d: {
        const address =
          (pop() + instruction.offset) >>> 0;

        if (address >= memory.length) {
          throw new Error('WASM memory read out of bounds');
        }

        stack.push(memory[address]);
        break;
      }

      case 0x3a: {
        const value = pop();
        const address =
          (pop() + instruction.offset) >>> 0;

        if (address >= memory.length) {
          throw new Error('WASM memory write out of bounds');
        }

        memory[address] = value & 255;
        break;
      }

      case 0x4f: {
        const b = pop() >>> 0;
        const a = pop() >>> 0;
        stack.push(a >= b ? 1 : 0);
        break;
      }

      case 0x6a: {
        const b = pop();
        const a = pop();
        stack.push((a + b) | 0);
        break;
      }

      case 0x6b: {
        const b = pop();
        const a = pop();
        stack.push((a - b) | 0);
        break;
      }

      case 0x6c: {
        const b = pop();
        const a = pop();
        stack.push(Math.imul(a, b));
        break;
      }

      case 0x71: {
        const b = pop();
        const a = pop();
        stack.push(a & b);
        break;
      }

      case 0x72: {
        const b = pop();
        const a = pop();
        stack.push(a | b);
        break;
      }

      case 0x73: {
        const b = pop();
        const a = pop();
        stack.push(a ^ b);
        break;
      }

      case 0x74: {
        const b = pop();
        const a = pop();
        stack.push(a << (b & 31));
        break;
      }

      case 0x76: {
        const b = pop();
        const a = pop();
        stack.push(a >>> (b & 31));
        break;
      }

      default:
        throw new Error(
          `Unsupported WASM opcode: 0x${instruction.opcode.toString(16)}`
        );
    }
  }
}

export function runFlixWasm(
  payload,
  frag1Bytes,
  frag2Bytes,
  frag3Bytes,
  seedHexPrefix
) {
  const module = parseModule(payload);

  if (
    frag1Bytes.length !== frag2Bytes.length ||
    frag1Bytes.length !== frag3Bytes.length
  ) {
    throw new Error('FlixCloud fragments have different lengths');
  }

  const memory = new Uint8Array(
    module.memoryPages * 65536
  );

  for (const segment of module.data) {
    if (
      segment.offset + segment.bytes.length >
      memory.length
    ) {
      throw new Error('WASM data segment out of bounds');
    }

    memory.set(segment.bytes, segment.offset);
  }

  const globals = module.globals.map(
    global => global.value
  );

  function invoke(name, args = []) {
    const index = module.exports[name];
    const body = module.bodies[index];
    const typeIndex = module.functionTypes[index];
    const type = module.types[typeIndex];

    if (!body || !type) {
      throw new Error(`Invalid WASM function: ${name}`);
    }

    if (args.length !== type.params.length) {
      throw new Error(`Invalid arguments for ${name}`);
    }

    const locals = args.map(value => value | 0);

    for (const local of body.locals) {
      if (local.type !== 0x7f) {
        throw new Error('Unsupported WASM local type');
      }

      if (locals.length + local.count > 10000) {
        throw new Error('Too many WASM locals');
      }

      for (let i = 0; i < local.count; i++) {
        locals.push(0);
      }
    }

    const frame = {
      stack: [],
      locals,
      globals,
      memory,
    };

    executeInstructions(body.instructions, frame);

    if (type.results.length) {
      if (frame.stack.length < type.results.length) {
        throw new Error('Missing WASM function result');
      }

      return frame.stack[frame.stack.length - 1] | 0;
    }

    return undefined;
  }

  const length = frag1Bytes.length;

  if (!length || length > 65536) {
    throw new Error('Invalid FlixCloud fragment length');
  }

  const offset1 = 1000;
  const offset2 = offset1 + length;
  const offset3 = offset2 + length;
  const offsetOut = offset3 + length;
  const required = offsetOut + length;

  if (required > memory.length) {
    throw new Error('WASM memory is too small for fragments');
  }

  memory.set(frag1Bytes, offset1);
  memory.set(frag2Bytes, offset2);
  memory.set(frag3Bytes, offset3);

  invoke('_s', [seedHexPrefix]);

  invoke('_r', [
    offset1,
    offset2,
    offset3,
    offsetOut,
    length,
  ]);

  const derivedB = memory.slice(
    offsetOut,
    offsetOut + length
  );

  const keyOffset = invoke('_c');

  if (
    keyOffset < 0 ||
    keyOffset + 32 > memory.length
  ) {
    throw new Error('Invalid playlist key offset');
  }

  const playlistKey = memory.slice(
    keyOffset,
    keyOffset + 32
  );

  let binary = '';

  for (const byte of playlistKey) {
    binary += String.fromCharCode(byte);
  }

  return {
    derivedB,
    pkBytes: playlistKey,
    pkBase64: btoa(binary),
  };
}
