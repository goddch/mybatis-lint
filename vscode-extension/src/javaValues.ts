import { PRIMITIVES } from './javaSyntax';
import type { FieldDeclaration, JavaClass } from './javaSyntax';

/**
 * The values that `javaInterpreter.ts` works with, and what the operators, literals and most used
 * JDK methods of Java do with them. The functions return undefined when the result is not certain.
 */

/** Why a value is not known. It is shown and logged, so it has names and line numbers but no code. */
export type Problem =
  /** The source of a class is not in the workspace. */
  | { kind: 'noSource'; name: string }
  /** A class has several files, which give different values. */
  | { kind: 'differs'; name: string }
  | { kind: 'notFound'; name: string; owner: string }
  /** A field that is not `static final`. */
  | { kind: 'notConstant'; name: string }
  /** It is null, or nothing is assigned to it. */
  | { kind: 'noValue'; name: string }
  /** An object whose text comes from Lombok or from `Object`. */
  | { kind: 'noToString'; name: string }
  /** Code that is not followed, or that throws an exception. */
  | { kind: 'unsupported'; file: string; line: number };

export interface TextValue {
  /** A decimal is kept as Java writes it. */
  kind: 'string' | 'char' | 'decimal';
  text: string;
}

export type SimpleValue =
  | TextValue
  | { kind: 'integer'; value: bigint; isLong: boolean }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' };

export interface JavaObject {
  kind: 'object';
  type: JavaClass;
  /** Set when it is a constant of an enum. */
  constant?: FieldDeclaration;
  /** A field that must be in a superclass without source goes by its name. */
  fields: Map<FieldDeclaration | string, Value>;
}

export interface Unknown {
  kind: 'unknown';
  problem: Problem;
}

export type Value = SimpleValue | JavaObject | Unknown;

export const NULL: SimpleValue = { kind: 'null' };

export function text(value: string): TextValue {
  return { kind: 'string', text: value };
}

/** Longer texts are given up, before code that adds a text to itself again and again uses up the memory. */
const MAX_LENGTH = 100_000;

export function join(first: string, second: string): TextValue | undefined {
  return first.length + second.length > MAX_LENGTH ? undefined : text(first + second);
}

export function flag(value: boolean): SimpleValue {
  return { kind: 'boolean', value };
}

const INTEGER_BITS = new Map([['byte', 8], ['Byte', 8], ['short', 16], ['Short', 16], ['int', 32], ['Integer', 32], ['long', 64],
  ['Long', 64]]);

/** Undefined when the number does not fit, as Java would go on with a different one. */
function integer(value: bigint, isLong = false): SimpleValue | undefined {
  return BigInt.asIntN(isLong ? 64 : 32, value) === value ? { kind: 'integer', value, isLong } : undefined;
}

/** As `String.valueOf` writes it. */
export function written(value: SimpleValue): string {
  switch (value.kind) {
    case 'null': return 'null';
    case 'integer': case 'boolean': return String(value.value);
    default: return value.text;
  }
}

/** The value of a literal as it is written in the source. */
export function literal(source: string): SimpleValue | undefined {
  if (source === 'null') {
    return NULL;
  }
  if (source === 'true' || source === 'false') {
    return flag(source === 'true');
  }
  if (!/^["']/.test(source)) {
    return numberLiteral(source);
  }
  const content = source.startsWith('"""') ? undefined : unescapeJava(source.slice(1, -1));
  // Files are read as UTF-8, and one in another encoding, such as Shift_JIS, has U+FFFD in its text.
  if (content === undefined || content.includes('\ufffd') || (source.startsWith("'") && content.length !== 1)) {
    return undefined;
  }
  return { kind: source.startsWith("'") ? 'char' : 'string', text: content };
}

function numberLiteral(source: string): SimpleValue | undefined {
  const plain = source.replace(/(?<=[\da-fA-F])_+(?=[\da-fA-F])/g, '');
  const whole = /^(0[xX][\da-fA-F]+|0[bB][01]+|\d+)([lL]?)$/.exec(plain);
  if (whole) {
    const isOctal = /^0[0-7]+$/.test(whole[1]);
    if (!isOctal && /^0\d/.test(whole[1])) {
      return undefined;
    }
    const value = BigInt(isOctal ? `0o${whole[1].slice(1)}` : whole[1]);
    // 0xFFFFFFFF is -1 as an int; negative hex constants are too rare to be worth deciding.
    if (/^0[xXbB0-7]/.test(whole[1]) && value > 0x7fffffffn) {
      return undefined;
    }
    // Not checked for its size yet: 2147483648 is right after a minus sign.
    return { kind: 'integer', value, isLong: whole[2] !== '' };
  }
  // Written as Double.toString does; numbers it would write with an exponent are left out.
  const decimal = /^(\d{1,7})\.(\d{1,8})[dD]?$/.exec(plain);
  if (!decimal || /^[0.]*[dD]?$/.test(plain) || (Number(decimal[1]) === 0 && decimal[2].startsWith('00'))) {
    return undefined;
  }
  return { kind: 'decimal', text: `${BigInt(decimal[1])}.${decimal[2].replace(/0+$/, '') || '0'}` };
}

const ESCAPES: Record<string, string> = {
  b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', s: ' ', '"': '"', "'": "'", '\\': '\\',
};

function unescapeJava(source: string): string | undefined {
  let isKnown = true;
  const result = source.replace(/\\(u+([\da-fA-F]{4})|[0-7]{1,3}|[\s\S])/g, (_match, escape: string, unicode?: string) => {
    if (unicode) {
      return String.fromCharCode(parseInt(unicode, 16));
    }
    if (/^[0-7]+$/.test(escape)) {
      isKnown &&= escape.length < 3 || escape[0] <= '3';
      return String.fromCharCode(parseInt(escape, 8));
    }
    isKnown &&= escape in ESCAPES;
    return ESCAPES[escape] ?? '';
  });
  return isKnown ? result : undefined;
}

/** What a variable of `type` holds after `value` is assigned to it. */
export function convert(value: Value, type: string): Value | undefined {
  const name = type.replace(/^java\.lang\./, '');
  if (value.kind === 'unknown') {
    return value;
  }
  if (value.kind === 'null') {
    return PRIMITIVES.has(name) ? undefined : value;
  }
  const bits = INTEGER_BITS.get(name);
  if (bits !== undefined) {
    const number = numberOf(value);
    return number && BigInt.asIntN(bits, number.value) === number.value ? { ...number, isLong: bits === 64 } : undefined;
  }
  switch (name) {
    case 'String': return value.kind === 'string' ? value : undefined;
    case 'char': case 'Character': return value.kind === 'char' ? value : undefined;
    case 'boolean': case 'Boolean': return value.kind === 'boolean' ? value : undefined;
    case 'double': case 'Double': return value.kind === 'decimal' ? value : undefined;
    case 'float': case 'Float': return undefined;
    default: return value;
  }
}

/** A character counts as its code in calculations. */
function numberOf(value: Value): Extract<SimpleValue, { kind: 'integer' }> | undefined {
  if (value.kind === 'char') {
    return { kind: 'integer', value: BigInt(value.text.charCodeAt(0)), isLong: false };
  }
  return value.kind === 'integer' ? value : undefined;
}

export function unary(operator: string, operand: Value): Value | undefined {
  if (operator === '!') {
    return operand.kind === 'boolean' ? flag(!operand.value) : undefined;
  }
  if (operand.kind === 'decimal') {
    return operator === '+' ? operand : { kind: 'decimal', text: operand.text.startsWith('-') ? operand.text.slice(1) : `-${operand.text}` };
  }
  const number = numberOf(operand);
  return number && integer(operator === '-' ? -number.value : number.value, number.isLong);
}

/** All binary operators except `&&`, `||` and the `+` that joins strings. */
export function binary(operator: string, left: Value, right: Value): Value | undefined {
  if (operator === '==' || operator === '!=') {
    const same = isSame(left, right);
    return same === undefined ? undefined : flag(same === (operator === '=='));
  }
  const [a, b] = [numberOf(left), numberOf(right)];
  if (!a || !b || (/[/%]/.test(operator) && b.value === 0n)) {
    return undefined;
  }
  const isLong = a.isLong || b.isLong;
  switch (operator) {
    case '<': return flag(a.value < b.value);
    case '>': return flag(a.value > b.value);
    case '<=': return flag(a.value <= b.value);
    case '>=': return flag(a.value >= b.value);
    case '+': return integer(a.value + b.value, isLong);
    case '-': return integer(a.value - b.value, isLong);
    case '*': return integer(a.value * b.value, isLong);
    case '/': return integer(a.value / b.value, isLong);
    case '%': return integer(a.value % b.value, isLong);
    default: return undefined;
  }
}

/** Whether `==` holds. Two strings with the same text can be different objects, so they are not decided. */
function isSame(left: Value, right: Value): boolean | undefined {
  if (left.kind === 'unknown' || right.kind === 'unknown') {
    return undefined;
  }
  if (left.kind === 'null' || right.kind === 'null') {
    return left.kind === right.kind;
  }
  if (left.kind === 'object' && right.kind === 'object') {
    return left === right;
  }
  if (left.kind === 'boolean' && right.kind === 'boolean') {
    return left.value === right.value;
  }
  const [a, b] = [numberOf(left), numberOf(right)];
  return a && b && a.value === b.value;
}

/** What `value.name(args)` returns for a string, or for a number, character or boolean in its wrapper class. */
export function callOnValue(value: SimpleValue, name: string, args: Value[]): Value | undefined {
  if (value.kind !== 'string') {
    if (name === 'toString' && args.length === 0) {
      return value.kind === 'null' ? undefined : text(written(value));
    }
    const type = /^(int|long|char|boolean|double)Value$/.exec(name)?.[1];
    return type !== undefined && args.length === 0 ? convert(value, type) : undefined;
  }
  const content = value.text;
  const other = args[0]?.kind === 'string' ? args[0].text : '';
  const [from, to] = args.map((arg) => (arg.kind === 'integer' ? Number(arg.value) : NaN));
  const between = (start: number, end: number) => (start >= 0 && start <= end && end <= content.length ? content.slice(start, end) : undefined);
  switch (`${name}(${args.map((arg) => arg.kind).join()})`) {
    case 'toString()': case 'intern()': return value;
    case 'trim()': return text(content.replace(/^[\0- ]+|[\0- ]+$/g, ''));
    case 'toUpperCase()': return text(content.toUpperCase());
    case 'toLowerCase()': return text(content.toLowerCase());
    case 'concat(string)': return join(content, other);
    case 'isEmpty()': return flag(content === '');
    // The characters that Character.isWhitespace accepts; `\s` has some more.
    case 'isBlank()': return flag(/^[\t-\r\x1c- \u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]*$/.test(content));
    case 'equals(string)': return flag(content === other);
    case 'equals(null)': return flag(false);
    case 'equalsIgnoreCase(string)':
      return flag(content.length === other.length && content.toUpperCase().toLowerCase() === other.toUpperCase().toLowerCase());
    case 'startsWith(string)': return flag(content.startsWith(other));
    case 'endsWith(string)': return flag(content.endsWith(other));
    case 'contains(string)': return flag(content.includes(other));
    case 'length()': return integer(BigInt(content.length));
    case 'charAt(integer)': {
      const char = between(from, from + 1);
      return char === undefined ? undefined : { kind: 'char', text: char };
    }
    case 'substring(integer)': case 'substring(integer,integer)': {
      const part = between(from, args.length > 1 ? to : content.length);
      return part === undefined ? undefined : text(part);
    }
    default: return undefined;
  }
}

/**
 * What a static method of the JDK, or of a library that many projects use, returns. It goes by the
 * simple name of the class. `write` gives the text of any value.
 */
export function callOnLibrary(className: string, name: string, args: Value[], write: (value: Value) => Value): Value | undefined {
  const [first, second] = args;
  switch (`${className}.${name}(${args.length})`) {
    case 'Objects.requireNonNull(1)': case 'Objects.requireNonNull(2)': return first.kind === 'null' ? undefined : first;
    case 'Objects.requireNonNullElse(2)': return first.kind !== 'null' ? first : second.kind === 'null' ? undefined : second;
    case 'Objects.isNull(1)': return first.kind === 'unknown' ? first : flag(first.kind === 'null');
    case 'Objects.nonNull(1)': return first.kind === 'unknown' ? first : flag(first.kind !== 'null');
    case 'Objects.equals(2)':
      if (first.kind === 'string' && second.kind === 'string') {
        return flag(first.text === second.text);
      }
      return first.kind === 'null' || second.kind === 'null' ? binary('==', first, second) : undefined;
    case 'Objects.toString(2)': return first.kind === 'null' ? second : write(first);
    case 'Objects.toString(1)': case 'String.valueOf(1)': return write(first);
    case 'Boolean.valueOf(1)': case 'Boolean.parseBoolean(1)':
      return first.kind === 'string' ? flag(first.text.toLowerCase() === 'true') : convert(first, 'boolean');
    case 'Character.valueOf(1)': return convert(first, 'char');
    case 'Boolean.toString(1)': case 'Character.toString(1)': return first.kind === 'boolean' || first.kind === 'char' ? write(first) : undefined;
    // Commons Lang and Spring.
    case 'StringUtils.isEmpty(1)': return isMissing(first, 'isEmpty');
    case 'StringUtils.isBlank(1)': return isMissing(first, 'isBlank');
    case 'StringUtils.isNotEmpty(1)': case 'StringUtils.hasLength(1)': return isMissing(first, 'isEmpty', false);
    case 'StringUtils.isNotBlank(1)': case 'StringUtils.hasText(1)': return isMissing(first, 'isBlank', false);
    default:
  }
  // Commons Lang and Guava return the argument, or throw an exception.
  if (/^(Validate\.not(Null|Empty|Blank)|Preconditions\.checkNotNull)$/.test(`${className}.${name}`) && args.length > 0) {
    return first.kind === 'null' ? undefined : first;
  }
  if (!INTEGER_BITS.has(className) || args.length !== 1) {
    return undefined;
  }
  if (name === 'toString') {
    return first.kind === 'integer' ? write(first) : undefined;
  }
  if (!/^(valueOf|parse(Int|Long|Short|Byte))$/.test(name)) {
    return undefined;
  }
  if (first.kind === 'string') {
    return /^[+-]?\d+$/.test(first.text) ? convert({ kind: 'integer', value: BigInt(first.text), isLong: true }, className) : undefined;
  }
  return convert(first, className);
}

/** Whether a string is null, or empty or blank; the opposite when `expected` is false. */
function isMissing(value: Value, method: 'isEmpty' | 'isBlank', expected = true): Value | undefined {
  if (value.kind !== 'string') {
    return value.kind === 'null' ? flag(expected) : value.kind === 'unknown' ? value : undefined;
  }
  const result = callOnValue(value, method, []);
  return result?.kind === 'boolean' ? flag(result.value === expected) : undefined;
}
