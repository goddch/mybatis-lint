import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Problem } from '../src/javaValues';
import { sqlPreviewHtml } from '../src/sqlPreviewHtml';
import { constantProblem, previewStrings } from '../src/sqlPreviewStrings';

test('gives the words of the chosen language', () => {
  assert.equal(previewStrings('ja').lang, 'ja');
  assert.equal(previewStrings('en').lang, 'en');
  assert.equal(previewStrings('ja').copy, 'SQL をコピー');
});

test('gives every word in both languages', () => {
  const english = previewStrings('en');
  const japanese = previewStrings('ja');
  assert.deepEqual(Object.keys(japanese).sort(), Object.keys(english).sort());
  for (const [key, value] of Object.entries(japanese)) {
    assert.ok(String(value).length > 0, key);
  }
});

test('embeds the words without letting them close the script', () => {
  const html = sqlPreviewHtml('n', 'x', previewStrings('ja'));
  const script = html.slice(html.indexOf('<script nonce="n">'), html.lastIndexOf('</script>'));
  // The empty message mentions <select>, which must not appear as a raw tag inside the script.
  assert.ok(!script.slice(1).includes('<select>'), 'no raw < from the words');
  assert.ok(script.includes('\\u003cselect>'));
  assert.ok(html.includes('<html lang="ja">'));
});

test('says in both languages why a Java constant has no value', () => {
  const problems: Array<[Problem, string, string]> = [
    [{ kind: 'noSource', name: 'ValueObject' }, 'The source of ValueObject was not found.', 'ValueObject のソースが見つかりません。'],
    [{ kind: 'differs', name: 'Status' }, 'Status is in several files, with different values.', 'Status が複数のファイルにあり、値が違います。'],
    [{ kind: 'notFound', name: 'code', owner: 'Status' }, 'Status has no code.', 'Status に code が見つかりません。'],
    [{ kind: 'notConstant', name: 'Const.ACTIVE' }, 'Const.ACTIVE is not static final.', 'Const.ACTIVE は static final ではありません。'],
    [{ kind: 'noValue', name: 'Status.code' }, 'Status.code has no value.', 'Status.code に値が入っていません。'],
    [{ kind: 'noToString', name: 'Status' }, 'The text of Status is not known, because its toString() could not be read.',
      'Status を文字列にした結果がわかりません（toString() を読み取れません）。'],
    [{ kind: 'unsupported', file: 'Status.java', line: 12 }, 'Line 12 of Status.java could not be followed.',
      'Status.java の 12 行目を読み取れませんでした。'],
  ];
  for (const [problem, english, japanese] of problems) {
    assert.equal(constantProblem(problem, 'en'), english);
    assert.equal(constantProblem(problem, 'ja'), japanese);
  }
});
