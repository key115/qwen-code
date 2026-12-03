// 【補足】このファイルの役割: Live Host 起動直後に「準備が整った最初のタイミングで 1 回だけ」
// 自動的に Live 通話を開始する（起動＝すぐ話せる状態にする）ための判定器。
// packages/live-host/src/main/index.ts の maybeStartStartupInteraction()（publishState() のたびに呼ばれる）が
// shouldStart() を評価し、true なら toggleLive() で通話を開始する。
// ユーザーが手動で操作（toggleLive / stopLive / newConversation / quitHost）すると cancel() され、
// 以後は自動開始しない。
import type { LiveStatus } from '../shared/protocol.ts';
import { isActiveLiveCall } from './live-state-policy.ts';

// 【補足】自動開始の判定に必要な状態のスナップショット。
// Pick<LiveStatus, 'available' | 'state'> は LiveStatus 型から 2 つのプロパティだけを抜き出した型
// （TypeScript のユーティリティ型。必要最小限の依存にしてテストを書きやすくする）。
export type StartupInteractionState = {
  connectionReady: boolean;
  rendererReady: boolean;
  hostReady: boolean;
  startPending: boolean;
  live: Pick<LiveStatus, 'available' | 'state'>;
};

export class StartupInteraction {
  private pending = true;

  cancel(): void {
    this.pending = false;
  }

  // 【補足】判定ロジック:
  //   1. 既にキャンセル済み（実行済み含む）なら false
  //   2. 開始要求が送信済み、または既に通話中なら「自動開始の必要なし」としてキャンセルし false
  //   3. 接続・レンダラー・ホスト（権限／自己診断）の準備が揃い、Live が利用可能かつ idle になるまでは
  //      false（pending のまま次回の評価を待つ）
  //   4. 条件が揃ったらキャンセル（＝一度きり）して true を返す
  shouldStart(state: StartupInteractionState): boolean {
    if (!this.pending) return false;
    if (state.startPending || isActiveLiveCall(state.live)) {
      this.cancel();
      return false;
    }
    if (
      !state.connectionReady ||
      !state.rendererReady ||
      !state.hostReady ||
      !state.live.available ||
      state.live.state !== 'idle'
    )
      return false;
    this.cancel();
    return true;
  }
}
