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
  assert.deepEqual(parseConstantReference(' @a.b.Const$Inner@NAME '), { className: 'a.b.Const$Inner', name: 'NAME' });
  for (const expression of ['name', '@a.B@NAME.code', '@a.B@call()', '@a.B@X + 1', '@@abs']) {
    assert.equal(parseConstantReference(expression), undefined, expression);
  }
});
