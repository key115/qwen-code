/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentStatus,
  ArenaSessionStatus,
  type ArenaManager,
  type ArenaAgentResult,
  type Config,
} from '@qwen-code/qwen-code-core';
import { renderWithProviders } from '../../../test-utils/render.js';
import { ArenaSelectDialog } from './ArenaSelectDialog.js';

// 【補足】このファイルの役割:
// - ./ArenaSelectDialog.tsx（Arena 完了後に「どのエージェントの変更を採用するか」を選ぶダイアログ）の
//   キー操作テスト。p=簡易プレビュー、d=詳細 diff、Esc=閉じるだけ、x=全破棄、Enter=採用。
// - ArenaManager / Config は本物を使わず、ファイル末尾の createDialogHarness() で必要なメソッドだけを
//   持つモックを作る（`as unknown as ArenaManager` で型を合わせる。Java の Mockito で
//   インターフェースをモック化するのに近い）。
// - キー入力は stdin.write() で生の文字列を送る（'\x1B' = Esc、'\r' = Enter）。
//   入力処理は非同期に反映されるので waitFor() で条件が満たされるまで待ってから検証する。
// - 先頭の `@vitest-environment jsdom` は @testing-library/react の waitFor を使うための指定。

describe('ArenaSelectDialog', () => {
  // 【補足】p キーで選択中エージェントの簡易プレビュー（approachSummary）、d キーで
  // 詳細 diff（git diff の本文）に表示が切り替わることを確認する。
  it('toggles quick preview and detailed diff for the highlighted agent', async () => {
    const { manager, config } = createDialogHarness();

    const { lastFrame, stdin } = renderWithProviders(
      <ArenaSelectDialog
        manager={manager}
        config={config}
        addItem={vi.fn()}
        closeArenaDialog={vi.fn()}
      />,
    );

    stdin.write('p');
    await waitFor(() => {
      expect(lastFrame()).toContain('Quick Preview · model-1');
    });
    expect(lastFrame()).toContain('Updated the auth implementation inline.');

    stdin.write('d');
    await waitFor(() => {
      expect(lastFrame()).toContain('Detailed Diff · model-1');
    });
    expect(lastFrame()).toContain('diff --git a/src/auth.ts b/src/auth.ts');
  });

  // 【補足】Esc は「とりあえず閉じる」だけ。変更の適用（applyAgentResult）も、worktree などの
  // 後片付け（cleanupArenaRuntime）もしないことを確認する。後で /arena から選び直せるようにするため。
  // cleanupArenaRuntime は Config 型では通常のメソッドなので、vi.fn() として扱うためにキャストしている。
  it('closes without applying or cleaning up when Escape is pressed', async () => {
    const { manager, config, closeArenaDialog, applyAgentResult } =
      createDialogHarness();
    const cleanupArenaRuntime = config.cleanupArenaRuntime as ReturnType<
      typeof vi.fn
    >;

    const { stdin } = renderWithProviders(
      <ArenaSelectDialog
        manager={manager}
        config={config}
        addItem={vi.fn()}
        closeArenaDialog={closeArenaDialog}
      />,
    );

    stdin.write('\x1B');

    await waitFor(() => {
      expect(closeArenaDialog).toHaveBeenCalledTimes(1);
    });
    expect(applyAgentResult).not.toHaveBeenCalled();
    expect(cleanupArenaRuntime).not.toHaveBeenCalled();
  });

  // 【補足】x は「全結果を破棄」。cleanupArenaRuntime(true)（true = 強制的に片付け）が呼ばれ、
  // ダイアログが閉じ、どのエージェントの変更も作業ディレクトリへ適用されないことを確認する。
  it('discards results without applying changes when x is pressed', async () => {
    const { manager, config, closeArenaDialog, applyAgentResult } =
      createDialogHarness();
    const cleanupArenaRuntime = config.cleanupArenaRuntime as ReturnType<
      typeof vi.fn
    >;

    const { stdin } = renderWithProviders(
      <ArenaSelectDialog
        manager={manager}
        config={config}
        addItem={vi.fn()}
        closeArenaDialog={closeArenaDialog}
      />,
    );

    stdin.write('x');

    await waitFor(() => {
      expect(cleanupArenaRuntime).toHaveBeenCalledWith(true);
    });
    expect(closeArenaDialog).toHaveBeenCalledTimes(1);
    expect(applyAgentResult).not.toHaveBeenCalled();
  });

  // 【補足】Enter で選択中（先頭の model-1）の変更を適用し、ダイアログを閉じ、その後に
  // Arena 資源を片付ける、という一連の流れを確認する。片付けは適用の await 後に行われるため
  // 2 回目の waitFor で待っている。
  it('applies the highlighted successful agent when Enter is pressed', async () => {
    const { manager, config, closeArenaDialog, applyAgentResult } =
      createDialogHarness();
    const cleanupArenaRuntime = config.cleanupArenaRuntime as ReturnType<
      typeof vi.fn
    >;

    const { stdin } = renderWithProviders(
      <ArenaSelectDialog
        manager={manager}
        config={config}
        addItem={vi.fn()}
        closeArenaDialog={closeArenaDialog}
      />,
    );

    stdin.write('\r');

    await waitFor(() => {
      expect(applyAgentResult).toHaveBeenCalledWith('model-1');
    });
    expect(closeArenaDialog).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(cleanupArenaRuntime).toHaveBeenCalledWith(true);
    });
  });

  // 【補足】失敗（FAILED）したエージェントは採用候補にできない（選択不可項目）。Enter を押しても
  // 何も起きないことを確認する。「呼ばれないこと」は waitFor では待てないので、
  // setTimeout(0) で 1 tick だけイベントループを進めてから「呼ばれていない」ことを検証している。
  it('ignores Enter when the highlighted agent is not selectable', async () => {
    const failedAgent = createAgentResult({
      agentId: 'model-1',
      status: AgentStatus.FAILED,
    });
    const { manager, config, closeArenaDialog, applyAgentResult } =
      createDialogHarness([failedAgent]);
    const cleanupArenaRuntime = config.cleanupArenaRuntime as ReturnType<
      typeof vi.fn
    >;

    const { stdin } = renderWithProviders(
      <ArenaSelectDialog
        manager={manager}
        config={config}
        addItem={vi.fn()}
        closeArenaDialog={closeArenaDialog}
      />,
    );

    stdin.write('\r');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(applyAgentResult).not.toHaveBeenCalled();
    expect(closeArenaDialog).not.toHaveBeenCalled();
    expect(cleanupArenaRuntime).not.toHaveBeenCalled();
  });
});

// 【補足】テスト用の「ハーネス（harness: 試験用の組み立て一式）」を作る。
// - result: ArenaManager.getResult() が返すセッション結果（IDLE = 全エージェント終了済み）。
// - manager: ダイアログが使う getResult / getAgentStates / getAgentState / applyAgentResult だけを持つモック。
//   applyAgentResult は成功（{ success: true }）を返す Promise にしている。
// - config: getArenaManager() で上記 manager を返し、cleanupArenaRuntime は何もせず解決する。
//   getChatRecordingService は undefined（会話記録は行わない）。
// 戻り値の各モックを、テスト側で「呼ばれたか」の検証に使う。
function createDialogHarness(agents = [createAgentResult()]) {
  const result = {
    sessionId: 'arena-1',
    task: 'Update auth',
    status: ArenaSessionStatus.IDLE,
    agents,
    startedAt: 1,
    wasRepoInitialized: false,
  };

  const applyAgentResult = vi.fn().mockResolvedValue({ success: true });
  const manager = {
    getResult: vi.fn(() => result),
    getAgentStates: vi.fn(() =>
      agents.map((agent) => ({
        agentId: agent.agentId,
        model: agent.model,
        status: agent.status,
        stats: agent.stats,
      })),
    ),
    getAgentState: vi.fn((agentId: string) =>
      agents.find((agent) => agent.agentId === agentId),
    ),
    applyAgentResult,
  } as unknown as ArenaManager;

  const config = {
    getArenaManager: () => manager,
    cleanupArenaRuntime: vi.fn().mockResolvedValue(undefined),
    getChatRecordingService: () => undefined,
  } as unknown as Config;

  return {
    manager,
    config,
    closeArenaDialog: vi.fn(),
    applyAgentResult,
  };
}

// 【補足】エージェント 1 体分の結果（ArenaAgentResult）を作るファクトリ。agentId と status だけ
// 差し替え可能で、他は固定値（worktree 情報、統計、src/auth.ts を 1 行変えた diff など）。
// 引数の `{ ... } = {}` は分割代入＋既定値で、引数を省略しても動く（Java のオーバーロードの代わり）。
function createAgentResult({
  agentId = 'model-1',
  status = AgentStatus.IDLE,
}: {
  agentId?: string;
  status?: AgentStatus;
} = {}): ArenaAgentResult {
  return {
    agentId,
    model: { modelId: agentId, authType: 'openai' },
    status,
    worktree: {
      id: `worktree-${agentId}`,
      name: agentId,
      path: `/tmp/${agentId}`,
      branch: `arena/${agentId}`,
      isActive: true,
      createdAt: 1,
    },
    stats: {
      rounds: 1,
      totalTokens: 1000,
      inputTokens: 700,
      outputTokens: 300,
      durationMs: 2000,
      toolCalls: 2,
      successfulToolCalls: 2,
      failedToolCalls: 0,
    },
    diff: `diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1 +1 @@
-old
+new`,
    diffSummary: {
      files: [{ path: 'src/auth.ts', additions: 1, deletions: 1 }],
      additions: 1,
      deletions: 1,
    },
    modifiedFiles: ['src/auth.ts'],
    approachSummary: 'Updated the auth implementation inline.',
    startedAt: 1,
  };
}
