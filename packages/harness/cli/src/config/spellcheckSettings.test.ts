/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runLogger } from '@qwen-code/core';
import type { Settings, SettingsFile } from './settings.js';
import {
  resetSpellcheckSettingsWarningsForTesting,
  resolveSpellcheckSettings,
  type SpellcheckSettingsSource,
} from './spellcheckSettings.js';

// 【補足】このファイルの役割: ./spellcheckSettings.ts の resolveSpellcheckSettings() のテスト。
// spellcheck 設定は外部コマンド（hunspell / ispell など）を起動するため、通常の設定と違い
// - 信頼できる層（flag / user）だけを読み、project / local は無視する
// - フィールド単位でマージせず、優先度の高い 1 ブロックを丸ごと採用する
// - 辞書名（language）にパス文字列などが入っていたら捨てる
// というセキュリティ重視の規則になっている。その規則と、無視した理由を runLogger.debug で
// 1 回だけ知らせる挙動を検証する。本番の呼び出し元は ui/hooks/useSpellcheckHighlights.ts。

// 【補足】`Settings['spellcheck']` はインデックスアクセス型（Settings 型の spellcheck プロパティの型を取り出す）。
type SpellcheckBlock = Settings['spellcheck'];

// 【補足】テスト用ヘルパー。file() は spellcheck ブロックだけを持つ設定ファイルを、
// source() は 4 層（user / project / local / flag）をまとめた入力を組み立てる。
function file(spellcheck?: SpellcheckBlock): SettingsFile {
  return {
    path: '/somewhere/settings.json',
    settings: (spellcheck === undefined ? {} : { spellcheck }) as Settings,
    originalSettings: {} as Settings,
  };
}

function source(scopes: {
  user?: SpellcheckBlock;
  project?: SpellcheckBlock;
  local?: SpellcheckBlock;
  flag?: SpellcheckBlock;
}): SpellcheckSettingsSource {
  return {
    user: file(scopes.user),
    project: file(scopes.project),
    local: file(scopes.local),
    flag: file(scopes.flag),
  };
}

describe('resolveSpellcheckSettings', () => {
  // 【補足】警告は「1 回だけ出す」ためにモジュール内で記憶されているので、テストごとにリセットする。
  beforeEach(() => {
    resetSpellcheckSettingsWarningsForTesting();
    vi.restoreAllMocks();
  });

  // 【補足】何も設定しなければ無効・checker は 'auto'（既定値）になる。
  it('is off when nothing is configured', () => {
    expect(resolveSpellcheckSettings(source({}))).toEqual({
      enabled: false,
      checker: 'auto',
      language: undefined,
      color: undefined,
    });
  });

  it('reads the user block', () => {
    const resolved = resolveSpellcheckSettings(
      source({
        user: {
          enabled: true,
          checker: 'hunspell',
          language: 'en_GB',
          color: '#ff0000',
        },
      }),
    );
    expect(resolved).toEqual({
      enabled: true,
      checker: 'hunspell',
      language: 'en_GB',
      color: '#ff0000',
    });
  });

  // 【補足】flag 層にブロックがあれば user 層の値は一切混ざらない（enabled / language も引き継がない）。
  it('takes the flag block whole, not merged with the user block', () => {
    const resolved = resolveSpellcheckSettings(
      source({
        user: { enabled: true, checker: 'hunspell', language: 'en_GB' },
        // A flag block that says nothing about `enabled` is still the block
        // that applies, so spell checking is off.
        // フラグのブロックに `enabled` がなくても、そのブロック全体を
        // 採用するため、スペルチェックは無効になる。
        flag: { checker: 'ispell' },
      }),
    );
    expect(resolved.enabled).toBe(false);
    expect(resolved.checker).toBe('ispell');
    expect(resolved.language).toBeUndefined();
  });

  // 【補足】リポジトリに同梱され得る project / local 層の設定では、起動するプログラムを
  // 選ばせない（クローンしただけで任意コマンドが実行される経路を塞ぐ）ことを確認する。
  it('ignores a block in project settings', () => {
    const resolved = resolveSpellcheckSettings(
      source({
        project: { enabled: true, checker: 'ispell' },
        local: { enabled: true, checker: 'ispell' },
      }),
    );
    expect(resolved.enabled).toBe(false);
    expect(resolved.checker).toBe('auto');
  });

  it('ignores project settings even alongside a user block', () => {
    const resolved = resolveSpellcheckSettings(
      source({
        user: { enabled: true },
        project: { checker: 'ispell', language: 'de_DE' },
      }),
    );
    expect(resolved.checker).toBe('auto');
    expect(resolved.language).toBeUndefined();
  });

  // 【補足】無視された project ブロックについて、デバッグログで理由を説明するが、
  // 何度解決しても 1 回しか出さない（ログが毎回あふれないように）ことを確認する。
  // vi.spyOn(...).mockImplementation(() => {}) でログ出力自体は抑止しつつ呼び出しを記録する。
  it('says so once when a block that cannot apply is present', () => {
    const debug = vi.spyOn(runLogger, 'debug').mockImplementation(() => {});
    const input = source({ project: { enabled: true } });

    resolveSpellcheckSettings(input);
    resolveSpellcheckSettings(input);

    const messages = debug.mock.calls.map((call) => String(call[0]));
    expect(messages.filter((m) => m.includes('project settings'))).toHaveLength(
      1,
    );
  });

  // 【補足】user で enabled: true にしたのに flag 層のブロックで覆い隠された場合、
  // 「なぜ有効にならないのか」を 'does not apply' を含むログで説明する。
  it('explains an `enabled: true` that a higher block masked', () => {
    const debug = vi.spyOn(runLogger, 'debug').mockImplementation(() => {});

    resolveSpellcheckSettings(
      source({ user: { enabled: true }, flag: { checker: 'ispell' } }),
    );

    const messages = debug.mock.calls.map((call) => String(call[0]));
    expect(messages.some((m) => m.includes('does not apply'))).toBe(true);
  });

  it('stays quiet for someone who simply turned it off', () => {
    const debug = vi.spyOn(runLogger, 'debug').mockImplementation(() => {});

    resolveSpellcheckSettings(source({ user: { enabled: false } }));

    expect(debug).not.toHaveBeenCalled();
  });

  // 【補足】language は外部コマンドの引数になるため、'../../etc/passwd' のようなパスは
  // 辞書名として不正とみなして捨てる（機能自体は有効のまま）。
  it('drops a language that is not a plain dictionary name', () => {
    const resolved = resolveSpellcheckSettings(
      source({ user: { enabled: true, language: '../../etc/passwd' } }),
    );
    expect(resolved.language).toBeUndefined();
    expect(resolved.enabled).toBe(true);
  });

  it('falls back to auto when no checker is named', () => {
    const resolved = resolveSpellcheckSettings(
      source({ user: { enabled: true } }),
    );
    expect(resolved.checker).toBe('auto');
  });
});
