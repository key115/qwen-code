/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * goal 能力组：`setGoal` / `setGoalMaxTurns` / `getGoal` / `clearGoal` / `resumeGoal`。
 *
 * 入参是宿主归一后的产品语义值，返回产品语义结果，失败抛 `ThreadCapabilityError`；错误文本
 * 与 wire 一致、不带 code。goal manager 是模块级单槽，一律显式按 `session.sessionId` 解析。
 *
 * 日本語
 * goal の機能グループ: `setGoal` / `setGoalMaxTurns` / `getGoal` / `clearGoal` / `resumeGoal`。
 *
 * 引数はホストが正規化したプロダクト上の値で、戻り値もプロダクト上の結果。失敗時は
 * `ThreadCapabilityError` を投げる。エラー文言は wire と一致させ、code は付けない。goal manager は
 * モジュール単位の単一スロットなので、常に `session.sessionId` で明示的に解決する。
 *
 * 【補足】このファイルの役割: goal（ユーザーが設定する長期目標。達成まで自動でターンを続ける
 * 「goal loop」を駆動する）を SDK から操作する機能群。ThreadSession（threadSession.ts）から委譲される。
 * goal の状態管理本体は core の GoalManager（Config.getGoalManager()）、wire 向けスナップショットへの
 * 変換は utils/goalControlProtocol.ts が担う。
 */

import {
  enqueue,
  GoalStatus,
  renderObjectiveUpdatedSteering,
} from '@qwen-code/core';
import {
  buildGoalSnapshot,
  isSdkGoalStatus,
  toGoalStatus,
} from '../../../utils/goalControlProtocol.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadGoalResult } from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

/**
 * 写入 / 更新 goal，返回快照，并在空闲会话上以 kickoff turn 启动 goal loop。
 *
 * 运行中 Turn 的 objective 被改时，往该 Turn 的 mid-turn 队列注入一条 objective_updated
 * steering，否则模型会把静默改动当成注入而拒答。续跑交给会话的 `continueGoalIfIdle`；
 * 回包是 goal 快照，不被 kickoff 阻塞。校验失败抛 `invalid objective/status/credits_budget`。
 *
 * 日本語
 * goal を書き込み / 更新してスナップショットを返し、アイドル中のセッションでは開始ターン（kickoff turn）で
 * goal loop を起動する。
 *
 * 実行中のターンの objective（目的）が変更された場合、そのターンのターン途中キューに objective_updated
 * の誘導メッセージ（steering）を注入する。さもないとモデルは黙って変わった内容を（プロンプト）注入と
 * みなして回答を拒否してしまう。続行はセッションの `continueGoalIfIdle` に任せる。応答は goal の
 * スナップショットで、kickoff にブロックされない。検証に失敗したら
 * `invalid objective/status/credits_budget` を投げる。
 */
export async function setGoal(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  goal: {
    objective?: string;
    status?: string;
    creditsBudget?: number | null;
    customContext?: Readonly<Record<string, string>>;
  },
): Promise<ThreadGoalResult> {
  const objective = goal.objective;
  if (objective !== undefined && typeof objective !== 'string') {
    throw new ThreadCapabilityError('invalid objective');
  }
  const status = goal.status;
  if (status !== undefined && !isSdkGoalStatus(status)) {
    throw new ThreadCapabilityError('invalid status');
  }
  const creditsBudget = goal.creditsBudget;
  if (
    creditsBudget !== undefined &&
    creditsBudget !== null &&
    typeof creditsBudget !== 'number'
  ) {
    throw new ThreadCapabilityError('invalid credits_budget');
  }

  try {
    // 全局单例：goal manager 是模块级单槽，按 sessionId 驱逐重建，并发会话会互相丢态；
    // 显式按本会话 sessionId 解析，避免落到进程级 config。
    //
    // 日本語
    // グローバルシングルトン: goal manager はモジュール単位の単一スロットで、sessionId が変わると
    // 追い出して作り直すため、並行セッション同士で状態を失い合う。このセッションの sessionId で
    // 明示的に解決し、プロセス単位の config に落ちないようにする。
    const manager = session.requireConfig().getGoalManager();
    const previousGoal = manager.getGoal();
    manager.setGoal({
      objective,
      status: status !== undefined ? toGoalStatus(status) : undefined,
      creditsBudget,
      customContext: goal.customContext,
    });

    const current = manager.getGoal();

    // active goal 在运行中的 turn 里被改 objective 时，注入一条 objective_updated steering，
    // 否则模型在下次 goal_state reminder 会把静默改动当成注入而拒答。
    //
    // 日本語
    // 有効な goal の objective が実行中のターン内で変更されたら objective_updated の誘導メッセージを
    // 注入する。さもないとモデルは次の goal_state リマインダーで、黙って変わった内容を注入とみなして
    // 回答を拒否してしまう。
    // 【補足】objectivePivoted は「同じ goal（id 同一）のまま objective だけが変わった」ことを表す。
    const objectivePivoted =
      objective !== undefined &&
      previousGoal !== null &&
      current !== null &&
      previousGoal.id === current.id &&
      previousGoal.objective !== current.objective;
    if (
      objectivePivoted &&
      current?.status === GoalStatus.Active &&
      session.isTurnRunning()
    ) {
      // 全局单例：命令队列是模块级数组，不 stamp sessionId 的命令会被任意会话捡走，
      // 因此显式 stamp 本会话，只注入本会话正在跑的 turn。
      //
      // 日本語
      // グローバルシングルトン: コマンドキューはモジュール単位の配列で、sessionId を刻印しないコマンドは
      // どのセッションにも拾われ得る。そのためこのセッションを明示的に刻印し、このセッションで実行中の
      // ターンにだけ注入する。
      enqueue({
        prompt: renderObjectiveUpdatedSteering(current),
        commandMode: 'prompt',
        priority: 'next',
        isMeta: true,
        sessionId: session.sessionId,
      });
    }

    // 空闲时立即用 kickoff turn 启动；result 已出但 turn 仍在收尾时由会话登记 pending，
    // 真正空闲后补启动一次。
    //
    // 日本語
    // アイドルなら即座に開始ターンで起動する。result は出たがターンがまだ後処理中ならセッションが
    // pending を登録し、本当にアイドルになった後に 1 回だけ追加で起動する。
    session.continueGoalIfIdle();

    return { goal: current ? buildGoalSnapshot(current) : null };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_goal failed',
    );
  }
}

/**
 * 设置 goal loop 的最大轮数；`null` 表示恢复默认上限（不是「不限」）。
 *
 * `null` 是一条独立的 wire 语义，必须原样下传、不能折成某个数字，否则
 * `max_turns must be a number or null` 会拒绝自己声明合法的值。
 *
 * 日本語
 * goal loop の最大ターン数を設定する。`null` は既定の上限に戻すことを表す（「無制限」ではない）。
 *
 * `null` は独立した wire 上の意味を持つので、そのまま下へ渡す必要があり、何かの数値に変換しては
 * ならない。さもないと `max_turns must be a number or null` が自ら正当と宣言した値を拒否してしまう。
 */
export async function setGoalMaxTurns(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  maxTurns: number | null,
): Promise<{ goalMaxTurns: number }> {
  try {
    if (maxTurns !== null && typeof maxTurns !== 'number') {
      throw new ThreadCapabilityError('max_turns must be a number or null');
    }
    const goalMaxTurns = session.requireConfig().getGoalManager().setGoalMaxTurns(
      maxTurns,
    );
    return { goalMaxTurns };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_goal_max_turns failed',
    );
  }
}

/**
 * 刷新 goal 状态后返回快照。
 *
 * 始终返回 `{goal:…}` 包裹体，无 goal 时是 `{goal:null}`——「成功但无 goal」与「键不出现」
 * 在 wire 上是两回事。异常抛 `<err.message 或 'get_goal failed'>`，不带 code。
 *
 * 日本語
 * goal の状態を最新化してからスナップショットを返す。
 *
 * 常に `{goal:…}` で包んで返し、goal が無ければ `{goal:null}` — 「成功したが goal 無し」と「キーが
 * 現れない」は wire 上では別物。例外時は `<err.message または 'get_goal failed'>` を投げ、code は付けない。
 */
export async function getGoal(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<ThreadGoalResult> {
  try {
    // 同 setGoal：goal manager 为模块级单槽，按本会话 sessionId 解析。
    // setGoal と同じ: goal manager はモジュール単位の単一スロットなので、このセッションの sessionId で解決する。
    const manager = session.requireConfig().getGoalManager();
    manager.refresh();
    const goal = manager.getGoal();
    return { goal: goal ? buildGoalSnapshot(goal) : null };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'get_goal failed',
    );
  }
}

/**
 * 恢复已暂停 / 阻塞的 goal：重授预算、返回快照，并在空闲会话上 kickoff 续跑。
 *
 * 收尾窗口内并发的多条 resume 由会话的 pending 标记合并为一次 kickoff；正常在途 turn 的
 * 续跑仍由该轮 stop hook 负责，避免重复起轮。异常取 `err.message`，不带 code。
 *
 * 日本語
 * 一時停止 / ブロック中の goal を再開する: 予算を新たに付与し、スナップショットを返し、アイドル中の
 * セッションでは続行を開始する。
 *
 * 後処理中に並行して届いた複数の resume は、セッションの pending フラグで 1 回の開始にまとめる。
 * 通常の実行中ターンの続行は引き続きそのターンの stop hook が担い、ターンの重複起動を防ぐ。
 * 例外時は `err.message` を使い、code は付けない。
 */
export async function resumeGoal(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<ThreadGoalResult> {
  try {
    // 同 getGoal：goal manager 为模块级单槽，按本会话 sessionId 解析。
    // getGoal と同じ: goal manager はモジュール単位の単一スロットなので、このセッションの sessionId で解決する。
    const manager = session.requireConfig().getGoalManager();
    await manager.activateAfterResume({
      grantFreshBudget: true,
    });
    const goal = manager.getGoal();

    // 与 set_goal 共用会话的 idle 续跑入口。
    // set_goal と同じ、セッションのアイドル時続行の入口を共用する。
    session.continueGoalIfIdle();

    return { goal: goal ? buildGoalSnapshot(goal) : null };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'resume_goal failed',
    );
  }
}

/**
 * 用户主动清除当前 goal，返回是否真的清掉。
 *
 * 异常抛 `<err.message 或 'clear_goal failed'>`，不带 code。
 *
 * 日本語
 * ユーザーが自ら現在の goal を消去し、実際に消去できたかを返す。
 *
 * 例外時は `<err.message または 'clear_goal failed'>` を投げ、code は付けない。
 */
export async function clearGoal(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<{ cleared: boolean }> {
  try {
    // 同 getGoal：goal manager 为模块级单槽，按本会话 sessionId 解析。
    // getGoal と同じ: goal manager はモジュール単位の単一スロットなので、このセッションの sessionId で解決する。
    const manager = session.requireConfig().getGoalManager();
    const cleared = manager.clearGoal({
      reason: 'user',
      triggerSource: 'sdk_clear',
    }).value;
    return { cleared };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'clear_goal failed',
    );
  }
}
