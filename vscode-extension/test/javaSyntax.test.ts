import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  effectsOf, mayChangeArguments, mayChangeReceiver, membersOf, readExpression, readJavaFile, readStatements,
} from '../src/javaSyntax';
import type { CallableDeclaration, Expression, FieldDeclaration, JavaClass, Statement } from '../src/javaSyntax';

const typeOf = (text: string): JavaClass => readJavaFile(text, 'A.java').types[0];

/** Shows how an expression was read, with parentheses around everything that has parts. */
function show(expression: Expression): string {
  const list = (expressions: Expression[]) => `(${expressions.map(show).join(', ')})`;
  switch (expression.kind) {
    case 'literal': return expression.text;
    case 'name': return expression.name;
    case 'member': return `${show(expression.target)}.${expression.name}`;
    case 'call': return `${expression.target ? `${show(expression.target)}.` : ''}${expression.name}${list(expression.args)}`;
    case 'new': return `new ${expression.type}${list(expression.args)}${expression.anonymous ? '{}' : ''}`;
    case 'cast': return `((${expression.type}) ${show(expression.operand)})`;
    case 'unary': return `(${expression.operator}${show(expression.operand)})`;
    case 'binary': return `(${show(expression.left)} ${expression.operator} ${show(expression.right)})`;
    case 'conditional': return `(${show(expression.test)} ? ${show(expression.then)} : ${show(expression.otherwise)})`;
    case 'assign': return `(${show(expression.target)} ${expression.operator}${expression.value ? ` ${show(expression.value)}` : ''})`;
    case 'unreadable': return '???';
    default: return expression.kind;
  }
}

function showStatement(statement: Statement): string {
  switch (statement.kind) {
    case 'expression': return show(statement.expression);
    case 'local': return `${statement.type} ${statement.name}${statement.value ? ` = ${show(statement.value)}` : ''}`;
    case 'return': return `return${statement.value ? ` ${show(statement.value)}` : ''}`;
    case 'if': return `if ${show(statement.test)} ${showStatement(statement.then)}${
      statement.otherwise ? ` else ${showStatement(statement.otherwise)}` : ''}`;
    case 'block': return `{ ${statement.statements.map(showStatement).join('; ')} }`;
    case 'construct': return `${statement.target}(${statement.args.map(show).join(', ')})`;
    default: return statement.kind;
  }
}

/** Reads `text` as the value of a field. */
function expression(text: string): string {
  const type = typeOf(`class A { Object x = ${text}; }`);
  return show(readExpression(type.file, membersOf(type).fields[0].value!));
}

/** Reads `text` as the body of a method. */
function statements(text: string): Statement[] {
  const type = typeOf(`class A { void m() { ${text} } }`);
  return readStatements(type.file, membersOf(type).methods[0].body!);
}

const showField = ({ name, type, isStatic, isFinal, isPrivate, annotations }: FieldDeclaration) => [
  ...annotations.map((annotation) => `@${annotation}`), isPrivate && 'private', isStatic && 'static', isFinal && 'final', type, name,
].filter(Boolean).join(' ');

const showCallable = ({ name, type, parameters, isStatic, isPrivate, isPublic, body }: CallableDeclaration) => [
  isPrivate && 'private', isPublic && 'public', isStatic && 'static', type,
  `${name}(${parameters?.map((each) => `${each.type}${each.varargs ? '...' : ''} ${each.name}`).join(', ')})`, body ? '{}' : ';',
].filter(Boolean).join(' ');

test('reads the package, the imports and the types of a file', () => {
  const { name, packageName, imports, types } = readJavaFile(`
    /* class Wrong { } */
    package a.b; // class Wrong { }
    import c.D;
    import c.e.*;
    import static c.F.NAME;
    import static c.G.*;
    @Data(of = {"x", "}"}) @lombok.Generated
    public final class Status<T extends Comparable<T>, U> extends c.Base<T, List<U>> implements Code<T>, a.b.Named {
      enum Kind { A }
      private static class Inner { interface Deep { } }
    }
    interface Code<T> extends Named, Other<T> { }
    record Point(int x, int y) { }`, 'Status.java');
  assert.equal(name, 'Status.java');
  assert.equal(packageName, 'a.b');
  assert.deepEqual(imports, [
    { name: 'c.D', isStatic: false, onDemand: false }, { name: 'c.e', isStatic: false, onDemand: true },
    { name: 'c.F.NAME', isStatic: true, onDemand: false }, { name: 'c.G', isStatic: true, onDemand: true },
  ]);
  const [status, code, point] = types;
  assert.equal(types.length, 3);
  assert.deepEqual([status.kind, status.name, status.isPublic, status.superclass], ['class', 'Status', true, 'c.Base']);
  assert.deepEqual([status.annotations, status.typeParameters, status.interfaces], [['Data', 'Generated'], ['T', 'U'], ['Code', 'a.b.Named']]);
  assert.deepEqual([code.kind, code.isPublic, code.superclass, code.interfaces], ['interface', false, undefined, ['Named', 'Other']]);
  assert.equal(point.kind, 'record');
  const [kind, inner] = membersOf(status).types;
  assert.deepEqual([kind.kind, kind.name, inner.name, inner.outer], ['enum', 'Kind', 'Inner', status]);
  assert.equal(membersOf(inner).types[0].name, 'Deep');
});

test('reads the members of a class', () => {
  const type = typeOf(`class Status<T> {
    private static final String A = "a;", B = f(1, 2);
    @Column(name = "x", value = {1, 2}) protected final Map<String, List<T>> map = new HashMap<>();
    T value; int[] codes = { 1, 2 }; String names[];
    { value = null; }
    static { init(); }
    @SuppressWarnings({"a", "b"}) Status(final @NonNull String code, int... rest) throws IOException { }
    private Status() { this("1"); }
    public static <E extends Status<E>> E of(Class<E> type) { return null; }
    abstract String getCode();
    ;
  }`);
  const { fields, constructors, methods, initializers, staticBlocks } = membersOf(type);
  assert.deepEqual(fields.map(showField), [
    'private static final String A', 'private static final String B', '@Column final Map map', 'T value', 'int[] codes', 'String[] names',
  ]);
  assert.deepEqual(constructors.map(showCallable), ['Status(String code, int... rest) {}', 'private Status() {}']);
  assert.deepEqual(methods.map(showCallable), ['public static E of(Class type) {}', 'String getCode() ;']);
  assert.deepEqual(methods.map(({ typeParameters }) => typeParameters), [['E'], []]);
  // In the order of the source, as they run.
  assert.deepEqual(initializers.map((each) => (Array.isArray(each) ? 'block' : each.name)), ['map', 'codes', 'block']);
  assert.equal(staticBlocks.length, 1);
  assert.equal(membersOf(type), membersOf(type));
});

test('reads members of interfaces as public constants and methods', () => {
  const { fields, methods } = membersOf(typeOf('interface A { String X = "x"; String getCode(); default String name() { return X; } }'));
  assert.deepEqual(fields.map(showField), ['static final String X']);
  assert.deepEqual(methods.map(showCallable), ['public String getCode() ;', 'public String name() {}']);
});

test('reads constants of an enum', () => {
  const { fields, methods } = membersOf(typeOf(`enum A {
    ACTIVE("1", 2), @Deprecated CLOSED { String x() { return "x"; } }, OTHER;
    private final String code = "c";
    String x() { return ""; }
  }`));
  assert.deepEqual(fields.map(({ name, enumConstant }) => [name, enumConstant && show(enumConstant)]), [
    ['ACTIVE', 'new A("1", 2)'], ['CLOSED', 'new A(){}'], ['OTHER', 'new A()'], ['code', undefined],
  ]);
  assert.deepEqual(fields.map(showField).slice(0, 1), ['static final A ACTIVE']);
  assert.equal(methods.length, 1);
  assert.deepEqual(membersOf(typeOf('enum A { X, Y, }')).fields.map(({ name }) => name), ['X', 'Y']);
});

test('goes on after a member that it cannot read', () => {
  const { fields, methods } = membersOf(typeOf(`class A {
    String first = "1";
    ? broken(1, 2) = { 3 };
    String second = "2";
    ? broken() { return 1; }
    String third() { return "3"; }
  }`));
  assert.deepEqual(fields.map(({ name }) => name), ['first', 'second']);
  assert.deepEqual(methods.map(({ name }) => name), ['third']);
  // Text that is still being written does no harm.
  for (const text of ['', 'class', 'class A', 'class A {', 'class A { String x = ', 'package', '"', '/*', 'class A { void m( }', '}}}', '\\u0041']) {
    readJavaFile(text, 'A.java').types.forEach(membersOf);
  }
});

test('reads expressions with the precedence of Java', () => {
  for (const [text, expected] of [
    ['a + b * c - d', '((a + (b * c)) - d)'],
    ['a || b && c == d + 1', '(a || (b && (c == (d + 1))))'],
    ['!a.b && -1 < +x', '((!a.b) && ((-1) < (+x)))'],
    ['a ? b : c ? d : e', '(a ? b : (c ? d : e))'],
    ['(a + b) * c', '((a + b) * c)'],
    ['a.b().c(1, "x").d', 'a.b().c(1, "x").d'],
    ['this.a + super.b()', '(this.a + super.b())'],
    ['new a.B<String>(c, new D())', 'new a.B(c, new D())'],
    ['new A() { int x; }', 'new A(){}'],
    ['new A("1").code', 'new A("1").code'],
    ['(String) a + b', '(((String) a) + b)'],
    ['(int) -a', '((int) (-a))'],
    ['(a) - b', '(a - b)'],
    ['(List<String>) a.b', '((List) a.b)'],
    ['Collections.<String>emptyList()', 'Collections.emptyList()'],
    ['a = b += 1', '(a = (b += 1))'],
    ['a++ + ++b', '((a ++) + (b ++))'],
    ['"a" + \'b\' + 1_000L + 0x1F + 1.5 + true + null', '(((((("a" + \'b\') + 1_000L) + 0x1F) + 1.5) + true) + null)'],
    ['a < b', '(a < b)'],
  ]) {
    assert.equal(expression(text), expected, text);
  }
});

test('does not guess at expressions that it does not support', () => {
  for (const text of [
    'a -> b', '(a, b) -> { return a; }', 'A::b', 'new int[] { 1 }', 'new int[2]', '{ 1, 2 }', 'a[0]', 'a instanceof B', 'A.class', 'a & b',
    'a << 2', '~a', 'a.new B()', 'switch (a) { default -> 1; }',
  ]) {
    assert.match(expression(text), /\?\?\?/, text);
  }
  // Only the argument is unreadable then, not the call.
  assert.equal(expression('a.b(1, x -> y, c[0], 2)'), 'a.b(1, ???, ???, 2)');
});

test('reads statements', () => {
  const read = (text: string) => statements(text).map(showStatement);
  assert.deepEqual(read('super(a, 1); this.b = a; int c = 1, d; final List<String> e = f(); g(); return b;'), [
    'super(a, 1)', '(this.b = a)', 'int c = 1', 'int d', 'List e = f()', 'g()', 'return b',
  ]);
  assert.deepEqual(read('this(1); return;'), ['this(1)', 'return']);
  assert.deepEqual(read('if (a) b(); else if (c) { d(); e(); } else throw new X();'), ['if a b() else if c { d(); e() } else throw']);
  assert.deepEqual(read('{ a(); } ; b();'), ['{ a() }', 'b()']);
  // The rest is one statement each, up to its end.
  assert.deepEqual(read(`for (;;) a(); for (A b : c) { } while (a) b(); do { a(); } while (b); try { } catch (A e) { } finally { }
    try (A a = b()) { } switch (a) { case 1: b(); } synchronized (a) { } class B { } x: for (;;) { } return a;`),
  [...Array.from({ length: 9 }, () => 'other'), 'other', 'return a']);
});

test('knows the line of everything', () => {
  const { file } = typeOf('class A {\n  String x = f(1,\n    2);\r\n\r\n  void m() {\n    a();\n\n    b();\n  }\n}');
  const { fields, methods } = membersOf(file.types[0]);
  const lineOf = ([from]: [number, number]) => file.tokens[from].line;
  assert.equal(lineOf(fields[0].span), 2);
  const call = readExpression(file, fields[0].value!);
  assert.equal(call.kind === 'call' && lineOf(call.args[1].span), 3);
  assert.deepEqual(readStatements(file, methods[0].body!).map(({ span }) => lineOf(span)), [6, 8]);
});

/** What the body of a method may do: names it assigns, names whose objects it may change, own methods it calls. */
function effects(text: string): Record<string, string[] | boolean> {
  const type = typeOf(`class A { void m() { ${text} } }`);
  const { assigned, changed, ownCalls, returns } = effectsOf(type.file, membersOf(type).methods[0].body!);
  return {
    ...(assigned.size ? { assigned: [...assigned].sort() } : {}),
    ...(changed.size ? { changed: [...changed].sort() } : {}),
    ...(ownCalls.size ? { ownCalls: [...ownCalls].sort() } : {}), ...(returns ? { returns } : {}),
  };
}

test('finds what code may change without following it', () => {
  assert.deepEqual(effects('a = 1; this.b += 2; --c; if (d == e) { }'), { assigned: ['a', 'b', 'c'] });
  assert.deepEqual(effects('if (a.isActive()) { return; } check(b); this.toString();'), { ownCalls: ['check', 'toString'], returns: true });
  assert.deepEqual(effects('LIST.add(a); MAP.put(a.getCode(), b);'), { changed: ['LIST', 'MAP'] });
  // It could be any object that the code uses.
  assert.deepEqual(effects('A x = a; x.b = 3;'), { assigned: ['x'], changed: ['A', 'a', 'b', 'x'] });
  assert.deepEqual(effects('a.setCode(b);'), { changed: ['a', 'b'] });
  assert.deepEqual(effects('Settings.fill(a, this);'), { changed: ['Settings', 'a', 'this'] });
  assert.deepEqual(effects('for (A each : LIST) { each.init(); }'), { changed: ['A', 'LIST', 'each'] });
});

test('takes a method for harmless only by names that promise it', () => {
  for (const name of ['getCode', 'isActive', 'add', 'put', 'putIfAbsent', 'register', 'requireNonNull', 'validateCode', 'debug', 'forEach']) {
    assert.equal(mayChangeArguments(name), false, name);
  }
  for (const name of ['setCode', 'init', 'fill', 'getter', 'issue', 'copyright', 'apply', 'update']) {
    assert.equal(mayChangeArguments(name), true, name);
  }
  assert.equal(mayChangeReceiver('getCode'), false);
  for (const name of ['add', 'putAll', 'register', 'setCode']) {
    assert.equal(mayChangeReceiver(name), true, name);
  }
});
