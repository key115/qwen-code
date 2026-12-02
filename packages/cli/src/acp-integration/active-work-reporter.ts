/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）接続ごとに「どのセッションが
// まだ作業中（バックグラウンドタスク、通知キューなど）か」のスナップショットを
// デーモン（daemon）へ定期送信するハートビート（heartbeat）送信器を提供する。
// デーモン側はこれを見て、アイドルな子プロセス/セッションを安全に回収（reap）してよいか判断する。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts で new ActiveWorkReporter(...) される。
// 型・通知メソッド名は @qwen-code/acp-bridge/bridgeTypes で daemon と共有している。
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  type ActiveWorkHoldCategory,
  type ActiveWorkHoldV1,
  type ActiveWorkSnapshotV1,
} from '@qwen-code/acp-bridge/bridgeTypes';

const debugLogger = createDebugLogger('ACTIVE_WORK');

/**
 * A Session, as far as active-work reporting is concerned. `collectHolds()`
 * must *derive* its result from whatever subsystem actually owns the work
 * (the background-task registry, the notification queue, ...) rather than
 * read a ledger maintained alongside it: a ledger can miss a release and
 * then pin the Session forever, and a full snapshot would faithfully
 * republish that leak on every report.
 *
 * 日本語
 * アクティブ作業の報告という観点から見た Session（セッション）。`collectHolds()` は、
 * 作業を実際に所有しているサブシステム（バックグラウンドタスクのレジストリ、通知キューなど）から
 * 結果を「導出」しなければならず、それと並行して管理する台帳（ledger）を読んではならない。
 * 台帳は解放の記録を取りこぼすとセッションを永久に保持し続けてしまい、
 * 完全スナップショット方式ではそのリークを報告のたびに忠実に再送してしまうためである。
 * 【補足】hasRunningBackgroundTasks / getFinishedBackgroundTurnId はオプショナルメソッド（`?()`）。
 * Java のインターフェースと異なり、実装側が省略してよく、呼び出し側（#publish）は
 * `?.()` や存在チェック（三項演算子）で実装の有無を確認してから呼ぶ。
 */
export interface ActiveWorkSource {
  readonly sessionId: string;
  collectActiveWorkHolds(): ActiveWorkHoldV1[];
  hasRunningBackgroundTasks?(): boolean;
  getFinishedBackgroundTurnId?(): string | undefined;
}

type SendNotification = (
  method: string,
  params: Record<string, unknown>,
) => Promise<void>;

/**
 * Publishes channel-wide active-work snapshots to the daemon.
 *
 * One reporter per ACP connection, not per Session. Reporting at channel
 * scope is what keeps the always-on cadence affordable (one small message
 * per interval regardless of Session count) and it lets the daemon treat a
 * Session missing from a fresh snapshot as proof the child released it.
 *
 * Every message is a complete snapshot with a monotonic `seq`. The sequence
 * exists only to discard reordered messages — never to detect gaps — so a
 * dropped report costs at most one interval of staleness and needs no
 * retransmit, ack, or local "last reported" state to diff against.
 *
 * 日本語
 * チャネル全体のアクティブ作業スナップショットをデーモンへ発行する。
 *
 * レポーターはセッション単位ではなく ACP 接続ごとに 1 つ。チャネル単位で報告することで、
 * 常時動作する送信周期でもコストが抑えられ（セッション数に関係なく 1 周期 1 つの小さなメッセージ）、
 * さらにデーモンは「新しいスナップショットに載っていないセッション＝子プロセスが解放した証拠」と扱える。
 *
 * すべてのメッセージは単調増加する `seq` 付きの完全なスナップショット。シーケンス番号は
 * 順序が入れ替わったメッセージを破棄するためだけにあり、欠落検出には使わない。そのため
 * 報告が 1 つ落ちても最大 1 周期ぶん情報が古くなるだけで、再送・ACK・差分用の
 * 「前回報告した状態」をローカルに持つ必要がない。
 * 【補足】`#seq` などの `#` 付きフィールドは ECMAScript のプライベートフィールドで、
 * TypeScript の `private` と違い実行時にも外部からアクセスできない。
 */
export class ActiveWorkReporter {
  // 【補足】#tail は送信 Promise のチェーン末尾。送信を直列化して順序を保つために使う。
  // #coalescing は notifyChanged() の多重呼び出しを 1 回の発行にまとめるためのフラグ。
  #seq = 0;
  #tail: Promise<void> = Promise.resolve();
  #coalescing = false;
  #timer: ReturnType<typeof setInterval> | undefined;
  #disposed = false;
  readonly #enabledCategories: ReadonlySet<ActiveWorkHoldCategory>;

  constructor(
    private readonly send: SendNotification,
    private readonly listSources: () => Iterable<ActiveWorkSource>,
    readonly intervalMs: number,
    enabledCategories: readonly ActiveWorkHoldCategory[],
  ) {
    this.#enabledCategories = new Set(enabledCategories);
    this.#timer = setInterval(() => {
      this.#publish();
    }, intervalMs);
    // 【補足】unref() によりこのタイマーだけでは Node.js プロセスが終了待ちにならない。
    this.#timer.unref?.();
    // Publish immediately so the daemon leaves the "negotiated but never
    // reported" state as early as possible instead of holding every Session
    // as unknown until the first interval elapses.
    // 日本語
    // すぐに 1 回発行する。これによりデーモンは「ネゴシエーション済みだが未報告」の状態を
    // できるだけ早く抜けられ、最初の周期が経過するまで全セッションを不明扱いで保持せずに済む。
    this.#publish();
  }

  /**
   * Note that some Session's derived state may have changed. Coalesced to
   * one snapshot per microtask so a burst of transitions (an agent finishing
   * and its terminal notification enqueuing in the same tick) produces a
   * single message that already reflects the settled state.
   *
   * 日本語
   * いずれかのセッションの導出状態が変わったかもしれないことを通知する。
   * マイクロタスク（microtask）1 回につき 1 スナップショットにまとめる（coalesce）ので、
   * 一連の遷移（エージェントの終了と、その終了通知のキュー投入が同じティックで起きるなど）が
   * あっても、落ち着いた後の状態を反映した 1 通のメッセージだけが送られる。
   * 【補足】queueMicrotask は現在の同期処理が終わった直後（次のマクロタスクより前）に実行される。
   */
  notifyChanged(): void {
    if (this.#disposed || this.#coalescing) return;
    this.#coalescing = true;
    queueMicrotask(() => {
      if (!this.#coalescing) return;
      this.#coalescing = false;
      this.#publish();
    });
  }

  /**
   * Publish now and resolve once the snapshot has been handed to the
   * transport.
   *
   * Callers use this to order a snapshot ahead of an RPC response on the same
   * stream. The prompt path needs it: the daemon drops its own
   * `pendingPromptCount` the moment the prompt response lands, so a hold
   * taken during that prompt (a background agent it started) has to be on the
   * wire *first* or the daemon briefly sees neither fact and may reap the
   * Session.
   *
   * 日本語
   * 即座に発行し、スナップショットがトランスポートに渡された時点で解決（resolve）する。
   *
   * 呼び出し側は、同じストリーム上の RPC レスポンスより前にスナップショットを送る順序保証に使う。
   * プロンプト処理経路で必要になる: デーモンはプロンプトのレスポンスが届いた瞬間に自身の
   * `pendingPromptCount` を減らすため、そのプロンプト中に取得されたホールド（開始された
   * バックグラウンドエージェントなど）を「先に」送っておかないと、デーモンは一瞬どちらの事実も
   * 見えない状態になり、セッションを回収してしまう可能性がある。
   */
  async flush(): Promise<void> {
    this.#coalescing = false;
    this.#publish();
    // Never reject: this is awaited on the prompt path, and a reporting
    // problem must not turn into a failed prompt for the user.
    // 日本語
    // 決して reject しない: これはプロンプト経路で await されるため、報告の問題が
    // ユーザーにとってのプロンプト失敗になってはいけない。
    await this.#tail.catch(() => undefined);
  }

  dispose(): void {
    this.#disposed = true;
    this.#coalescing = false;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  // 【補足】スナップショット発行の本体。手順:
  // 1. listSources() で全セッションを列挙し、各セッションのホールドを収集
  //    （有効化されたカテゴリだけに絞り込む）。
  // 2. 収集中に例外が出たらスナップショット全体を捨てる（部分送信しない）。
  // 3. seq を進め、#tail の Promise チェーンにつないで送信を直列化する。
  #publish(): void {
    if (this.#disposed) return;
    let sessions: ActiveWorkSnapshotV1['sessions'];
    try {
      sessions = [];
      for (const source of this.listSources()) {
        const finishedBackgroundTurnId = source.getFinishedBackgroundTurnId?.();
        sessions.push({
          sessionId: source.sessionId,
          ...(finishedBackgroundTurnId ? { finishedBackgroundTurnId } : {}),
          ...(source.hasRunningBackgroundTasks
            ? { hasRunningBackgroundTasks: source.hasRunningBackgroundTasks() }
            : {}),
          holds: source
            .collectActiveWorkHolds()
            .filter((hold) => this.#enabledCategories.has(hold.category)),
        });
      }
    } catch (error) {
      // Abandon the whole snapshot rather than send a partial one. A Session
      // missing from a report means "the child released it", and a Session
      // reported with no holds means "safe to close" — so publishing whatever
      // we managed to collect before the failure would actively invite the
      // daemon to destroy live work. Sending nothing instead just lets the
      // daemon's copy age, which its freshness grading already treats as
      // untrustworthy and retains.
      // 日本語
      // 部分的なスナップショットを送るのではなく、スナップショット全体を破棄する。
      // 報告にセッションが無いことは「子が解放した」、ホールド無しで報告されたセッションは
      // 「閉じても安全」を意味するため、失敗前に集められた分だけを発行すると、デーモンに
      // 生きている作業を破棄させてしまいかねない。何も送らなければデーモン側の情報が古くなるだけで、
      // デーモンの鮮度判定はそれを信頼できないものとして扱い、セッションを保持する。
      debugLogger.warn(
        `active-work snapshot collection failed; skipping this report: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    const snapshot: ActiveWorkSnapshotV1 = {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      seq: ++this.#seq,
      sessions,
    };
    this.#tail = this.#tail
      .then(() =>
        this.#disposed
          ? undefined
          : this.send(
              ACTIVE_WORK_NOTIFICATION_METHOD,
              snapshot as unknown as Record<string, unknown>,
            ),
      )
      // A failed send needs no recovery path: the next snapshot carries the
      // whole truth again. Swallowing here is only safe *because* reports are
      // full snapshots on a fixed cadence.
      // 日本語
      // 送信失敗には復旧処理が要らない: 次のスナップショットが再び全情報を運ぶ。
      // ここで例外を握りつぶしてよいのは、報告が一定周期の完全スナップショットだから「こそ」である。
      .catch(() => undefined);
  }
}
