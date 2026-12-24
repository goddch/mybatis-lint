import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JavaClasses } from '../src/javaClasses';
import { chooseCallable, overridingMethod } from '../src/javaOverloads';
import { membersOf, readJavaFile } from '../src/javaSyntax';
import type { CallableDeclaration, JavaClass } from '../src/javaSyntax';
import { NULL, literal } from '../src/javaValues';
import type { Value } from '../src/javaValues';

const FILE = readJavaFile(`package a;
  interface Named { }
  class Base<T> implements Named { String code() { return ""; } String of(T code) { return ""; } private String hidden() { return ""; } }
  class Status extends Base<String> { String code() { return ""; } String of(String code) { return ""; } private String hidden() { return ""; } }
  class Closed extends Status { }
  class Two extends Base<String> { String of(String code) { return ""; } String of(Integer code) { return ""; } }`, 'Status.java');
const CLASSES = new JavaClasses((name) => (name.startsWith('a.') ? FILE : undefined));
const classNamed = (name: string): JavaClass => FILE.types.find((type) => type.name === name)!;
const objectOf = (name: string): Value => ({ kind: 'object', type: classNamed(name), fields: new Map() });
const UNKNOWN: Value = { kind: 'unknown', problem: { kind: 'noSource', name: 'a.A' } };

const signature = ({ parameters }: CallableDeclaration) => parameters!.map(({ type, varargs }) => `${type}${varargs ? '...' : ''}`).join(', ');

/** The parameter types of the methods that a call may mean, out of `candidates`. */
function choose(candidates: string[], ...args: Array<string | Value>): string[] {
  const methods = candidates.map((parameters) => `void m(${parameters.split(', ').map((type, i) => (type ? `${type} p${i}` : '')).join(', ')}) { }`);
  // In the package of the classes above, so that it finds them.
  const type = readJavaFile(`package a; class A<E> { ${methods.join(' ')} }`, 'A.java').types[0];
  const values = args.map((arg) => (typeof arg === 'string' ? literal(arg)! : arg));
  return chooseCallable(membersOf(type).methods, values, CLASSES).map(signature);
}

test('goes by the number of arguments first', () => {
  assert.deepEqual(choose(['', 'String', 'String, int'], '"a"', '1'), ['String, int']);
  // The code compiles, so the types do not matter when there is no other one.
  assert.deepEqual(choose(['', 'Status'], '"a"'), ['Status']);
  assert.deepEqual(choose(['', 'String'], '"a"', '"b"'), []);
});

test('then by the values of the arguments', () => {
  assert.deepEqual(choose(['String', 'int'], '1'), ['int']);
  assert.deepEqual(choose(['String', 'Integer'], '"a"'), ['String']);
  assert.deepEqual(choose(['Object', 'String'], '"a"'), ['String']);
  assert.deepEqual(choose(['E', 'String'], '"a"'), ['String']);
  assert.deepEqual(choose(['String', 'boolean'], 'true'), ['boolean']);
  assert.deepEqual(choose(['int', 'String'], NULL), ['String']);
  assert.deepEqual(choose(['int', 'String'], '1L'), []);
});

test('names all that are possible when it is not certain', () => {
  assert.deepEqual(choose(['int', 'long'], '1'), ['int', 'long']);
  assert.deepEqual(choose(['String', 'Status'], NULL), ['String', 'Status']);
  assert.deepEqual(choose(['String', 'int'], UNKNOWN), ['String', 'int']);
});

test('looks at the class of an object', () => {
  const status = objectOf('Status');
  // A copy constructor beside the one for the code.
  assert.deepEqual(choose(['String', 'Status'], status), ['Status']);
  assert.deepEqual(choose(['Two', 'Base'], status), ['Base']);
  assert.deepEqual(choose(['Integer', 'Status'], objectOf('Closed')), ['Status']);
  assert.deepEqual(choose(['int', 'Object'], status), ['Object']);
  // A class without source could be an interface that it has.
  assert.deepEqual(choose(['Missing', 'Status'], status), ['Missing', 'Status']);
});

test('takes one with varargs only when no other fits', () => {
  assert.deepEqual(choose(['String', 'String...'], '"a"'), ['String']);
  assert.deepEqual(choose(['String', 'String...'], '"a"', '"b"'), ['String...']);
  assert.deepEqual(choose(['String', 'int, String...'], '1', '"b"', '"c"'), ['int, String...']);
  assert.deepEqual(choose(['String, String, String', 'int, String, String, String...'], '1'), []);
});

test('finds the method that runs for the class of the object', () => {
  const method = (owner: string, name: string) => membersOf(classNamed(owner)).methods.find((each) => each.name === name)!;
  const ownerOf = (type: string, name: string, ...args: Value[]) =>
    overridingMethod(method('Base', name), classNamed(type), args, CLASSES)?.owner.name;
  assert.equal(ownerOf('Base', 'code'), 'Base');
  assert.equal(ownerOf('Status', 'code'), 'Status');
  assert.equal(ownerOf('Closed', 'code'), 'Status');
  assert.equal(ownerOf('Two', 'code'), 'Base');
  // A private method is not overridden, and `T` can stand for the type of the overriding one.
  assert.equal(ownerOf('Status', 'hidden'), 'Base');
  assert.equal(ownerOf('Status', 'of', literal('"a"')!), 'Status');
  assert.equal(ownerOf('Two', 'of', literal('"a"')!), 'Two');
  assert.equal(ownerOf('Two', 'of', NULL), undefined);
});
