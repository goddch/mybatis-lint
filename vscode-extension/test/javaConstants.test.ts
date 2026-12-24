import assert from 'node:assert/strict';
import { test } from 'node:test';

import { JavaConstants, parseConstantReference } from '../src/javaConstants';
import type { ConstantValue, JavaSourceLookup } from '../src/javaConstants';

const FILES: Record<string, string[]> = {
  Const: [`package jp.example;

import jp.example.other.Shared;
import static jp.example.other.Shared.SUFFIX;

/** public static final String TEISU = "in a comment"; */
@SuppressWarnings({"unused", "static final String TEISU = 1;"})
public final class Const extends Base implements Marker<String, Integer> {
    public static final String TEISU = "1"; // "2"
    @Deprecated(since = "1") static final public String ANNOTATED = "a;b{c}";
    public static final String FIRST = "x", SECOND = "y" + FIRST;
    public static final String ESCAPED = "it\\'s \\u3042\\t";
    public static final String TEXT = """
        static final String FAKE = "no";
        """;
    public static final int NUMBER = 1_000;
    public static final long BIG = 5L;
    public static final int HEX = 0x1F;
    public static final int NEGATIVE = -1;
    public static final int SUM = NUMBER + 5;
    public static final int OVERFLOW = 2147483647 + 1;
    public static final double RATE = 1.50;
    public static final double WHOLE = 1;
    public static final char FLAG = 'Y';
    public static final boolean ON = true;
    public static final String JOINED = "n" + NUMBER + 1 + (2 + 3) + FLAG;
    public static final String LEFT = 1 + 2 + "a";
    public static final String IMPORTED = Shared.PREFIX + SUFFIX;
    public static final String FULL = jp.example.other.Shared.PREFIX;
    public static final String NESTED = Inner.CODE;
    public static final String CALL = String.valueOf(1);
    public static final String CAST = (String) "a";
    public static final String[] ARRAY = {"a", "b"};
    public static final Object ANONYMOUS = new Object() { static final String HIDDEN = "h"; };
    public static final String LOOP = LOOP2;
    public static final String LOOP2 = LOOP;
    public static final java.math.BigDecimal DECIMAL = new java.math.BigDecimal("1");
    public static String changeable = "c";
    public final String notStatic = "n";
    void method(@A(value = "x") String a) { final String LOCAL = "l"; }
    public static final String AFTER = "after";

    public static class Inner {
        public static final String CODE = "inner";
        public static final String OUTER = TEISU;
    }
}
`],
  Base: ['package jp.example;\nclass Base { public static final String INHERITED = "base"; }'],
  Marker: ['package jp.example;\npublic interface Marker<A, B> { String IMPLICIT = "marker"; }'],
  Shared: ['package jp.example.other;\npublic interface Shared { String PREFIX = "p"; String SUFFIX = "s"; }'],
  Same: ['package a;\nclass Same { static final int V = 1; }', 'package a;\nclass Same { static final int V = 1; }',
    'package b;\nclass Same { static final int V = 2; }'],
  Differs: ['package a;\nclass Differs { static final int V = 1; }', 'package a;\nclass Differs { static final int V = 2; }'],
};

const textOf = (value: ConstantValue) => ('text' in value ? value.text : undefined);
const constants = new JavaConstants((simpleName) => Promise.resolve(FILES[simpleName] ?? []));
const read = async (name: string, className = 'jp.example.Const') => textOf(await constants.read(`@${className}@${name}`));

async function check(expected: Record<string, string | undefined>): Promise<void> {
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(await read(name), value, name);
  }
}

test('reads literals as MyBatis writes them', async () => {
  await check({
    TEISU: '1', ANNOTATED: 'a;b{c}', ESCAPED: "it's \u3042\t", NUMBER: '1000', BIG: '5', HEX: '31', NEGATIVE: '-1',
    RATE: '1.5', FLAG: 'Y', ON: 'true', FIRST: 'x', AFTER: 'after',
  });
});

test('follows + and other constants', async () => {
  await check({
    SECOND: 'yx', SUM: '1005', JOINED: 'n100015Y', LEFT: '3a', IMPORTED: 'ps', FULL: 'p', NESTED: 'inner',
    INHERITED: 'base', IMPLICIT: 'marker', CALL: '1', CAST: 'a',
  });
});

test('finds constants of nested classes and interfaces', async () => {
  assert.equal(await read('CODE', 'jp.example.Const$Inner'), 'inner');
  assert.equal(await read('OUTER', 'jp.example.Const$Inner'), '1');
  assert.equal(await read('PREFIX', 'jp.example.other.Shared'), 'p');
});

test('gives nothing when the value is not certain', async () => {
  await check(Object.fromEntries(
    ['ARRAY', 'ANONYMOUS', 'HIDDEN', 'LOOP', 'DECIMAL', 'OVERFLOW', 'WHOLE', 'TEXT', 'FAKE', 'changeable', 'notStatic',
      'LOCAL', 'CODE', 'MISSING'].map((name) => [name, undefined]),
  ));
  assert.equal(await read('TEISU', 'jp.other.Const'), undefined);
  assert.equal(await read('TEISU', 'jp.example.Missing'), undefined);
});

test('accepts the same class in several modules only when they agree', async () => {
  assert.equal(await read('V', 'a.Same'), '1');
  assert.equal(await read('V', 'b.Same'), '2');
  assert.deepEqual(await constants.read('@a.Differs@V'), { problem: { kind: 'differs', name: 'Differs' } });
});

test('only takes a constant reference that is the whole expression', () => {
  assert.deepEqual(parseConstantReference(' @a.b.Const$Inner@NAME '), { className: 'a.b.Const$Inner', name: 'NAME', path: [] });
  assert.deepEqual(parseConstantReference('@a.B@NAME.code.value'), { className: 'a.B', name: 'NAME', path: ['code', 'value'] });
  assert.deepEqual(parseConstantReference('@a.B@NAME.getCode().value'), { className: 'a.B', name: 'NAME', path: ['getCode()', 'value'] });
  for (const expression of ['name', '@a.B@call()', '@a.B@X + 1', '@@abs', '@a.B@NAME.of(1)', '@a.B@NAME.']) {
    assert.equal(parseConstantReference(expression), undefined, expression);
  }
});

// Constants that hold an object made with `new`, used as `${@jp.example.Codes@ACTIVE.code}`.
const OBJECTS: Record<string, string[]> = {
  Codes: [`package jp.example;

import jp.example.status.Status;

public class Codes {
    // Only the objects are public; the codes themselves are private.
    private static final String ACTIVE_CODE = "1";
    private static final String PREFIX = "S";
    public static final Status ACTIVE = new Status(ACTIVE_CODE, "有効");
    public static final Status JOINED = new Status(PREFIX + ACTIVE_CODE, "x");
    public static final Status COMPUTED = new Status(String.valueOf(2), "計算");
    public static final Wrapper WRAPPED = new Wrapper(ACTIVE);
    public static final LombokStatus LOMBOK = new LombokStatus("3", "l");
    public static final Required REQUIRED = new Required("4");
    public static final Defaults DEFAULTS = new Defaults();
    public static final Tricky TRICKY = new Tricky("5");
    public static final Odd ODD = new Odd("6");
    public static final Overloaded OVERLOADED = new Overloaded("7");
    public static final Status ANONYMOUS = new Status("8", "a") { };
    public static final Missing MISSING = new Missing("9");
    public static final SelfAssign SELF = new SelfAssign("10");

    static class Wrapper {
        private final Status status;
        Wrapper(Status status) { this.status = status; }
    }
}
`],
  Status: [`package jp.example.status;

public class Status {
    private final String code;
    private final String label;

    public Status(String code, String label) {
        super();
        this.code = code;
        this.label = label;
    }

    public String getCode() { return code; }
    public String getLabel() { return this.label; }
}
`],
  LombokStatus: ['package jp.example;\n@lombok.Value\npublic class LombokStatus { String code; String label; }'],
  Required: ['package jp.example;\n@Data\npublic class Required { private final String code; private String note; }'],
  Defaults: ['package jp.example;\npublic class Defaults { private final String code = "d"; private int count; }'],
  Tricky: [`package jp.example;
public class Tricky {
    private final String code;
    public Tricky(String code) { if (code == null) { code = "x"; } this.code = code; }
}`],
  Odd: [`package jp.example;
public class Odd {
    private final String code;
    public Odd(String code) { this.code = code; }
    public String getCode() { return code + "!"; }
}`],
  SelfAssign: [`package jp.example;
public class SelfAssign {
    private String code;
    public SelfAssign(String code) { code = code; }
}`],
  Overloaded: [`package jp.example;
public class Overloaded {
    private final String code;
    public Overloaded(String code) { this.code = code; }
    public Overloaded(Integer code) { this.code = String.valueOf(code); }
}`],
};

const objects = new JavaConstants((simpleName) => Promise.resolve(OBJECTS[simpleName] ?? []));
const readObject = async (expression: string) => textOf(await objects.read(`@jp.example.Codes@${expression}`));

test('reads properties of constants made with new, through private constants', async () => {
  assert.equal(await readObject('ACTIVE.code'), '1');
  assert.equal(await readObject('ACTIVE.label'), '有効');
  assert.equal(await readObject('ACTIVE.getCode()'), '1');
  assert.equal(await readObject('JOINED.code'), 'S1');
  assert.equal(await readObject('COMPUTED.code'), '2');
  assert.equal(await readObject('TRICKY.code'), '5');
  assert.equal(await readObject('ODD.code'), '6!');
  assert.equal(await readObject('OVERLOADED.code'), '7');
  assert.equal(await readObject('WRAPPED.status.code'), '1');
});

test('reads Lombok constructors and field initializers', async () => {
  assert.equal(await readObject('LOMBOK.code'), '3');
  assert.equal(await readObject('LOMBOK.label'), 'l');
  assert.equal(await readObject('REQUIRED.code'), '4');
  assert.equal(await readObject('DEFAULTS.code'), 'd');
});

test('gives nothing for objects whose properties are not certain', async () => {
  for (const expression of [
    'ACTIVE', // the object itself, without a toString()
    'ACTIVE.missing',
    'ANONYMOUS.code',
    'MISSING.code',
    'REQUIRED.note',
    'DEFAULTS.count',
    'ACTIVE_CODE.code',
    'SELF.code', // `code = code;` assigns the parameter, not the field
  ]) {
    assert.equal(await readObject(expression), undefined, expression);
  }
});

/** A lookup that remembers what it was asked for. */
function recording(files: Record<string, string[]>): { lookup: JavaSourceLookup; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    lookup: (simpleName, packageName) => {
      asked.push(`${packageName}/${simpleName}`);
      return Promise.resolve(files[simpleName] ?? []);
    },
  };
}

test('looks for each class once, with its package', async () => {
  const { lookup, asked } = recording(OBJECTS);
  const reader = new JavaConstants(lookup);
  assert.equal(textOf(await reader.read('@jp.example.Codes@ACTIVE.code')), '1');
  assert.deepEqual(asked, ['jp.example/Codes', 'jp.example.status/Status']);
  await Promise.all(['ACTIVE.label', 'JOINED.code'].map((name) => reader.read(`@jp.example.Codes@${name}`)));
  assert.equal(asked.length, 2);
});

test('does not look for classes that come with Java', async () => {
  const { lookup, asked } = recording({
    Const: ['package a;\nimport java.util.Objects;\nclass Const { static final String V = Objects.requireNonNull("1"); }'],
  });
  assert.equal(textOf(await new JavaConstants(lookup).read('@a.Const@V')), '1');
  assert.deepEqual(asked, ['a/Const']);
});

test('ignores files of another package or without the class', async () => {
  const reader = new JavaConstants(() => Promise.resolve([
    'package b;\nclass Const { static final int V = 1; }', 'package a;\nclass Other { static final int V = 2; }',
    'package a;\nclass Const { static final int V = 3; }',
  ]));
  assert.equal(textOf(await reader.read('@a.Const@V')), '3');
});

test('tells which class has no source', async () => {
  const reader = new JavaConstants((simpleName) => Promise.resolve(simpleName !== 'Const' ? []
    : ['package a;\nclass Const { static final Status ACTIVE = new Status("1"); }']));
  assert.deepEqual(await reader.read('@a.Const@ACTIVE.code'), { problem: { kind: 'noSource', name: 'Status' } });
  assert.deepEqual(await reader.read('@a.Other@V'), { problem: { kind: 'noSource', name: 'Other' } });
});

test('needs every copy of a class that the value depends on to agree', async () => {
  const status = (value: string) => `package a;\nclass Status {
    private final String code; private final String kind = "k";
    Status(String code) { this.code = ${value}; }
  }`;
  const files: Record<string, string[]> = {
    Const: ['package a;\nclass Const { static final Status ACTIVE = new Status("1"); }'],
    Status: [status('code'), status('code + "x"')],
  };
  const reader = new JavaConstants((simpleName) => Promise.resolve(files[simpleName] ?? []));
  assert.deepEqual(await reader.read('@a.Const@ACTIVE.code'), { problem: { kind: 'differs', name: 'Status' } });
  assert.equal(textOf(await reader.read('@a.Const@ACTIVE.kind')), 'k');
});

test('passes on that a file could not be read', async () => {
  const reader = new JavaConstants(() => Promise.reject(new Error('EACCES')));
  await assert.rejects(reader.read('@a.Const@V'), /EACCES/);
});
