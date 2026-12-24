import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JavaClasses } from '../src/javaClasses';
import { membersOf, readJavaFile } from '../src/javaSyntax';
import type { JavaClass } from '../src/javaSyntax';

/** Files by the full names of their classes. */
function classesOf(sources: Record<string, string>): JavaClasses {
  const files = new Map(Object.entries(sources).map(([fullName, text]) => {
    const [, packageName, name] = /^(?:(.+)\.)?(.+)$/.exec(fullName)!;
    return [fullName, readJavaFile(`${packageName ? `package ${packageName};` : ''} ${text}`, `${name}.java`)];
  }));
  return new JavaClasses((fullName) => files.get(fullName));
}

const labelOf = (type?: JavaClass): string | undefined => type && [type.outer && labelOf(type.outer), type.name].filter(Boolean).join('.');

test('finds a class by its full name', () => {
  const classes = classesOf({
    'a.b.Status': 'class Status { static class Kind { enum Deep { } } } class Other { }', 'Plain': 'class Plain { }', 'a.lower': 'class lower { }',
  });
  for (const [name, expected] of [
    ['a.b.Status', 'Status'], ['a.b.Status$Kind', 'Status.Kind'], ['a.b.Status.Kind$Deep', 'Status.Kind.Deep'], ['Plain', 'Plain'],
    ['a.lower', 'lower'], ['a.b.Missing', undefined], ['a.b.Status$Missing', undefined], ['b.Status', undefined], ['java.lang.String', undefined],
  ] as const) {
    assert.equal(labelOf(classes.named(name)), expected, name);
  }
});

test('finds what a simple name means in a class', () => {
  const classes = classesOf({
    'a.Status': `import b.Imported; import c.*; import static d.Static.Hidden;
      class Status extends Base { class Nested { class Deep { } } class Near { } }
      class Near { } class InFile { }`,
    'a.Base': 'class Base { class Inherited { } }', 'a.Neighbour': 'class Neighbour { }', 'a.String': 'class String { }',
    'b.Imported': 'class Imported { class Part { } }', 'a.Imported': 'class Imported { }', 'c.OnDemand': 'class OnDemand { }',
    'a.Both': 'class Both { }', 'c.Both': 'class Both { }', 'd.Static': 'class Static { static class Hidden { } }',
  });
  const status = classes.named('a.Status')!;
  const deep = classes.named('a.Status$Nested$Deep')!;
  const find = (name: string, from = status) => classes.find(name, from);
  assert.equal(labelOf(find('Near')), 'Status.Near');
  assert.equal(labelOf(find('Near', deep)), 'Status.Near');
  assert.equal(labelOf(find('Inherited', deep)), 'Base.Inherited');
  assert.equal(labelOf(find('InFile')), 'InFile');
  assert.equal(find('Imported')?.file.packageName, 'b');
  assert.equal(labelOf(find('Imported.Part')), 'Imported.Part');
  assert.equal(find('Neighbour')?.file.packageName, 'a');
  assert.equal(find('OnDemand')?.file.packageName, 'c');
  assert.equal(find('Both')?.file.packageName, 'a');
  assert.equal(find('c.Both')?.file.packageName, 'c');
  assert.equal(find('String'), undefined);
  assert.equal(find('Missing'), undefined);
});

test('knows the classes that come with Java', () => {
  const classes = classesOf({ 'a.Status': 'import java.util.List; import java.math.*; import b.Date; class Status { }', 'a.Plain': 'class Plain { }' });
  const [status, plain] = [classes.named('a.Status')!, classes.named('a.Plain')!];
  assert.deepEqual(['String', 'List', 'BigDecimal', 'java.util.Date'].map((name) => classes.isJdk(name, status)), [true, true, true, true]);
  assert.deepEqual(['String', 'List', 'Date'].map((name) => classes.isJdk(name, plain)), [true, false, false]);
});

test('goes through superclasses, up to the first one without source', () => {
  const classes = classesOf({
    'a.Status': 'class Status extends Middle { }', 'a.Middle': 'class Middle extends b.Base<String> { }', 'b.Base': 'class Base { }',
    'a.Lost': 'class Lost extends Half { }', 'a.Half': 'class Half extends lib.Missing { }',
    'a.Plain': 'class Plain extends Object { }',
    'a.One': 'class One extends Two { }', 'a.Two': 'class Two extends One { }', 'a.Self': 'class Self extends Self { }',
  });
  const lineage = (name: string) => {
    const { classes: found, missing } = classes.lineage(classes.named(name)!);
    return [...found.map((type) => type.name), ...(missing ? [`(${missing})`] : [])].join(' < ');
  };
  assert.equal(lineage('a.Status'), 'Status < Middle < Base');
  assert.equal(lineage('a.Lost'), 'Lost < Half < (lib.Missing)');
  assert.equal(lineage('a.Plain'), 'Plain');
  // This does not compile, but it must not run for ever.
  assert.match(lineage('a.One'), /^One < Two/);
  assert.match(lineage('a.Self'), /^Self/);
});

test('finds interfaces, also those of superclasses and of other interfaces', () => {
  const classes = classesOf({
    'a.Status': 'class Status extends Base implements Code, Missing { }', 'a.Base': 'class Base implements Named { }',
    'a.Code': 'interface Code extends Named, Deep { }', 'a.Named': 'interface Named { }', 'a.Deep': 'interface Deep extends Code { }',
  });
  assert.deepEqual(classes.interfacesOf(classes.named('a.Status')!).map(({ name }) => name).sort(), ['Code', 'Deep', 'Named']);
});

test('does not confuse a nested class with the superclass of the same name', () => {
  const classes = classesOf({ 'a.Status': 'class Status extends Base { class Base { } }', 'a.Base': 'class Base { int x; }' });
  const status = classes.named('a.Status')!;
  assert.equal(membersOf(classes.superclassOf(status)!).fields.length, 1);
  assert.equal(labelOf(classes.find('Base', status)), 'Status.Base');
});
