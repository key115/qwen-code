/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Live agent-run frames for chat sessions, one hub per workspace.
 *
 * In-flight state is never written to the transcript (contract.ts). The
 * orchestrator publishes `run` frames here as an agent streams; subscribers
 * (the session-events SSE route) filter by chat session. Nothing is replayed:
 * a client that connects or reconnects first reads the orchestrator snapshot.
 *
 * Streaming frames for one run are throttled to one per
 * {@link RUN_FRAME_THROTTLE_MS}; the latest frame always wins, and a frame
 * whose status changed is delivered at once.
 *
 * 日本語
 * チャットセッション向けのライブなエージェント実行（agent run）フレーム。ワークスペースごとに 1 つのハブを持つ。
 *
 * 実行中（in-flight）の状態はトランスクリプトには決して書き込まれない（contract.ts 参照）。
 * オーケストレーターはエージェントがストリーミングする間、ここへ `run` フレームを発行（publish）し、
 * 購読者（session-events の SSE ルート）はチャットセッション単位で絞り込む。リプレイは一切しない:
 * 接続・再接続したクライアントは、まずオーケストレーターのスナップショットを読む。
 *
 * 1 つの run のストリーミングフレームは {@link RUN_FRAME_THROTTLE_MS} あたり 1 件に間引かれる
 * （スロットリング）。常に最新のフレームが勝ち、ステータスが変わったフレームは即座に配信される。
 */

// 【補足】このファイルの役割: セッションエージェント（チャットに参加する外部/内部エージェント）の
// 実行状況を、SSE でブラウザ等へ流すための「ワークスペース単位のイベントハブ（pub/sub）」。
// - 発行側: ./orchestrator.ts（run の進行に応じて publish）、
//   packages/cli/src/serve/routes/agent-hosts.ts、routes/session-agent-squads.ts
// - 購読側: packages/cli/src/serve/routes/session-agents.ts の SSE ルート、routes/agent-hosts.ts
// - 高頻度のストリーミング更新は 100ms 単位で間引き、状態変化（ステータス・記録状態・承認待ち）は即時配信する。
// - プロセス内メモリのみで永続化・リプレイはしない（再接続時はスナップショットを読む前提）。

import type {
  SessionAgentEventFrame,
  SessionAgentRunFrame,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';

// 【補足】同一 run のストリーミングフレームを配信する最小間隔（ミリ秒）。
export const RUN_FRAME_THROTTLE_MS = 100;

// 【補足】購読者のコールバック型。TypeScript の関数型エイリアスで、Java の関数型インターフェース
// （Consumer<SessionAgentEventFrame>）に相当する。
export type SessionAgentEventListener = (frame: SessionAgentEventFrame) => void;

interface Subscriber {
  /** Undefined receives every session's frames. （undefined の場合は全セッションのフレームを受け取る） */
  sessionId?: string;
  listener: SessionAgentEventListener;
}

// 【補足】スロットリング中で、まだ配信していない最新フレームとその配信タイマー。
interface PendingRunFrame {
  frame: SessionAgentRunFrame;
  timer: ReturnType<typeof setTimeout>;
}

// 【補足】ワークスペース単位のイベントハブ本体。
// pending / deliveredStatus のキーは `${sessionId}\u0000${runId}`（NUL 区切りで衝突を避ける）。
export class SessionAgentEventHub {
  private readonly subscribers = new Set<Subscriber>();
  private readonly pending = new Map<string, PendingRunFrame>();
  /** Last delivered status per run, to deliver status changes immediately. （状態変化を即時配信するため、run ごとに最後に配信した状態を保持する） */
  private readonly deliveredStatus = new Map<string, string>();

  // 【補足】コンストラクター引数に `private readonly` を付けると、同名フィールドの宣言と代入を兼ねる
  // （TypeScript の parameter property。Java にはない構文）。テストでは間引き間隔を短くするために渡す。
  constructor(private readonly throttleMs = RUN_FRAME_THROTTLE_MS) {}

  // 【補足】購読を登録し、解除用の関数を返す（呼び出し側は SSE 接続が閉じたときに呼ぶ）。
  // sessionId を渡すと、そのチャットセッションの run フレームだけを受け取る。
  subscribe(
    listener: SessionAgentEventListener,
    sessionId?: string,
  ): () => void {
    const subscriber: Subscriber = { listener, sessionId };
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  /**
   * `immediate` skips the throttle for a frame whose delivery matters even
   * though nothing streaming changed (a recorded permission decision wakes
   * the Host's decisions poll, which follows these frames).
   *
   * 日本語
   * `immediate` は、ストリーミング内容に変化がなくても配信が重要なフレームでスロットリングを飛ばす
   * （記録された権限判断は、これらのフレームに追従している Host 側の decisions ポーリングを起こす）。
   *
   * 【補足】処理の流れ:
   * 1. `run` 以外のフレームは間引かずにそのまま配信する。
   * 2. 状態キー（frameStateKey）が前回配信時と違う、または immediate なら、保留中のタイマーを捨てて即時配信。
   * 3. すでに保留中のフレームがあれば中身だけ最新に差し替える（タイマーはそのまま）。
   * 4. 保留がなければ throttleMs 後に配信するタイマーを仕掛ける。
   */
  publish(
    frame: SessionAgentEventFrame,
    options: { immediate?: boolean } = {},
  ): void {
    if (frame.type !== 'run') {
      this.deliver(frame);
      return;
    }
    const key = `${frame.sessionId}\u0000${frame.runId}`;
    const existing = this.pending.get(key);
    // Status, record state and the pending approval are state changes, not
    // streaming: a throttled frame would be replaced by the next one and the
    // change (e.g. "record write failed, retrying") would never be seen.
    // ステータス・記録状態・保留中の承認は「状態の変化」であってストリーミングではない:
    // 間引かれたフレームは次のフレームに置き換えられてしまい、その変化
    // （例:「記録の書き込みに失敗、再試行中」）が誰にも見えなくなる。
    const statusChanged =
      options.immediate === true ||
      this.deliveredStatus.get(key) !== frameStateKey(frame);
    if (statusChanged) {
      if (existing) clearTimeout(existing.timer);
      this.pending.delete(key);
      this.deliverRun(key, frame);
      return;
    }
    if (existing) {
      existing.frame = frame;
      return;
    }
    const timer = setTimeout(() => {
      const entry = this.pending.get(key);
      this.pending.delete(key);
      if (entry) this.deliverRun(key, entry.frame);
    }, this.throttleMs);
    // 【補足】unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
    // `?.()` はメソッドが存在する場合のみ呼ぶオプショナル呼び出し
    // （【推測】unref を持たないタイマー実装（ブラウザやテスト用フェイクタイマー等）への備え）。
    timer.unref?.();
    this.pending.set(key, { frame, timer });
  }

  /** Drops throttle state for a run that will publish no more frames. （これ以上フレームを発行しない run のスロットリング状態を破棄する） */
  // 【補足】保留中のフレームがあれば捨てずに最後に配信してから破棄する（最終状態の取りこぼし防止）。
  // run 終了時にオーケストレーターから呼ばれ、Map がリークし続けるのを防ぐ。
  forgetRun(sessionId: string, runId: string): void {
    const key = `${sessionId}\u0000${runId}`;
    const entry = this.pending.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(key);
      this.deliverRun(key, entry.frame);
    }
    this.deliveredStatus.delete(key);
  }

  dispose(): void {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    this.deliveredStatus.clear();
    this.subscribers.clear();
  }

  private deliverRun(key: string, frame: SessionAgentRunFrame): void {
    this.deliveredStatus.set(key, frameStateKey(frame));
    this.deliver(frame);
  }

  // 【補足】購読者へ配信する。`[...this.subscribers]` でコピーしてから回すのは、
  // リスナー内で購読解除（Set の変更）が起きてもループが壊れないようにするため。
  private deliver(frame: SessionAgentEventFrame): void {
    for (const subscriber of [...this.subscribers]) {
      if (
        frame.type === 'run' &&
        subscriber.sessionId !== undefined &&
        subscriber.sessionId !== frame.sessionId
      ) {
        continue;
      }
      try {
        subscriber.listener(frame);
      } catch {
        // One broken subscriber (a closed socket) must not starve the rest.
        // 壊れた購読者 1 つ（閉じたソケットなど）のせいで、残りの購読者が配信を受けられなくなってはならない。
      }
    }
  }
}

// 【補足】ワークスペースのパス（cwd）→ ハブ のモジュールレベル・シングルトン表。
// 発行側（orchestrator）と購読側（SSE ルート）が同じ cwd を渡すことで同じハブを共有する。
const hubs = new Map<string, SessionAgentEventHub>();

/** The hub for one workspace, created on first use. （ワークスペース 1 つ分のハブ。初回利用時に生成する） */
export function getSessionAgentEventHub(
  workspaceCwd: string,
): SessionAgentEventHub {
  let hub = hubs.get(workspaceCwd);
  if (!hub) {
    hub = new SessionAgentEventHub();
    hubs.set(workspaceCwd, hub);
  }
  return hub;
}

/** The parts of a run frame whose change must reach clients unthrottled. （変化したら間引かずにクライアントへ届けるべき、run フレームの構成要素） */
// 【補足】status / recorded / 承認リクエスト ID / 再試行可能フラグを `|` で連結した文字列を比較キーにする。
function frameStateKey(frame: SessionAgentRunFrame): string {
  return [
    frame.status,
    frame.recorded === undefined ? '' : String(frame.recorded),
    frame.permission?.requestId ?? '',
    frame.retryable ? 'retryable' : '',
  ].join('|');
}
