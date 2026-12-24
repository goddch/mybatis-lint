import assert from 'node:assert/strict';
import { test } from 'node:test';
import { membersOf, readJavaFile } from '../src/javaSyntax';

/** The constructors and methods of a class, with the fields that the ones of Lombok use after `=>`. */
function callables(text: string): string[] {
  const { constructors, methods } = membersOf(readJavaFile(text, 'A.java').types[0]);
  return [...constructors, ...methods].map(({ type, name, parameters, lombok }) => `${type} ${name}(${
    parameters?.map((each) => `${each.type} ${each.name}`).join(', ') ?? '?'})${lombok ? ` => ${lombok.map((field) => field.name).join()}` : ''}`.trim());
}

const FIELDS = 'private static final String X = "x"; private final String code; private final int fixed = 1; @NonNull String name; boolean isActive;';

test('adds the getters and setters of @Data, and a constructor for the required fields', () => {
  assert.deepEqual(callables(`@Data class A { ${FIELDS} }`), [
    'A(String code, String name) => code,name',
    'String getCode() => code', 'int getFixed() => fixed',
    'String getName() => name', 'void setName(String name) => name',
    'boolean isActive() => isActive', 'void setActive(boolean isActive) => isActive',
    'String toString(?)', 'boolean equals(?)', 'int hashCode(?)',
  ]);
});

test('makes the fields of @Value final, and adds a constructor for all of them', () => {
  assert.deepEqual(callables('@Value class A { String code; int fixed = 1; @NonFinal int level; }'), [
    'A(String code, int level) => code,level', 'String getCode() => code', 'int getFixed() => fixed', 'int getLevel() => level',
    'String toString(?)', 'boolean equals(?)', 'int hashCode(?)',
  ]);
});

test('adds the constructors that are named, instead of the implied one', () => {
  assert.deepEqual(callables(`@NoArgsConstructor @AllArgsConstructor class A { ${FIELDS} }`), [
    'A(String code, String name, boolean isActive) => code,name,isActive', 'A() =>',
  ]);
  assert.deepEqual(callables(`@RequiredArgsConstructor class A { ${FIELDS} }`), ['A(String code, String name) => code,name']);
  assert.equal(callables(`@Data @NoArgsConstructor class A { ${FIELDS} }`).filter((each) => each.startsWith('A(')).join(), 'A() =>');
});

test('leaves out what the class has itself', () => {
  assert.deepEqual(callables('@Data class A { String code; A() { } String getCode() { return ""; } void setcode(String x) { } }'), [
    'A()', 'String getCode()', 'void setcode(String x)', 'String toString(?)', 'boolean equals(?)', 'int hashCode(?)',
  ]);
  assert.deepEqual(callables('@Data class A { public String toString() { return ""; } }').slice(1, 2), ['String toString()']);
  assert.deepEqual(callables('@Getter class A { boolean open; boolean isOpen() { return true; } }'), ['boolean isOpen()']);
});

test('reads annotations on a field', () => {
  assert.deepEqual(callables('class A { @Getter String code; @lombok.Setter String name; String other; }'), [
    'String getCode() => code', 'void setName(String name) => name',
  ]);
  assert.deepEqual(callables('@ToString class A { String code; }'), ['String toString(?)']);
  assert.deepEqual(callables('@Entity class A { String code; }'), []);
});
