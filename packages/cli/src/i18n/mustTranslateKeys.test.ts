/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 翻訳漏れを CI で検出するためのテスト。
// packages/cli/src/i18n/mustTranslateKeys.ts の MUST_TRANSLATE_KEYS（必ず翻訳すべき UI 文字列のキー一覧）が
// 英語の基準辞書 locales/en.js に存在し、英語以外のすべての対応言語で英語のまま残っていない（t(key) !== key）
// ことを確認する。さらに主要なスラッシュコマンドの説明文が各言語で翻訳されているか、
// strictParity（en.js と完全なキー一致を要求）指定の言語（zh, zh-TW）では全組み込みコマンドの説明が
// 英語にフォールバックしていないかを検証する。新しい UI 文字列を追加して翻訳を忘れると、ここが赤になる。

import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setLanguageAsync, t } from './index.js';
import { SUPPORTED_LANGUAGES } from './languages.js';
import { MUST_TRANSLATE_KEYS } from './mustTranslateKeys.js';
import type { TranslationDict } from './translationDict.js';
import { BuiltinCommandLoader } from '../services/BuiltinCommandLoader.js';
import { advisorCommand } from '../ui/commands/advisor-command.js';
import { approvalModeCommand } from '../ui/commands/approvalModeCommand.js';
import { arenaCommand } from '../ui/commands/arenaCommand.js';
import { btwCommand } from '../ui/commands/btwCommand.js';
import { extensionsCommand } from '../ui/commands/extensionsCommand.js';
import { languageCommand } from '../ui/commands/languageCommand.js';
import { mcpCommand } from '../ui/commands/mcpCommand.js';
import { memoryCommand } from '../ui/commands/memoryCommand.js';
import { planCommand } from '../ui/commands/planCommand.js';
import { rememberCommand } from '../ui/commands/rememberCommand.js';
import { statuslineCommand } from '../ui/commands/statuslineCommand.js';
import type { SlashCommand } from '../ui/commands/types.js';

// 【補足】/fork コマンドと /pr コマンドの利用者向け文字列。これらが MUST_TRANSLATE_KEYS に
// 含まれていること（＝翻訳必須として登録されていること）を下のテストで確認する。
// `as const` で読み取り専用のリテラル型の配列にしている。
const FORK_COMMAND_REQUIRED_KEYS = [
  'Spawn a background agent that inherits the full conversation',
  'Please provide a directive. Usage: /fork <directive>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.',
  'Cannot fork before the first conversation turn.',
  'The agent tool is unavailable; cannot fork.',
  'Failed to launch fork: {{error}}',
  'User launched a background fork via /fork: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.',
] as const;

const PR_COMMAND_REQUIRED_KEYS = [
  'Bind a GitHub pull request to this session',
  'Usage: /pr <number | url>',
  'No PRs bound to this session.',
  'Bound PRs: {{list}}',
  'Invalid PR reference. Usage: /pr <number | url>',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.',
  'Bound PR #{{number}} to this session: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}',
  'Failed to bind PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}',
  'Could not read the PR bindings for this session.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.',
] as const;

// 【補足】英語以外の対応言語と、そのうち strictParity（en.js と同じキーが揃っていることを要求）の言語。
// it.each の入力として使う。
const NON_ENGLISH_LANGUAGES = SUPPORTED_LANGUAGES.filter(
  (language) => language.code !== 'en',
);
const STRICT_PARITY_NON_ENGLISH_LANGUAGES = NON_ENGLISH_LANGUAGES.filter(
  (language) => language.strictParity,
);

// 【補足】このテストファイルの隣の locales/en.js を動的 import して英語の基準辞書を読み込むヘルパー。
// import.meta.url（ESM で自ファイルの URL を得る仕組み。CommonJS の __dirname の代わり）からパスを作り、
// pathToFileURL で file:// URL に変換してから import する（Windows のパスでも動くようにするため）。
async function loadEnglishBaselineTranslations(): Promise<TranslationDict> {
  const localePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'locales',
    'en.js',
  );
  const module = (await import(pathToFileURL(localePath).href)) as {
    default?: TranslationDict;
  };

  return module.default ?? {};
}

// 【補足】スラッシュコマンドのツリー（サブコマンドを含む）を再帰的にたどり、
// 「'extensions install' のようなパス → 説明文」の平坦な一覧に変換するヘルパー。
function flattenCommandDescriptions(
  commands: SlashCommand[],
  prefix = '',
): Array<{ path: string; description: string }> {
  const flattened: Array<{ path: string; description: string }> = [];

  for (const command of commands) {
    const commandPath = prefix ? `${prefix} ${command.name}` : command.name;
    flattened.push({
      path: commandPath,
      description: command.description ?? '',
    });

    if (command.subCommands) {
      flattened.push(
        ...flattenCommandDescriptions(command.subCommands, commandPath),
      );
    }
  }

  return flattened;
}

// Switching locales and loading built-in commands triggers dynamic locale
// imports plus full command-tree construction, which is slow on cold Windows
// CI runners — the default 5s per-test budget intermittently times out there.
// Sibling i18n suites (index.test.ts) already use this same generous timeout.
//
// 日本語
// 言語の切り替えと組み込みコマンドの読み込みでは、辞書を動的に取り込み、
// コマンドツリー全体を組み立てる。実行直後の Windows の
// CI では時間がかかり、1 テストあたりの既定の上限 5 秒を超えることがある。
// 同じ翻訳機能のテスト（index.test.ts）でも、この長いタイムアウトを使っている。
const SLOW_LOCALE_TEST_TIMEOUT_MS = 20000;

// 【補足】afterEach で言語を英語に戻し、他テストへ言語設定が漏れないようにする
// （i18n の現在言語はモジュールレベルの共有状態のため）。
describe('must-translate locale coverage', () => {
  afterEach(async () => {
    await setLanguageAsync('en');
  });

  // 【補足】必須キーがすべて英語の基準辞書 en.js に定義されていること。
  it('includes every required key in the English baseline locale', async () => {
    const enTranslations = await loadEnglishBaselineTranslations();
    const missingKeys = MUST_TRANSLATE_KEYS.filter(
      (key) => !(key in enTranslations),
    );

    expect(missingKeys).toEqual([]);
  });

  // 【補足】ロシア語辞書 ru.js が en.js の全キーを網羅していること、および複数形を含む具体的な訳
  // （'{{count}} extensions' → '5 расширений'）が正しく適用されることを確認する。
  it('covers every English locale key in ru', async () => {
    const enTranslations = await loadEnglishBaselineTranslations();
    const localePath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'locales',
      'ru.js',
    );
    const ruTranslations =
      (
        (await import(pathToFileURL(localePath).href)) as {
          default?: TranslationDict;
        }
      ).default ?? {};
    const missingKeys = Object.keys(enTranslations).filter(
      (key) => !(key in ruTranslations),
    );

    expect(missingKeys).toEqual([]);
    expect(ruTranslations['Copied to clipboard']).toBe(
      'Скопировано в буфер обмена',
    );
    await setLanguageAsync('ru');
    expect(t('{{count}} extensions', { count: '5' })).toBe('5 расширений');
  });

  // 【補足】/fork の文字列が必須キー一覧に登録されていること。
  it('requires translation coverage for /fork user-facing strings', () => {
    expect(MUST_TRANSLATE_KEYS).toEqual(
      expect.arrayContaining([...FORK_COMMAND_REQUIRED_KEYS]),
    );
  });

  // 【補足】/pr の文字列が必須キー一覧に登録されていること。
  it('requires translation coverage for /pr user-facing strings', () => {
    expect(MUST_TRANSLATE_KEYS).toEqual(
      expect.arrayContaining([...PR_COMMAND_REQUIRED_KEYS]),
    );
  });

  // 【補足】英語以外の各言語で、必須キーの翻訳結果がキー（英語原文）と同じになっていないこと。
  // t() は訳が無いとキーをそのまま返すため、「t(key) === key」なら翻訳漏れとみなす。
  it.each(NON_ENGLISH_LANGUAGES)(
    'does not fall back to English for required keys in %s',
    async (language) => {
      await setLanguageAsync(language.code);

      const untranslated = MUST_TRANSLATE_KEYS.filter((key) => t(key) === key);

      expect(untranslated).toEqual([]);
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );

  // 【補足】各言語で代表的なスラッシュコマンド（/language, /mcp, /plan など）とサブコマンドの説明文が
  // 英語原文のままになっていないこと。コマンドの description は getter で現在言語の訳を返す想定【推測】。
  it.each(NON_ENGLISH_LANGUAGES)(
    'translates built-in command descriptions in %s',
    async (language) => {
      await setLanguageAsync(language.code);

      const extensionSubcommands = new Map(
        (extensionsCommand.subCommands ?? []).map((command) => [
          command.name,
          command.description,
        ]),
      );

      expect(languageCommand.description).not.toBe(
        'View or change the language setting',
      );
      expect(mcpCommand.description).not.toBe('Open MCP management dialog');
      expect(planCommand.description).not.toBe(
        'Switch to plan mode or exit plan mode',
      );
      expect(approvalModeCommand.description).not.toBe(
        'View or change the approval mode for tool usage',
      );
      expect(arenaCommand.description).not.toBe('Manage Arena sessions');
      expect(advisorCommand.description).not.toBe(
        'Get a second opinion on the current conversation from a reviewer model',
      );
      expect(btwCommand.description).not.toBe(
        'Ask a quick side question without affecting the main conversation',
      );
      expect(extensionsCommand.description).not.toBe('Manage extensions');
      expect(extensionSubcommands.get('manage')).not.toBe(
        'Manage installed extensions',
      );
      expect(extensionSubcommands.get('install')).not.toBe(
        'Install an extension from a git repo or local path',
      );
      expect(extensionSubcommands.get('explore')).not.toBe(
        'Open extensions page in your browser',
      );
      expect(memoryCommand.description).not.toBe('Open the memory manager.');
      expect(rememberCommand.description).not.toBe(
        'Save a durable memory to the memory system.',
      );
      expect(statuslineCommand.description).not.toBe(
        "Set up Qwen Code's status line UI",
      );
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );

  // 【補足】strictParity の言語（zh, zh-TW）では、BuiltinCommandLoader で読み込んだ全組み込みコマンドの説明文を
  // 英語版と比較し、1 つも英語と同じ（＝翻訳漏れ）になっていないこと。
  // 1) 英語で読み込んで「パス → 説明」の表を作る 2) 対象言語で読み込み直す 3) 説明が同一のものを列挙する。
  it.each(STRICT_PARITY_NON_ENGLISH_LANGUAGES)(
    'does not fall back to English for any built-in command description in strict-parity locale %s',
    async (language) => {
      const loader = new BuiltinCommandLoader(null);

      await setLanguageAsync('en');
      const englishDescriptions = new Map(
        flattenCommandDescriptions(
          await loader.loadCommands(new AbortController().signal),
        ).map(({ path, description }) => [path, description]),
      );

      await setLanguageAsync(language.code);
      const fallbackDescriptions = flattenCommandDescriptions(
        await loader.loadCommands(new AbortController().signal),
      )
        .filter(
          ({ path, description }) =>
            englishDescriptions.get(path) === description,
        )
        .map(({ path }) => path);

      expect(fallbackDescriptions).toEqual([]);
    },
    SLOW_LOCALE_TEST_TIMEOUT_MS,
  );
});
