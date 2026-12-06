'use strict';

// openui-lang parser for Telegram Desk screenshots.
//
// It reads the same program shape the OpenChamber chat accepts: one statement
// per line, `name = Component(args);`, a `root = ...` statement and references
// by name. Positions are positional; named arguments are not part of the
// language. Anything unparsable throws so the outbound layer can drop the block
// and keep the text instead of sending the program to Telegram.

// A fence may be unterminated at the end of a message (a truncated model reply
// or a cut at the Telegram part boundary). Treating it as a block from the
// opening fence to the end keeps the program out of Telegram: the wrapper can
// render it or drop it, but never sends it as text.
const OPENUI_FENCE = /```[ \t]*openui-lang[ \t]*\r?\n?([\s\S]*?)(?:```|$)/gi;

class OpenUiParseError extends Error {
  constructor(message) {
    super(String(message));
    this.name = 'OpenUiParseError';
    this.code = 'OPENUI_PARSE';
  }
}

const isSpace = (char) => char === ' ' || char === '\t' || char === '\n' || char === '\r';

class Scanner {
  constructor(source) {
    this.source = String(source ?? '');
    this.index = 0;
  }

  error(message) {
    throw new OpenUiParseError(`${message} at ${this.index}`);
  }

  eof() {
    return this.index >= this.source.length;
  }

  peek() {
    return this.source[this.index] ?? '';
  }

  skipSpace() {
    while (!this.eof() && isSpace(this.peek())) this.index += 1;
  }

  readString() {
    const quote = this.peek();
    this.index += 1;
    let out = '';
    while (!this.eof()) {
      const char = this.peek();
      this.index += 1;
      if (char === quote) return out;
      if (char === '\\') {
        if (this.eof()) this.error('Unterminated string escape');
        const next = this.peek();
        this.index += 1;
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next === 'r') out += '\r';
        else if (next === '\\' || next === '"' || next === "'") out += next;
        else out += next;
        continue;
      }
      out += char;
    }
    this.error('Unterminated string');
    return out;
  }

  readBare(stops) {
    const start = this.index;
    while (!this.eof() && !stops.has(this.peek()) && !isSpace(this.peek())) this.index += 1;
    return this.source.slice(start, this.index);
  }

  readValue() {
    this.skipSpace();
    if (this.eof()) this.error('Expected a value');
    const char = this.peek();
    if (char === '"' || char === "'") return this.readString();
    if (char === '[') return this.readArray();
    if (char === '{') return this.readObject();
    if (char === '-' || /[0-9]/.test(char)) {
      const match = /^-?(?:[0-9]+(?:\.[0-9]+)?)(?:e[+-]?[0-9]+)?/i.exec(this.source.slice(this.index));
      if (match) {
        this.index += match[0].length;
        return Number(match[0]);
      }
    }
    const word = this.readBare(new Set([',', ']', '}', ')', ';', ':', '(']));
    if (!word) this.error('Expected a value');
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    if (this.peek() === '(') return this.readCall(word);
    // A bare word is a reference if it names a statement; the resolver decides.
    return { ref: word };
  }

  readCall(component) {
    this.index += 1;
    const args = [];
    this.skipSpace();
    if (this.peek() === ')') {
      this.index += 1;
      return { component, args };
    }
    for (;;) {
      args.push(this.readValue());
      this.skipSpace();
      const char = this.peek();
      if (char === ',') {
        this.index += 1;
        this.skipSpace();
        if (this.peek() === ')') {
          this.index += 1;
          return { component, args };
        }
        continue;
      }
      if (char === ')') {
        this.index += 1;
        return { component, args };
      }
      this.error(`Expected , or ) in ${component}(), got ${JSON.stringify(char)}`);
    }
  }

  readArray() {
    this.index += 1;
    const out = [];
    this.skipSpace();
    if (this.peek() === ']') {
      this.index += 1;
      return out;
    }
    for (;;) {
      out.push(this.readValue());
      this.skipSpace();
      const char = this.peek();
      if (char === ',') {
        this.index += 1;
        this.skipSpace();
        if (this.peek() === ']') {
          this.index += 1;
          return out;
        }
        continue;
      }
      if (char === ']') {
        this.index += 1;
        return out;
      }
      this.error(`Expected , or ] in array, got ${JSON.stringify(char)}`);
    }
  }

  readObject() {
    this.index += 1;
    const out = {};
    this.skipSpace();
    if (this.peek() === '}') {
      this.index += 1;
      return out;
    }
    for (;;) {
      this.skipSpace();
      let key;
      if (this.peek() === '"' || this.peek() === "'") key = this.readString();
      else key = this.readBare(new Set([',', '}', ':']));
      if (!key) this.error('Expected an object key');
      this.skipSpace();
      if (this.peek() !== ':') this.error('Expected : after an object key');
      this.index += 1;
      out[key] = this.readValue();
      this.skipSpace();
      const char = this.peek();
      if (char === ',') {
        this.index += 1;
        continue;
      }
      if (char === '}') {
        this.index += 1;
        return out;
      }
      this.error(`Expected , or } in object, got ${JSON.stringify(char)}`);
    }
  }
}

const splitStatements = (source) => {
  const out = [];
  let start = 0;
  let quote = '';
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if ((char === ';' || char === '\n' || char === '\r') && depth === 0) {
      // openui-lang programs use one statement per line. A trailing semicolon
      // is optional, and arguments may span lines while brackets stay open.
      out.push(source.slice(start, index));
      start = index + 1;
    }
  }
  if (quote) throw new OpenUiParseError('Unterminated string in program');
  if (depth !== 0) throw new OpenUiParseError('Unbalanced brackets in program');
  if (source.slice(start).trim()) out.push(source.slice(start));
  return out.map((entry) => entry.trim()).filter(Boolean);
};

const parseArgs = (text) => {
  const scanner = new Scanner(text);
  const args = [];
  scanner.skipSpace();
  if (scanner.eof()) return args;
  for (;;) {
    args.push(scanner.readValue());
    scanner.skipSpace();
    if (scanner.eof()) break;
    if (scanner.peek() !== ',') scanner.error('Expected , between arguments');
    scanner.index += 1;
    scanner.skipSpace();
    if (scanner.eof()) scanner.error('Trailing comma');
  }
  return args;
};

const resolve = (value, nodes, stack = new Set()) => {
  if (Array.isArray(value)) return value.map((entry) => resolve(entry, nodes, stack));
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.ref === 'string') {
      const node = nodes.get(value.ref);
      if (!node) return value.ref;
      if (stack.has(value.ref)) throw new OpenUiParseError(`Cycle through ${value.ref}`);
      const next = new Set(stack);
      next.add(value.ref);
      return { ...node, args: node.args.map((arg) => resolve(arg, nodes, next)) };
    }
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = resolve(entry, nodes, stack);
    return out;
  }
  return value;
};

const parseProgram = (program) => {
  const statements = splitStatements(String(program ?? ''));
  if (!statements.length) throw new OpenUiParseError('The openui-lang block is empty');
  const nodes = new Map();
  let rootRef = null;
  for (const statement of statements) {
    const call = /^([A-Za-z_][\w]*)\s*=\s*([A-Za-z_][\w]*)\s*\(([\s\S]*)\)$/.exec(statement);
    if (call) {
      const [, name, component, argsText] = call;
      if (nodes.has(name)) throw new OpenUiParseError(`Duplicate statement: ${name}`);
      nodes.set(name, { name, component, args: parseArgs(argsText) });
      continue;
    }
    // `root = anotherStatement` names an existing component, as the language
    // examples show: the root does not have to be an inline call.
    const alias = /^([A-Za-z_][\w]*)\s*=\s*([A-Za-z_][\w]*)$/.exec(statement);
    if (alias && alias[1] === 'root') {
      rootRef = alias[2];
      continue;
    }
    throw new OpenUiParseError(`Unsupported statement: ${statement.slice(0, 80)}`);
  }
  const parsed = resolve({ ref: rootRef ?? 'root' }, nodes);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.component !== 'string') {
    throw new OpenUiParseError('The program has no root component');
  }
  return { root: parsed };
};

const extractOpenUiBlocks = (text) => {
  const source = String(text ?? '');
  const blocks = [];
  const cleaned = source.replace(OPENUI_FENCE, (_, body) => {
    if (String(body).trim()) blocks.push(String(body).trim());
    return '';
  });
  return {
    text: cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    blocks,
  };
};

// Split a message into text and openui-lang segments so a formatter can keep a
// program atomic instead of cutting it in the middle at a Telegram part limit.
const splitOpenUiSegments = (text) => {
  const source = String(text ?? '');
  const segments = [];
  let start = 0;
  OPENUI_FENCE.lastIndex = 0;
  for (;;) {
    const match = OPENUI_FENCE.exec(source);
    if (!match) break;
    if (match.index > start) segments.push({ text: source.slice(start, match.index), block: false });
    segments.push({ text: match[0], block: true });
    start = match.index + match[0].length;
    if (match[0].length === 0) OPENUI_FENCE.lastIndex += 1;
  }
  if (start < source.length) segments.push({ text: source.slice(start), block: false });
  return segments;
};

const hasOpenUiBlocks = (text) => {
  OPENUI_FENCE.lastIndex = 0;
  return OPENUI_FENCE.test(String(text ?? ''));
};

const stripOpenUiBlocks = (text) => extractOpenUiBlocks(text).text;

module.exports = {
  OpenUiParseError,
  extractOpenUiBlocks,
  hasOpenUiBlocks,
  parseProgram,
  splitOpenUiSegments,
  stripOpenUiBlocks,
};
