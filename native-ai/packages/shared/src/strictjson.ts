/** Strict JSON for every external or persisted control input. */

const MAX_NESTING_DEPTH = 512;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class StrictJsonError extends SyntaxError {
  constructor(message: string) {
    super(message);
    this.name = 'StrictJsonError';
  }
}

export function parseStrict(text: string): unknown {
  const parser = new Parser(text);
  const value = parser.parseValue(0);
  parser.skipWhitespace();
  if (!parser.atEnd()) parser.fail('unexpected trailing content');
  return value;
}

/**
 * Every balanced top-level JSON object in `text`, strictly parsed, in order: the objects a model reply carries among
 * prose, code fences and page labels, whatever their size. A balanced span that is not strict JSON is skipped with
 * everything inside it. A brace in prose that never closes hides nothing after it, and a stray quote hides
 * nothing past its line, because a JSON string never holds a raw line break.
 */
export function jsonObjects(text: string): Record<string, unknown>[] {
  const open: number[] = [];
  const spans: [start: number, end: number][] = [];
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (character === '\\') index++;
      else if (character === '"' || character === '\n') inString = false;
    } else if (character === '{') {
      open.push(index);
    } else if (open.length > 0 && character === '"') {
      inString = true;
    } else if (open.length > 0 && character === '}') {
      const start = open.pop()!;
      // A span that closes around earlier spans replaces them, so only top-level spans are read.
      while (spans.length > 0 && spans.at(-1)![0] > start) spans.pop();
      spans.push([start, index + 1]);
    }
  }
  return spans.flatMap(([start, end]) => {
    try {
      return [parseStrict(text.slice(start, end)) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

class Parser {
  pos = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  atEnd(): boolean { return this.pos >= this.text.length; }

  fail(message: string, position = this.pos): never {
    throw new StrictJsonError(`${message} at position ${position}`);
  }

  skipWhitespace(): void {
    while (this.pos < this.text.length && [' ', '\t', '\n', '\r'].includes(this.text[this.pos])) this.pos++;
  }

  parseValue(depth: number): unknown {
    this.skipWhitespace();
    if (this.atEnd()) this.fail('unexpected end of input');
    const c = this.text[this.pos];
    if (c === '{') return this.parseObject(depth + 1);
    if (c === '[') return this.parseArray(depth + 1);
    if (c === '"') return this.parseString();
    if (c === '-' || isDigit(c)) return this.parseNumber();
    if (c === 't') return this.parseLiteral('true', true);
    if (c === 'f') return this.parseLiteral('false', false);
    if (c === 'n') return this.parseLiteral('null', null);
    this.fail(`unexpected token ${JSON.stringify(c)}`);
  }

  private checkDepth(depth: number): void {
    if (depth > MAX_NESTING_DEPTH) this.fail(`maximum nesting depth of ${MAX_NESTING_DEPTH} exceeded`);
  }

  private parseLiteral<T>(token: string, value: T): T {
    if (!this.text.startsWith(token, this.pos)) this.fail(`invalid literal; expected '${token}'`);
    this.pos += token.length;
    return value;
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.checkDepth(depth);
    this.pos++;
    this.skipWhitespace();
    const object = Object.create(null) as Record<string, unknown>;
    if (this.consume('}')) return object;
    const seen = new Set<string>();
    for (;;) {
      this.skipWhitespace();
      const keyPosition = this.pos;
      if (this.text[this.pos] !== '"') this.fail('expected an object key');
      const key = this.parseString();
      if (DANGEROUS_KEYS.has(key)) this.fail(`prototype-dangerous object key ${JSON.stringify(key)}`, keyPosition);
      if (seen.has(key)) this.fail(`duplicate object key ${JSON.stringify(key)}`, keyPosition);
      seen.add(key);
      this.skipWhitespace();
      if (!this.consume(':')) this.fail("expected ':' after object key");
      Object.defineProperty(object, key, {
        configurable: true,
        enumerable: true,
        value: this.parseValue(depth),
        writable: true,
      });
      this.skipWhitespace();
      if (this.consume('}')) return object;
      if (!this.consume(',')) this.fail("expected ',' or '}' in object");
    }
  }

  private parseArray(depth: number): unknown[] {
    this.checkDepth(depth);
    this.pos++;
    this.skipWhitespace();
    const array: unknown[] = [];
    if (this.consume(']')) return array;
    for (;;) {
      array.push(this.parseValue(depth));
      this.skipWhitespace();
      if (this.consume(']')) return array;
      if (!this.consume(',')) this.fail("expected ',' or ']' in array");
    }
  }

  private parseString(): string {
    this.pos++;
    let value = '';
    while (!this.atEnd()) {
      const c = this.text[this.pos++];
      if (c === '"') return value;
      if (c === '\\') {
        if (this.atEnd()) this.fail('unterminated escape sequence');
        const escaped = this.text[this.pos++];
        switch (escaped) {
          case '"': value += '"'; break;
          case '\\': value += '\\'; break;
          case '/': value += '/'; break;
          case 'b': value += '\b'; break;
          case 'f': value += '\f'; break;
          case 'n': value += '\n'; break;
          case 'r': value += '\r'; break;
          case 't': value += '\t'; break;
          case 'u': value += this.parseUnicodeEscape(); break;
          default: this.fail(`invalid escape sequence \\${escaped}`, this.pos - 2);
        }
        continue;
      }
      if (c.charCodeAt(0) <= 0x1f) this.fail('unescaped control character in string', this.pos - 1);
      value += c;
    }
    this.fail('unterminated string');
  }

  private parseUnicodeEscape(): string {
    const start = this.pos;
    const hex = this.text.slice(start, start + 4);
    if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid Unicode escape', start);
    this.pos += 4;
    return String.fromCharCode(Number.parseInt(hex, 16));
  }

  private parseNumber(): number {
    const start = this.pos;
    if (this.consume('-') && this.atEnd()) this.fail('expected digit after minus sign');
    if (this.consume('0')) {
      if (isDigit(this.text[this.pos])) this.fail('leading zero in number');
    } else {
      if (!isNonZeroDigit(this.text[this.pos])) this.fail('expected digit in number');
      while (isDigit(this.text[this.pos])) this.pos++;
    }
    if (this.consume('.')) {
      if (!isDigit(this.text[this.pos])) this.fail('expected digit after decimal point');
      while (isDigit(this.text[this.pos])) this.pos++;
    }
    if (this.text[this.pos] === 'e' || this.text[this.pos] === 'E') {
      this.pos++;
      if (this.text[this.pos] === '+' || this.text[this.pos] === '-') this.pos++;
      if (!isDigit(this.text[this.pos])) this.fail('expected digit in exponent');
      while (isDigit(this.text[this.pos])) this.pos++;
    }
    const raw = this.text.slice(start, this.pos);
    const value = Number(raw);
    if (!Number.isFinite(value)) this.fail('number is outside the supported finite range', start);
    return value;
  }

  private consume(expected: string): boolean {
    if (this.text[this.pos] !== expected) return false;
    this.pos++;
    return true;
  }
}

function isDigit(value: string | undefined): boolean {
  return value !== undefined && value >= '0' && value <= '9';
}

function isNonZeroDigit(value: string | undefined): boolean {
  return value !== undefined && value >= '1' && value <= '9';
}
