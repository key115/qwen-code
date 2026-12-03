/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer, useEffect, useMemo } from 'react';
import type { TaskRegistry, UnifiedTask } from '@qwen-code/core';

// 【補足】このファイルの役割: core の TaskRegistry（packages/harness/core/src/tasks/task-registry.ts。
// バックグラウンドで動くサブエージェントやシェルなどの「タスク」を一元管理するレジストリ）の変化を、
// React の再描画に結びつけるフック群。TaskRegistry は React の外にあるイベント発行オブジェクト（EventEmitter）なので、
// イベントを購読して「何か変わった」ことをカウンター（version）の更新で React に知らせる。
// 呼び出し元: useTaskRegistryVersion は ui/components/Composer.tsx、SubagentGroupDisplay.tsx、
// ui/hooks/useConversationContent.tsx など。useTaskRegistryState は ui/AppContainer.tsx。

// 【補足】tasks: パネルに表示するタスク一覧（開始時刻の新しい順）。runningCount: 実行中のタスク数。
export interface TaskRegistryState {
  tasks: UnifiedTask[];
  runningCount: number;
}

// 【補足】空の値を定数として共有するのは、毎回 [] や {} を新しく作ると参照が変わり、
// それを依存値にしているコンポーネントが無駄に再描画されるため。
const EMPTY_TASKS: UnifiedTask[] = [];
const EMPTY_STATE: TaskRegistryState = { tasks: EMPTY_TASKS, runningCount: 0 };

/**
 * React hook that subscribes to TaskRegistry events and returns a monotonically
 * increasing version number. Components can depend on the version when they
 * need to read a specific task directly from the registry.
 */
// TaskRegistry のイベントを購読し、単調増加するバージョン番号を返す React フック。
// 特定のタスクをレジストリから直接読むコンポーネントは、この番号を依存値に使える。
export function useTaskRegistryVersion(registry: TaskRegistry | null): number {
  // 【補足】useReducer を「呼ぶたびに 1 増えるカウンター」として使っている。refresh() を呼ぶと再描画が起きる。
  // refresh は React が同一性を保証する関数なので、イベントの登録・解除にそのまま使える。
  const [version, refresh] = useReducer((c: number) => c + 1, 0);

  useEffect(() => {
    if (!registry) return;

    registry.on('task_registered', refresh);
    registry.on('task_updated', refresh);
    registry.on('task_removed', refresh);

    // 【補足】購読開始前に登録済みだったタスクも反映されるよう、購読直後に一度更新する。
    refresh();

    // 【補足】クリーンアップで購読を解除する。解除しないとアンマウント後もイベントが届き、メモリリークの原因になる。
    return () => {
      registry.off('task_registered', refresh);
      registry.off('task_updated', refresh);
      registry.off('task_removed', refresh);
    };
  }, [registry, refresh]);

  return version;
}

/**
 * React hook that subscribes to TaskRegistry events and returns reactive state.
 */
// TaskRegistry のイベントを購読し、変更を反映した状態を返す React フック。
export function useTaskRegistryState(
  registry: TaskRegistry | null,
): TaskRegistryState {
  const version = useTaskRegistryVersion(registry);

  // Only surface backgrounded tasks. Foreground agents register in the
  // registry for lifecycle tracking but should never appear in the panel.
  // バックグラウンドに移したタスクだけを表示する。
  // フォアグラウンドのエージェントもライフサイクルの追跡用にレジストリに登録するが、パネルには表示しない。
  const tasks = useMemo(
    () => {
      // `version` intentionally invalidates this memo when TaskRegistry emits.
      // TaskRegistry がイベントを発行したら、意図的に version を使ってこのメモ化結果を無効にする。
      // 【補足】`void version;` は値を読むだけで何もしない文。依存配列に version を入れても本体で使っていないと
      // lint（react-hooks/exhaustive-deps）が「不要な依存」と警告するため、意図的に参照している。
      void version;
      if (!registry) return EMPTY_TASKS;
      return registry
        .all()
        // 【補足】'isBackgrounded' in t は「t にそのプロパティがあるか」を調べる演算子（型ガードとしても働く）。
        // プロパティを持たない種類のタスクは常に表示し、持つもの（エージェント）は isBackgrounded が true のものだけ表示する。
        .filter((t) => !('isBackgrounded' in t) || t.isBackgrounded)
        .sort((a, b) => b.startTime - a.startTime);
    },
    [registry, version],
  );
  const runningCount = useMemo(
    () => {
      // `version` intentionally invalidates this memo when TaskRegistry emits.
      // TaskRegistry がイベントを発行したら、意図的に version を使ってこのメモ化結果を無効にする。
      void version;
      return registry?.runningCount() ?? 0;
    },
    [registry, version],
  );

  return useMemo(
    () => (registry ? { tasks, runningCount } : EMPTY_STATE),
    [registry, tasks, runningCount],
  );
}
