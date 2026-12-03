/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SHELL_SCRIPT, runQwen, shellRan } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: 設定ファイルの hooks.PreToolUse（ツール実行前フック）が新しい CLI でも
// 働くかを確認する E2E 互換テスト。runQwen()（helpers/run-qwen.ts）が隔離環境で CLI を起動する。

// 【補足】matcher に一致するツールの実行前に「stderr へ blocked を出して終了コード 2 で終わる」コマンドを
// 走らせる設定を作る。フックが終了コード 2 を返すと、そのツール呼び出しはブロックされる約束。
const blockShell = (matcher: string) => ({
  hooks: {
    PreToolUse: [
      {
        matcher,
        hooks: [{ type: 'command', command: 'echo blocked >&2; exit 2' }],
      },
    ],
  },
});

describe('PreToolUse hooks', () => {
  // 【補足】--yolo（自動承認）でも Bash に一致するフックがあればシェルは実行されない。
  // ブロックはツール単位の拒否であり、CLI 全体はエラーにならず終了コード 0 で終わる。
  it('[H-HOOK-PreToolUse] a hook matching Bash blocks the shell', async () => {
    const r = await runQwen({
      args: ['--yolo', '-p', 'go'],
      settings: blockShell('Bash'),
      model: SHELL_SCRIPT,
    });
    expect(r.exitCode).toBe(0);
    expect(shellRan(r)).toBe(false);
  });
});
