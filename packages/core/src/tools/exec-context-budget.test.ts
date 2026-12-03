/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode, Config } from '../config/config.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from '../core/coreToolScheduler.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ExecTool } from './exec.js';
import { ToolNames } from './tool-names.js';
import { ToolRegistry } from './tool-registry.js';

// 【補足】このファイルの役割: exec ツール（コードモード、exec.ts）の出力が「コンテキスト予算」
// （truncateToolOutputThreshold / toolOutputBatchBudget によるツール出力の切り詰め）に
// 不当に削られないことを、モックではない本物の CoreToolScheduler（core/coreToolScheduler.ts）を通して検証する。
// exec のスクリプト内から入れ子で呼んだ skill ツールの本文を text() で明示的に返したとき、
// その本文がそのままモデルへ届くことを確認する。

describe('exec context output budget', () => {
  // 【補足】検証内容: 約 18,000 文字のスキル本文を exec 経由で返しても、
  //  1. ツール呼び出しが success で完了する
  //  2. スキルが指定した modelOverride（モデル切り替え）が exec の結果に引き継がれる
  //  3. functionResponse の output が本文と完全一致する（切り詰め・要約・内部構造 toolResults の混入なし）
  // これが崩れると、スキルの指示がモデルに届かずスキル機能が事実上動かなくなる。
  it('delivers an explicitly emitted skill body through the real scheduler', async () => {
    const config = new Config({
      cwd: '/tmp',
      targetDir: '/tmp',
      model: 'test',
      embeddingModel: 'test',
      sandbox: undefined,
      debugMode: false,
      userMemory: '',
      memoryFileCount: 0,
      // 【補足】YOLO = 承認確認なしで全ツールを実行するモード。テストで確認ダイアログを待たないため。
      approvalMode: ApprovalMode.YOLO,
      codeModeOnly: true,
      disableAllHooks: true,
      truncateToolOutputThreshold: 200_000,
      toolOutputBatchBudget: 200_000,
    });
    // 【補足】本物の ToolRegistry を作り、config.getToolRegistry() がそれを返すよう spyOn で差し替える。
    // exec 内部の入れ子呼び出しがこのレジストリからツールを引くため。
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const body = 'Skill instructions that must reach the model. '.repeat(400);
    // 【補足】skill ツールはモックで置き換え、長い本文と modelOverride を返すだけにする。
    registry.registerTool(
      new MockTool({
        name: ToolNames.SKILL,
        execute: async () => ({
          llmContent: [{ text: body }],
          returnDisplay: 'Loaded skill',
          modelOverride: 'skill-model',
        }),
      }),
    );
    registry.registerTool(new ExecTool(config));
    // 【補足】onAllToolCallsComplete に渡すコールバック。全ツール呼び出し完了時に結果配列で呼ばれる。
    // vi.fn<型>() はジェネリクスで関数シグネチャを指定したモック関数（Java の Mockito mock に近い）。
    const completed = vi
      .fn<(calls: CompletedToolCall[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: completed,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
    });
    // 【補足】モデルが exec を呼んだ状況を再現する。source はスクリプト内で tools.skill() を呼び、
    // その output を text() で明示的に出力する JavaScript。
    await scheduler.schedule(
      {
        callId: 'exec-long-skill',
        name: ToolNames.EXEC,
        args: {
          source: 'text((await tools.skill({ skill: "long-skill" })).output);',
        },
        isClientInitiated: false,
        prompt_id: 'long-skill-prompt',
      },
      new AbortController().signal,
    );
    // 【補足】スケジューラは非同期に実行するので、完了コールバックが呼ばれるまでポーリングで待つ。
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    const result = completed.mock.calls[0][0][0];
    expect(result.status).toBe('success');
    expect(result.response.modelOverride).toBe('skill-model');
    const output =
      result.response.responseParts[0].functionResponse?.response?.['output'];
    expect(typeof output).toBe('string');
    expect(output).toBe(body);
    expect(output).not.toContain('toolResults');
  });
});
