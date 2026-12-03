/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useTaskRegistryState / useTaskRegistryVersion フック（useTaskRegistryState.ts）の単体テスト。
// TaskRegistry（@qwen-code/core）はバックグラウンドで動くシェルコマンドやサブエージェントなどのタスク一覧を管理するクラス。
// これらのフックはレジストリの変更を購読して UI を再描画させるもので、
// Composer.tsx や SubagentGroupDisplay.tsx、useConversationContent.tsx から使われる。
// 検証の主眼は「変化がなければ同じオブジェクト参照を返す（無駄な再描画を防ぐ）」「変化したら更新される」の 2 点。
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  TaskRegistry,
  type BashUnifiedTask,
} from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import {
  useTaskRegistryState,
  useTaskRegistryVersion,
} from './useTaskRegistryState.js';

// 【補足】テスト用に、実行中のバックグラウンド bash タスク（type: 'local_bash'）を 1 件作るヘルパー。
// id は 'b-1' のような形式で、数字部分を executionId として流用している。
function createBashTask(id: string, startTime: number): BashUnifiedTask {
  return {
    id,
    type: 'local_bash',
    status: 'running',
    description: 'background command',
    startTime,
    notified: false,
    executionId: Number(id.replace('b-', '')),
    completionBehavior: 'notify',
    command: 'echo test',
    isBackgrounded: true,
    output: '',
  };
}

describe('useTaskRegistryState', () => {
  // 【補足】レジストリが変わっていなければ、再描画しても state とその tasks 配列が「同じ参照」のままであることを確認する。
  // toBe は Java の == と同じく参照の同一性を比べる。参照が毎回変わると、それを依存配列に持つ
  // useMemo / useEffect が毎回再実行され、描画コストが無駄に増える。
  it('keeps derived state references stable when the registry has not changed', async () => {
    const registry = new TaskRegistry();
    registry.register(createBashTask('b-1', 1));

    const { result, rerender, unmount } = await renderHook(() =>
      useTaskRegistryState(registry),
    );

    const state = result.current;
    const tasks = result.current.tasks;

    rerender();

    expect(result.current).toBe(state);
    expect(result.current.tasks).toBe(tasks);
    unmount();
  });

  // 【補足】描画後にタスクを登録すると、フックが変更通知を受けて tasks と runningCount（実行中件数）が更新されることを確認する。
  it('refreshes derived state when registry tasks change', async () => {
    const registry = new TaskRegistry();
    const { result, unmount } = await renderHook(() =>
      useTaskRegistryState(registry),
    );

    act(() => {
      registry.register(createBashTask('b-1', 1));
    });

    expect(result.current.tasks).toHaveLength(1);
    expect(result.current.runningCount).toBe(1);
    unmount();
  });

  // 【補足】useTaskRegistryVersion は中身ではなく「変更回数を表す番号（version）」だけを返す軽量版。
  // タスクが変わると番号が増え、利用側はこの番号を依存配列に入れて再計算のきっかけにする。
  it('increments version when a viewed task changes', async () => {
    const registry = new TaskRegistry();
    const { result, unmount } = await renderHook(() =>
      useTaskRegistryVersion(registry),
    );
    const initialVersion = result.current;

    act(() => {
      registry.register(createBashTask('b-1', 1));
    });

    expect(result.current).toBeGreaterThan(initialVersion);
    unmount();
  });
});
