/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ManagedPackageContributions } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { preflightManagedExtensionPackage } from './managed-extension-preflight.js';

// 【補足】このファイルの役割: managed-extension-preflight.ts の preflightManagedExtensionPackage() の単体テスト。
// 拡張機能パッケージ有効化前の静的点検（コマンドを実行せずに実行ファイル・スクリプトの存在を確認）を、
// 一時ディレクトリに作った実ファイルで検証する。

// 【補足】貢献物（contributions）が空のパッケージ。各ケースでは `...empty` で複製し、検査したい項目だけ上書きする。
const empty: ManagedPackageContributions = {
  skills: [],
  commands: [],
  agents: [],
  context: [],
  mcpServers: {},
  hooks: {},
  settings: [],
};
// 【補足】1 つのテストで以下を順に検証する:
// 1. MCP サーバーの command（node 本体）と引数のスクリプト probe.js が存在 → 合格、動的コマンド 0 件。
//    probe.js は実行されると例外を投げる内容なので、合格したこと自体が「実行していない」証拠になる。
// 2. probe.js を削除すると、引数のスクリプトが読めないので失敗（reject）する。
// 3. PATH 上に存在しないインタプリタ名は 'unavailable' を含むエラーで失敗する。
// 4. パイプを含むフックコマンド（`echo dynamic | cat`）は静的に検査できないため、失敗にはせず
//    dynamicCommands として 1 件数える。
it('checks target executables and package scripts without executing code, while reporting dynamic dependency boundaries', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-preflight-'));
  try {
    const script = path.join(root, 'probe.js');
    await fs.writeFile(script, 'throw new Error("must not execute")');
    const contribution = {
      ...empty,
      mcpServers: { test: { command: process.execPath, args: [script] } },
    };
    await expect(
      preflightManagedExtensionPackage(contribution, root, root, {
        PATH: '/usr/bin:/bin',
      }),
    ).resolves.toEqual({ dynamicCommands: 0 });
    await fs.rm(script);
    await expect(
      preflightManagedExtensionPackage(contribution, root, root, {}),
    ).rejects.toThrow();
    await expect(
      preflightManagedExtensionPackage(
        {
          ...empty,
          mcpServers: { bad: { command: 'missing-extension-interpreter-123' } },
        },
        root,
        root,
        { PATH: root },
      ),
    ).rejects.toThrow('unavailable');
    await expect(
      preflightManagedExtensionPackage(
        {
          ...empty,
          hooks: {
            PreToolUse: [
              { hooks: [{ type: 'command', command: 'echo dynamic | cat' }] },
            ],
          },
        },
        root,
        root,
        { PATH: '/usr/bin:/bin' },
      ),
    ).resolves.toEqual({ dynamicCommands: 1 });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
