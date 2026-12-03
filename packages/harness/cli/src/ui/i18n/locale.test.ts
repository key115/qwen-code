/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectSystemUiLocale,
  isUiLanguagePreference,
  normalizeUiLanguagePreference,
  resolveUiLocale,
} from './locale.js';

// 【補足】このファイルの役割: UI 表示言語の決定ロジックを検証する。
// - resolveUiLocale(設定値, 環境変数, OS の言語?): 設定 ui.language（'en' / 'zh-CN' / 'auto' / 未設定）
//   から実際に使うロケールを決める（本体は packages/harness/core/src/i18n/ui-locale.ts、locale.ts が再エクスポート）。
// - detectSystemUiLocale(platform, env, runCommand): macOS/Windows で OS の表示言語をコマンドで取得する。
//   runCommand を注入できるので、テストでは実際に OS コマンドを実行せず偽の出力を返して検証する。
// 現在サポートする UI ロケールは 'en' と 'zh-CN' の 2 つだけで、中国語系はすべて 'zh-CN' に寄せる。

describe('UI locale resolution', () => {
  // 【補足】Intl.DateTimeFormat などへの vi.spyOn を各テスト後に元へ戻し、他テストへ影響させない。
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s に第 1 要素が入る。
  // 明示的に言語を指定した場合は、環境変数 LANG が何であっても指定値が勝つことを検証。
  // `as const` は配列をリテラル型のタプルとして扱わせ、引数の型を 'zh-CN' | 'en' に絞るため。
  it.each([
    ['zh-CN', 'zh-CN'],
    ['en', 'en'],
  ] as const)('uses the explicit %s preference', (preference, expected) => {
    expect(resolveUiLocale(preference, { LANG: 'en_US.UTF-8' })).toBe(expected);
  });

  // 【補足】'auto' のとき、ターミナルの環境変数（LANG=en_US）より OS の表示言語（zh-Hans-CN）を優先する。
  // 'zh-Hans-CN'（簡体字・中国）のような BCP 47 形式も 'zh-CN' に正規化されることも併せて確認。
  it('prefers the system UI language over the terminal locale for auto', () => {
    expect(
      resolveUiLocale(
        'auto',
        { LANG: 'en_US.UTF-8' },
        'zh-Hans-CN',
      ),
    ).toBe('zh-CN');
  });

  // 【補足】設定が未指定なら、環境変数や OS が中国語でも英語。'auto' と未指定は別扱いである点が重要。
  it('defaults to English when the setting is omitted', () => {
    expect(resolveUiLocale(undefined, { LANG: 'zh_CN.UTF-8' }, 'zh-CN')).toBe(
      'en',
    );
    expect(normalizeUiLanguagePreference(undefined)).toBe('en');
  });

  // 【補足】OS の言語が取れない場合は環境変数を LC_ALL → LC_MESSAGES → LANG の順（POSIX の慣例）で見る。
  // LC_ALL=zh_TW（繁体字・台湾）が最優先され、それも 'zh-CN' に寄せられることを検証。
  it('uses the documented environment precedence when system detection fails', () => {
    expect(
      resolveUiLocale(
        'auto',
        {
          LC_ALL: 'zh_TW.UTF-8',
          LC_MESSAGES: 'en_US.UTF-8',
          LANG: 'en_US.UTF-8',
        },
      ),
    ).toBe('zh-CN');
  });

  // 【補足】優先度の高い変数が空文字や空白だけなら「未設定」とみなして次の変数（LANG）へ進むことを検証。
  it('ignores empty higher-priority environment values', () => {
    expect(
      resolveUiLocale(
        'auto',
        {
          LC_ALL: '',
          LC_MESSAGES: '   ',
          LANG: 'zh_CN.UTF-8',
        },
      ),
    ).toBe('zh-CN');
  });

  // 【補足】香港の繁体字（zh-Hant-HK）でも、サポート対象が簡体字だけなので 'zh-CN' になる。
  it('maps every Chinese locale to Simplified Chinese', () => {
    expect(
      resolveUiLocale('auto', { LANG: 'zh-Hant-HK' }),
    ).toBe('zh-CN');
  });

  // 【補足】環境変数が 1 つも無い場合の最終手段として、JavaScript 実行環境の Intl API の既定ロケールを使う。
  // vi.spyOn で Intl.DateTimeFormat を差し替え、resolvedOptions().locale が 'zh-SG' を返すよう偽装している。
  it('uses Intl when locale environment variables are absent', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(
      () =>
        ({
          resolvedOptions: () => ({ locale: 'zh-SG' }),
        }) as Intl.DateTimeFormat,
    );

    expect(resolveUiLocale('auto', {})).toBe('zh-CN');
  });

  // 【補足】未対応の値（'fr'）は英語にフォールバックし、型ガード isUiLanguagePreference も false を返す。
  // settings.json の手書きミスで UI が壊れないための防御。
  it('falls back to English for invalid settings', () => {
    expect(resolveUiLocale('fr', { LANG: 'zh_CN.UTF-8' })).toBe('en');
    expect(normalizeUiLanguagePreference('fr')).toBe('en');
    expect(isUiLanguagePreference('fr')).toBe(false);
  });

  // 【補足】macOS の検出を検証する。
  //   1. `defaults read -g AppleLanguages` の出力（plist 風のリスト）から先頭の言語を取り出す
  //   2. リストが空 '(\n)' の場合は `defaults read -g AppleLocale` の値（'zh_CN'）を使う
  // 2 つ目のモックは引数の最後（args.at(-1)）でどちらのコマンドかを見分けて出力を返し分けている。
  // Parameters<typeof f>[2] は「関数 f の第 3 引数の型」を取り出すユーティリティ型。
  it('reads the first macOS display language and falls back to AppleLocale', () => {
    const readPreferredLanguage = vi.fn(() => '(\n    "zh-Hans-CN",\n    "en-CN"\n)');
    expect(detectSystemUiLocale('darwin', {}, readPreferredLanguage)).toBe(
      'zh-Hans-CN',
    );
    expect(readPreferredLanguage).toHaveBeenCalledOnce();

    const readAppleLocale: Parameters<typeof detectSystemUiLocale>[2] = vi.fn(
      (_executable, args) =>
        args.at(-1) === 'AppleLocale' ? 'zh_CN' : '(\n)',
    );
    expect(detectSystemUiLocale('darwin', {}, readAppleLocale)).toBe('zh_CN');
  });

  // 【補足】Windows では SystemRoot から組み立てた PowerShell の絶対パスで (Get-UICulture).Name を
  // 実行することを、呼び出し引数まで含めて検証する。
  it('reads the Windows UI culture from the system PowerShell', () => {
    const runCommand = vi.fn(() => 'zh-CN');

    expect(
      detectSystemUiLocale(
        'win32',
        { SystemRoot: 'C:\\Windows' },
        runCommand,
      ),
    ).toBe('zh-CN');
    expect(runCommand).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-UICulture).Name',
      ],
    );
  });

  // 【補足】セキュリティ上の検証: SystemRoot が無いとき PATH 上の powershell を探して実行しない
  // （偽の実行ファイルを掴まされるのを防ぐ）。コマンドは一度も呼ばれず undefined が返る。
  it('does not resolve PowerShell from PATH when SystemRoot is unavailable', () => {
    const runCommand = vi.fn();

    expect(detectSystemUiLocale('win32', {}, runCommand)).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
  });
});
