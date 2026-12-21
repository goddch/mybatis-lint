import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canPrefillChat, chatPrompt } from '../src/chatPrompt';

test('writes the SQL with its statement, database and open parameters', () => {
  const text = chatPrompt({
    sql: "SELECT * FROM users WHERE STATUS = '1' AND NAME = 'yama' AND AGE = :age ORDER BY ${sort}",
    namespace: 'a.UserMapper',
    id: 'search',
    database: 'oracle',
    parameters: [
      { key: 'a_Const_ACTIVE', dollar: true, constant: '@a.Const@ACTIVE', initial: '1' },
      { key: 'name', dollar: false },
      { key: 'age', dollar: false },
      { key: 'type', dollar: false, testOnly: true },
      { key: 'sort', dollar: true },
    ],
    values: { name: "'yama'", age: '' },
  }, 'ja');
  assert.match(text, /- statement: a\.UserMapper\.search\n- DB: Oracle\n- 値が決まっていないパラメータ: `:age`, `\$\{sort\}`\n/);
  assert.match(text, /```sql\nSELECT \* FROM users .* ORDER BY \$\{sort\}\n```\n\n$/);
});

test('leaves out what is not known', () => {
  const text = chatPrompt({ sql: 'SELECT 1', namespace: '', id: 'one', parameters: [], values: {} }, 'en');
  assert.match(text, /- Statement: one\n\n```sql/);
  assert.doesNotMatch(text, /Database|Parameters/);
  assert.match(chatPrompt({ sql: '', namespace: 'a', id: 'b', database: 'db2', parameters: [], values: {} }, 'en'), /Database: db2/);
});

test('only prefills the chat where VS Code does not send the text at once', () => {
  assert.equal(canPrefillChat('1.85.2'), false);
  assert.equal(canPrefillChat('1.86.0'), true);
  assert.equal(canPrefillChat('1.151.1'), true);
  assert.equal(canPrefillChat('2.0.0-insider'), true);
});
