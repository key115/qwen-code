/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentTool } from './subagent-tool.js';
import type { AgentRegistry } from './registry/agentRegistry.js';
import type { LocalAgentDefinition } from './types.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { testProviderModel } from '../test-utils/model-resolution.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { ENV_MAX_CONCURRENT_SUBAGENTS } from '../config/brand.js';

// 【補足】このファイルの役割: Agent ツール（subagent-tool.ts の AgentTool）でサブエージェントのモデル解決が
// 失敗したとき、確保済みの「同時実行スロット」（TaskRegistry.tryAcquireAgentSlot()）が確実に解放されることを検証する。
// スロットが解放されずに残ると、失敗が重なるたびに上限が埋まり、以後サブエージェントが一切起動できなくなる
// （リーク）。それを防ぐための回帰テスト。

describe('Agent model resolution failure cleanup', () => {
  // 【補足】it.each で 2 つの失敗パターンを同じ手順で検証する（%s にパターン名が入る）:
  //   - 'ambiguous': 指定モデル名 'target' が大文字小文字違いの 2 モデル（Target / TARGET）に一致し、一意に決まらない
  //   - 'catalog unavailable': モデル一覧の取得（listModels）自体が例外になる
  it.each(['ambiguous', 'catalog unavailable'])(
    'releases the acquired slot after %s and admits another invocation',
    async (failure) => {
      const config = makeFakeConfig();
      const manager = config.getModelProviderManager();
      const first = testProviderModel('Target');
      // 【補足】vi.spyOn でモデルプロバイダー管理クラスの listModels を差し替え、失敗状況を人工的に作る。
      const listModels = vi.spyOn(manager, 'listModels');
      if (failure === 'ambiguous') {
        listModels.mockResolvedValue([first, { ...first, key: 'TARGET' }]);
      } else {
        listModels.mockRejectedValue(new Error('catalog unavailable'));
      }
      const definition: LocalAgentDefinition = {
        kind: 'local',
        name: 'review',
        description: 'Review changes',
        modelConfig: { model: 'target' },
        promptConfig: { systemPrompt: 'Review changes' },
      };
      // 【補足】AgentRegistry のうちテストで使うメソッドだけを持つスタブ。
      // `as unknown as 型` は TypeScript の二段キャストで、型チェックを意図的に回避する（Java の強制キャストに近い）。
      const agents = {
        getDefinition: () => definition,
        getAllDefinitions: () => [definition],
        getAllAgentNames: () => ['review'],
      } as unknown as AgentRegistry;
      const taskRegistry = new TaskRegistry();
      // Leave one slot available: this models concurrent work already in flight.
      // 空きスロットを 1 つだけ残す: すでに別の処理が並行実行中である状況を再現する。
      // 【補足】上限 2 のうち 1 つを先に確保しておく。tryAcquireAgentSlot() は解放用関数を返す（`!` は undefined でないと断言する非 null アサーション）。
      const limit = 2;
      vi.stubEnv(ENV_MAX_CONCURRENT_SUBAGENTS, String(limit));
      const existingRelease = taskRegistry.tryAcquireAgentSlot(limit)!;
      const context = {
        config,
        taskRegistry,
        toolRegistry: {
          getAllToolNames: () => [],
          hasToolEnabled: () => false,
        },
      } as unknown as AgentLoopContext;
      const invocation = new AgentTool(agents, context).build({
        prompt: 'Review changes',
        description: 'Review changes',
        subagent_type: 'review',
      });
      // 【補足】検証の流れ:
      //   1. execute() がモデル解決エラーで reject されること
      //   2. スロット使用数が事前確保分の 1 に戻っている（失敗した呼び出しの分が解放済み）こと
      //   3. タスクが TaskRegistry に残っていないこと
      //   4. 改めてスロットを確保できる（= 別の呼び出しを受け入れられる）こと
      // finally で事前確保スロットの解放・設定の破棄・環境変数の復元を必ず行う。
      try {
        await expect(
          invocation.execute(new AbortController().signal),
        ).rejects.toThrow(failure);

        expect(taskRegistry.getConcurrentAgentSlotCount()).toBe(1);
        expect(taskRegistry.size()).toBe(0);
        const nextRelease = taskRegistry.tryAcquireAgentSlot(limit);
        expect(nextRelease).toBeTypeOf('function');
        nextRelease?.();
      } finally {
        existingRelease();
        taskRegistry.clear();
        await config.dispose();
        vi.unstubAllEnvs();
      }
    },
  );
});
