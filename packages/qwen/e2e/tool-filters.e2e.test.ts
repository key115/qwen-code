/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply, toolNames } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { SHELL_SCRIPT, runQwen, shellRan } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: 旧 CLI（0.28）のツール絞り込みフラグ（--exclude-tools / --core-tools /
// --allowed-tools）が、新しいツール名（Bash, Read, ...）で使えるかを確認する E2E 互換テスト。
// toolNames() はモデルへのリクエストに含まれるツール宣言の名前一覧を返す（helpers/fake-model.ts）。
// 【補足】pending(名前, 今日の失敗パターン, 契約) は helpers/pending.ts の「未実装の互換項目」用ヘルパー。
// 契約が今日と同じ理由で失敗している間だけ通り、実装されたら赤になる（そのとき it に書き換える）。

// The 0.28 flag names stay; tool names are the new ones (Bash, Read, ...).
// 0.28 tool names are rejected, see rejected.e2e.test.ts.
// 0.28 のフラグ名はそのまま残し、ツール名は新しいもの（Bash, Read, ...）を使う。
// 0.28 のツール名は拒否される（rejected.e2e.test.ts を参照）。
describe('0.28 tool filter flags', () => {
  // 【補足】--exclude-tools Bash でモデルに提示するツールから Bash が消えること。
  pending(
    '[H-ARG-exclude-tools][H-PERM-tool-filters] --exclude-tools Bash removes the shell',
    [/unknown option '--exclude-tools'/],
    async () => {
      const r = await runQwen({
        args: ['--exclude-tools', 'Bash', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      expect(r.model.requests[0]).toBeDefined();
      expect(toolNames(r.model.requests[0]!)).not.toContain('Bash');
    },
  );

  // 【補足】--core-tools Read で提示するツールが Read だけになること。
  pending(
    '[H-ARG-core-tools][H-PERM-tool-filters] --core-tools Read offers only that tool',
    [/unknown option '--core-tools'/],
    async () => {
      const r = await runQwen({
        args: ['--core-tools', 'Read', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      expect(toolNames(r.model.requests[0]!)).toEqual(['Read']);
    },
  );

  // 【補足】--allowed-tools Bash は「Bash を承認なしで実行してよい」の意味。-p のヘッドレスでもシェルが実行される。
  it('[H-ARG-allowed-tools][H-PERM-tool-filters] --allowed-tools Bash runs the shell without asking', async () => {
    const r = await runQwen({
      args: ['--allowed-tools', 'Bash', '-p', 'go'],
      model: SHELL_SCRIPT,
    });
    expect(r.exitCode).toBe(0);
    expect(shellRan(r)).toBe(true);
  });
});
