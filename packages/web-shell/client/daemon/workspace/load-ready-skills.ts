/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonWorkspaceRuntimeStatus,
  DaemonWorkspaceSkillsStatus,
  WorkspaceDaemonClient,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ワークスペースのランタイムで Skills が「準備完了（ready）」になるまで待ち、
// その時点のランタイムの Skill 一覧を取得するヘルパー関数を提供する。
// 呼び出し元: client/App.tsx と client/daemon/session/DaemonSessionProvider.tsx（loadReadyWorkspaceSkills を呼ぶ）。
// React に依存しない純粋な非同期関数なので、フックの外からも使える。

// 【補足】引数:
//   - client: runtimeStatus と workspaceRuntimeSkills だけを持つクライアント（Pick で必要なメソッドに絞り、テストで差し替えやすくする）。
//   - initialRuntime: 呼び出し時点で分かっているランタイム状態。
//   - cancelled: 呼び出し側が中断したかを返す関数（AbortSignal の代わりの簡易キャンセル手段）。
// 処理の流れ:
//   1. ランタイムが生きていて Skills が 'starting' の間、runtimeStatus() を再取得し、まだ starting なら 1 秒待つ（ポーリング）。
//   2. 中断・ランタイム停止・Skills が ready でない・Skills のエポックがランタイムのエポックと不一致なら undefined を返す。
//   3. Skill 一覧を取得し、中断されておらず、初期化済みで同じエポックのものなら返す。それ以外は undefined。
// エポック（runtimeEpoch）の一致確認により、待っている間にランタイムが再起動した場合の古い一覧を返さない。
export async function loadReadyWorkspaceSkills(
  client: Pick<
    WorkspaceDaemonClient,
    'runtimeStatus' | 'workspaceRuntimeSkills'
  >,
  initialRuntime: DaemonWorkspaceRuntimeStatus,
  cancelled: () => boolean,
): Promise<DaemonWorkspaceSkillsStatus | undefined> {
  let runtime = initialRuntime;
  while (
    !cancelled() &&
    runtime.runtimeLive &&
    runtime.capabilities?.skills?.state === 'starting'
  ) {
    runtime = await client.runtimeStatus();
    if (runtime.capabilities?.skills?.state === 'starting') {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  const skills = runtime.capabilities?.skills;
  if (
    cancelled() ||
    !runtime.runtimeLive ||
    skills?.state !== 'ready' ||
    skills.runtimeEpoch !== runtime.runtimeEpoch
  ) {
    return undefined;
  }
  const status = await client.workspaceRuntimeSkills();
  return !cancelled() &&
    status.initialized &&
    status.runtimeEpoch === runtime.runtimeEpoch
    ? status
    : undefined;
}
