/**
 * Reads the value of Java constants that mapper XML refers to as `${@com.example.Const@NAME}`, so
 * the SQL preview can fill them in. Only the source text is read (nothing is compiled or run), and
 * only values that are certain are returned: literals, `+` between them, and other constants made
 * the same way. Anything else (a method call, a cast, a non-final field, two different files for
 * the same class) gives undefined, and the preview keeps asking for the value as before.
 */

import { maskJava, splitTopLevel } from './javaSource';

/** The texts of the Java files named `<simpleName>.java` in the workspace. */
export type JavaSourceLookup = (simpleName: string) => Promise<string[]>;

/** A constant's value with the Java type that decides what `+` means and how it is written out. */
type Value = { kind: 'string' | 'char' | 'decimal' | 'boolean'; text: string } | { kind: 'integer'; value: bigint };

interface ClassReference {
  /** The top-level class, which is also the file name. */
  outer: string;
  packageName: string;
  /** Names of nested classes, from the outside in. */
  nested: string[];
}

/** A class body found in a source file, and what is needed to resolve names used in it. */
interface ClassSource {
  text: string;
  /** `text` with comments and literals blanked out, at the same offsets. */
  code: string;
  reference: ClassReference;
  kind: string;
  header: string;
  bodyStart: number;
  bodyEnd: number;
}

// Constants can refer to each other in a circle by mistake; Java rejects that, so give up early.
const MAX_DEPTH = 10;

/** The class and constant name of an OGNL static field reference that is the whole expression. */
export function parseConstantReference(expression: string): { className: string; name: string } | undefined {
  const match = /^@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)@([A-Za-z_$][\w$]*)$/.exec(expression.trim());
  return match ? { className: match[1], name: match[2] } : undefined;
}

/** What `${expression}` writes into the SQL, or undefined when the value is not certain. */
export async function constantValue(expression: string, lookup: JavaSourceLookup): Promise<string | undefined> {
  const reference = parseConstantReference(expression);
  if (!reference) {
    return undefined;
  }
  const value = await valueInClass(classReference(reference.className), reference.name, lookup, 0);
  return value === undefined ? undefined : written(value);
}

/** `a.b.Const$Inner` (the binary name OGNL uses) or `a.b.Const.Inner` (as written in Java). */
function classReference(name: string): ClassReference {
  const parts = name.split('.');
  let first = parts.findIndex((part) => /^[A-Z]/.test(part));
  if (first < 0) {
    first = parts.length - 1;
  }
  const [outer, ...nested] = parts.slice(first).flatMap((part) => part.split('$').filter((piece) => piece.length > 0));
  return { packageName: parts.slice(0, first).join('.'), outer, nested };
}

async function valueInClass(
  reference: ClassReference,
  name: string,
  lookup: JavaSourceLookup,
  depth: number,
): Promise<Value | undefined> {
  if (depth > MAX_DEPTH || !reference.outer) {
    return undefined;
  }
  const values: Array<Value | undefined> = [];
  for (const text of await lookup(reference.outer)) {
    const source = findClass(text, reference);
    if (source) {
      values.push(await valueInSource(source, name, lookup, depth));
    }
  }
  // The same class in several modules is fine as long as they agree.
  const [first] = values;
  return first !== undefined && values.every((value) => value !== undefined && written(value) === written(first))
    ? first
    : undefined;
}

async function valueInSource(source: ClassSource, name: string, lookup: JavaSourceLookup, depth: number): Promise<Value | undefined> {
  const field = findField(source, name);
  if (field) {
    return field.constant ? convert(await evaluate(field.initializer, source, lookup, depth), field.type) : undefined;
  }
  // Constants are inherited, and interfaces of constants are often combined with `extends`.
  for (const parent of parentNames(source.header)) {
    const value = await valueInClassNamed(parent, name, source, lookup, depth + 1);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/** Looks a constant up in a class written as `Other` or `a.b.Other` inside `source`. */
async function valueInClassNamed(
  className: string,
  name: string,
  source: ClassSource,
  lookup: JavaSourceLookup,
  depth: number,
): Promise<Value | undefined> {
  const [first, ...rest] = className.split('.');
  if (/^[a-z]/.test(first)) {
    return valueInClass(classReference(className), name, lookup, depth);
  }
  const { outer, packageName, nested } = source.reference;
  // A class nested in this one (or in the classes around it) hides imported ones.
  for (let level = nested.length; level >= 0; level--) {
    const candidate = { packageName, outer, nested: [...nested.slice(0, level), first, ...rest] };
    if (findClass(source.text, candidate)) {
      return valueInClass(candidate, name, lookup, depth);
    }
  }
  if (first === outer) {
    return valueInClass({ packageName, outer, nested: rest }, name, lookup, depth);
  }
  const imported = new RegExp(`\\bimport\\s+([\\w.$]+\\.${escapeRegExp(first)})\\s*;`).exec(source.code)?.[1];
  if (imported) {
    return valueInClass(classReference([imported, ...rest].join('.')), name, lookup, depth);
  }
  const packages = [packageName, ...[...source.code.matchAll(/\bimport\s+([\w.]+)\.\*\s*;/g)].map((match) => match[1])];
  for (const candidate of packages) {
    const value = await valueInClass({ packageName: candidate, outer: first, nested: rest }, name, lookup, depth);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

// --- Finding the class and the field -------------------------------------------------------------

function findClass(text: string, reference: ClassReference): ClassSource | undefined {
  const code = maskJava(text);
  if ((/\bpackage\s+([\w.]+)\s*;/.exec(code)?.[1] ?? '') !== reference.packageName) {
    return undefined;
  }
  let from = 0;
  let to = code.length;
  let found: ClassSource | undefined;
  for (const name of [reference.outer, ...reference.nested]) {
    const declaration = declarationIn(code, name, from, to);
    if (!declaration) {
      return undefined;
    }
    found = { text, code, reference, ...declaration };
    from = declaration.bodyStart;
    to = declaration.bodyEnd;
  }
  return found;
}

/** The type `name` declared directly in `[from, to)`, not inside another type or a method. */
function declarationIn(code: string, name: string, from: number, to: number) {
  const pattern = new RegExp(`\\b(class|interface|enum|record)\\s+${escapeRegExp(name)}\\b([^{;]*)\\{`, 'g');
  pattern.lastIndex = from;
  for (let match = pattern.exec(code); match && match.index < to; match = pattern.exec(code)) {
    if (braceDepth(code, from, match.index) === 0) {
      const bodyStart = pattern.lastIndex;
      return { kind: match[1], header: match[2], bodyStart, bodyEnd: matchingBrace(code, bodyStart) };
    }
  }
  return undefined;
}

function braceDepth(code: string, from: number, to: number): number {
  let depth = 0;
  for (let i = from; i < to; i++) {
    depth += code[i] === '{' ? 1 : code[i] === '}' ? -1 : 0;
  }
  return depth;
}

/** The offset of the `}` closing a body that starts at `start`. */
function matchingBrace(code: string, start: number): number {
  let depth = 1;
  for (let i = start; i < code.length; i++) {
    depth += code[i] === '{' ? 1 : code[i] === '}' ? -1 : 0;
    if (depth === 0) {
      return i;
    }
  }
  return code.length;
}

/** Types after `extends` / `implements`, without type arguments. */
function parentNames(header: string): string[] {
  let plain = header;
  while (/<[^<>]*>/.test(plain)) {
    plain = plain.replace(/<[^<>]*>/g, '');
  }
  return [...plain.matchAll(/\b(?:extends|implements)\s+([\w.$\s,]+?)(?=\bextends\b|\bimplements\b|\bpermits\b|$)/g)]
    .flatMap((match) => match[1].split(','))
    .map((name) => name.trim())
    .filter((name) => /^[\w.$]+$/.test(name));
}

const ANNOTATIONS = /^\s*(?:@[\w.]+\s*(?:\((?:[^()]|\([^()]*\))*\))?\s*)*/;
const FIELD = /^((?:(?:public|protected|private|static|final|transient|volatile)\s+)*)([\w.$]+(?:\s*<.*>)?(?:\s*\[\s*\])*)\s+([\w$]+)\s*=/s;

/** The initializer of the field `name`; `constant` is false when its value can change. */
function findField(
  source: ClassSource,
  name: string,
): { type: string; constant: boolean; initializer: [number, number] } | undefined {
  const { code, bodyStart, bodyEnd } = source;
  let start = bodyStart;
  for (let i = bodyStart; i < bodyEnd; i++) {
    if (code[i] === '{') {
      // `= {` or `= new X() {`; an `=` inside parentheses belongs to an annotation of a parameter.
      const isInitializer = code.slice(start, i).replace(ANNOTATIONS, '').replace(/\([^()]*\)/g, '').replace(/\([^()]*\)/g, '').includes('=');
      i = matchingBrace(code, i + 1);
      if (!isInitializer) {
        // A method, a nested type or an initializer block: the next member starts after it.
        start = i + 1;
      }
      continue;
    }
    if (code[i] !== ';') {
      continue;
    }
    const memberStart = start + (ANNOTATIONS.exec(code.slice(start, i))?.[0].length ?? 0);
    start = i + 1;
    const member = FIELD.exec(code.slice(memberStart, i));
    if (!member) {
      continue;
    }
    const constant = source.kind === 'interface' || (/\bstatic\b/.test(member[1]) && /\bfinal\b/.test(member[1]));
    // `String A = "1", B = "2";` declares several fields of one type.
    const declarators = splitTopLevel(code, memberStart + member[0].length, i);
    for (const [index, [from, to]] of declarators.entries()) {
      const next = index === 0 ? undefined : /^\s*([\w$]+)\s*=/.exec(code.slice(from, to));
      if ((index === 0 ? member[3] : next?.[1]) === name) {
        return { type: member[2], constant, initializer: [from + (next?.[0].length ?? 0), to] };
      }
    }
  }
  return undefined;
}

// --- Evaluating the initializer ------------------------------------------------------------------

/** Evaluates `[from, to)`: operands joined by `+`, from left to right as Java does. */
async function evaluate(
  [from, to]: [number, number],
  source: ClassSource,
  lookup: JavaSourceLookup,
  depth: number,
): Promise<Value | undefined> {
  let result: Value | undefined;
  let start = from;
  let nesting = 0;
  for (let i = from; i <= to; i++) {
    const c = i < to ? source.code[i] : '+';
    nesting += c === '(' ? 1 : c === ')' ? -1 : 0;
    // A `+` with nothing before it is a sign, which operand() does not accept.
    if (c !== '+' || nesting !== 0) {
      continue;
    }
    const value = await operand([start, i], source, lookup, depth);
    if (value === undefined) {
      return undefined;
    }
    result = start === from ? value : add(result as Value, value);
    if (result === undefined) {
      return undefined;
    }
    start = i + 1;
  }
  return result;
}

async function operand(
  [from, to]: [number, number],
  source: ClassSource,
  lookup: JavaSourceLookup,
  depth: number,
): Promise<Value | undefined> {
  // Comments are blank in `code`, so its trimmed span is the operand without them.
  const code = source.code.slice(from, to);
  const start = from + (code.length - code.trimStart().length);
  const end = from + code.trimEnd().length;
  const text = source.text.slice(start, end);
  const masked = source.code.slice(start, end);
  if (masked.startsWith('(') && closingParen(masked) === masked.length - 1) {
    return evaluate([start + 1, end - 1], source, lookup, depth);
  }
  if (/^"[^"]*"$/.test(masked) && !text.startsWith('"""')) {
    const value = unescapeJava(text.slice(1, -1));
    return value === undefined ? undefined : { kind: 'string', text: value };
  }
  if (/^'[^']*'$/.test(masked)) {
    const value = unescapeJava(text.slice(1, -1));
    return value === undefined ? undefined : { kind: 'char', text: value };
  }
  if (text === 'true' || text === 'false') {
    return { kind: 'boolean', text };
  }
  const number = numberLiteral(text);
  if (number) {
    return number;
  }
  const name = /^(?:([\w$]+(?:\.[\w$]+)*)\.)?([A-Za-z_$][\w$]*)$/.exec(text);
  if (!name) {
    return undefined;
  }
  return name[1] !== undefined
    ? valueInClassNamed(name[1], name[2], source, lookup, depth + 1)
    : simpleName(name[2], source, lookup, depth + 1);
}

/** A constant used by its simple name: in this class, the classes around it, or a static import. */
async function simpleName(name: string, source: ClassSource, lookup: JavaSourceLookup, depth: number): Promise<Value | undefined> {
  if (depth > MAX_DEPTH) {
    return undefined;
  }
  for (let level = source.reference.nested.length; level >= 0; level--) {
    const around = findClass(source.text, { ...source.reference, nested: source.reference.nested.slice(0, level) });
    if (around && findField(around, name)) {
      return valueInSource(around, name, lookup, depth);
    }
  }
  for (const parent of parentNames(source.header)) {
    const value = await valueInClassNamed(parent, name, source, lookup, depth);
    if (value !== undefined) {
      return value;
    }
  }
  const imported = new RegExp(`\\bimport\\s+static\\s+([\\w.$]+)\\.${escapeRegExp(name)}\\s*;`).exec(source.code)?.[1];
  return imported ? valueInClass(classReference(imported), name, lookup, depth) : undefined;
}

function add(left: Value, right: Value): Value | undefined {
  if (left.kind === 'string' || right.kind === 'string') {
    return { kind: 'string', text: written(left) + written(right) };
  }
  return left.kind === 'integer' && right.kind === 'integer' ? { kind: 'integer', value: left.value + right.value } : undefined;
}

function numberLiteral(text: string): Value | undefined {
  const plain = text.replace(/(?<=[\da-fA-F])_+(?=[\da-fA-F])/g, '');
  const integer = /^(-?)\s*(0[xX][\da-fA-F]+|0[bB][01]+|\d+)[lL]?$/.exec(plain);
  if (integer) {
    const octal = /^0[0-7]+$/.test(integer[2]);
    if (!octal && /^0\d/.test(integer[2])) {
      return undefined;
    }
    const value = BigInt(octal ? `0o${integer[2].slice(1)}` : integer[2]);
    // 0xFFFFFFFF is -1 as an int; negative hex constants are too rare to be worth deciding.
    if (/^0[xXbB]/.test(integer[2]) && value > 0x7fffffffn) {
      return undefined;
    }
    return { kind: 'integer', value: integer[1] ? -value : value };
  }
  // Written as Double.toString does; numbers it would write with an exponent are left out.
  const decimal = /^(-?)\s*(\d{1,7})\.(\d{1,8})[dD]?$/.exec(plain);
  if (!decimal || Number(plain.replace(/[dD\s]/g, '')) === 0 || (Number(decimal[2]) === 0 && /^00/.test(decimal[3]))) {
    return undefined;
  }
  return { kind: 'decimal', text: `${decimal[1]}${BigInt(decimal[2])}.${decimal[3].replace(/0+$/, '') || '0'}` };
}

/** The value after assigning it to a field of `type`; undefined when the assignment would change it. */
function convert(value: Value | undefined, type: string): Value | undefined {
  if (value === undefined) {
    return undefined;
  }
  const simple = type.slice(type.lastIndexOf('.') + 1);
  switch (simple) {
    case 'String':
      return value.kind === 'string' ? value : undefined;
    case 'Object':
    case 'CharSequence':
      return value;
    case 'char':
    case 'Character':
      return value.kind === 'char' ? value : undefined;
    case 'boolean':
    case 'Boolean':
      return value.kind === 'boolean' ? value : undefined;
    case 'byte':
    case 'Byte':
      return inRange(value, 8);
    case 'short':
    case 'Short':
      return inRange(value, 16);
    case 'int':
    case 'Integer':
      return inRange(value, 32);
    case 'long':
    case 'Long':
      return inRange(value, 64);
    case 'double':
    case 'Double':
      return value.kind === 'decimal' ? value : undefined;
    default:
      return undefined;
  }
}

function inRange(value: Value, bits: number): Value | undefined {
  return value.kind === 'integer' && BigInt.asIntN(bits, value.value) === value.value ? value : undefined;
}

/** What MyBatis writes for `${...}`: String.valueOf(value). */
function written(value: Value): string {
  return value.kind === 'integer' ? value.value.toString() : value.text;
}

const ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', s: ' ', '"': '"', "'": "'", '\\': '\\' };

function unescapeJava(text: string): string | undefined {
  let known = true;
  const result = text.replace(/\\(u+([\da-fA-F]{4})|[0-7]{1,3}|[\s\S])/g, (_match, escape: string, unicode?: string) => {
    if (unicode) {
      return String.fromCharCode(parseInt(unicode, 16));
    }
    if (/^[0-7]+$/.test(escape)) {
      known &&= escape.length < 3 || escape[0] <= '3';
      return String.fromCharCode(parseInt(escape, 8));
    }
    known &&= escape in ESCAPES;
    return ESCAPES[escape] ?? '';
  });
  return known ? result : undefined;
}

function closingParen(code: string): number {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    depth += code[i] === '(' ? 1 : code[i] === ')' ? -1 : 0;
    if (depth === 0) {
      return i;
    }
  }
  return -1;
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}
