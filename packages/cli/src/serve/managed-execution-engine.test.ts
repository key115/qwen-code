/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-execution-engine.ts の createManagedExecutionEngine() の単体テスト。
// エンジンの evaluate() が、選択（selection）に含まれるワークスペースについて互換性評価
// （config/managed-compatibility.ts）を行い、Managed で動かせない理由を 'deferred' として返すことを確認する。
// 'deferred' は「Managed は見送り、Legacy で動かす」という意味（session-execution-engine-selector.ts が参照）。
import { describe, expect, it } from 'vitest';
import type { BridgeExecutionSelection } from '@qwen-code/acp-bridge/bridgeOptions';
import { createManagedExecutionEngine } from './managed-execution-engine.js';

// 【補足】新規セッション起動（operation: 'spawn'）の選択オブジェクトを最小限の項目で作るヘルパー。
// 実際の型にはもっと多くの項目があるため `as` で型を合わせている（テスト用の簡略化）。
function spawnSelection(workspaceCwd: string): BridgeExecutionSelection {
  return {
    daemonOwnedStandalone: false,
    operation: 'spawn',
    request: { workspaceCwd },
  } as BridgeExecutionSelection;
}

describe('createManagedExecutionEngine', () => {
  // 【補足】信頼されていない（workspaceTrusted: false）ワークスペースでは Managed を見送ることを検証。
  // evaluate が実際に selection の workspaceCwd を使って互換性評価を呼んでいることの確認にもなる。
  it('evaluates the compatibility of the workspace the selector names', async () => {
    const engine = createManagedExecutionEngine({
      legacy: {},
      host: {
        workspaceCwd: process.cwd(),
        workspaceTrusted: false,
        environment: {},
        forwardedArgs: [],
        hasLiveMcpServers: () => false,
      },
    });

    await expect(
      engine.evaluate(spawnSelection(process.cwd())),
    ).resolves.toEqual({
      status: 'deferred',
      reason: 'the workspace is not trusted',
    });
  });

  // 【補足】稼働中のランタイムに MCP サーバーが後から追加されている（hasLiveMcpServers が true）間は、
  // 信頼済みワークスペースでも Managed を見送ることを検証。Managed 側はその MCP サーバーを
  // 引き継げないため、Legacy に留めないとツールが消えたように見えてしまう【推測】。
  it('keeps a session out of Managed while the runtime holds an added MCP server', async () => {
    const engine = createManagedExecutionEngine({
      legacy: {},
      host: {
        workspaceCwd: process.cwd(),
        workspaceTrusted: true,
        environment: {},
        forwardedArgs: [],
        hasLiveMcpServers: () => true,
      },
    });

    await expect(
      engine.evaluate(spawnSelection(process.cwd())),
    ).resolves.toEqual({
      status: 'deferred',
      reason: 'MCP servers were added to the running workspace',
    });
  });
});
