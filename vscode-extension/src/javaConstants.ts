/**
 * Reads the value of Java constants that mapper XML refers to as `${@com.example.Const@NAME}`, so
 * the SQL preview can fill them in. Only the source text is read (nothing is compiled or run), and
 * only values that are certain are returned: literals, `+` between them, and other constants made
 * the same way. Anything else (a method call, a cast, a non-final field, two different files for
 * the same class) gives undefined, and the preview keeps asking for the value as before.
 *
 * A constant can also be an object, as in `static final Status ACTIVE = new Status(CODE, "on")`
 * used as `${@com.example.Const@ACTIVE.code}`. Its properties are read from the class: a
 * constructor that only assigns fields (`this.code = code;`), Lombok's `@AllArgsConstructor`,
 * `@RequiredArgsConstructor`, `@Value` or `@Data`, and field initializers. A constructor doing
 * anything else, overloaded constructors with the same number of parameters, or a getter that
 * returns something other than its field make the value uncertain.
 */

import { maskJava, splitTopLevel } from './javaSource';

/** The texts of the Java files named `<simpleName>.java` in the workspace. */
export type JavaSourceLookup = (simpleName: string) => Promise<string[]>;

/** A constant's value with the Java type that decides what `+` means and how it is written out. */
type Value =
  | { kind: 'string' | 'char' | 'decimal' | 'boolean'; text: string }
  | { kind: 'integer'; value: bigint }
  /** An object made with `new`; a property is undefined when its value is not certain. */
  | { kind: 'object'; properties: Map<string, Value | undefined> };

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
  /** Offset of the `class` / `interface` / ... keyword, for the annotations before it. */
  start: number;
  header: string;
  bodyStart: number;
  bodyEnd: number;
}

// Constants can refer to each other in a circle by mistake; Java rejects that, so give up early.
const MAX_DEPTH = 10;

/**
 * The class and constant name of an OGNL static field reference that is the whole expression, and
 * the properties read from it (`code` in `@a.Const@ACTIVE.code`).
 */
export function parseConstantReference(expression: string): { className: string; name: string; path: string[] } | undefined {
  const match = /^@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)@([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)*)$/.exec(expression.trim());
  return match ? { className: match[1], name: match[2], path: match[3].split('.').filter((part) => part.length > 0) } : undefined;
}

/** What `${expression}` writes into the SQL, or undefined when the value is not certain. */
export async function constantValue(expression: string, lookup: JavaSourceLookup): Promise<string | undefined> {
  const reference = parseConstantReference(expression);
  if (!reference) {
    return undefined;
  }
  let value = await valueInClass(classReference(reference.className), reference.name, lookup, 0);
  for (const property of reference.path) {
    value = value?.kind === 'object' ? value.properties.get(property) : undefined;
  }
  // The object itself would be written with its toString(), which is not read here.
  return value === undefined || value.kind === 'object' ? undefined : written(value);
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
  return agreed(values);
}

/** The value when every copy of a class (one per module) gives the same; otherwise undefined. */
function agreed(values: Array<Value | undefined>): Value | undefined {
  // The same class in several modules is fine as long as they agree.
  const [first] = values;
  return first !== undefined && values.every((value) => value !== undefined && serialized(value) === serialized(first))
    ? first
    : undefined;
}

function serialized(value: Value | undefined): string {
  if (value === undefined) {
    return '?';
  }
  if (value.kind === 'object') {
    const entries = [...value.properties.entries()].sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([name, property]) => `${name}=${serialized(property)}`).join(',')}}`;
  }
  return `${value.kind}:${written(value)}`;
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
      return { kind: match[1], start: match.index, header: match[2], bodyStart, bodyEnd: matchingBrace(code, bodyStart) };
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
  const created = /^new\s+([\w$]+(?:\.[\w$]+)*)\s*(?:<[^()]*>)?\s*\(/.exec(masked);
  if (created) {
    const open = created[0].length - 1;
    // `new X() { ... }` (an anonymous class) or anything after the arguments is not a plain object.
    if (open + closingParen(masked.slice(open)) !== masked.length - 1) {
      return undefined;
    }
    const args = await Promise.all(
      splitTopLevel(source.code, start + open + 1, end - 1).map((span) => evaluate(span, source, lookup, depth + 1)),
    );
    return newObject(created[1], args, source, lookup, depth + 1);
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

// --- Objects made with `new` -----------------------------------------------------------------------

/** A field declared in a class body. */
interface FieldDeclaration {
  name: string;
  type: string;
  isStatic: boolean;
  isFinal: boolean;
  initializer?: [number, number];
}

/** A constructor or a method: its parameters and the span of its body. */
interface CallableDeclaration {
  name: string;
  parameters: Array<{ name: string; type: string }> | undefined;
  body: [number, number];
}

/** `new Type(args)` written in `source`: the object, or undefined when its class cannot be read. */
async function newObject(
  typeName: string,
  args: Array<Value | undefined>,
  source: ClassSource,
  lookup: JavaSourceLookup,
  depth: number,
): Promise<Value | undefined> {
  if (depth > MAX_DEPTH) {
    return undefined;
  }
  const sources = await classSourcesNamed(typeName.replace(/<.*$/, ''), source, lookup);
  if (sources.length === 0) {
    return undefined;
  }
  return agreed(await Promise.all(sources.map((classSource) => objectOf(classSource, args, lookup, depth))));
}

/** The class named `className` as written in `source`, found the way the Java compiler would. */
async function classSourcesNamed(className: string, source: ClassSource, lookup: JavaSourceLookup): Promise<ClassSource[]> {
  const [first, ...rest] = className.split('.');
  const candidates: ClassReference[] = [];
  if (/^[a-z]/.test(first)) {
    candidates.push(classReference(className));
  } else {
    const { outer, packageName, nested } = source.reference;
    for (let level = nested.length; level >= 0; level--) {
      candidates.push({ packageName, outer, nested: [...nested.slice(0, level), first, ...rest] });
    }
    if (first === outer) {
      candidates.push({ packageName, outer, nested: rest });
    }
    const imported = new RegExp(`\\bimport\\s+([\\w.$]+\\.${escapeRegExp(first)})\\s*;`).exec(source.code)?.[1];
    if (imported) {
      candidates.push(classReference([imported, ...rest].join('.')));
    }
    const packages = [packageName, ...[...source.code.matchAll(/\bimport\s+([\w.]+)\.\*\s*;/g)].map((match) => match[1])];
    candidates.push(...packages.map((candidate) => ({ packageName: candidate, outer: first, nested: rest })));
  }
  for (const candidate of candidates) {
    const found: ClassSource[] = [];
    for (const text of await lookup(candidate.outer)) {
      const classSource = findClass(text, candidate);
      if (classSource) {
        found.push(classSource);
      }
    }
    if (found.length > 0) {
      return found;
    }
  }
  return [];
}

/** The properties an instance of the class gets from `new Class(args)`. */
async function objectOf(
  source: ClassSource,
  args: Array<Value | undefined>,
  lookup: JavaSourceLookup,
  depth: number,
): Promise<Value | undefined> {
  // Enums cannot be made with `new`; records and interfaces are not read (yet).
  if (source.kind !== 'class') {
    return undefined;
  }
  const { fields, constructors, methods } = members(source);
  const instanceFields = fields.filter((field) => !field.isStatic);
  const properties = new Map<string, Value | undefined>();
  for (const field of instanceFields) {
    properties.set(
      field.name,
      field.initializer ? convert(await evaluate(field.initializer, source, lookup, depth), field.type) : undefined,
    );
  }
  const fieldType = (name: string) => instanceFields.find((field) => field.name === name)?.type;

  const matching = constructors.filter((constructor) => constructor.parameters?.length === args.length);
  if (matching.length > 1 || constructors.some((constructor) => constructor.parameters === undefined)) {
    // Overloads told apart by type, or a parameter list that could not be read.
    return undefined;
  }
  if (matching.length === 1) {
    const parameters = matching[0].parameters ?? [];
    const assignments = fieldAssignments(source, matching[0].body);
    // `code = code;` without `this.` assigns the parameter, not the field: the field keeps its old value.
    if (!assignments || assignments.some((assignment) => !assignment.qualified
      && parameters.some((parameter) => parameter.name === assignment.field))) {
      return undefined;
    }
    for (const assignment of assignments) {
      const type = fieldType(assignment.field);
      if (type === undefined) {
        return undefined;
      }
      const text = source.code.slice(...assignment.value).trim();
      const index = parameters.findIndex((parameter) => parameter.name === text);
      const value = index >= 0
        ? convert(args[index], parameters[index].type)
        : await evaluate(assignment.value, source, lookup, depth);
      properties.set(assignment.field, convert(value, type));
    }
  } else if (constructors.length === 0 && args.length > 0) {
    // No constructor written: Lombok makes one with the fields, in the order they are declared.
    const annotations = classAnnotations(source);
    const parameters = /@(?:lombok\.)?(?:AllArgsConstructor|Value)\b/.test(annotations)
      ? instanceFields.filter((field) => !(field.isFinal && field.initializer))
      : /@(?:lombok\.)?(?:RequiredArgsConstructor|Data)\b/.test(annotations)
        ? instanceFields.filter((field) => field.isFinal && !field.initializer)
        : undefined;
    if (!parameters || parameters.length !== args.length) {
      return undefined;
    }
    parameters.forEach((field, index) => properties.set(field.name, convert(args[index], field.type)));
  } else if (constructors.length > 0) {
    return undefined;
  }

  // OGNL reads `code` through getCode() when there is one; only `return code;` keeps the field's value.
  for (const name of [...properties.keys()]) {
    const capitalized = name.charAt(0).toUpperCase() + name.slice(1);
    const getter = methods.find((method) => (method.name === `get${capitalized}` || method.name === `is${capitalized}`)
      && method.parameters?.length === 0);
    if (getter && !new RegExp(`^\\s*return\\s+(?:this\\.)?${escapeRegExp(name)}\\s*;\\s*$`).test(source.code.slice(...getter.body))) {
      properties.set(name, undefined);
    }
  }
  return { kind: 'object', properties };
}

/** The annotations and modifiers written before the class keyword. */
function classAnnotations(source: ClassSource): string {
  const before = source.code.slice(0, source.start);
  const from = Math.max(before.lastIndexOf(';'), before.lastIndexOf('}'), before.lastIndexOf('{')) + 1;
  return before.slice(from);
}

/**
 * The fields set by a constructor body that only assigns them (`this.code = code;`, optionally
 * after `super();`). Anything else (a condition, a call, another constructor) gives undefined.
 */
function fieldAssignments(
  source: ClassSource,
  [from, to]: [number, number],
): Array<{ field: string; qualified: boolean; value: [number, number] }> | undefined {
  const code = source.code;
  if (code.slice(from, to).includes('{')) {
    return undefined;
  }
  const assignments: Array<{ field: string; qualified: boolean; value: [number, number] }> = [];
  let start = from;
  for (let i = from; i <= to; i++) {
    if (i < to && code[i] !== ';') {
      continue;
    }
    const statement = code.slice(start, i);
    const offset = start;
    start = i + 1;
    if (statement.trim().length === 0 || /^\s*super\s*\(\s*\)\s*$/.test(statement)) {
      continue;
    }
    const assignment = /^\s*(this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(statement);
    if (!assignment) {
      return undefined;
    }
    assignments.push({ field: assignment[2], qualified: assignment[1] !== undefined, value: [offset + assignment[0].length, i] });
  }
  return assignments;
}

const MODIFIERS = /^(?:(?:public|protected|private|static|final|transient|volatile|abstract|synchronized|native|strictfp|default)\s+)*/;

/** The fields, constructors and methods declared directly in a class body. */
function members(source: ClassSource): { fields: FieldDeclaration[]; constructors: CallableDeclaration[]; methods: CallableDeclaration[] } {
  const { code, bodyStart, bodyEnd } = source;
  const fields: FieldDeclaration[] = [];
  const constructors: CallableDeclaration[] = [];
  const methods: CallableDeclaration[] = [];
  const className = source.reference.nested.at(-1) ?? source.reference.outer;
  let start = bodyStart;
  for (let i = bodyStart; i < bodyEnd; i++) {
    if (code[i] === '{') {
      const header = code.slice(start, i).replace(ANNOTATIONS, '');
      const close = matchingBrace(code, i + 1);
      if (header.replace(/\([^()]*\)/g, '').includes('=')) {
        // `= {...}` or `= new X() {...}`: part of a field initializer that ends at the next `;`.
        i = close;
        continue;
      }
      const callable = /([A-Za-z_$][\w$]*)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*(?:throws\s[\w.$,\s]+)?$/.exec(header.trim());
      if (callable && !/\b(?:class|interface|enum|record|new)\b/.test(header)) {
        const declaration = { name: callable[1], parameters: parameterList(callable[2]), body: [i + 1, close] as [number, number] };
        (callable[1] === className && !/[\w$>\]]\s+[A-Za-z_$][\w$]*\s*\($/.test(header.trim().replace(/\(.*$/s, '(').replace(MODIFIERS, ''))
          ? constructors
          : methods).push(declaration);
      }
      i = close;
      start = i + 1;
      continue;
    }
    if (code[i] !== ';') {
      continue;
    }
    const memberStart = start + (ANNOTATIONS.exec(code.slice(start, i))?.[0].length ?? 0);
    start = i + 1;
    const member = code.slice(memberStart, i);
    const modifiers = MODIFIERS.exec(member)?.[0] ?? '';
    const declaration = /^([\w.$]+(?:\s*<.*>)?(?:\s*\[\s*\])*)\s+([\w$]+)\s*(=|,|$)/s.exec(member.slice(modifiers.length));
    if (!declaration || member.includes('(') && !member.slice(0, member.indexOf('(')).includes('=')) {
      // An abstract method or a statement-like member.
      continue;
    }
    const isStatic = source.kind === 'interface' || /\bstatic\b/.test(modifiers);
    const isFinal = source.kind === 'interface' || /\bfinal\b/.test(modifiers);
    const declaratorsFrom = memberStart + modifiers.length + declaration[1].length;
    for (const [from, to] of splitTopLevel(code, declaratorsFrom, i)) {
      const declarator = /^\s*([\w$]+)\s*(=)?/.exec(code.slice(from, to));
      if (!declarator) {
        continue;
      }
      fields.push({
        name: declarator[1],
        type: declaration[1],
        isStatic,
        isFinal,
        ...(declarator[2] ? { initializer: [from + declarator[0].length, to] as [number, number] } : {}),
      });
    }
  }
  return { fields, constructors, methods };
}

/** `String code, final int n` → names and types; undefined for varargs or anything unusual. */
function parameterList(text: string): Array<{ name: string; type: string }> | undefined {
  const parameters: Array<{ name: string; type: string }> = [];
  const plain = text.replace(/@[\w.]+(?:\([^()]*\))?/g, ' ').trim();
  if (plain.length === 0) {
    return parameters;
  }
  for (const part of splitTopLevel(plain, 0, plain.length).map(([from, to]) => plain.slice(from, to).trim())) {
    const parameter = /^(?:final\s+)?([\w.$]+(?:\s*<.*>)?(?:\s*\[\s*\])*)\s+([A-Za-z_$][\w$]*)$/s.exec(part);
    if (!parameter) {
      return undefined;
    }
    parameters.push({ type: parameter[1], name: parameter[2] });
  }
  return parameters;
}

function add(left: Value, right: Value): Value | undefined {
  if (left.kind === 'object' || right.kind === 'object') {
    // Concatenating an object writes its toString(), which is not read here.
    return undefined;
  }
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
      // A field of a class type holds the object made with `new` as it is.
      return value.kind === 'object' && /^[A-Z]/.test(simple) ? value : undefined;
  }
}

function inRange(value: Value, bits: number): Value | undefined {
  return value.kind === 'integer' && BigInt.asIntN(bits, value.value) === value.value ? value : undefined;
}

/** What MyBatis writes for `${...}`: String.valueOf(value). An object's toString() is not read. */
function written(value: Value): string {
  if (value.kind === 'object') {
    return '';
  }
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
