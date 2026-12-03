/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/i18n/index.ts（CLI の多言語化の中核）のテスト。
// 1) 辞書ファイルの読み込みとフォールバック（ユーザー辞書 ~/.qwen/locales → 同梱辞書 → 相対 import）
// 2) 言語コードの正規化（zh-CN → zh、pt_BR.UTF-8 → pt など）
// 3) ツール名バッジの翻訳（localizeToolDisplayName）と翻訳漏れの検出
// 4) 言語切り替え中も旧言語を保つこと
// を検証する。index.ts はモジュールレベルの状態（現在の言語・読み込み済み辞書）を持つため、
// 多くの describe で vi.resetModules() を呼び、各テストで `await import('./index.js')` し直して
// 新しいモジュールインスタンス（初期状態）から始めている。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core';

// 【補足】ディスク上の辞書ファイルが無い・壊れている場合に、ビルドに同梱された（bundled）組み込み辞書へ
// フォールバックできることの検証。
describe('bundled locale fallback', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.restoreAllMocks();
  });

  // 【補足】node:fs の existsSync を vi.doMock で部分的に差し替え、`.qwen/locales` や `i18n/locales` 配下の
  // パスはすべて「存在しない」と答えさせる。それでも組み込み辞書から中国語訳が得られ、/language コマンドの
  // 説明文も翻訳済みになっていることを確認する。vi.doMock は vi.mock と違い巻き上げ（hoist）されないので、
  // その後の動的 import にだけ効く。タイムアウトは 20 秒（辞書の読み込みが重いため）。
  it('loads bundled builtin translations when locale files are absent on disk', async () => {
    const qwenLocalePathPattern =
      /([\\/]\.qwen|[\\/]i18n)[\\/]locales([\\/]|$)/;

    vi.doMock('node:fs', async (importOriginal) => {
      const actualFs = await importOriginal<typeof import('node:fs')>();
      return {
        ...actualFs,
        existsSync: (target: Parameters<typeof actualFs.existsSync>[0]) => {
          if (qwenLocalePathPattern.test(String(target))) {
            return false;
          }
          return actualFs.existsSync(target);
        },
      };
    });

    const { setLanguageAsync, t } = await import('./index.js');
    const { languageCommand } = await import(
      '../ui/commands/languageCommand.js'
    );

    await setLanguageAsync('zh');

    expect(t('show version info')).toBe('显示版本信息');
    expect(languageCommand.description).not.toBe(
      'View or change the language setting',
    );
  }, 20000);

  // 【補足】ユーザー辞書（一時ディレクトリを ~/.qwen とみなすよう Storage.getGlobalQwenDir をスパイ）の
  // default export が null の場合、不正な辞書として無視し同梱辞書を使うこと。
  it('falls back to bundled translations when a user locale default export is null', async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-i18n-null-locale-'),
    );
    const localesDir = path.join(tempDir, 'locales');
    await fs.mkdir(localesDir, { recursive: true });
    await fs.writeFile(
      path.join(localesDir, 'zh.js'),
      'export default null;\n',
      'utf-8',
    );

    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempDir);

    const { setLanguageAsync, t } = await import('./index.js');
    await setLanguageAsync('zh');

    expect(t('show version info')).toBe('显示版本信息');

    await fs.rm(tempDir, { recursive: true, force: true });
  }, 20000);

  // 【補足】default export が配列（オブジェクトではない）場合も不正な辞書として無視すること。
  // typeof [] === 'object' なので、配列を明示的に弾く検証が必要になる。
  it('falls back to bundled translations when a user locale default export is an array', async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-i18n-array-locale-'),
    );
    const localesDir = path.join(tempDir, 'locales');
    await fs.mkdir(localesDir, { recursive: true });
    await fs.writeFile(
      path.join(localesDir, 'zh.js'),
      "export default ['show version info'];\n",
      'utf-8',
    );

    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempDir);

    const { setLanguageAsync, t } = await import('./index.js');
    await setLanguageAsync('zh');

    expect(t('show version info')).toBe('显示版本信息');

    await fs.rm(tempDir, { recursive: true, force: true });
  }, 20000);
});

// 【補足】index.ts が対応言語一覧と必須翻訳キー一覧を再エクスポートしていることの確認。
describe('public i18n exports', () => {
  it('re-exports supported languages and required translation keys', async () => {
    const i18n = await import('./index.js');

    expect(i18n.SUPPORTED_LANGUAGES.length).toBeGreaterThan(0);
    expect(i18n.MUST_TRANSLATE_KEYS.length).toBeGreaterThan(0);
  });
});

// 【補足】ロケール文字列を、辞書を読み込む前に対応言語コードへ正規化することの検証。
describe('language normalization', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】'zh-CN'（BCP 47 形式）は 'zh' に正規化され、中国語（簡体字）の辞書が使われること。
  it('normalizes explicit locale IDs before loading translations', async () => {
    const { setLanguageAsync, getCurrentLanguage, t } = await import(
      './index.js'
    );

    await setLanguageAsync('zh-CN');

    expect(getCurrentLanguage()).toBe('zh');
    expect(t('show version info')).toBe('显示版本信息');
  });

  // 【補足】'pt_BR.UTF-8'（POSIX の LANG 形式）は 'pt' に正規化され、ポルトガル語の辞書が使われること。
  it('normalizes explicit POSIX locale strings before loading translations', async () => {
    const { initializeI18n, getCurrentLanguage, t } = await import(
      './index.js'
    );

    await initializeI18n('pt_BR.UTF-8');

    expect(getCurrentLanguage()).toBe('pt');
    expect(t('show version info')).toBe('mostrar informações de versão');
  });
});

// 【補足】languages.ts の resolveSupportedLanguage(): 対応言語の中から最も長く一致するものを選ぶ処理の検証。
describe('supported language resolution', () => {
  // 【補足】zh-TW（繁体字）は対応言語にあるので、'zh' ではなく 'zh-TW' を選ぶこと（区切りや .UTF-8 も許容）。
  it('prefers the longest supported locale match', async () => {
    const { resolveSupportedLanguage } = await import('./languages.js');

    expect(resolveSupportedLanguage('zh-TW')).toBe('zh-TW');
    expect(resolveSupportedLanguage('zh_TW')).toBe('zh-TW');
    expect(resolveSupportedLanguage('zh-TW.UTF-8')).toBe('zh-TW');
  });

  // 【補足】zh-CN や zh-HK のように専用辞書が無い中国語ロケールは、従来どおり 'zh' にフォールバックすること。
  it('keeps existing fallback behavior for generic Chinese locales', async () => {
    const { resolveSupportedLanguage } = await import('./languages.js');

    expect(resolveSupportedLanguage('zh-CN')).toBe('zh');
    expect(resolveSupportedLanguage('zh-HK')).toBe('zh');
  });
});

// 【補足】ツール呼び出しの表示バッジ（'Shell' など）を翻訳する localizeToolDisplayName() の検証。
// 翻訳キーは `toolDisplayName.<名前>` という名前空間付きで、同じ綴りの一般 UI 文字列と衝突しない。
describe('localizeToolDisplayName', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  // 【補足】中国語でツールバッジが翻訳される一方、同じ綴りの一般 UI 文字列 'Shell' は別扱いになること。
  it('translates tool badges without colliding with generic UI strings', async () => {
    const { setLanguageAsync, localizeToolDisplayName, t } = await import(
      './index.js'
    );
    await setLanguageAsync('zh');

    // The namespaced `toolDisplayName.*` key translates the badge...
    //
    // 日本語
    // 名前空間付きの `toolDisplayName.*` キーでバッジの表示名を翻訳する。
    expect(localizeToolDisplayName('Shell')).toBe('运行命令');
    expect(localizeToolDisplayName('TodoList')).toBe('任务清单');
    // Proper tool names / acronyms are intentionally kept in English.
    //
    // 日本語
    // ツールの固有名や略語は英語表記を使う。
    expect(localizeToolDisplayName('Agent')).toBe('Agent');
    expect(localizeToolDisplayName('Grep')).toBe('Grep');
    expect(localizeToolDisplayName('Glob')).toBe('Glob');
    expect(localizeToolDisplayName('Lsp')).toBe('LSP');
    // ...while a same-spelled standalone UI string keeps its own value.
    //
    // 日本語
    // 一般 UI に同じ綴りのラベルがあっても、そちらには独立した値を使う。
    expect(t('Shell')).toBe('Shell');
  });

  // 【補足】英語設定や未登録ツールでは、英語の表示名をそのまま返すこと。
  it('falls back to the English display name for untranslated tools', async () => {
    const { setLanguageAsync, localizeToolDisplayName } = await import(
      './index.js'
    );
    await setLanguageAsync('en');

    expect(localizeToolDisplayName('TodoList')).toBe('TodoList');
    expect(localizeToolDisplayName('Shell')).toBe('Shell');
    // An unknown tool name passes through unchanged.
    //
    // 日本語
    // 未登録のツール名は受け取った値をそのまま返す。
    expect(localizeToolDisplayName('MysteryTool')).toBe('MysteryTool');
  });

  // 【補足】ロシア語で TodoList（セッションのタスク一覧）と TaskList（チームのタスク一覧）が別の訳になること。
  it('distinguishes the Russian session and team task lists', async () => {
    const { setLanguageAsync, localizeToolDisplayName } = await import(
      './index.js'
    );
    await setLanguageAsync('ru');

    expect(localizeToolDisplayName('TodoList')).toBe('Список задач');
    expect(localizeToolDisplayName('TaskList')).toBe('Список задач команды');
  });

  // Both translating locales, not just zh: `t()` has no cross-locale
  // fallback, so a tool added to zh.js alone renders its raw English badge
  // in a zh-TW session, next to fully-translated siblings.
  //
  // 日本語
  // 両方の翻訳ロケールを確認する。`t()` は別のロケールにはフォールバックしない。
  // zh.js だけに追加したツールは、zh-TW のセッションでバッジが英語のままになり、
  // 翻訳済みのほかのバッジとともに表示される。
  it.each(['zh', 'zh-TW'] as const)(
    'has a %s translation for every core tool display name',
    async (locale) => {
      const { setLanguageAsync, localizeToolDisplayName } = await import(
        './index.js'
      );
      const { ToolDisplayNames } = await import('@qwen-code/qwen-code-core');
      await setLanguageAsync(locale);

      const KEEP_ENGLISH = new Set(['Agent', 'Grep', 'Glob']);
      const untranslated = Object.values(ToolDisplayNames).filter(
        (name) =>
          !KEEP_ENGLISH.has(name) && localizeToolDisplayName(name) === name,
      );
      expect(untranslated).toEqual([]);
    },
  );

  // 【補足】上の it.each と同じ内容を zh について単独でも確認するテスト（重複しているが既存のもの）。
  it('has a zh translation for every core tool display name', async () => {
    const { setLanguageAsync, localizeToolDisplayName } = await import(
      './index.js'
    );
    const { ToolDisplayNames } = await import('@qwen-code/qwen-code-core');
    await setLanguageAsync('zh');

    // Guards against a new tool landing without a `toolDisplayName.*` entry:
    // every English display name (except the intentionally-English ones below)
    // must resolve to a different (translated) zh string. check-i18n can't catch
    // this because the keys are built dynamically, never as
    // `t('toolDisplayName.X')` string literals.
    //
    // 日本語
    // 新しいツールに `toolDisplayName.*` の定義がないまま追加されることを防ぐ。
    // 下に列挙した英語表記の固有名を除き、英語の表示名ごとに
    // 内容の異なる中国語の訳文を取得できる必要がある。check-i18n では検出できない。
    // キーを動的に組み立てており、
    // `t('toolDisplayName.X')` の文字列リテラルとしては記述されていないためである。
    const KEEP_ENGLISH = new Set(['Agent', 'Grep', 'Glob']);
    const untranslated = Object.values(ToolDisplayNames).filter(
      (name) =>
        !KEEP_ENGLISH.has(name) && localizeToolDisplayName(name) === name,
    );
    expect(untranslated).toEqual([]);
  });
});

// 【補足】非同期の言語切り替え setLanguageAsync() の検証。
describe('setLanguageAsync', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  // 【補足】新しい辞書の読み込みが完了するまでは getCurrentLanguage() が旧言語を返し、
  // 完了後に初めて新言語へ切り替わること（言語と辞書の不整合な中間状態を見せない）。
  it('keeps the previous language until the new dictionary has loaded', async () => {
    const { setLanguageAsync, getCurrentLanguage } = await import('./index.js');
    await setLanguageAsync('en');
    const pending = setLanguageAsync('zh');
    // A frame landing inside the load window must still see the language its
    // strings are written in, or it reseeds the screen-reader dedupe state
    // against the old dictionary and replays the conversation on the swap.
    //
    // 日本語
    // 読み込み中にフレームが届いても、本文に使っている言語を判定できる必要がある。
    // 判定を誤ると古い辞書で読み上げの重複排除状態が初期化される。
    // その状態で辞書が入れ替わると、会話全体がもう一度読み上げられる。
    expect(getCurrentLanguage()).toBe('en');
    await pending;
    expect(getCurrentLanguage()).toBe('zh');
  });
});
