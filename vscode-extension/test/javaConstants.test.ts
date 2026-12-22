import assert from 'node:assert/strict';
import { test } from 'node:test';

import { constantValue, parseConstantReference } from '../src/javaConstants';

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

const lookup = (simpleName: string) => Promise.resolve(FILES[simpleName] ?? []);
const read = (name: string, className = 'jp.example.Const') => constantValue(`@${className}@${name}`, lookup);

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
    INHERITED: 'base', IMPLICIT: 'marker',
  });
});

test('finds constants of nested classes and interfaces', async () => {
  assert.equal(await read('CODE', 'jp.example.Const$Inner'), 'inner');
  assert.equal(await read('OUTER', 'jp.example.Const$Inner'), '1');
  assert.equal(await read('PREFIX', 'jp.example.other.Shared'), 'p');
});

test('gives nothing when the value is not certain', async () => {
  await check(Object.fromEntries(
    ['CALL', 'CAST', 'ARRAY', 'ANONYMOUS', 'HIDDEN', 'LOOP', 'DECIMAL', 'OVERFLOW', 'WHOLE', 'TEXT', 'FAKE', 'changeable', 'notStatic',
      'LOCAL', 'CODE', 'MISSING'].map((name) => [name, undefined]),
  ));
  assert.equal(await read('TEISU', 'jp.other.Const'), undefined);
  assert.equal(await read('TEISU', 'jp.example.Missing'), undefined);
});

test('accepts the same class in several modules only when they agree', async () => {
  assert.equal(await read('V', 'a.Same'), '1');
  assert.equal(await read('V', 'b.Same'), '2');
  assert.equal(await read('V', 'a.Differs'), undefined);
});

test('only takes a constant reference that is the whole expression', () => {
  assert.deepEqual(parseConstantReference(' @a.b.Const$Inner@NAME '), { className: 'a.b.Const$Inner', name: 'NAME', path: [] });
  assert.deepEqual(parseConstantReference('@a.B@NAME.code.value'), { className: 'a.B', name: 'NAME', path: ['code', 'value'] });
  for (const expression of ['name', '@a.B@call()', '@a.B@X + 1', '@@abs', '@a.B@NAME.code()']) {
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

const objectLookup = (simpleName: string) => Promise.resolve(OBJECTS[simpleName] ?? []);
const readObject = (expression: string) => constantValue(`@jp.example.Codes@${expression}`, objectLookup);

test('reads properties of constants made with new, through private constants', async () => {
  assert.equal(await readObject('ACTIVE.code'), '1');
  assert.equal(await readObject('ACTIVE.label'), '有効');
  assert.equal(await readObject('JOINED.code'), 'S1');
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
    'ACTIVE', // the object itself: its toString() is not read
    'ACTIVE.missing',
    'COMPUTED.code', // a method call as the argument
    'TRICKY.code', // the constructor does more than assign
    'ODD.code', // the getter changes the value
    'OVERLOADED.code', // two constructors with one parameter
    'ANONYMOUS.code',
    'MISSING.code',
    'REQUIRED.note',
    'DEFAULTS.count',
    'ACTIVE_CODE.code',
    'SELF.code', // `code = code;` assigns the parameter, not the field
  ]) {
    assert.equal(await readObject(expression), undefined, expression);
  }
  // The rest of the object is still read when one argument is not certain.
  assert.equal(await readObject('COMPUTED.label'), '計算');
});
