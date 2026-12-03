/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LanguageDefinition } from '../../packages/cli/src/i18n/languages.js';
import {
  checkI18n,
  findForbiddenZhTwPatterns,
  printCheckI18nResult,
  shouldWriteUnusedKeysJson,
  type CheckI18nOptions,
} from '../check-i18n.js';

// 【補足】このファイルの役割: scripts/check-i18n.ts（CLI の UI 翻訳ファイル packages/cli/src/i18n/locales/*.js
// を検査するスクリプト。`npm run check-i18n` で CI から実行される）のテスト。
// 主な検査内容: 英語（en.js）を基準にしたキーの過不足、必須キー（mustTranslateKeys）の未翻訳、
// ソースコード中の t('...') 呼び出しから抽出した未使用キー、台湾繁体字（zh-TW）への中国本土の語彙の混入。
// テストでは一時ディレクトリに locales/*.js と src/fixture.ts を書き、checkI18n() を直接呼ぶ。
// 【補足】scripts/tests/test-setup.ts が全テスト共通で `fs` をモック（appendFileSync を偽関数に差し替え）
// しているため、vi.unmock でそれを解除し、本物の fs をそのまま使えるようにしている。
vi.unmock('fs');
vi.unmock('node:fs');

// 【補足】テスト用の言語定義型。Pick<T, K> は型 T からプロパティ K だけを取り出す TypeScript の
// ユーティリティ型、Partial は全プロパティを省略可能にする。TestLanguageInput は「言語コード文字列」
// または「code 必須・id と strictParity は任意のオブジェクト」のユニオン型（どちらでも渡せる）。
type TestLanguage = Pick<LanguageDefinition, 'code' | 'id' | 'strictParity'>;
type TestLanguageInput =
  | string
  | (Pick<LanguageDefinition, 'code'> &
      Partial<Pick<LanguageDefinition, 'id' | 'strictParity'>>);
type LocaleEntries = Record<string, string>;

// 【補足】作成した一時ディレクトリを記録し、afterEach でまとめて削除する。
const tempDirs: string[] = [];

// 【補足】一時ディレクトリに locales/（翻訳ファイル）と src/（キーを抽出するソース）を作る。
function makeFixture(): {
  root: string;
  localesDir: string;
  sourceDir: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), 'qwen-check-i18n-'));
  tempDirs.push(root);

  const localesDir = path.join(root, 'locales');
  const sourceDir = path.join(root, 'src');
  mkdirSync(localesDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });

  return { root, localesDir, sourceDir };
}

// 【補足】`export default { "key": "value", ... };` 形式の翻訳ファイル <code>.js を書く。
function writeLocale(
  localesDir: string,
  code: string,
  entries: LocaleEntries,
): void {
  const lines = Object.entries(entries).map(
    ([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`,
  );
  writeFileSync(
    path.join(localesDir, `${code}.js`),
    `export default {\n${lines.join('\n')}\n};\n`,
  );
}

// 【補足】翻訳キーを抽出させるためのソースファイル（t('Key') 呼び出しを含む）を書く。
function writeSource(sourceDir: string, content: string): void {
  writeFileSync(path.join(sourceDir, 'fixture.ts'), content);
}

// 【補足】checkI18n に渡す supportedLanguages を組み立てる。strictParity（en.js とキーを
// 完全一致させる厳格モード）を省略した場合、zh と zh-TW だけ true にする（実際の言語定義に合わせた既定）。
// `satisfies TestLanguage` は「型を広げずに、この型の条件を満たすか」だけをコンパイル時に検査する構文。
function languages(
  ...definitions: TestLanguageInput[]
): NonNullable<CheckI18nOptions['supportedLanguages']> {
  return definitions.map((definition) => {
    const language =
      typeof definition === 'string' ? { code: definition } : definition;
    const strictParity =
      language.strictParity ?? ['zh', 'zh-TW'].includes(language.code);

    return {
      id: `${language.code}-test`,
      ...language,
      strictParity,
    } satisfies TestLanguage;
  });
}

// 【補足】checkI18n はエラーや結果を console に出すので、テスト出力を汚さないよう抑止する。
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();

  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('checkI18n', () => {
  // 【補足】1 つの翻訳ファイルが読み込めなくても、エラーとして記録して他の言語の検査を続けること。
  it('records locale load failures and continues checking other locales', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', { Used: 'Used' });
    writeFileSync(path.join(localesDir, 'broken.js'), 'export default null;\n');
    writeLocale(localesDir, 'fr', { Used: 'Utilise' });
    writeSource(sourceDir, "t('Used');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'broken', 'fr'),
      mustTranslateKeys: [],
    });

    expect(result.success).toBe(false);
    expect(result.errors).toContainEqual(
      expect.stringContaining(
        'Failed to load broken.js: Invalid locale module',
      ),
    );
    expect(result.stats.locales.map((locale) => locale.code)).toEqual(['fr']);
  });

  // 【補足】基準となる en.js が無ければ、何も比較できないので失敗かつ空の統計を返すこと。
  it('returns a failed empty result when en.js is missing', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'fr', { Used: 'Utilise' });
    writeSource(sourceDir, "t('Used');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: [],
    });

    expect(result.success).toBe(false);
    expect(result.stats.totalKeys).toBe(0);
    expect(result.stats.locales).toEqual([]);
    expect(result.errors).toContainEqual(
      expect.stringContaining('Failed to load en.js:'),
    );
  });

  // 【補足】zh / zh-TW は厳格モード: en.js に対するキーの不足も余分も「エラー」にする。
  it('enforces strict key parity for zh and zh-TW', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      Used: 'Used',
      MissingInStrict: 'MissingInStrict',
    });
    writeLocale(localesDir, 'zh', {
      Used: '已使用',
      ExtraStrict: '额外',
    });
    writeLocale(localesDir, 'zh-TW', {
      Used: '已使用',
      ExtraStrict: '額外',
    });
    writeSource(sourceDir, "t('Used');\nt('MissingInStrict');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'zh', 'zh-TW'),
      mustTranslateKeys: [],
    });

    expect(result.errors).toContain(
      'Missing translation in zh.js: "MissingInStrict"',
    );
    expect(result.errors).toContain(
      'Extra key in zh.js (not in en.js): "ExtraStrict"',
    );
    expect(result.errors).toContain(
      'Missing translation in zh-TW.js: "MissingInStrict"',
    );
    expect(result.errors).toContain(
      'Extra key in zh-TW.js (not in en.js): "ExtraStrict"',
    );
  });

  // 【補足】厳格モードかどうかは言語コードで決め打ちせず、言語定義の strictParity で決めること。
  it('uses language metadata to decide strict key parity', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      Used: 'Used',
      MissingInStrict: 'MissingInStrict',
    });
    writeLocale(localesDir, 'fr', {
      Used: 'Utilise',
      ExtraStrict: 'Supplémentaire',
    });
    writeSource(sourceDir, "t('Used');\nt('MissingInStrict');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', {
        code: 'fr',
        strictParity: true,
      }),
      mustTranslateKeys: [],
    });

    expect(result.errors).toContain(
      'Missing translation in fr.js: "MissingInStrict"',
    );
    expect(result.errors).toContain(
      'Extra key in fr.js (not in en.js): "ExtraStrict"',
    );
  });

  // 【補足】非厳格の言語では、通常キーの不足は警告どまり、必須キー（mustTranslateKeys）の不足はエラー。
  it('warns for non-strict optional missing keys and errors for required keys', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      Optional: 'Optional',
      Required: 'Required',
    });
    writeLocale(localesDir, 'fr', { ExtraLoose: 'Supplémentaire' });
    writeSource(sourceDir, "t('Optional');\nt('Required');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: ['Required'],
    });

    expect(result.errors).toContain(
      'Missing required translation in fr.js: "Required"',
    );
    expect(result.warnings).toContain(
      'fr.js is missing 1 non-required translation keys',
    );
  });

  // 【補足】非厳格の言語では、en.js に無い余分なキーも警告どまり。
  it('warns instead of errors for extra keys in non-strict locales', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', { Used: 'Used' });
    writeLocale(localesDir, 'fr', {
      Used: 'Utilise',
      ExtraLoose: 'Supplémentaire',
    });
    writeSource(sourceDir, "t('Used');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: [],
    });

    expect(result.errors).not.toContain(
      'Extra key in fr.js (not in en.js): "ExtraLoose"',
    );
    expect(result.warnings).toContain('fr.js has 1 keys not present in en.js');
  });

  // 【補足】必須キーの値が英語と同じ（＝翻訳されず英語のまま）ならエラーにする。
  it('errors when a required translation still falls back to English', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', { Required: 'Required' });
    writeLocale(localesDir, 'fr', { Required: 'Required' });
    writeSource(sourceDir, "t('Required');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: ['Required'],
    });

    expect(result.errors).toContain(
      'Required translation still falls back to English in fr.js: "Required"',
    );
  });

  // 【補足】en.js では通常「キー＝英語の値」でなければならないが、'auto_mode.entry_notice' のような
  // 意味（セマンティック）キーは例外として許可すること。それ以外の不一致は引き続きエラー。
  it('allows the AUTO mode entry notice semantic key in en.js while preserving mismatch errors', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      'auto_mode.entry_notice': 'Auto mode enabled.',
      OrdinaryMismatch: 'Different English copy',
    });
    writeLocale(localesDir, 'fr', {
      'auto_mode.entry_notice': 'Mode auto activé.',
      OrdinaryMismatch: 'Texte français',
    });
    writeSource(
      sourceDir,
      "t('auto_mode.entry_notice');\nt('OrdinaryMismatch');\n",
    );

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: ['auto_mode.entry_notice'],
    });

    expect(result.errors).not.toContain(
      'Key-value mismatch in en.js: "auto_mode.entry_notice" !== "Auto mode enabled."',
    );
    expect(result.errors).toContain(
      'Key-value mismatch in en.js: "OrdinaryMismatch" !== "Different English copy"',
    );
  });

  // 【補足】ソースから使われていない翻訳ファイルだけのキーを JSON に書き出すのは、
  // writeUnusedKeysJson が true のときだけ（不要な成果物ファイルを作らない）。
  it('writes unused locale-only keys only when requested', async () => {
    const { root, localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      Used: 'Used',
      LocaleOnly: 'LocaleOnly',
    });
    writeLocale(localesDir, 'fr', {
      Used: 'Utilise',
      LocaleOnly: 'Locale seulement',
    });
    writeSource(sourceDir, "t('Used');\n");

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: [],
    });
    expect(result.stats.unusedKeysOnlyInLocales).toEqual(['LocaleOnly']);

    const outputPath = path.join(root, 'unused-keys-only-in-locales.json');
    printCheckI18nResult(result, {
      writeUnusedKeysJson: false,
      unusedKeysOutputPath: outputPath,
    });
    expect(() => readFileSync(outputPath, 'utf-8')).toThrow();

    printCheckI18nResult(result, {
      writeUnusedKeysJson: true,
      unusedKeysOutputPath: outputPath,
    });
    expect(JSON.parse(readFileSync(outputPath, 'utf-8'))).toEqual({
      keys: ['LocaleOnly'],
      count: 1,
    });
  });

  // 【補足】ソース中の文字列リテラルのエスケープ（\' \t \n）を正しく解釈してキーを抽出すること。
  // 解釈を誤ると、使われているキーが未使用と誤報告される。
  it('extracts escaped string-literal translation keys from source files', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      "Quoted ' key": "Quoted ' key",
      'Tabbed\tkey': 'Tabbed\tkey',
      'Line\nbreak': 'Line\nbreak',
    });
    writeLocale(localesDir, 'fr', {
      "Quoted ' key": 'Clé avec apostrophe',
      'Tabbed\tkey': 'Clé avec tabulation',
      'Line\nbreak': 'Saut de ligne',
    });
    writeSource(
      sourceDir,
      [
        "t('Quoted \\' key');",
        't("Tabbed\\tkey");',
        "ta('Line\\nbreak');",
      ].join('\n'),
    );

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'fr'),
      mustTranslateKeys: [],
    });

    expect(result.stats.unusedKeys).toEqual([]);
  });

  // 【補足】sourceDir を省略した既定の走査には、core パッケージ側が使う共有の翻訳キーも含めること。
  // （含めないと core でしか使わないキーが「未使用」と誤判定される。）
  it('includes shared Core translator keys in the default scan', async () => {
    const { localesDir } = makeFixture();
    const key =
      "You've used up your weekly credits.{{reset}} Please try again after the reset.";
    writeLocale(localesDir, 'en', {
      [key]: key,
      'Unused quota fixture': 'Unused quota fixture',
    });
    const result = await checkI18n({
      localesDir,
      supportedLanguages: languages('en'),
      mustTranslateKeys: [],
    });
    expect(result.stats.unusedKeys).toEqual(['Unused quota fixture']);
  });

  // 【補足】zh-TW（台湾繁体字）の値に、中国本土の語彙（服務器→伺服器、菜單→選單）や、
  // 簡体字→繁体字の機械変換（OpenCC s2t）で生じる異体字（啓→啟）が混ざっていたらエラーにすること。
  // 台湾でも普通に使う語（禁用、配置）は誤検出しないことも確認する。
  it('flags Mainland-Chinese vocabulary and variant Traditional chars in zh-TW values', async () => {
    const { localesDir, sourceDir } = makeFixture();
    writeLocale(localesDir, 'en', {
      Open: 'Open',
      Server: 'Server',
      Menu: 'Menu',
      Disable: 'Disable',
      Config: 'Config',
    });
    writeLocale(localesDir, 'zh', {
      Open: '打开',
      Server: '服务器',
      Menu: '菜单',
      Disable: '禁用',
      Config: '配置',
    });
    writeLocale(localesDir, 'zh-TW', {
      // Regressions we expect the check to catch
      // このチェックで検出されるべき退行
      Open: '啓動', // variant Traditional 啓 (OpenCC s2t artifact) （異体字の繁体字「啓」。OpenCC の簡→繁変換で生じるもの）
      Server: '服務器', // Mainland vocabulary （中国本土の語彙）
      Menu: '菜單', // Mainland vocabulary （中国本土の語彙）
      // Taiwan-standard vocabulary — must NOT be flagged
      // 台湾で標準的な語彙。検出してはならない
      Disable: '禁用',
      Config: '配置',
    });
    writeSource(
      sourceDir,
      "t('Open');\nt('Server');\nt('Menu');\nt('Disable');\nt('Config');\n",
    );

    const result = await checkI18n({
      localesDir,
      sourceDir,
      supportedLanguages: languages('en', 'zh', 'zh-TW'),
      mustTranslateKeys: [],
    });

    expect(result.errors).toContain(
      'Non-Taiwan vocabulary in zh-TW.js at "Open": "啓" should be "啟"',
    );
    expect(result.errors).toContain(
      'Non-Taiwan vocabulary in zh-TW.js at "Server": "服務器" should be "伺服器"',
    );
    expect(result.errors).toContain(
      'Non-Taiwan vocabulary in zh-TW.js at "Menu": "菜單" should be "選單"',
    );
    expect(result.errors).not.toContainEqual(
      expect.stringContaining('at "Disable"'),
    );
    expect(result.errors).not.toContainEqual(
      expect.stringContaining('at "Config"'),
    );
  });

  // 【補足】正しい台湾繁体字だけなら findForbiddenZhTwPatterns は何も返さないこと。
  it('returns no findings for clean Taiwan Traditional translations', () => {
    const findings = findForbiddenZhTwPatterns({
      Open: '開啟',
      Server: '伺服器',
      Menu: '選單',
      Disable: '禁用',
      Config: '配置',
      Link: '連結',
      History: '歷史',
    });
    expect(findings).toEqual([]);
  });

  it('reports only the most specific pattern per value (no duplicate findings)', () => {
    // `历史` (Simplified) overlaps with the single-char pattern `历`.
    // We expect exactly one finding for the longer/more specific pattern.
    //
    // 日本語
    // `历史`（簡体字）は 1 文字のパターン `历` とも重なる。より長く具体的なパターンについての
    // 検出結果がちょうど 1 件だけ返ることを期待する（重複報告しない）。
    const findings = findForbiddenZhTwPatterns({
      History: '历史',
    });
    expect(findings).toEqual([
      { key: 'History', pattern: '历史', preferred: '歷史' },
    ]);
  });

  // 【補足】未使用キー JSON の書き出しは、コマンドライン引数 --write-unused-locale-keys または
  // 環境変数 QWEN_CHECK_I18N_WRITE_UNUSED_KEYS で有効になること。グローバルな process.argv / env を
  // 書き換えるので、finally で必ず元に戻して他のテストに影響させない。
  it('detects the unused-keys JSON flag from argv or env', () => {
    const originalArgv = process.argv;
    const originalEnv = process.env['QWEN_CHECK_I18N_WRITE_UNUSED_KEYS'];

    try {
      process.argv = ['node', 'check-i18n.ts'];
      delete process.env['QWEN_CHECK_I18N_WRITE_UNUSED_KEYS'];
      expect(shouldWriteUnusedKeysJson()).toBe(false);

      process.argv = ['node', 'check-i18n.ts', '--write-unused-locale-keys'];
      expect(shouldWriteUnusedKeysJson()).toBe(true);

      process.argv = ['node', 'check-i18n.ts'];
      process.env['QWEN_CHECK_I18N_WRITE_UNUSED_KEYS'] = '1';
      expect(shouldWriteUnusedKeysJson()).toBe(true);
    } finally {
      process.argv = originalArgv;
      if (originalEnv === undefined) {
        delete process.env['QWEN_CHECK_I18N_WRITE_UNUSED_KEYS'];
      } else {
        process.env['QWEN_CHECK_I18N_WRITE_UNUSED_KEYS'] = originalEnv;
      }
    }
  });
});
