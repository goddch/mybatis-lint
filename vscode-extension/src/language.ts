/**
 * The language of what the extension shows: diagnostics (written by the analyzer), the SQL
 * preview, quick fixes, CodeLens and notifications.
 */

export type DisplayLanguage = 'en' | 'ja';

/**
 * @param setting the `mybatisLint.language` setting: `auto`, `en` or `ja`
 * @param displayLanguage VS Code's display language, such as `ja` or `en-us`, used for `auto`
 * @param previewSetting the older `mybatisLint.previewLanguage`, still honored when `language` is `auto`
 */
export function resolveLanguage(
  setting: string | undefined,
  displayLanguage: string,
  previewSetting?: string,
): DisplayLanguage {
  for (const value of [setting, previewSetting]) {
    if (value === 'en' || value === 'ja') {
      return value;
    }
  }
  return displayLanguage.toLowerCase().startsWith('ja') ? 'ja' : 'en';
}

/** The words the extension itself shows outside the SQL preview. */
export interface UiStrings {
  /** `{0}` is the suggested name. */
  changeTo: string;
  noReferences: string;
  oneReference: string;
  /** `{0}` is the number of references. */
  references: string;
  /** CodeLens above a statement. `{0}` is the nearest entry point, such as `GET /api/users/{id}`. */
  calledFrom: string;
  /** Added after `calledFrom` when there are more entry points. `{0}` is how many more. */
  moreEntryPoints: string;
  /** CodeLens when methods call the statement but no entry point was found. `{0}` is the number of methods. */
  callersWithoutEntryPoint: string;
  /** In the callers view, after a method matched by name only. */
  inferred: string;
  /** In the callers view, after a method that already appears above it. */
  recursive: string;
  /** Shown when the callers view is asked for a place that is not inside a statement. */
  noStatementAtCursor: string;
  /** Shown when the call graph has not been built yet (no check has finished). */
  callGraphNotReady: string;
}

const EN: UiStrings = {
  changeTo: "Change to '{0}'",
  noReferences: 'no references',
  oneReference: '1 reference',
  references: '{0} references',
  calledFrom: 'Called from {0}',
  moreEntryPoints: ' +{0}',
  callersWithoutEntryPoint: '{0} callers, no endpoint found',
  inferred: '(inferred)',
  recursive: '(recursive)',
  noStatementAtCursor: 'MyBatis Lint: put the cursor inside a <select>, <insert>, <update> or <delete> to show its callers.',
  callGraphNotReady: 'MyBatis Lint: the callers are not known yet. Save a file or run "MyBatis Lint: Check Workspace" first.',
};

const JA: UiStrings = {
  changeTo: "'{0}' に変更",
  noReferences: '参照なし',
  oneReference: '1 件の参照',
  references: '{0} 件の参照',
  calledFrom: '呼び出し元: {0}',
  moreEntryPoints: ' ほか {0} 件',
  callersWithoutEntryPoint: '呼び出し元 {0} 件（API などの入口なし）',
  inferred: '（推定）',
  recursive: '（再帰）',
  noStatementAtCursor: 'MyBatis Lint: 呼び出し元を表示するには、<select> / <insert> / <update> / <delete> の中にカーソルを置いてください。',
  callGraphNotReady: 'MyBatis Lint: まだ呼び出し元がわかりません。ファイルを保存するか、「MyBatis Lint: Check Workspace」を実行してください。',
};

export function uiStrings(language: DisplayLanguage): UiStrings {
  return language === 'ja' ? JA : EN;
}

/** Puts values into `{0}`, `{1}`, ... */
export function format(text: string, ...values: (string | number)[]): string {
  return text.replace(/\{(\d+)\}/g, (placeholder, index: string) => String(values[Number(index)] ?? placeholder));
}
