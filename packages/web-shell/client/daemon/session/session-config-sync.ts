/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション設定（モデル・ワークフローモード・推論設定など）の
// 「読み込み」と「書き込み（変更）」が非同期で競合したときに、古い読み込み結果で新しい変更を
// 上書きしてしまう（レースコンディション）のを防ぐための世代管理ユーティリティ。
// 主な呼び出し元: daemon/session/actions.ts の refreshSessionRecovery()、reconcileSessionConfig()、
// trackSessionConfigMutation()、モデル切替処理など。
// 典型的な流れ:
//   1. 読み込み前に beginSessionConfigRead() で「まだ有効か」を判定する関数を受け取る
//   2. await session.context() の後、その関数が true のときだけ UI 状態へ反映する
//   3. 書き込みは beginSessionConfigMutation() で開始し、完了時に finish() を呼ぶ。
//      書き込み中や書き込み後は、それ以前に始まった読み込みの判定関数が false になる
//   4. 書き込み完了後に設定を読み直したい場合は queueSessionConfigRefresh() で予約し、
//      進行中の書き込みが 0 件になった時点（マイクロタスク）で実行される
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';

// 【補足】セッションクライアント 1 つ分の同期状態。
// generation: 設定の世代。変更開始・完了・外部からの観測（observe）で増える
// pendingWrites: 進行中の書き込み件数（0 のときだけ読み込み結果を採用する）
// readSequence: 読み込みの通し番号。より新しい読み込みが始まると古い読み込みは無効になる
// refresh: 書き込み完了後に実行する予約済みの再読み込み処理（最後に予約されたもの 1 つだけ保持）
export interface SessionConfigSync {
  generation: number;
  pendingWrites: number;
  readSequence: number;
  refresh?: () => void;
}

// 【補足】キーがセッションクライアントの WeakMap。キー側のオブジェクトが GC されると
// エントリも自動で消えるため、明示的な後片付けが不要（Java の WeakHashMap に相当）。
export type SessionConfigSyncMap = WeakMap<
  DaemonSessionClient,
  SessionConfigSync
>;

// 【補足】セッションの同期状態を取得する。未登録なら初期値で作成して登録する（遅延初期化）。
export function getSessionConfigSync(
  states: SessionConfigSyncMap,
  session: DaemonSessionClient,
): SessionConfigSync {
  let state = states.get(session);
  if (!state) {
    state = { generation: 0, pendingWrites: 0, readSequence: 0 };
    states.set(session, state);
  }
  return state;
}

export function resetSessionConfigSync(
  states: SessionConfigSyncMap,
  session: DaemonSessionClient,
): void {
  // A reconnect of the same client object is a new attachment for config IO.
  // 同じクライアントオブジェクトでも再接続は、設定 I/O の観点では新しいアタッチとみなす。
  // 【補足】古い状態オブジェクトを捨てて新しく作り直すので、再接続前に始まった読み込み・書き込みの
  // 判定関数（states.get(session) === state を見ている）はすべて false になる。
  states.delete(session);
  getSessionConfigSync(states, session);
}

// 【補足】設定が外部要因で変わった（または変わったかもしれない）ことを記録し、世代を進める。
// これより前に始まった読み込みの結果は採用されなくなる。actions.ts のモデルプロバイダー再読み込み等で使う。
export function observeSessionConfig(
  states: SessionConfigSyncMap,
  session: DaemonSessionClient,
): void {
  getSessionConfigSync(states, session).generation++;
}

// 【補足】設定の読み込みを開始し、「この読み込み結果をまだ採用してよいか」を返す判定関数を返す。
// 判定関数が true になる条件（すべて満たす必要あり）:
//   - 状態オブジェクトが差し替えられていない（resetSessionConfigSync されていない）
//   - セッションのイベント epoch（再接続ごとに変わる番号）が開始時と同じ
//   - 進行中の書き込みが無い
//   - 開始後に世代が進んでいない（変更・observe が起きていない）
//   - 開始後に別の読み込みが始まっていない（最新の読み込みである）
export function beginSessionConfigRead(
  states: SessionConfigSyncMap,
  session: DaemonSessionClient,
): () => boolean {
  const state = getSessionConfigSync(states, session);
  const generation = state.generation;
  const epoch = session.eventEpoch;
  const sequence = ++state.readSequence;
  return () =>
    states.get(session) === state &&
    session.eventEpoch === epoch &&
    state.pendingWrites === 0 &&
    state.generation === generation &&
    state.readSequence === sequence;
}

// 【補足】queueMicrotask で現在の同期処理の直後に、書き込みが 0 件なら予約済み refresh を 1 回だけ実行する。
// 書き込み中なら何もせず、最後の書き込みの finish() から再度呼ばれたときに実行される。
function flushRefresh(state: SessionConfigSync): void {
  queueMicrotask(() => {
    if (state.pendingWrites !== 0) return;
    const refresh = state.refresh;
    state.refresh = undefined;
    refresh?.();
  });
}

// 【補足】設定の再読み込みを予約する。既に予約があれば上書き（最新の 1 件だけ実行）。
export function queueSessionConfigRefresh(
  states: SessionConfigSyncMap,
  session: DaemonSessionClient,
  refresh: () => void,
): void {
  const state = getSessionConfigSync(states, session);
  state.refresh = refresh;
  flushRefresh(state);
}

// 【補足】設定の書き込み（変更）を開始する。世代を進め、書き込み中件数を +1 する。
// 戻り値:
//   finish(): 書き込み終了時に呼ぶ（2 回目以降は無視）。世代をもう一度進め、件数を -1 し、予約済み refresh を流す
//   isCurrent(): この書き込みがまだ最新か。開始後に他の書き込み・observe・新しい読み込みが起きていれば false。
//     finish 済みなら自分の finish による +1 を差し引いて比較する。
export function beginSessionConfigMutation(
  states: SessionConfigSyncMap,
  session: DaemonSessionClient,
): { finish: () => void; isCurrent: () => boolean } {
  const state = getSessionConfigSync(states, session);
  const generation = ++state.generation;
  const readSequence = state.readSequence;
  state.pendingWrites++;
  let finished = false;
  return {
    finish() {
      if (finished) return;
      finished = true;
      state.generation++;
      state.pendingWrites--;
      flushRefresh(state);
    },
    isCurrent: () =>
      states.get(session) === state &&
      state.generation === generation + (finished ? 1 : 0) &&
      state.readSequence === readSequence,
  };
}
