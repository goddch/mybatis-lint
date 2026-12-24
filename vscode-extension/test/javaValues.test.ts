import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NULL, binary, callOnLibrary, callOnValue, convert, flag, join, literal, text, unary, written } from '../src/javaValues';
import type { SimpleValue, Value } from '../src/javaValues';

const UNKNOWN: Value = { kind: 'unknown', problem: { kind: 'noSource', name: 'a.A' } };

/** Shows a value as it is written, with an `L` for a long and quotes for texts. */
function show(value: Value | undefined): string {
  if (!value) {
    return '-';
  }
  if (value.kind === 'object' || value.kind === 'unknown') {
    return value.kind;
  }
  const quote = { string: '"', char: "'" }[value.kind as string] ?? '';
  return `${quote}${written(value)}${quote}${value.kind === 'integer' && value.isLong ? 'L' : ''}`;
}

/** The value of a literal that has one. */
function of(source: string): SimpleValue {
  const value = literal(source);
  assert.ok(value, source);
  return value;
}

test('reads literals as Java does', () => {
  for (const [source, expected] of [
    ['"a"', '"a"'], ['""', '""'], ["'a'", "'a'"], ['null', 'null'], ['true', 'true'], ['10', '10'], ['1_000L', '1000L'],
    ['0x1F', '31'], ['0b101', '5'], ['017', '15'], ['0', '0'], ['00', '0'], ['1.50', '1.5'], ['12.0d', '12.0'], ['0.05', '0.05'],
    [String.raw`"\"\\\t\101A\s"`, '""\\\tAA "'], [String.raw`'\''`, "'''"], [String.raw`"\uuu0041"`, '"A"'],
  ]) {
    assert.equal(show(literal(source)), expected, source);
  }
});

test('leaves out literals that Java would write in another way, or that are not certain', () => {
  for (const source of ['0.0', '0.001', '1f', '1.5f', '1e3', '1.', '.5', '12345678.5', '0xFFFFFFFF', '09', '"""\n  a"""', '"\\q"', '"\ufffd"', "''"]) {
    assert.equal(show(literal(source)), '-', source);
  }
});

test('calculates with whole numbers, and gives up on an overflow', () => {
  const calculate = (left: string, operator: string, right: string) => show(binary(operator, of(left), of(right)));
  for (const [left, operator, right, expected] of [
    ['7', '/', '2', '3'], ['7', '%', '4', '3'], ['7', '*', '2L', '14L'], ['7', '-', '9', '-2'], ["'a'", '+', '1', '98'],
    ['2147483647', '+', '1', '-'], ['2147483647', '+', '1L', '2147483648L'], ['9223372036854775807L', '+', '1', '-'],
    ['1', '/', '0', '-'], ['1', '%', '0', '-'], ['1.5', '+', '1', '-'], ['"a"', '-', '1', '-'],
    ['1', '<', '2', 'true'], ['1', '>=', '2', 'false'], ["'a'", '<=', "'a'", 'true'], ['"a"', '<', '"b"', '-'],
    ['1', '==', '1L', 'true'], ["'a'", '==', '97', 'true'], ['true', '!=', 'false', 'true'], ['null', '==', 'null', 'true'],
    ['"a"', '==', 'null', 'false'], ['"a"', '!=', 'null', 'true'], ['1.5', '==', '1.5', '-'],
    // Two strings with the same text can be two objects.
    ['"a"', '==', '"a"', '-'],
  ]) {
    assert.equal(calculate(left, operator, right), expected, `${left} ${operator} ${right}`);
  }
  assert.equal(show(binary('==', UNKNOWN, NULL)), '-');
  assert.equal(show(unary('-', of('2147483648'))), '-2147483648');
  assert.equal(show(unary('+', of('2147483648'))), '-');
  assert.equal(show(unary('-', unary('-', of('1.5'))!)), '1.5');
  assert.equal(show(unary('!', flag(true))), 'false');
  assert.equal(show(unary('!', of('1'))), '-');
});

test('converts a value to the type that it is assigned to', () => {
  for (const [source, type, expected] of [
    ['1', 'long', '1L'], ['1', 'Object', '1'], ['127', 'byte', '127'], ['128', 'byte', '-'], ['2147483648', 'int', '-'], ["'a'", 'int', '97'],
    ["'a'", 'char', "'a'"], ['97', 'char', '-'], ['"a"', 'String', '"a"'], ['"a"', 'java.lang.String', '"a"'], ['1', 'String', '-'],
    ['null', 'String', 'null'], ['null', 'int', '-'], ['null', 'Integer', 'null'], ['1.5', 'double', '1.5'], ['1', 'double', '-'], ['1.5', 'float', '-'],
    ['"a"', 'T', '"a"'],
  ]) {
    assert.equal(show(convert(of(source), type)), expected, `${type} x = ${source}`);
  }
  assert.equal(convert(UNKNOWN, 'int'), UNKNOWN);
});

test('knows what the methods of a string return', () => {
  const call = (value: string, name: string, ...args: string[]) => show(callOnValue(of(value), name, args.map(of)));
  for (const [actual, expected] of [
    [call('" a "', 'trim'), '"a"'], [call('"ab"', 'toUpperCase'), '"AB"'], [call('"a"', 'concat', '"b"'), '"ab"'],
    [call('"abc"', 'substring', '1'), '"bc"'], [call('"abc"', 'substring', '1', '2'), '"b"'], [call('"abc"', 'substring', '2', '1'), '-'],
    [call('"abc"', 'substring', '4'), '-'], [call('"abc"', 'charAt', '1'), "'b'"], [call('"abc"', 'charAt', '3'), '-'],
    [call('"abc"', 'length'), '3'], [call('"a"', 'equals', '"a"'), 'true'], [call('"a"', 'equals', 'null'), 'false'], [call('"a"', 'equals', '1'), '-'],
    [call('"a"', 'equalsIgnoreCase', '"A"'), 'true'], [call('"abc"', 'startsWith', '"ab"'), 'true'], [call('"abc"', 'contains', '"x"'), 'false'],
    [call('""', 'isEmpty'), 'true'], [call('" \\t"', 'isBlank'), 'true'], [call('"a"', 'replace', '"a"', '"b"'), '-'],
    [call('1', 'toString'), '"1"'], [call('1', 'longValue'), '1L'], [call("'a'", 'charValue'), "'a'"], [call('null', 'toString'), '-'],
    [call('1', 'compareTo', '2'), '-'],
  ]) {
    assert.equal(actual, expected);
  }
});

test('knows static methods of the JDK and of common libraries', () => {
  const write = (value: Value): Value => (value.kind === 'object' || value.kind === 'unknown' ? UNKNOWN : text(written(value)));
  const call = (method: string, ...args: string[]) => {
    const [className, name] = method.split('.');
    return show(callOnLibrary(className, name, args.map(of), write));
  };
  for (const [actual, expected] of [
    [call('Objects.requireNonNull', '"a"'), '"a"'], [call('Objects.requireNonNull', 'null', '"message"'), '-'],
    [call('Objects.requireNonNullElse', 'null', '"b"'), '"b"'], [call('Objects.isNull', 'null'), 'true'],
    [call('Objects.equals', '"a"', '"a"'), 'true'], [call('Objects.equals', 'null', '"a"'), 'false'], [call('Objects.equals', '1', '1'), '-'],
    [call('Objects.toString', 'null', '"b"'), '"b"'], [call('String.valueOf', '1'), '"1"'], [call('String.valueOf', 'null'), '"null"'],
    [call('Integer.valueOf', '"12"'), '12'], [call('Integer.valueOf', '" 12"'), '-'], [call('Integer.parseInt', '"2147483648"'), '-'],
    [call('Long.valueOf', '1L'), '1L'], [call('Integer.toString', '1'), '"1"'], [call('Integer.toString', '1', '2'), '-'],
    [call('Boolean.valueOf', '"TRUE"'), 'true'], [call('Character.valueOf', "'a'"), "'a'"], [call('Integer.max', '1', '2'), '-'],
    [call('StringUtils.isEmpty', 'null'), 'true'], [call('StringUtils.isBlank', '" "'), 'true'], [call('StringUtils.hasText', '" "'), 'false'],
    [call('StringUtils.isNotEmpty', '" "'), 'true'], [call('StringUtils.upperCase', '"a"'), '-'],
    [call('Validate.notBlank', '"a"', '"message"'), '"a"'], [call('Validate.notNull', 'null'), '-'], [call('Other.valueOf', '1'), '-'],
  ]) {
    assert.equal(actual, expected);
  }
  assert.equal(show(callOnLibrary('Objects', 'isNull', [UNKNOWN], write)), 'unknown');
  assert.equal(show(callOnLibrary('StringUtils', 'isEmpty', [UNKNOWN], write)), 'unknown');
});

test('gives up on a text that grows without end', () => {
  assert.equal(show(join('a', 'b')), '"ab"');
  assert.equal(join('a'.repeat(60_000), 'b'.repeat(60_000)), undefined);
});
