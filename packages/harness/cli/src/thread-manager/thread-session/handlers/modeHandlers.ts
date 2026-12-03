/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 权限 / Plan 模式能力组：`setPermissionMode` / `setPlanMode` / `getPlanMode`。
 *
 * 入参是宿主解析好的产品语义值，返回产品语义结果，失败抛 `ThreadCapabilityError`，均不带 code。
 * `setPermissionMode` 返回 `void`；Plan 快照仍由 `buildPlanModeSnapshot` 产出。
 *
 * 日本語
 * 権限 / Plan モードの機能グループ: `setPermissionMode` / `setPlanMode` / `getPlanMode`。
 *
 * 引数はホストが解析済みのプロダクト上の値で、戻り値もプロダクト上の結果。失敗時は
 * `ThreadCapabilityError` を投げ、いずれも code は付けない。`setPermissionMode` は `void` を返す。
 * Plan のスナップショットは引き続き `buildPlanModeSnapshot` が生成する。
 *
 * 【補足】このファイルの役割: thread-session/threadSession.ts の ThreadSession が
 * `modeHandlers.setPermissionMode(this, ctx, request)` のように 1 行で委譲して呼ぶ。
 * 権限モード（default / acceptEdits / plan / yolo 等の、ツール実行時にユーザー確認を求めるかの方針）と
 * Plan Mode（実装前に計画だけを立てるモード）は、実際には session/permissionMode.ts と
 * utils/planModeControlProtocol.ts が Config を書き換える。
 */

import {
  applyIndependentPermissionMode,
  applySdkPermissionMode,
  parseSdkPermissionMode,
} from '../../../session/permissionMode.js';
import {
  buildPlanModeSnapshot,
  setSdkPlanMode,
} from '../../../utils/planModeControlProtocol.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadPlanModeResult } from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

/**
 * 同步切换权限模式，可在运行中的 Turn 内立即生效；成功无回包 payload。
 *
 * `set_permission_mode` 必须即时派发：排队会让 SDK 在长 turn 期间拿不到回执而超时；
 * 该时序由宿主派发层保证，本函数只同步改 config。mode 非字符串抛 `missing mode`，
 * 无法识别抛 `unknown permission_mode: <mode>`，均不带 code。
 *
 * 日本語
 * 権限モードを同期的に切り替える。実行中のターン内でも即座に効く。成功時の応答ペイロードは無い。
 *
 * `set_permission_mode` は即時ディスパッチが必須: キューに入れると、長いターンの間 SDK が応答を
 * 受け取れずタイムアウトする。このタイミングはホストのディスパッチ層が保証し、本関数は config を
 * 同期的に変更するだけ。mode が文字列でなければ `missing mode`、認識できなければ
 * `unknown permission_mode: <mode>` を投げ、いずれも code は付けない。
 */
// 全局单例：coreEvents 是进程级总线，Plan 状态变化事件不带会话标识；
// 状态本体存于各会话 Config，事件只是通知副本，投影成 wire 帧归宿主 / 会话广播面。
//
// 日本語
// グローバルシングルトン: coreEvents はプロセス単位のイベントバスで、Plan 状態の変化イベントには
// セッションの識別子が付かない。状態の本体は各セッションの Config にあり、イベントは通知用の
// 写しにすぎない。wire フレームへの投影はホスト / セッションのブロードキャスト側が担う。
// 【補足】本関数の中で coreEvents を直接扱ってはいない。Config 更新に伴って core 側が発火する
// イベントについての注意書きと思われる【推測】。
export async function setPermissionMode(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  request: { mode: string; preservePlanMode?: boolean },
): Promise<void> {
  const config = session.requireConfig();
  if (typeof request.mode !== 'string') {
    throw new ThreadCapabilityError('missing mode');
  }

  const mode = parseSdkPermissionMode(request.mode);
  if (mode === undefined) {
    throw new ThreadCapabilityError(`unknown permission_mode: ${request.mode}`);
  }

  try {
    // preservePlanMode：SDK 只想改权限、不想让权限模式连带清掉 Plan Mode。
    // preservePlanMode: SDK が権限だけを変えたく、権限モードの変更に巻き込んで Plan Mode を解除したくない場合。
    if (request.preservePlanMode === true) {
      applyIndependentPermissionMode(config, mode);
    } else {
      applySdkPermissionMode(config, mode);
    }
    // 成功无回包 payload，宿主装空 success。
    // 成功時は応答ペイロード無し。ホストは空の success を組み立てる。
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_permission_mode failed',
    );
  }
}

/**
 * 开关 Plan Mode 并返回最新快照。
 *
 * SDK 在 initialize 看到 `plan_mode_v1` 后会发这个请求并等回执；能力广告与实现必须成对
 * 出现，否则 query 会卡在启动。active 非布尔抛 `invalid active`，迁移失败抛原文。
 *
 * 日本語
 * Plan Mode をオン/オフし、最新のスナップショットを返す。
 *
 * SDK は initialize で `plan_mode_v1` を見るとこのリクエストを送って応答を待つ。機能の広告と実装は
 * 必ず対で存在しなければならず、さもないと query が起動時に止まってしまう。active が真偽値でなければ
 * `invalid active` を投げ、状態遷移の失敗時は元のメッセージのまま投げる。
 */
// 同 setPermissionMode：Plan 状态是会话态，coreEvents 只是进程级通知副本，事件投影归宿主。
// setPermissionMode と同じ: Plan 状態はセッションの状態で、coreEvents はプロセス単位の通知の写しにすぎず、イベントの投影はホストが担う。
export async function setPlanMode(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  active: boolean,
): Promise<ThreadPlanModeResult> {
  if (typeof active !== 'boolean') {
    throw new ThreadCapabilityError('invalid active');
  }
  const config = session.requireConfig();
  try {
    // 回包快照即 setSdkPlanMode 的返回值（内部为 buildPlanModeSnapshot(config)）。
    // 応答のスナップショットは setSdkPlanMode の戻り値そのもの（内部では buildPlanModeSnapshot(config)）。
    return { planMode: setSdkPlanMode(config, active) };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_plan_mode failed',
    );
  }
}

/** 只读返回当前 Plan Mode 快照。 （現在の Plan Mode スナップショットを読み取り専用で返す） */
export async function getPlanMode(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<ThreadPlanModeResult> {
  return { planMode: buildPlanModeSnapshot(session.requireConfig()) };
}
