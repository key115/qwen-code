/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-task-tools.ts の createLiveTaskTools() の単体テスト。
// Live 音声会話から別タスク（スレッド）を操作するための 5 つのツール
// （list_threads / read_thread / wait_threads / send_message_to_thread / create_thread、
// 名前一覧は @qwen-code/acp-bridge/bridgeOptions の LIVE_TASK_TOOL_NAMES）を生成する。
// 実処理は渡された execute 関数（Session.ts がデーモン側のタスク操作へ中継する）に委譲する。
import { describe, expect, it, vi } from 'vitest';
import {
  createLiveTaskTools,
  LIVE_TASK_TOOL_NAMES,
} from './live-task-tools.js';

describe('createLiveTaskTools', () => {
  it('registers exactly the five Codex Live task operations', () => {
    // 【補足】ツールが過不足なく 5 つで順序も名前一覧と一致し、create_thread / wait_threads の説明文に
    // 振る舞いを左右する重要な文言が含まれていることを確認する。
    const tools = createLiveTaskTools(vi.fn());
    expect(tools.map((tool) => tool.name)).toEqual(LIVE_TASK_TOOL_NAMES);
    expect(
      tools.find((tool) => tool.name === 'create_thread')?.description,
    ).toContain('The active Live conversation is not that separate task');
    expect(
      tools.find((tool) => tool.name === 'wait_threads')?.description,
    ).toContain('does not mean that a task failed');
  });

  it('uses the trusted app-task permission path and forwards the request', async () => {
    // 【補足】先頭のツール（list_threads）が既定権限 'allow' で、引数をそのまま execute に渡し、
    // 結果を JSON 文字列として llmContent に返すことを確認する。
    const execute = vi.fn(async (name, params) => ({ name, params }));
    const tool = createLiveTaskTools(execute)[0]!;
    const invocation = tool.build({ limit: 3 });

    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');
    const result = await invocation.execute(new AbortController().signal);

    expect(execute).toHaveBeenCalledWith('list_threads', { limit: 3 });
    expect(JSON.parse(String(result.llmContent))).toEqual({
      name: 'list_threads',
      params: { limit: 3 },
    });
  });

  it('returns an observation timeout as a completed tool result', async () => {
    // 【補足】wait_threads が timedOut: true を返してもエラー扱いにせず、通常の結果として
    // スナップショット全体をモデルに返すことを確認する（`!` は非 null アサーション）。
    const execute = vi.fn(async () => ({
      timedOut: true,
      wake: null,
      polls: [{ status: 'running' }],
    }));
    const tool = createLiveTaskTools(execute).find(
      (candidate) => candidate.name === 'wait_threads',
    )!;

    const result = await tool
      .build({ targets: [{ threadId: 'task-1', hostId: 'local' }] })
      .execute(new AbortController().signal);

    expect(JSON.parse(String(result.llmContent))).toEqual({
      timedOut: true,
      wake: null,
      polls: [{ status: 'running' }],
    });
  });
});
