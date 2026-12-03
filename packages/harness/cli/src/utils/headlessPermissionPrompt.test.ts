/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_REMOTE_WORKER,
  isRemoteWorkerMode,
} from '@qwen-code/core';
import { getHeadlessPermissionPromptMode } from './headlessPermissionPrompt.js';

// 【補足】このファイルの役割: headlessPermissionPrompt.ts の getHeadlessPermissionPromptMode() のテスト。
// この関数は非対話（headless）モードで、ツール実行の許可確認（permission prompt）を
// 「どの経路で外部に問い合わせるか」を決める。主な経路は次のとおり:
//   - stdio: 標準入出力の制御プロトコル経由で SDK などの親プロセスに問い合わせる
//   - 名前付きツール（--permission-prompt-tool=xxx）: MCP ツール等に問い合わせる
//   - リモートワーカーモード: 外部のワーカー基盤が許可判断を担う
// 判定を誤ると、許可確認がどこにも届かずツールが永久に待つ / 勝手に拒否される、といった不具合になる。

describe('getHeadlessPermissionPromptMode', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】各行は [SDK エントリポイント, permissionPromptTool, 期待する installStdioPermissionHandler,
  //   期待する namedPermissionPromptTool]。
  //   - sdk-ts かつ prompt 未指定: SDK が canUseTool コールバックを設定していないので、
  //     stdio の許可ハンドラは登録しない（権限 Hook に判断を任せる）。
  //   - sdk-ts かつ 'stdio'（大文字小文字は無視）: SDK がコールバックを宣言しているので登録する。
  //   - 'permission_check' のような名前付きツール: stdio 経路は使わず、そのツール名を返す。
  //   - SDK 以外（entrypoint が空）: stream-json 入力なら stdio ハンドラを登録する。
  // 下のテスト名（中国語）は「権限チャネルは SDK のコールバック宣言に従う」という意味。
  it.each([
    ['sdk-ts', undefined, false, undefined],
    ['sdk-ts', 'stdio', true, undefined],
    ['sdk-ts', 'StDiO', true, undefined],
    ['sdk-ts', 'permission_check', false, 'permission_check'],
    ['', undefined, true, undefined],
  ] as const)(
    '权限通道遵循 SDK 回调声明：entrypoint=%s prompt=%s',
    (entrypoint, permissionPromptTool, installStdioPermissionHandler, namedPermissionPromptTool) => {
      vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, entrypoint);
      vi.stubEnv(ENV_REMOTE_WORKER, '');

      expect(getHeadlessPermissionPromptMode({
        inputFormat: 'stream-json',
        permissionPromptTool,
      })).toEqual({
        useStdioPermissionPrompt: namedPermissionPromptTool === undefined,
        installStdioPermissionHandler,
        namedPermissionPromptTool,
        hasExternalPermissionHandler: true,
      });
    },
  );

  it('treats branded remote worker mode as an external permission handler', () => {
    // 【補足】リモートワーカーモード（ENV_REMOTE_WORKER=1）では、入力形式が text でも
    // 外部の許可ハンドラが存在するものとして扱う（＝ローカルで勝手に拒否しない）ことを確認。
    vi.stubEnv(ENV_REMOTE_WORKER, '1');

    expect(isRemoteWorkerMode()).toBe(true);
    expect(
      getHeadlessPermissionPromptMode({
        inputFormat: 'text',
      }).hasExternalPermissionHandler,
    ).toBe(true);
  });
});
