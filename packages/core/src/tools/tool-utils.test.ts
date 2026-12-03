/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-utils.ts の isToolEnabled(toolName, coreTools, excludeTools) の単体テスト。
// isToolEnabled は設定の coreTools（使ってよいツールの許可リスト）と excludeTools（除外リスト）から、
// あるツールを有効にするかを判定する関数で、packages/cli/src/config/config.ts から呼ばれる。
// ツールは「正式名（例: run_shell_command）」「表示名（例: Shell）」「クラス名（例: ShellTool）」
// 「改名前の旧名（エイリアス）」など複数の名前で指定できるため、どの書き方でも同じツールに一致すること、
// および除外リストが許可リストより優先されることを確認する。
import { expect, describe, it } from 'vitest';
import { isToolEnabled } from './tool-utils.js';
import { ToolNames } from './tool-names.js';

describe('isToolEnabled', () => {
  // 【補足】coreTools が未指定（undefined）なら「全ツール許可」扱いになり、除外されていなければ有効。
  it('enables tool when coreTools is undefined and tool is not excluded', () => {
    expect(isToolEnabled(ToolNames.SHELL, undefined, undefined)).toBe(true);
  });

  // 【補足】除外リストに正式名（ToolNames.SHELL の実体 'run_shell_command'）を書けば無効になる。
  it('disables tool when excluded by canonical tool name', () => {
    expect(
      isToolEnabled(ToolNames.SHELL, undefined, ['run_shell_command']),
    ).toBe(false);
  });

  // 【補足】許可リストは表示名（'Shell'）でも、クラス名（'ShellTool'）でも指定できる。
  it('enables tool when explicitly listed by display name', () => {
    expect(isToolEnabled(ToolNames.SHELL, ['Shell'], undefined)).toBe(true);
  });

  it('enables tool when explicitly listed by class name', () => {
    expect(isToolEnabled(ToolNames.SHELL, ['ShellTool'], undefined)).toBe(true);
  });

  // 【補足】バンドル（minify）などで先頭にアンダースコアが付いたクラス名でも一致することを確認する【推測】。
  it('supports class names with leading underscores', () => {
    expect(isToolEnabled(ToolNames.SHELL, ['__ShellTool'], undefined)).toBe(
      true,
    );
  });

  // 【補足】改名前の旧ツール名（grep の旧名 'search_file_content'）や旧表示名（glob の旧名 'FindFiles'）でも、
  // 既存ユーザーの設定が壊れないよう一致させる。
  it('enables tool when coreTools contains a legacy tool name alias', () => {
    expect(
      isToolEnabled(ToolNames.GREP, ['search_file_content'], undefined),
    ).toBe(true);
  });

  it('enables tool when coreTools contains a legacy display name alias', () => {
    expect(isToolEnabled(ToolNames.GLOB, ['FindFiles'], undefined)).toBe(true);
  });

  // 【補足】表示名を 'TodoWrite' → 'TodoList' に改名した後も、旧名が許可・除外の両方で効くことを確認する。
  it('keeps the pre-rename TodoWrite display name working as a legacy alias', () => {
    // The display name was renamed from 'TodoWrite' to 'TodoList'; existing
    // coreTools/excludeTools configs that reference the old name must still
    // resolve via ToolDisplayNamesMigration.
    // 表示名は 'TodoWrite' から 'TodoList' に改名された。旧名を参照している既存の
    // coreTools/excludeTools 設定も、ToolDisplayNamesMigration（表示名の移行表）経由で引き続き解決されなければならない。
    expect(isToolEnabled(ToolNames.TODO_WRITE, ['TodoWrite'], undefined)).toBe(
      true,
    );
    expect(isToolEnabled(ToolNames.TODO_WRITE, undefined, ['TodoWrite'])).toBe(
      false,
    );
  });

  // 【補足】許可リストの 'Shell(git status)' のような「引数を限定したパターン」でも、ツール自体は有効として登録する。
  // （どの引数を許すかの細かい判定は実行時の権限チェック側で行う【推測】。）
  it('enables tool when coreTools contains an argument-specific pattern', () => {
    expect(
      isToolEnabled(ToolNames.SHELL, ['Shell(git status)'], undefined),
    ).toBe(true);
  });

  // 【補足】coreTools が指定されていて、そこに含まれないツールは無効になる（許可リスト方式）。
  it('disables tool when not present in coreTools', () => {
    expect(isToolEnabled(ToolNames.SHELL, ['Edit'], undefined)).toBe(false);
  });

  it('uses legacy display name aliases when excluding tools', () => {
    expect(isToolEnabled(ToolNames.GREP, undefined, ['SearchFiles'])).toBe(
      false,
    );
  });

  // 【補足】除外リストの引数限定パターン 'Shell(git status)' はツール全体の除外とはみなさない。
  // 特定のコマンドだけ禁止したいのにシェルツールごと消えてしまう、という事故を防ぐため。
  it('does not treat argument-specific exclusions as matches', () => {
    expect(
      isToolEnabled(ToolNames.SHELL, undefined, ['Shell(git status)']),
    ).toBe(true);
  });

  // 【補足】許可リストと除外リストの両方に載っている場合は、除外が優先される。
  it('considers excludeTools even when tool is explicitly enabled', () => {
    expect(isToolEnabled(ToolNames.SHELL, ['Shell'], ['ShellTool'])).toBe(
      false,
    );
  });
});
