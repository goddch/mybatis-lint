/**
 * The text the SQL preview puts into the chat input: the assembled SQL and what an assistant
 * would otherwise have to look up in the mapper XML and Java files.
 */

import type { DisplayLanguage } from './language';
import type { PreviewParameter } from './sqlPreview';

export interface ChatSql {
  /** The SQL with the typed values written in. */
  sql: string;
  namespace: string;
  id: string;
  /** The statement's `databaseId`, or the project's database, if known. */
  database?: string;
  parameters: PreviewParameter[];
  values: Record<string, string>;
}

const DATABASE_NAMES: Record<string, string> = { oracle: 'Oracle', postgresql: 'PostgreSQL', mysql: 'MySQL' };

const WORDS = {
  en: {
    intro: 'This SQL was assembled from a MyBatis mapper, with its branches and constants already applied. There is no need to read the XML or Java files.',
    statement: 'Statement',
    database: 'Database',
    unset: 'Parameters without a value',
  },
  ja: {
    intro: 'MyBatis の mapper から組み立てた SQL です。分岐と定数は反映済みなので、XML や Java のファイルを読む必要はありません。',
    statement: 'statement',
    database: 'DB',
    unset: '値が決まっていないパラメータ',
  },
};

export function chatPrompt(source: ChatSql, language: DisplayLanguage): string {
  const words = WORDS[language];
  const unset = unsetParameters(source);
  const lines = [
    words.intro,
    '',
    `- ${words.statement}: ${source.namespace ? `${source.namespace}.` : ''}${source.id}`,
    ...(source.database ? [`- ${words.database}: ${DATABASE_NAMES[source.database.toLowerCase()] ?? source.database}`] : []),
    ...(unset.length > 0 ? [`- ${words.unset}: ${unset.map((name) => `\`${name}\``).join(', ')}`] : []),
    '',
    '```sql',
    source.sql,
    '```',
    '',
    '',
  ];
  return lines.join('\n');
}

/** Placeholders still in the SQL: `:name` without a typed value, and `${...}` left as written. */
function unsetParameters({ sql, parameters, values }: ChatSql): string[] {
  const named = parameters
    .filter((parameter) => !parameter.dollar && !parameter.testOnly && !values[parameter.key])
    .map((parameter) => `:${parameter.key}`);
  return [...named, ...new Set(sql.match(/\$\{[^}]*\}/g) ?? [])];
}

/**
 * Whether the chat can be opened with text that is not sent. VS Code 1.85 has the command but
 * ignores `isPartialQuery`, so it would send the text at once.
 */
export function canPrefillChat(vscodeVersion: string): boolean {
  const [major, minor] = vscodeVersion.split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 86);
}
