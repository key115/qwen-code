/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commandStyleText.ts の単体テスト。
// ユーザーの入力が「/clear のようなスラッシュコマンド」なのか、「/Users/me/... のようなパスを含む普通の文章」なのかを判定する。
// 誤判定するとパスを含む質問がコマンドとして処理されてしまう（またはその逆）ため重要。
// 呼び出し元: cli パッケージの ui/hooks/slashCommandProcessor.ts、ui/components/Composer.tsx など。
// 判定の優先順位: 登録済みコマンド > 実在するルート直下のパス > 字句的（文字の形での）判定。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import {
  isCommandStyleUserPromptText,
  isPathLikeCommandStyleText,
  isSlashCommandStyleUserPromptText,
} from './commandStyleText.js';

// 【補足】node:fs の existsSync をモックし、「/tmp が実在するか」をテストごとに切り替える（既定は存在しない）。
// vi.mocked() はモック関数としての型を付けるためのヘルパー（実行時は何もしない）。
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => false),
}));

const mockedExistsSync = vi.mocked(existsSync);

describe('commandStyleText', () => {
  beforeEach(() => {
    mockedExistsSync.mockReset();
    mockedExistsSync.mockReturnValue(false);
  });

  // 【補足】ネストした絶対パス（/Users/me/... や /etc/hosts）やコード風のコメント（// や /*）はコマンドではなく普通の文章扱い。
  it('treats nested absolute paths and comments as plain text', () => {
    expect(isSlashCommandStyleUserPromptText('/Users/me/project 这里面有啥')).toBe(
      false,
    );
    expect(isSlashCommandStyleUserPromptText('/etc/hosts')).toBe(false);
    expect(isSlashCommandStyleUserPromptText('// comment')).toBe(false);
    expect(isSlashCommandStyleUserPromptText('/* comment */')).toBe(false);
  });

  // 【補足】/tmp のように 1 セグメントでも実在するルート直下のパスで、コマンド一覧の読み込み（discovery）が完了していれば、パスとみなす。
  it('treats an existing root entry as a path after discovery settles', () => {
    mockedExistsSync.mockReturnValue(true);

    expect(isPathLikeCommandStyleText('/tmp 里面有什么')).toBe(true);
    expect(
      isSlashCommandStyleUserPromptText('/tmp 里面有什么', {
        commandCatalogReady: true,
      }),
    ).toBe(false);
  });

  // 【補足】コマンド一覧の読み込み中は、/tmp がコマンドかパスか確定できないので、安全側としてコマンド候補扱いにする。
  it('keeps an existing root entry command-like while discovery is pending', () => {
    mockedExistsSync.mockReturnValue(true);

    expect(
      isSlashCommandStyleUserPromptText('/tmp', {
        commandCatalogReady: false,
      }),
    ).toBe(true);
  });

  // 【補足】同名の登録済みコマンドがあれば、パスが実在してもコマンドが優先される。
  it('gives a registered command precedence over an existing root path', () => {
    mockedExistsSync.mockReturnValue(true);

    expect(
      isSlashCommandStyleUserPromptText('/tmp', {
        isKnownCommand: true,
        commandCatalogReady: true,
      }),
    ).toBe(true);
  });

  // 【補足】/clear のような既知コマンドだけでなく、未知のコマンド形の入力や "/" 単体もコマンド扱い（「不明なコマンド」とエラー表示するため）。
  it('keeps known and unknown command-shaped input command-like', () => {
    expect(isSlashCommandStyleUserPromptText('/clear')).toBe(true);
    expect(isSlashCommandStyleUserPromptText('/unknown value')).toBe(true);
    expect(isSlashCommandStyleUserPromptText('/')).toBe(true);
  });

  // 【補足】非 ASCII 名のカスタムコマンドは、読み込み完了後はコマンド一覧で判定する（未登録なら普通の文章）。
  // 読み込み中はコマンド候補として扱う。
  it('lets the loaded catalog resolve custom names before lexical fallback', () => {
    expect(
      isSlashCommandStyleUserPromptText('/中文命令', {
        commandCatalogReady: false,
      }),
    ).toBe(true);
    expect(
      isSlashCommandStyleUserPromptText('/中文命令', {
        isKnownCommand: true,
        commandCatalogReady: true,
      }),
    ).toBe(true);
    expect(
      isSlashCommandStyleUserPromptText('/中文命令', {
        commandCatalogReady: true,
      }),
    ).toBe(false);
  });

  // 【補足】"?" で始まるコマンド（?help）はパス判定のルールを適用しない。isCommandStyleUserPromptText では
  // "/" 始まりのパス（/etc/hosts）はコマンドではないことも確認する。
  it('supports question-mark commands without applying path rules', () => {
    expect(isCommandStyleUserPromptText('?help')).toBe(true);
    expect(isCommandStyleUserPromptText('?/etc/hosts')).toBe(true);
    expect(isCommandStyleUserPromptText('/etc/hosts')).toBe(false);
    expect(isCommandStyleUserPromptText('hello')).toBe(false);
  });
});
