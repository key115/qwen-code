/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つのアクティベーション（実行権を持つプロセスの世代）に対する
// 「Harness ハンドル」（ManagedHarnessHandle）を作るファクトリーと、その実装クラス。
// ハンドルは managed-harness-checkpoint.ts の遷移関数でチェックポイントを作り、
// LocalManagedSessionAuthority（managed-session-authority.ts）経由でセッションログへコミットする。
// 承認待ち・ランタイム実行待ち・子エージェント待ち・コマンド待ちといった「永続的な待ち（durable wait）」
// をクラッシュ後も安全に再開できるよう、各操作は冪等（同じ要求の再送は同じ境界を返す）に設計されている。
// 主な呼び出し元: packages/cli/src/serve/hosted-harness-session/turn.ts、takeover-routes.ts、
// turn-cancellation.ts、wake-recovery.ts、packages/cli/src/serve/hosted-runtime-recovery.ts。
import { createHash } from 'node:crypto';
import {
  createAwaitActionHarnessCheckpoint,
  createAwaitAgentHarnessCheckpoint,
  createAwaitCommandHarnessCheckpoint,
  createAwaitRuntimeHarnessCheckpoint,
  createConsumedAgentWaitHarnessCheckpoint,
  createConsumedCommandWaitHarnessCheckpoint,
  createConsumedRuntimeResultsHarnessCheckpoint,
  createHookStoppedRuntimeHarnessCheckpoint,
  createInitialHarnessCheckpoint,
  createModelOutputCommittedHarnessCheckpoint,
  createResultsReadyHarnessCheckpoint,
  createTurnSettledHarnessCheckpoint,
  HARNESS_DURABLE_WAIT_BOUNDARY,
  HARNESS_MODEL_START_PHASES,
  HARNESS_TURN_COMPLETE_BOUNDARY,
  harnessCommandLocked,
  harnessCommandLockOf,
  type HarnessActionSource,
  type HarnessAgentWaitRun,
  type HarnessCheckpointV1,
  type HarnessCommandWaitRun,
  type HarnessRunAuthorization,
} from './managed-harness-checkpoint.js';
import { managedRuntimeDispatchGate } from './managed-runtime-dispatch-gate.js';
import {
  assertManagedSessionRestoreBundle,
  ManagedSessionConflictError,
  type LocalManagedSessionAuthority,
} from './managed-session-authority.js';
import type { ManagedSession } from './managed-session-assembly.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { managedCommandId } from './managed-command-id.js';

// 【補足】Harness の再開・実行が blocked と判定されたときに投げる例外。reason に blocked の理由を持つ。
// `Exclude<Union, X>` はユニオン型から X に当たるメンバーを除く型演算で、ここでは blocked 版の reason 型を取り出している。
export class ManagedHarnessBlockedError extends Error {
  readonly code = 'managed_harness_blocked';
  readonly reason: Exclude<
    HarnessRunAuthorization,
    { status: 'initial' | 'runnable' }
  >['reason'];

  constructor(
    authorization: Extract<HarnessRunAuthorization, { status: 'blocked' }>,
  ) {
    super(
      authorization.message ??
        `Harness recovery is blocked (${authorization.reason}).`,
    );
    this.name = 'ManagedHarnessBlockedError';
    this.reason = authorization.reason;
  }
}

// 【補足】安全点（safety boundary）の型。ハンドルを切り離し（detach）て別プロセスに引き継げる地点を表す。
// turn_complete = ターン完了、durable_wait = 永続的な待ちの途中。
export interface HarnessTurnCompleteBoundary {
  readonly kind: 'turn_complete';
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly activationId: string;
  readonly epoch: number;
}

export interface HarnessDurableWaitBoundary {
  readonly kind: 'durable_wait';
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly activationId: string;
  readonly epoch: number;
}

export type HarnessSafetyBoundary =
  | HarnessTurnCompleteBoundary
  | HarnessDurableWaitBoundary;

// 【補足】以下は Harness ハンドルへの入力・出力の型。
// - ManagedDurableWaitCommit: 承認待ちを永続化するための情報（参照は既に永続化済みの ref）。
// - ManagedDurableWaitRequest / Decision: 承認要求と決定の素の値（ref 化される前の形）。
//   このファイルでは定義のみで、現時点で他のソースからの参照は見当たらない。
// - ManagedAwaitRuntimeCommit: ランタイムへ送出するツール実行 1 件の永続化情報。
// - ManagedRuntimeOutcome*: ランタイム実行結果（モデル向け functionResponse）。
export interface ManagedDurableWaitCommit {
  readonly requestId: string;
  readonly kind: string;
  readonly source: HarnessActionSource;
  readonly optionsRef: ManagedSessionDurableRef;
  readonly inputRevision: string;
  readonly invocationRef: ManagedSessionDurableRef | null;
  readonly attemptId: string;
  readonly routeRef: ManagedSessionDurableRef;
}

export interface ManagedDurableWaitRequest {
  readonly requestId: string;
  readonly kind: string;
  readonly source: HarnessActionSource;
  readonly options: unknown;
  readonly invocation?: unknown;
}

export interface ManagedDurableWaitDecision {
  readonly requestId: string;
  readonly outcome: 'decided' | 'cancelled' | 'expired';
  readonly body?: unknown;
}

export interface ManagedAwaitRuntimeCommit {
  readonly functionCallId: string;
  readonly toolName: string;
  readonly executionCallId: string;
  readonly invocationBindingId: string;
  readonly capabilityVersion: string;
  readonly policyVersion: string;
  readonly mediaVersion: string | null;
  readonly modelMessageId: string;
  readonly partIndex: number;
  readonly ordinal: number;
  readonly inputDigest: string;
  readonly progressCursor: string | null;
  readonly attemptId: string;
  readonly routeRef: ManagedSessionDurableRef;
}

export interface ManagedAwaitRuntimeRequest {
  readonly functionCallId: string;
  readonly toolName: string;
  readonly executionCallId: string;
  readonly invocationBindingId?: string;
  readonly modelMessageId?: string;
  readonly ordinal?: number;
}

export interface ManagedRuntimeFunctionResponse {
  readonly id: string;
  readonly name: string;
  readonly response?: Record<string, unknown>;
}

export interface ManagedRuntimeOutcome {
  readonly functionCallId: string;
  readonly executionCallId: string;
  readonly part: {
    readonly functionResponse: ManagedRuntimeFunctionResponse;
  };
}

export interface ManagedRuntimeOutcomeRead {
  readonly outcomes: readonly ManagedRuntimeOutcome[];
  readonly preserveCallIds: readonly string[];
}

export interface ManagedHarnessHandle {
  /** The activation this handle is allowed to present. （このハンドルが名乗ってよいアクティベーション） */
  readonly activation: {
    readonly activationId: string;
    readonly epoch: number;
  };
  /**
   * Commits a `before_model` checkpoint when the session is a legal initial
   * start, then returns the parsed v1 state a model request may run from.
   * Does not send a user prompt.
   *
   * 日本語
   * セッションが正当な初回開始であれば `before_model` チェックポイントをコミットし、
   * モデルリクエストを開始できるパース済み v1 状態を返す。ユーザープロンプトは送らない。
   */
  ensureRunnable(): Promise<HarnessCheckpointV1>;
  /**
   * Ensures a runnable checkpoint, then runs the supplied Agent exactly once.
   * The Agent is the existing QwenAgent/ACP Session/LlmChat path, not a
   * separate runner.
   *
   * 日本語
   * 実行可能なチェックポイントを確保したうえで、渡されたエージェント処理をちょうど 1 回実行する。
   * エージェントは既存の QwenAgent / ACP Session / LlmChat の経路そのものであり、別の実行器ではない。
   */
  run<T>(agent: () => Promise<T>): Promise<T>;
  /**
   * Commits the initial `before_model` checkpoint when the session has none,
   * and leaves any existing checkpoint alone. Local hosts whose earlier
   * slices recorded without checkpoints start their Runtime evidence here:
   * nothing in such a log names Runtime work, so the checkpoint covers the
   * committed log as-is. A restored hosted session with content but no
   * checkpoint stays blocked — it must never call this.
   *
   * 日本語
   * セッションにチェックポイントがなければ初期の `before_model` チェックポイントをコミットし、
   * 既存のチェックポイントがあればそのままにする。以前のスライス（段階的リリースの各段階【推測】）で
   * チェックポイントなしに記録していたローカルホストは、ここからランタイムの証跡を開始する。
   * そのようなログにはランタイム作業を示すものがないため、チェックポイントは現状のコミット済みログを
   * そのままカバーする。内容はあるがチェックポイントのない復元済みホスト型セッションは blocked のままで、
   * これを呼んではならない。
   */
  ensureCheckpoint(): Promise<HarnessCheckpointV1>;
  /**
   * Observes an already-committed turn-complete or durable-wait checkpoint.
   * Does not wait for an in-flight turn, and does not invent a boundary.
   *
   * 日本語
   * 既にコミット済みのターン完了または永続待ちのチェックポイントを観測して返す。
   * 実行中のターンの完了を待つことはせず、境界を捏造することもない。
   */
  requestBoundary(): Promise<HarnessSafetyBoundary>;
  /**
   * Drains this handle after a turn-complete or durable-wait checkpoint. Does
   * not release the Session writer, Runtime, or activation; a later handle
   * continues. At `await_runtime` this hands the original invocation to the
   * coordinator gate instead of cancelling it.
   *
   * 日本語
   * ターン完了または永続待ちのチェックポイントの後で、このハンドルを退避（drain）させる。
   * セッションの書き込み権・ランタイム・アクティベーションは解放せず、後続のハンドルが続きを担う。
   * `await_runtime` では元の呼び出しをキャンセルせず、コーディネーターのゲートへ引き渡す。
   */
  detach(): Promise<void>;
  /** True after {@link detach}; a successor handle continues the wait. （{@link detach} 後は true。待ちは後継ハンドルが引き継ぐ） */
  isDetached(): boolean;
  /**
   * Commits safety point B: a requested approval as `await_action` with
   * `durable_wait`. The next model request stays blocked until
   * `resolveDurableWait`. With `turn`, an approval that starts a turn binds
   * it to this activation, as `commitAwaitRuntimeBatch` does.
   *
   * 日本語
   * 安全点 B をコミットする: 要求中の承認を `await_action`（境界 `durable_wait`）として記録する。
   * 次のモデルリクエストは `resolveDurableWait` が呼ばれるまでブロックされる。`turn` を渡すと、
   * ターンを開始する承認はそのターンをこのアクティベーションに紐づける（`commitAwaitRuntimeBatch` と同様）。
   */
  commitDurableWait(
    request: ManagedDurableWaitCommit,
    turn?: { readonly turnId: string; readonly promptId: string },
  ): Promise<HarnessDurableWaitBoundary>;
  /**
   * Clears a durable approval wait so the turn may continue from
   * `model_output_committed`. No-op when the handle is not waiting.
   *
   * 日本語
   * 永続的な承認待ちを解消し、ターンが `model_output_committed` から続行できるようにする。
   * ハンドルが待ち状態でなければ何もしない。
   */
  resolveDurableWait(): Promise<HarnessCheckpointV1 | null>;
  /** Rebinds a proven saved native pre-dispatch plan to the current owner. （検証済みの保存済みネイティブ送出前計画を現在のオーナーに再束縛する） */
  adoptPreparedContinuation(
    promptId: string,
    settledResults?: boolean,
  ): Promise<void>;
  /**
   * Commits the agent-wait safety point: admitted foreground child runs as
   * `await_agent` with `durable_wait`. Agent calls bypass the Broker
   * pipeline and write no `tool.intent`, so without this checkpoint a
   * restarted Harness can only decline the parked Turn. Replay-safe: an
   * identical restated run set answers the same boundary, a conflicting set
   * conflicts. `turn` binds the wait exactly as `commitAwaitRuntimeBatch`
   * does — it is required: skipping it skips both the turn-binding guard
   * and the activation adoption. The batch entries must be unique on
   * `childRunId` and on `functionCallId` and must not already be consumed.
   *
   * 日本語
   * エージェント待ちの安全点をコミットする: 受理済みのフォアグラウンド子実行を `await_agent`
   * （境界 `durable_wait`）として記録する。エージェント呼び出しは Broker パイプラインを経由せず
   * `tool.intent` も書かないため、このチェックポイントがないと再起動した Harness は保留中の
   * ターンを辞退するしかない。再送に安全: 同一の run 集合を再提示すれば同じ境界を返し、
   * 異なる集合なら競合になる。`turn` は `commitAwaitRuntimeBatch` と同様に待ちを束縛するもので必須
   * （省略するとターン束縛のガードとアクティベーションの引き継ぎの両方が飛ばされるため）。
   * バッチの各要素は `childRunId` と `functionCallId` で一意で、まだ消費されていてはならない。
   */
  commitAwaitAgent(
    runs: readonly HarnessAgentWaitRun[],
    turn: { readonly turnId: string; readonly promptId: string },
    attempt?: {
      readonly attemptId: string;
      readonly routeRef: ManagedSessionDurableRef;
    },
  ): Promise<HarnessDurableWaitBoundary>;
  /**
   * Marks one waited child run consumed after its fold committed. The wait
   * stays `await_agent` while runs remain; with every run consumed the
   * continuation advances to `model_output_committed`. Returns null when no
   * durable wait is in progress; rejects when the open durable wait is not
   * the agent wait; restating an already-consumed run answers the same
   * checkpoint.
   *
   * 日本語
   * 待っていた子実行 1 件について、取り込みのコミット後に consumed を付ける。run が残る間は
   * `await_agent` のまま、全件消費されると `model_output_committed` へ進む。永続待ちが
   * 進行していなければ null を返し、開いている永続待ちがエージェント待ちでなければ拒否する。
   * 既に消費済みの run を再提示すると同じチェックポイントを返す。
   */
  resolveAwaitAgent(childRunId: string): Promise<HarnessCheckpointV1 | null>;
  /**
   * Commits the command-wait safety point (H4e-b3): the batch's member
   * command calls as `await_command` with `durable_wait`. A command batch
   * is admitted before the first call of the batch runs, so the checkpoint
   * must name every command call of the batch — replay-safe the way
   * `commitAwaitAgent` is: an identical restated run set answers the same
   * boundary, a conflicting set conflicts. `turn` binds the wait exactly
   * as it binds the agent wait. `holdsWorkspaceMount` reports whether the
   * Turn keeps the Workspace mount it took in an earlier batch, so a
   * resumed wait takes the Runtime lease back. The batch entries must be
   * unique on `commandId` and on `functionCallId` and none already folded.
   *
   * 日本語
   * コマンド待ちの安全点（H4e-b3）をコミットする: バッチ内のメンバーのコマンド呼び出しを
   * `await_command`（境界 `durable_wait`）として記録する。コマンドバッチはその最初の呼び出しが
   * 動く前に受理されるので、チェックポイントはバッチの全コマンド呼び出しを列挙しなければならない。
   * `commitAwaitAgent` と同様に再送に安全（同一集合なら同じ境界、異なれば競合）。`turn` は
   * エージェント待ちと同じく待ちを束縛する。`holdsWorkspaceMount` はターンが以前のバッチで
   * 取得したワークスペースマウントを保持しているかを表し、再開時にランタイムリースを取り戻すのに使う。
   * バッチ要素は `commandId` と `functionCallId` で一意で、folded 済みのものを含んではならない。
   */
  commitAwaitCommand(
    runs: readonly HarnessCommandWaitRun[],
    turn: { readonly turnId: string; readonly promptId: string },
    options: {
      readonly holdsWorkspaceMount: boolean;
      readonly attempt?: {
        readonly attemptId: string;
        readonly routeRef: ManagedSessionDurableRef;
      };
    },
  ): Promise<HarnessDurableWaitBoundary>;
  /**
   * Marks one parked command call folded after its reply committed. The
   * wait stays `await_command` while calls remain; with every call folded
   * the continuation advances to `model_output_committed`. Returns null
   * when no durable wait is in progress; rejects when the open durable
   * wait is not the command wait; restating an already-folded call
   * answers the same checkpoint. `options.timedOut` stamps decision 4's
   * durable lock on the Turn, so a replacement owner of the same Turn
   * refuses the next command at once.
   *
   * 日本語
   * 保留中のコマンド呼び出し 1 件について、応答のコミット後に folded を付ける。呼び出しが残る間は
   * `await_command` のまま、全件 folded で `model_output_committed` へ進む。永続待ちがなければ
   * null、開いている永続待ちがコマンド待ちでなければ拒否、folded 済みの再提示は同じチェックポイントを返す。
   * `options.timedOut` はターンに決定事項 4 の永続ロックを刻み、同じターンの代替オーナーが
   * 次のコマンドを即座に拒否するようにする。
   */
  resolveAwaitCommand(
    commandId: string,
    options?: { readonly timedOut?: boolean },
  ): Promise<HarnessCheckpointV1 | null>;
  /**
   * Stamps decision 4's durable lock on the parked command wait's Turn at
   * detection time — before the timed-out call settles or answers. The
   * lock is the Turn's, never the wait group's: every later checkpoint of
   * the Turn carries it, through later command batches and Runtime work
   * alike, so a replacement owner refuses the Turn's next command; the
   * evidence of that refusal is structural, never a scan of journaled
   * text. No-op where the open durable wait is not a command wait, and
   * never folds any run. Restating it on an already-locked Turn is a
   * silent replay.
   *
   * 日本語
   * タイムアウトを検出した時点で（タイムアウトした呼び出しが決着・応答する前に）、保留中の
   * コマンド待ちのターンに決定事項 4 の永続ロックを刻む。ロックは待ちグループではなくターンの
   * ものなので、以降のそのターンのチェックポイントはすべて（後続のコマンドバッチやランタイム作業を
   * 経ても）ロックを持ち越し、代替オーナーはそのターンの次のコマンドを拒否する。拒否の証拠は
   * 構造的なものであり、ジャーナル上のテキストを走査して判断するものではない。開いている永続待ちが
   * コマンド待ちでなければ何もせず、run を取り込むこともない。既にロック済みのターンへの再実行は
   * 黙って同じ結果を返す。
   */
  markCommandWaitTimeout(): Promise<HarnessCheckpointV1 | null>;
  /**
   * Commits safety point C: an admitted Runtime tool as `await_runtime` with
   * `durable_wait`. The original executionCallId is dispatched at most once.
   *
   * 日本語
   * 安全点 C をコミットする: 受理済みのランタイムツールを `await_runtime`（境界 `durable_wait`）として
   * 記録する。元の executionCallId は高々 1 回しか送出されない（at-most-once）。
   */
  commitAwaitRuntime(
    request: ManagedAwaitRuntimeCommit,
  ): Promise<HarnessDurableWaitBoundary>;
  /**
   * Atomically commits a batch of admitted Runtime tools before any member
   * starts executing.
   *
   * 日本語
   * 受理済みランタイムツールのバッチを、どのメンバーも実行を始める前に原子的（atomic）にコミットする。
   */
  commitAwaitRuntimeBatch(
    requests: readonly ManagedAwaitRuntimeCommit[],
    turn?: { readonly turnId: string; readonly promptId: string },
  ): Promise<HarnessDurableWaitBoundary>;
  /**
   * Settles admitted Runtime work so the turn may continue from
   * `results_ready`. No-op when the handle is not waiting on Runtime.
   *
   * 日本語
   * 受理済みのランタイム作業を決着させ、ターンが `results_ready` から続行できるようにする。
   * ランタイム待ちでなければ何もしない。
   */
  resolveAwaitRuntime(
    executionCallId: string,
    outcomeRef: ManagedSessionDurableRef,
  ): Promise<HarnessCheckpointV1 | null>;
  /**
   * Marks unconsumed settled Runtime receipts as consumed once the host has
   * recorded them durably ready for the model — on the Hosted turn, present
   * on the next model request; on the local host, committed before the next
   * model round starts. No-op when the handle is not at `results_ready`.
   *
   * 日本語
   * ホストが結果を「モデルに渡す準備ができた」と永続的に記録した後で、未消費の決着済み
   * ランタイム受領結果を consumed にする。ホスト型ターンでは次のモデルリクエストに載せた時点、
   * ローカルホストでは次のモデルラウンド開始前にコミットした時点。`results_ready` でなければ何もしない。
   */
  consumeRuntimeResults(): Promise<HarnessCheckpointV1 | null>;
  /**
   * Closes a consumed `results_ready` continuation after the model request
   * finishes. No-op until every settled receipt is consumed.
   *
   * 日本語
   * モデルリクエスト完了後、消費済みの `results_ready` 継続を閉じる（turn_settled にする）。
   * 決着済み受領結果がすべて消費されるまでは何もしない。
   */
  settleConsumedRuntimeContinuation(): Promise<HarnessCheckpointV1 | null>;
  /**
   * Trusted Harness calls this only after an original after-tool Hook stop
   * has settled. Close that continuation without claiming model consumption.
   *
   * 日本語
   * 信頼された Harness が、元のツール実行後 Hook による停止が決着した後にだけ呼ぶ。
   * モデルが結果を消費したとは主張せずに、その継続を閉じる。
   */
  settleHookStoppedRuntimeContinuation(): Promise<HarnessCheckpointV1 | null>;
}

/**
 * Builds a logical Harness handle for one activation. The caller must already
 * hold the session writer and a matching live activation; this does not
 * acquire either, and it does not start the model.
 *
 * 日本語
 * 1 つのアクティベーション用の論理的な Harness ハンドルを作る。呼び出し側は既にセッションの
 * 書き込み権と、一致する生きたアクティベーションを保持していなければならない。この関数は
 * どちらも取得せず、モデルも開始しない。
 * 【補足】`Pick<ManagedSession, 'authority' | 'activation'>` は型から指定プロパティだけを抜き出す
 * ユーティリティ型。呼び出し元例: packages/cli/src/serve/hosted-harness-session/turn.ts。
 */
export function createManagedHarnessHandle(
  session: Pick<ManagedSession, 'authority' | 'activation'>,
): ManagedHarnessHandle {
  return new LocalManagedHarnessHandle(session.authority, session.activation);
}

// 【補足】ManagedHarnessHandle の実装。主な内部状態:
// - ran: run() を既に呼んだか（1 ハンドルで 1 回だけ）
// - runStartCheckpointId: run() 開始時のチェックポイント ID（それ自体は安全点とみなさない）
// - detached: detach() 済みか
// - checkpointMutation: チェックポイント更新を直列化するための Promise チェーン（簡易ミューテックス）
// コンストラクタ引数の `private readonly authority` は TypeScript の「パラメータプロパティ」で、
// 宣言とフィールド代入を同時に行う（Java でいう this.authority = authority の省略形）。
class LocalManagedHarnessHandle implements ManagedHarnessHandle {
  private ran = false;
  private runStartCheckpointId: string | undefined;
  private detached = false;
  private checkpointMutation = Promise.resolve();

  constructor(
    private readonly authority: LocalManagedSessionAuthority,
    readonly activation: {
      readonly activationId: string;
      readonly epoch: number;
    },
  ) {}

  ensureRunnable(): Promise<HarnessCheckpointV1> {
    return this.mutateCheckpoint(() => this.ensureRunnableUnlocked());
  }

  async ensureCheckpoint(): Promise<HarnessCheckpointV1> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      let authorization = await this.authority.harnessRunAuthorization();
      // A log without any checkpoint starts here, whether it is empty or
      // only carries records from slices that wrote none: blocked with no
      // checkpoint means content from a slice that recorded before this one,
      // and nothing else reaches the branch.
      // 日本語: チェックポイントを 1 つも持たないログは、空であれ、チェックポイントを書かなかった
      // スライスの記録だけを持つものであれ、ここから開始する。「チェックポイントなしで blocked」とは
      // このスライスより前に記録したスライスの内容があるという意味で、他にこの分岐に来る経路はない。
      if (
        authorization.status === 'initial' ||
        (authorization.status === 'blocked' &&
          authorization.reason === 'missing_checkpoint')
      ) {
        await this.commitInitialBeforeModel();
        authorization = await this.authority.harnessRunAuthorization();
      }
      if (authorization.status === 'blocked') {
        throw new ManagedHarnessBlockedError(authorization);
      }
      if (authorization.status !== 'runnable') {
        throw new ManagedHarnessBlockedError({
          status: 'blocked',
          reason: 'missing_checkpoint',
        });
      }
      return authorization.checkpoint;
    });
  }

  // 【補足】ロック（mutateCheckpoint）取得済みの前提で呼ぶ内部版。復元バンドルの検証 →
  // 実行可否の判定 → 初回なら before_model をコミット → モデル開始可能フェーズかを確認、の順。
  private async ensureRunnableUnlocked(): Promise<HarnessCheckpointV1> {
    this.assertNotDetached();
    this.assertCurrentActivation();
    assertManagedSessionRestoreBundle(await this.authority.restoreBundle());
    let authorization = await this.authority.harnessRunAuthorization();
    if (authorization.status === 'initial') {
      await this.commitInitialBeforeModel();
      authorization = await this.authority.harnessRunAuthorization();
    }
    return this.requireModelStart(authorization);
  }

  async run<T>(agent: () => Promise<T>): Promise<T> {
    const { running } = await this.mutateCheckpoint(async () => {
      const checkpoint = await this.ensureRunnableUnlocked();
      if (this.ran) {
        throw new ManagedSessionConflictError(
          'a harness handle runs the Agent at most once.',
        );
      }
      this.ran = true;
      this.runStartCheckpointId = checkpoint.identity.checkpointId;
      // The Agent may commit checkpoints itself, so release the queue before
      // awaiting its completion.
      // 日本語: エージェント自身がチェックポイントをコミットすることがあるので、完了を待つ前に
      // キュー（ロック）を解放する。
      // 【補足】Promise をオブジェクトに包んで返すのがポイント。async 関数から Promise を直接返すと
      // 自動的に await されてしまい、ロックを持ったままエージェント完了を待ってデッドロックする。
      return { running: agent() };
    });
    return running;
  }

  async requestBoundary(): Promise<HarnessSafetyBoundary> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (
        latest === undefined ||
        latest.checkpointId === this.runStartCheckpointId ||
        !isHarnessSafetyBoundary(latest.boundary)
      ) {
        throw new ManagedSessionConflictError(
          'harness is not at a turn-complete or durable-wait safety point.',
        );
      }
      const authorization = await this.requireRunnableAuthorization();
      const phase = authorization.checkpoint.continuation.phase;
      if (
        latest.boundary === HARNESS_DURABLE_WAIT_BOUNDARY &&
        phase !== 'await_action' &&
        phase !== 'await_runtime' &&
        phase !== 'await_agent' &&
        phase !== 'await_command'
      ) {
        throw new ManagedSessionConflictError(
          'durable-wait checkpoint is not an await_action, await_runtime, await_agent, or await_command phase.',
        );
      }
      return {
        kind:
          latest.boundary === HARNESS_DURABLE_WAIT_BOUNDARY
            ? 'durable_wait'
            : 'turn_complete',
        checkpointId: latest.checkpointId,
        coveredSequence: latest.coveredSequence,
        activationId: this.activation.activationId,
        epoch: this.activation.epoch,
      };
    });
  }

  isDetached(): boolean {
    return this.detached;
  }

  async detach(): Promise<void> {
    return this.mutateCheckpoint(async () => {
      if (this.detached) return;
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (
        latest === undefined ||
        latest.checkpointId === this.runStartCheckpointId ||
        !isHarnessSafetyBoundary(latest.boundary)
      ) {
        throw new ManagedSessionConflictError(
          'harness cannot detach before a turn-complete or durable-wait checkpoint.',
        );
      }
      const authorization = await this.authority.harnessRunAuthorization();
      if (
        authorization.status === 'runnable' &&
        authorization.checkpoint.continuation.phase === 'await_runtime'
      ) {
        const gate = managedRuntimeDispatchGate(
          this.authority.sessionHeader.sessionKey,
        );
        // A settled binding needs no handoff: resolving it returns early, so
        // handing it off would only re-insert an already-settled id that
        // pruning may have evicted, as a handed-off entry that never settles.
        // 日本語: 決着済みの束縛は引き渡し不要。その解決は早期 return するので、引き渡すと
        // 刈り込み（pruning）で既に追い出されたかもしれない決着済み ID を、決して決着しない
        // 引き渡しエントリとして再登録してしまうだけになる。
        const settled = new Set(
          (authorization.checkpoint.tools?.items ?? [])
            .filter((item) => item.state === 'settled')
            .map((item) => item.executionCallId),
        );
        for (const binding of authorization.checkpoint.runtime?.bindings ??
          []) {
          if (settled.has(binding.executionCallId)) continue;
          gate.handoff(binding.executionCallId);
        }
      }
      this.detached = true;
    });
  }

  // 【補足】処理の流れ: 1) 既に永続待ち中なら、同じ requestId の承認待ちであれば同じ境界を返し
  // （冪等）、違えば競合。2) 実行可能状態を確保し、ターン／アクティベーションの整合性を確認
  // （新しいターンを始められる before_model / turn_settled 以外では別ターンへの切替を拒否）。
  // 3) await_action チェックポイントを作ってコミットし、境界を返す。
  async commitDurableWait(
    request: ManagedDurableWaitCommit,
    turn?: { readonly turnId: string; readonly promptId: string },
  ): Promise<HarnessDurableWaitBoundary> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary === HARNESS_DURABLE_WAIT_BOUNDARY) {
        const authorization = await this.requireRunnableAuthorization();
        const approval = authorization.checkpoint.approval;
        if (
          authorization.checkpoint.continuation.phase === 'await_action' &&
          approval?.requestId === request.requestId
        ) {
          return {
            kind: 'durable_wait',
            checkpointId: latest.checkpointId,
            coveredSequence: latest.coveredSequence,
            activationId: this.activation.activationId,
            epoch: this.activation.epoch,
          };
        }
        throw new ManagedSessionConflictError(
          'harness is already waiting on a different approval.',
        );
      }

      const runnable = await this.ensureRunnableUnlocked();
      const startsTurn =
        runnable.continuation.phase === 'before_model' ||
        runnable.continuation.phase === 'turn_settled';
      if (
        turn &&
        (turn.turnId !== runnable.identity.turnId ||
          turn.promptId !== runnable.identity.promptId) &&
        !startsTurn
      ) {
        throw new ManagedSessionConflictError(
          'an approval cannot change the current unfinished turn.',
        );
      }
      if (
        turn &&
        runnable.identity.activationId !== this.activation.activationId &&
        !startsTurn
      ) {
        throw new ManagedSessionConflictError(
          'an approval cannot continue a prior activation.',
        );
      }
      const previous = turn
        ? {
            ...runnable,
            identity: {
              ...runnable.identity,
              ...turn,
              activationId: this.activation.activationId,
            },
          }
        : runnable;
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createAwaitActionHarnessCheckpoint({
        previous,
        ...identity,
        attempt: previous.attempt ?? {
          attemptId: request.attemptId,
          routeRef: request.routeRef,
          capabilityRef: null,
          samplingRef: null,
          outputState: 'output_committed',
          usageRef: null,
          budgetConsumed: 0,
        },
        approval: {
          requestId: request.requestId,
          kind: request.kind,
          source: request.source,
          optionsRef: request.optionsRef,
          inputRevision: request.inputRevision,
          confirmationVersion: null,
          state: 'requested',
          decisionRef: null,
          invocationRef: request.invocationRef,
        },
      });
      await this.commitHarnessCheckpoint(
        `harness:await_action:${this.activation.activationId}:${request.requestId}`,
        checkpoint,
        HARNESS_DURABLE_WAIT_BOUNDARY,
        request.source === 'tool_call' ? request : undefined,
      );
      const committed = this.authority.latestCheckpoint;
      if (committed === undefined) {
        throw new ManagedSessionConflictError(
          'durable wait was committed but no checkpoint was recorded.',
        );
      }
      return {
        kind: 'durable_wait',
        checkpointId: committed.checkpointId,
        coveredSequence: committed.coveredSequence,
        activationId: this.activation.activationId,
        epoch: this.activation.epoch,
      };
    });
  }

  async resolveDurableWait(): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary !== HARNESS_DURABLE_WAIT_BOUNDARY) {
        return null;
      }
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      if (previous.continuation.phase !== 'await_action') {
        throw new ManagedSessionConflictError(
          'durable-wait checkpoint is not an await_action phase.',
        );
      }
      const requestId = previous.approval?.requestId;
      const action =
        requestId === undefined ? undefined : this.authority.action(requestId);
      if (action === undefined || action.state === 'requested') {
        throw new ManagedSessionConflictError(
          'durable wait cannot resolve before a final action decision.',
        );
      }
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createModelOutputCommittedHarnessCheckpoint({
        previous: {
          ...previous,
          identity: {
            ...previous.identity,
            activationId: this.activation.activationId,
          },
        },
        ...identity,
      });
      await this.commitHarnessCheckpoint(
        `harness:model_output_committed:${this.activation.activationId}`,
        checkpoint,
        null,
      );
      return checkpoint;
    });
  }

  async commitAwaitAgent(
    runs: readonly HarnessAgentWaitRun[],
    turn: { readonly turnId: string; readonly promptId: string },
    attempt?: {
      readonly attemptId: string;
      readonly routeRef: ManagedSessionDurableRef;
    },
  ): Promise<HarnessDurableWaitBoundary> {
    if (runs.length === 0) {
      throw new ManagedSessionConflictError(
        'Agent wait batch must contain at least one run.',
      );
    }
    // Boundary-side validation the parser keeps only on the read path:
    // refuse here, or the duplicate / already-consumed batch becomes a
    // checkpoint durable-blocked forever at the next read (R1-30).
    // 日本語: パーサーは読み出し側でしか検証しないので、書き込み側の境界でもここで拒否する。
    // さもないと重複や消費済みを含むバッチが、次回読み出し時に永続的にブロックされる
    // チェックポイントになってしまう（R1-30）。
    const seenChildRuns = new Set<string>();
    const seenCalls = new Set<string>();
    for (const run of runs) {
      if (
        seenChildRuns.has(run.childRunId) ||
        seenCalls.has(run.functionCallId)
      ) {
        throw new ManagedSessionConflictError(
          'Agent wait batch entries must be unique on childRunId and functionCallId.',
        );
      }
      seenChildRuns.add(run.childRunId);
      seenCalls.add(run.functionCallId);
      if (run.consumed) {
        throw new ManagedSessionConflictError(
          `Agent wait batch run ${run.childRunId} is already consumed.`,
        );
      }
    }
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary === HARNESS_DURABLE_WAIT_BOUNDARY) {
        const previous = (await this.requireRunnableAuthorization()).checkpoint;
        // Replay discipline: the identical restated run set against the
        // same wait answers the same boundary — a re-driven batch names the
        // same child runs again; anything else conflicts, never a second
        // wait and never a rewrite.
        // 日本語: 再送の規律。同じ待ちに対して同一の run 集合を再提示した場合は同じ境界を返す
        // （再駆動されたバッチは同じ子実行を再び名指しする）。それ以外は競合とし、2 つ目の待ちを
        // 作ったり書き換えたりは決してしない。
        // 【補足】`same` は順序を無視した集合の等価判定（双方向の包含チェック）。
        if (previous.continuation.phase === 'await_agent') {
          const waited = previous.agentWait?.runs ?? [];
          const same =
            runs.length === waited.length &&
            runs.every((run) =>
              waited.some(
                (existing) =>
                  existing.childRunId === run.childRunId &&
                  existing.functionCallId === run.functionCallId,
              ),
            ) &&
            waited.every((existing) =>
              runs.some(
                (run) =>
                  run.childRunId === existing.childRunId &&
                  run.functionCallId === existing.functionCallId,
              ),
            );
          if (same) {
            return {
              kind: 'durable_wait',
              checkpointId: latest.checkpointId,
              coveredSequence: latest.coveredSequence,
              activationId: this.activation.activationId,
              epoch: this.activation.epoch,
            } satisfies HarnessDurableWaitBoundary;
          }
          throw new ManagedSessionConflictError(
            'harness is already waiting on different child runs.',
          );
        }
        throw new ManagedSessionConflictError(
          'the durable wait in progress must resolve before the agent wait.',
        );
      }
      const runnable = await this.ensureRunnableUnlocked();
      const startsTurn =
        runnable.continuation.phase === 'before_model' ||
        runnable.continuation.phase === 'turn_settled';
      if (
        (turn.turnId !== runnable.identity.turnId ||
          turn.promptId !== runnable.identity.promptId) &&
        !startsTurn
      ) {
        throw new ManagedSessionConflictError(
          'an agent wait cannot change the current unfinished turn.',
        );
      }
      if (
        runnable.identity.activationId !== this.activation.activationId &&
        !startsTurn
      ) {
        throw new ManagedSessionConflictError(
          'an agent wait cannot continue a prior activation.',
        );
      }
      const previous = {
        ...runnable,
        identity: {
          ...runnable.identity,
          ...turn,
          activationId: this.activation.activationId,
        },
      };
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createAwaitAgentHarnessCheckpoint({
        previous,
        ...identity,
        attempt:
          previous.attempt ??
          (attempt
            ? {
                attemptId: attempt.attemptId,
                routeRef: attempt.routeRef,
                capabilityRef: null,
                samplingRef: null,
                outputState: 'output_committed',
                usageRef: null,
                budgetConsumed: 0,
              }
            : null),
        agentWait: { runs },
      });
      await this.commitHarnessCheckpoint(
        `harness:await_agent:${this.activation.activationId}:${runs.map((run) => run.childRunId).join(',')}`,
        checkpoint,
        HARNESS_DURABLE_WAIT_BOUNDARY,
      );
      const committed = this.authority.latestCheckpoint;
      if (committed === undefined) {
        throw new ManagedSessionConflictError(
          'agent wait was committed but no checkpoint was recorded.',
        );
      }
      return {
        kind: 'durable_wait',
        checkpointId: committed.checkpointId,
        coveredSequence: committed.coveredSequence,
        activationId: this.activation.activationId,
        epoch: this.activation.epoch,
      };
    });
  }

  async commitAwaitCommand(
    runs: readonly HarnessCommandWaitRun[],
    turn: { readonly turnId: string; readonly promptId: string },
    options: {
      readonly holdsWorkspaceMount: boolean;
      readonly attempt?: {
        readonly attemptId: string;
        readonly routeRef: ManagedSessionDurableRef;
      };
    },
  ): Promise<HarnessDurableWaitBoundary> {
    if (runs.length === 0) {
      throw new ManagedSessionConflictError(
        'Command wait batch must contain at least one run.',
      );
    }
    // Boundary-side validation the parser keeps only on the read path:
    // refuse here, or the duplicate / already-folded batch becomes a
    // checkpoint durable-blocked forever at the next read.
    // 日本語: パーサーは読み出し側でしか検証しないので、ここで拒否する。さもないと重複や
    // folded 済みを含むバッチが、次回読み出し時に永続的にブロックされるチェックポイントになる。
    const seenCommands = new Set<string>();
    const seenCalls = new Set<string>();
    for (const run of runs) {
      if (
        seenCommands.has(run.commandId) ||
        seenCalls.has(run.functionCallId)
      ) {
        throw new ManagedSessionConflictError(
          'Command wait batch entries must be unique on commandId and functionCallId.',
        );
      }
      seenCommands.add(run.commandId);
      seenCalls.add(run.functionCallId);
      if (run.folded) {
        throw new ManagedSessionConflictError(
          `Command wait batch run ${run.commandId} is already folded.`,
        );
      }
    }
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary === HARNESS_DURABLE_WAIT_BOUNDARY) {
        const previous = (await this.requireRunnableAuthorization()).checkpoint;
        // Replay discipline: the identical restated run set against the
        // same wait answers the same boundary — a re-driven batch names the
        // same commands again; anything else conflicts, never a second
        // wait and never a rewrite.
        // 日本語: 再送の規律。同じ待ちに同一の run 集合を再提示した場合は同じ境界を返す
        // （再駆動されたバッチは同じコマンドを再び名指しする）。それ以外は競合とし、
        // 2 つ目の待ちの作成や書き換えは決してしない。
        if (previous.continuation.phase === 'await_command') {
          const waited = previous.commandWait?.runs ?? [];
          const same =
            runs.length === waited.length &&
            runs.every((run) =>
              waited.some(
                (existing) =>
                  existing.commandId === run.commandId &&
                  existing.functionCallId === run.functionCallId,
              ),
            ) &&
            waited.every((existing) =>
              runs.some(
                (run) =>
                  run.commandId === existing.commandId &&
                  run.functionCallId === existing.functionCallId,
              ),
            );
          if (same) {
            return {
              kind: 'durable_wait',
              checkpointId: latest.checkpointId,
              coveredSequence: latest.coveredSequence,
              activationId: this.activation.activationId,
              epoch: this.activation.epoch,
            } satisfies HarnessDurableWaitBoundary;
          }
          throw new ManagedSessionConflictError(
            'harness is already waiting on different commands.',
          );
        }
        throw new ManagedSessionConflictError(
          'the durable wait in progress must resolve before the command wait.',
        );
      }
      const runnable = await this.ensureRunnableUnlocked();
      const startsTurn =
        runnable.continuation.phase === 'before_model' ||
        runnable.continuation.phase === 'turn_settled';
      if (
        (turn.turnId !== runnable.identity.turnId ||
          turn.promptId !== runnable.identity.promptId) &&
        !startsTurn
      ) {
        throw new ManagedSessionConflictError(
          'a command wait cannot change the current unfinished turn.',
        );
      }
      if (
        runnable.identity.activationId !== this.activation.activationId &&
        !startsTurn
      ) {
        throw new ManagedSessionConflictError(
          'a command wait cannot continue a prior activation.',
        );
      }
      const previous = {
        ...runnable,
        identity: {
          ...runnable.identity,
          ...turn,
          activationId: this.activation.activationId,
        },
      };
      const identity = this.nextCheckpointIdentity();
      const attempt = options.attempt;
      const checkpoint = createAwaitCommandHarnessCheckpoint({
        previous,
        ...identity,
        attempt:
          previous.attempt ??
          (attempt
            ? {
                attemptId: attempt.attemptId,
                routeRef: attempt.routeRef,
                capabilityRef: null,
                samplingRef: null,
                outputState: 'output_committed',
                usageRef: null,
                budgetConsumed: 0,
              }
            : null),
        commandWait: {
          runs,
          holdsWorkspaceMount: options.holdsWorkspaceMount,
        },
      });
      await this.commitHarnessCheckpoint(
        `harness:await_command:${this.activation.activationId}:${runs.map((run) => run.commandId).join(',')}`,
        checkpoint,
        HARNESS_DURABLE_WAIT_BOUNDARY,
      );
      const committed = this.authority.latestCheckpoint;
      if (committed === undefined) {
        throw new ManagedSessionConflictError(
          'command wait was committed but no checkpoint was recorded.',
        );
      }
      return {
        kind: 'durable_wait',
        checkpointId: committed.checkpointId,
        coveredSequence: committed.coveredSequence,
        activationId: this.activation.activationId,
        epoch: this.activation.epoch,
      };
    });
  }

  async resolveAwaitAgent(
    childRunId: string,
  ): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary !== HARNESS_DURABLE_WAIT_BOUNDARY) {
        // The wait already advanced: the carried all-consumed group on
        // model_output_committed. Restating a consumed run replays
        // silently under the parking activation, but a fresh activation
        // owes the Turn-bound commits its identity — `consumeRuntimeResults`
        // no-ops on this phase, so without the adoption here the next
        // `commitAwaitRuntimeBatch` would throw "Runtime work cannot
        // continue a prior activation" (R2-1). `null` means only "this
        // resolve is inapplicable here": the authorization read itself
        // must surface — swallowing it would let the continue route start
        // the model round on an identity the adoption never proved (R2-9).
        // 日本語: 待ちは既に先へ進んでいる（全件消費済みグループを持ち越した model_output_committed）。
        // 消費済み run の再提示は、待ちを保留したアクティベーションの下では黙って同じ結果を返すが、
        // 新しいアクティベーションはターンに紐づくコミットに自分の識別情報を与える義務がある。
        // `consumeRuntimeResults` はこのフェーズでは何もしないので、ここで引き継ぎ（adoption）を
        // しないと次の `commitAwaitRuntimeBatch` が「Runtime work cannot continue a prior activation」
        // を投げてしまう（R2-1）。`null` は「この resolve はここでは該当しない」という意味だけであり、
        // 認可の読み出し自体のエラーは表に出さなければならない。握りつぶすと、continue ルートが
        // 引き継ぎで証明されていない識別情報のままモデルラウンドを始めてしまう（R2-9）。
        const previous = (await this.requireRunnableAuthorization()).checkpoint;
        if (
          previous.continuation.phase !== 'model_output_committed' ||
          previous.agentWait === null ||
          !previous.agentWait.runs.every((run) => run.consumed) ||
          !previous.agentWait.runs.some((run) => run.childRunId === childRunId)
        ) {
          return null;
        }
        if (previous.identity.activationId === this.activation.activationId) {
          return previous;
        }
        const identity = this.nextCheckpointIdentity();
        const adopted: HarnessCheckpointV1 = {
          ...previous,
          resume: {
            ...previous.resume,
            throughSequence: identity.coveredSequence,
          },
          identity: {
            ...previous.identity,
            checkpointId: identity.checkpointId,
            coveredSequence: identity.coveredSequence,
            previousCheckpointId: identity.previousCheckpointId,
            activationId: this.activation.activationId,
          },
        };
        await this.commitHarnessCheckpoint(
          `harness:model_output_committed:${this.activation.activationId}:${childRunId}`,
          adopted,
          null,
        );
        return adopted;
      }
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      if (previous.continuation.phase !== 'await_agent') {
        throw new ManagedSessionConflictError(
          'durable-wait checkpoint is not an await_agent phase.',
        );
      }
      const waited = previous.agentWait?.runs.find(
        (candidate) => candidate.childRunId === childRunId,
      );
      if (waited?.consumed === true) return previous;
      const identity = this.nextCheckpointIdentity();
      // A replacement owner that folds the last owed run feeds the Turn's
      // next tool batch to the model: adopt the Turn's identity on the
      // advancing commit, or that batch is refused as work of a prior
      // activation. Consumption before the last run keeps the parking
      // activation — the wait is still the dead owner's in flight.
      // 日本語: 最後に残った run を取り込む代替オーナーは、ターンの次のツールバッチをモデルへ渡す。
      // そのため前進するコミットでターンの識別情報を引き継がないと、そのバッチは以前の
      // アクティベーションの作業として拒否される。最後より前の消費では保留したアクティベーションの
      // ままにする（待ちはまだ停止したオーナーの実行中のものだから）。
      // 【補足】`agentWait!` の `!` は非 null アサーション（null でないとコンパイラに伝える）。
      const willAdvance = previous.agentWait!.runs.every(
        (run) => run.childRunId === childRunId || run.consumed,
      );
      const adopted =
        willAdvance &&
        previous.identity.activationId !== this.activation.activationId
          ? {
              ...previous,
              identity: {
                ...previous.identity,
                activationId: this.activation.activationId,
              },
            }
          : previous;
      const checkpoint = createConsumedAgentWaitHarnessCheckpoint({
        previous: adopted,
        ...identity,
        childRunId,
      });
      const advanced =
        checkpoint.continuation.phase === 'model_output_committed';
      await this.commitHarnessCheckpoint(
        `harness:${checkpoint.continuation.phase}:${this.activation.activationId}:${childRunId}`,
        checkpoint,
        advanced ? null : HARNESS_DURABLE_WAIT_BOUNDARY,
      );
      return checkpoint;
    });
  }

  async resolveAwaitCommand(
    commandId: string,
    options?: { readonly timedOut?: boolean },
  ): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary !== HARNESS_DURABLE_WAIT_BOUNDARY) {
        // The wait already advanced: the carried all-folded group on
        // model_output_committed. Restating a folded call replays
        // silently under the parking activation, but a fresh activation
        // owes the Turn-bound commits its identity.
        // 日本語: 待ちは既に先へ進んでいる（全件 folded のグループを持ち越した model_output_committed）。
        // folded 済み呼び出しの再提示は保留したアクティベーションの下では黙って同じ結果を返すが、
        // 新しいアクティベーションはターンに紐づくコミットへ自分の識別情報を与える必要がある。
        const previous = (await this.requireRunnableAuthorization()).checkpoint;
        if (
          previous.continuation.phase !== 'model_output_committed' ||
          previous.commandWait === null ||
          !previous.commandWait.runs.every((run) => run.folded) ||
          !previous.commandWait.runs.some((run) => run.commandId === commandId)
        ) {
          return null;
        }
        if (previous.identity.activationId === this.activation.activationId) {
          return previous;
        }
        const identity = this.nextCheckpointIdentity();
        const adopted: HarnessCheckpointV1 = {
          ...previous,
          resume: {
            ...previous.resume,
            throughSequence: identity.coveredSequence,
          },
          identity: {
            ...previous.identity,
            checkpointId: identity.checkpointId,
            coveredSequence: identity.coveredSequence,
            previousCheckpointId: identity.previousCheckpointId,
            activationId: this.activation.activationId,
          },
        };
        await this.commitHarnessCheckpoint(
          `harness:model_output_committed:${this.activation.activationId}:${commandId}`,
          adopted,
          null,
        );
        return adopted;
      }
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      if (previous.continuation.phase !== 'await_command') {
        throw new ManagedSessionConflictError(
          'durable-wait checkpoint is not an await_command phase.',
        );
      }
      const waited = previous.commandWait?.runs.find(
        (candidate) => candidate.commandId === commandId,
      );
      if (waited?.folded === true) return previous;
      const identity = this.nextCheckpointIdentity();
      // A replacement owner that folds the last owed call feeds the Turn's
      // next tool batch to the model: adopt the Turn's identity on the
      // advancing commit, or that batch is refused as work of a prior
      // activation. A fold before the last run keeps the parking
      // activation — the wait is still the dead owner's in flight.
      // 日本語: 最後に残った呼び出しを取り込む代替オーナーは、ターンの次のツールバッチをモデルへ渡す。
      // 前進するコミットでターンの識別情報を引き継がないと、そのバッチは以前のアクティベーションの
      // 作業として拒否される。最後より前の取り込みでは保留したアクティベーションのままにする
      // （待ちはまだ停止したオーナーの実行中のものだから）。
      const willAdvance = previous.commandWait!.runs.every(
        (run) => run.commandId === commandId || run.folded,
      );
      const adopted =
        willAdvance &&
        previous.identity.activationId !== this.activation.activationId
          ? {
              ...previous,
              identity: {
                ...previous.identity,
                activationId: this.activation.activationId,
              },
            }
          : previous;
      const checkpoint = createConsumedCommandWaitHarnessCheckpoint({
        previous: adopted,
        ...identity,
        commandId,
        timedOut: options?.timedOut,
      });
      const advanced =
        checkpoint.continuation.phase === 'model_output_committed';
      await this.commitHarnessCheckpoint(
        `harness:${checkpoint.continuation.phase}:${this.activation.activationId}:${commandId}`,
        checkpoint,
        advanced ? null : HARNESS_DURABLE_WAIT_BOUNDARY,
      );
      return checkpoint;
    });
  }

  async markCommandWaitTimeout(): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary !== HARNESS_DURABLE_WAIT_BOUNDARY) {
        return null;
      }
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      if (previous.continuation.phase !== 'await_command') {
        return null;
      }
      if (
        previous.identity.turnId !== null &&
        harnessCommandLocked(previous, previous.identity.turnId)
      ) {
        return previous;
      }
      const identity = this.nextCheckpointIdentity();
      const checkpoint: HarnessCheckpointV1 = {
        ...previous,
        commandLock: harnessCommandLockOf(previous),
        identity: {
          ...previous.identity,
          checkpointId: identity.checkpointId,
          coveredSequence: identity.coveredSequence,
          previousCheckpointId: identity.previousCheckpointId,
        },
        resume: {
          ...previous.resume,
          throughSequence: identity.coveredSequence,
        },
      };
      await this.commitHarnessCheckpoint(
        `harness:await_command:${this.activation.activationId}:timedout`,
        checkpoint,
        HARNESS_DURABLE_WAIT_BOUNDARY,
      );
      return checkpoint;
    });
  }

  // 【補足】保存済みの計画を現オーナーへ引き継ぐ。許可されるのは before_model / model_output_committed、
  // settledResults 指定時の results_ready / turn_settled、または前のターンが完全に終わっている
  // （全ツール消費済みかつ turn.settled イベントあり）turn_settled のみ。未払いのランタイム作業
  // （未決着のツール。settledResults 未指定なら未消費のツールも）が残る場合や、新しいターンを
  // 始めるのでないのに promptId が異なる場合は拒否する。
  async adoptPreparedContinuation(
    promptId: string,
    settledResults?: boolean,
  ): Promise<void> {
    await this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      const startsNewTurn =
        previous.continuation.phase === 'turn_settled' &&
        (previous.tools?.items ?? []).every(
          (item) => item.state === 'settled' && item.consumed,
        ) &&
        this.authority
          .eventsInSequenceRange(1, this.authority.committedSequence)
          .some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === previous.identity.turnId,
          );
      if (
        ![
          'before_model',
          'model_output_committed',
          ...(settledResults ? ['results_ready', 'turn_settled'] : []),
          ...(startsNewTurn ? ['turn_settled'] : []),
        ].includes(previous.continuation.phase) ||
        (previous.continuation.phase !== 'before_model' &&
          !startsNewTurn &&
          previous.identity.promptId !== promptId) ||
        !(previous.tools?.items ?? []).every(
          (item) =>
            item.state === 'settled' && (settledResults || item.consumed),
        )
      )
        throw new ManagedSessionConflictError(
          'A saved native plan cannot adopt unpaid Runtime work.',
        );
      const identity = this.nextCheckpointIdentity();
      const checkpoint = {
        ...previous,
        resume: {
          ...previous.resume,
          throughSequence: identity.coveredSequence,
        },
        identity: {
          ...previous.identity,
          ...identity,
          activationId: this.activation.activationId,
          turnId: promptId,
          promptId,
        },
      };
      await this.commitHarnessCheckpoint(
        `harness:prepared_adopt:${this.activation.activationId}:${promptId}`,
        checkpoint,
        null,
      );
    });
  }

  async commitAwaitRuntime(
    request: ManagedAwaitRuntimeCommit,
  ): Promise<HarnessDurableWaitBoundary> {
    return this.commitAwaitRuntimeBatch([request]);
  }

  async commitAwaitRuntimeBatch(
    requests: readonly ManagedAwaitRuntimeCommit[],
    turn?: { readonly turnId: string; readonly promptId: string },
  ): Promise<HarnessDurableWaitBoundary> {
    if (requests.length === 0) {
      throw new ManagedSessionConflictError(
        'Runtime wait batch must contain at least one invocation.',
      );
    }
    // 【補足】処理の流れ:
    //   1. 既存の待ちがあればそれを、なければ実行可能状態を確保して previous とする。
    //   2. ターン／アクティベーションの整合性を確認（下に同一条件のチェックが 2 回あるが動作は同じ）。
    //   3. まだ記録されていない要求（pending）だけを抽出。全件記録済みの場合、永続待ち中なら
    //      既存境界を返し（冪等）、待ちがなければ claim して競合エラーにする（再送出を防ぐ）。
    //   4. 送出ゲート（managedRuntimeDispatchGate）で各 executionCallId を claim し二重送出を防ぐ。
    //   5. ツール項目とランタイム束縛を追加した await_runtime チェックポイントをコミット。
    //   6. 失敗時は claim を unclaim してから例外を再スロー（rethrow）する。
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      const previous =
        latest?.boundary === HARNESS_DURABLE_WAIT_BOUNDARY
          ? (await this.requireRunnableAuthorization()).checkpoint
          : await this.ensureRunnableUnlocked();
      if (
        latest?.boundary === HARNESS_DURABLE_WAIT_BOUNDARY &&
        previous.continuation.phase !== 'await_runtime'
      ) {
        throw new ManagedSessionConflictError(
          'approval wait must resolve before Runtime dispatch.',
        );
      }
      if (
        turn &&
        (turn.turnId !== previous.identity.turnId ||
          turn.promptId !== previous.identity.promptId) &&
        previous.continuation.phase !== 'before_model' &&
        previous.continuation.phase !== 'turn_settled'
      ) {
        throw new ManagedSessionConflictError(
          'Runtime work cannot change the current unfinished turn.',
        );
      }

      if (
        turn &&
        (turn.turnId !== previous.identity.turnId ||
          turn.promptId !== previous.identity.promptId) &&
        previous.continuation.phase !== 'before_model' &&
        previous.continuation.phase !== 'turn_settled'
      ) {
        throw new ManagedSessionConflictError(
          'Runtime work cannot change the current unfinished turn.',
        );
      }
      const priorItems = previous.tools?.items ?? [];
      const pending = requests.filter(
        (request) =>
          !priorItems.some(
            (item) => item.executionCallId === request.executionCallId,
          ),
      );
      const gate = managedRuntimeDispatchGate(
        this.authority.sessionHeader.sessionKey,
      );
      if (pending.length === 0) {
        if (latest?.boundary === HARNESS_DURABLE_WAIT_BOUNDARY) {
          return this.runtimeBoundary();
        }
        gate.claim(requests[0].executionCallId);
        throw new ManagedSessionConflictError(
          'Runtime execution was already recorded without an active wait.',
        );
      }
      if (
        turn &&
        previous.identity.activationId !== this.activation.activationId &&
        previous.continuation.phase !== 'before_model' &&
        previous.continuation.phase !== 'turn_settled'
      ) {
        throw new ManagedSessionConflictError(
          'Runtime work cannot continue a prior activation.',
        );
      }

      const claimed: string[] = [];
      try {
        for (const request of pending) {
          gate.claim(request.executionCallId);
          claimed.push(request.executionCallId);
        }
        const identity = this.nextCheckpointIdentity();
        let nextOrdinal = priorItems.reduce(
          (next, item) => Math.max(next, item.ordinal + 1),
          0,
        );
        const pendingItems = pending.map((request) => {
          const ordinal = Math.max(request.ordinal, nextOrdinal);
          nextOrdinal = ordinal + 1;
          return {
            functionCallId: request.functionCallId,
            toolName: request.toolName,
            executionCallId: request.executionCallId,
            modelMessageId: request.modelMessageId,
            partIndex: request.partIndex,
            ordinal,
            inputDigest: request.inputDigest,
            outcomeSource: 'runtime' as const,
            state: 'in_progress' as const,
            outcomeRef: null,
            consumed: false,
          };
        });
        const checkpoint = createAwaitRuntimeHarnessCheckpoint({
          previous: turn
            ? {
                ...previous,
                identity: {
                  ...previous.identity,
                  ...turn,
                  activationId: this.activation.activationId,
                },
              }
            : previous,
          ...identity,
          attempt: previous.attempt ?? {
            attemptId: pending[0].attemptId,
            routeRef: pending[0].routeRef,
            capabilityRef: null,
            samplingRef: null,
            outputState: 'output_committed',
            usageRef: null,
            budgetConsumed: 0,
          },
          tools: {
            batchId:
              previous.tools?.batchId ?? `batch-${pending[0].functionCallId}`,
            items: [...priorItems, ...pendingItems],
          },
          runtime: {
            bindings: [
              ...(previous.runtime?.bindings ?? []),
              ...pending.map((request) => ({
                executionCallId: request.executionCallId,
                invocationBindingId: request.invocationBindingId,
                capabilityVersion: request.capabilityVersion,
                policyVersion: request.policyVersion,
                mediaVersion: request.mediaVersion,
                state: 'dispatch' as const,
                progressCursor: request.progressCursor,
              })),
            ],
          },
        });
        await this.commitHarnessCheckpoint(
          `harness:await_runtime:${this.activation.activationId}:${pending.map((request) => request.executionCallId).join(',')}`,
          checkpoint,
          HARNESS_DURABLE_WAIT_BOUNDARY,
        );
        return this.runtimeBoundary();
      } catch (error) {
        for (const executionCallId of claimed) gate.unclaim(executionCallId);
        throw error;
      }
    });
  }

  async resolveAwaitRuntime(
    executionCallId: string,
    outcomeRef: ManagedSessionDurableRef,
  ): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const latest = this.authority.latestCheckpoint;
      if (latest?.boundary !== HARNESS_DURABLE_WAIT_BOUNDARY) {
        return null;
      }
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      if (previous.continuation.phase !== 'await_runtime') {
        throw new ManagedSessionConflictError(
          'durable-wait checkpoint is not an await_runtime phase.',
        );
      }
      const item = previous.tools?.items.find(
        (candidate) => candidate.executionCallId === executionCallId,
      );
      if (item?.state === 'settled') return previous;
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createResultsReadyHarnessCheckpoint({
        previous,
        ...identity,
        executionCallId,
        outcomeRef,
      });
      const resultsReady = checkpoint.continuation.phase === 'results_ready';
      await this.commitHarnessCheckpoint(
        `harness:${checkpoint.continuation.phase}:${this.activation.activationId}:${executionCallId}`,
        checkpoint,
        resultsReady ? null : HARNESS_DURABLE_WAIT_BOUNDARY,
      );
      managedRuntimeDispatchGate(
        this.authority.sessionHeader.sessionKey,
      ).settle(executionCallId);
      return checkpoint;
    });
  }

  async consumeRuntimeResults(): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      if (previous.continuation.phase !== 'results_ready') {
        return null;
      }
      const items = previous.tools?.items ?? [];
      // A replacement owner that took the Turn over and now feeds the settled
      // batch to the model adopts the Turn. Without this its next tool batch
      // is refused as Runtime work of a prior activation.
      // 日本語: ターンを引き継ぎ、決着済みバッチをモデルへ渡そうとしている代替オーナーは
      // ターンを自分のものとして引き継ぐ。これがないと次のツールバッチが、以前の
      // アクティベーションのランタイム作業として拒否される。
      const adopt =
        previous.identity.activationId !== this.activation.activationId &&
        items.length > 0 &&
        items.every((item) => item.state === 'settled');
      if (
        items.length === 0 ||
        (!adopt &&
          items.every((item) => item.state !== 'settled' || item.consumed))
      ) {
        return previous;
      }
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createConsumedRuntimeResultsHarnessCheckpoint({
        previous: adopt
          ? {
              ...previous,
              identity: {
                ...previous.identity,
                activationId: this.activation.activationId,
              },
            }
          : previous,
        ...identity,
      });
      await this.commitHarnessCheckpoint(
        `harness:results_consumed:${this.activation.activationId}`,
        checkpoint,
        null,
      );
      return checkpoint;
    });
  }

  async settleConsumedRuntimeContinuation(): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      const items = previous.tools?.items ?? [];
      if (
        previous.continuation.phase !== 'results_ready' ||
        items.length === 0 ||
        items.some((item) => item.state !== 'settled' || !item.consumed)
      ) {
        return null;
      }
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createTurnSettledHarnessCheckpoint({
        previous,
        ...identity,
      });
      await this.commitHarnessCheckpoint(
        `harness:turn_settled:${this.activation.activationId}`,
        checkpoint,
        null,
      );
      return checkpoint;
    });
  }

  async settleHookStoppedRuntimeContinuation(): Promise<HarnessCheckpointV1 | null> {
    return this.mutateCheckpoint(async () => {
      this.assertNotDetached();
      this.assertCurrentActivation();
      const previous = (await this.requireRunnableAuthorization()).checkpoint;
      const items = previous.tools?.items ?? [];
      if (
        previous.continuation.phase !== 'results_ready' ||
        items.length === 0 ||
        items.some((item) => item.state !== 'settled') ||
        items.every((item) => item.consumed)
      ) {
        return null;
      }
      const identity = this.nextCheckpointIdentity();
      const checkpoint = createHookStoppedRuntimeHarnessCheckpoint({
        previous,
        ...identity,
      });
      await this.commitHarnessCheckpoint(
        `harness:hook_stopped:${this.activation.activationId}`,
        checkpoint,
        null,
      );
      return checkpoint;
    });
  }

  private runtimeBoundary(): HarnessDurableWaitBoundary {
    const committed = this.authority.latestCheckpoint;
    if (
      committed === undefined ||
      committed.boundary !== HARNESS_DURABLE_WAIT_BOUNDARY
    ) {
      throw new ManagedSessionConflictError(
        'Runtime wait was committed but no checkpoint was recorded.',
      );
    }
    return {
      kind: 'durable_wait',
      checkpointId: committed.checkpointId,
      coveredSequence: committed.coveredSequence,
      activationId: this.activation.activationId,
      epoch: this.activation.epoch,
    };
  }

  // 【補足】チェックポイント更新を 1 つずつ直列に実行するための非同期ミューテックス。
  // 直前の処理の Promise を待ってから自分の処理を実行し、finally で次の処理を解放する。
  // Node.js はシングルスレッドだが await を挟むと処理が交互に進むため、
  // 「最新チェックポイントを読んで次を書く」操作が競合しないようにこの直列化が必要。
  // `let release!: () => void;` の `!` は「後で必ず代入される」ことをコンパイラに伝える確定代入アサーション。
  private async mutateCheckpoint<T>(mutation: () => Promise<T>): Promise<T> {
    const previous = this.checkpointMutation;
    let release!: () => void;
    this.checkpointMutation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await mutation();
    } finally {
      release();
    }
  }

  private assertNotDetached(): void {
    if (this.detached) {
      throw new ManagedSessionConflictError(
        'harness handle has been detached.',
      );
    }
  }

  // 【補足】このハンドルのアクティベーションが、現在コミットされている生きたアクティベーションと
  // 一致するかを確認する（activationId と epoch が一致し、released / revoked でないこと）。
  // 別プロセスに実行権が移った後の古いハンドルによる書き込み（いわゆる split-brain）を防ぐフェンシング。
  private assertCurrentActivation(): void {
    const current = this.authority.currentActivation;
    if (
      current === undefined ||
      current.activationId !== this.activation.activationId ||
      current.epoch !== this.activation.epoch ||
      current.phase === 'released' ||
      current.phase === 'revoked'
    ) {
      throw new ManagedSessionConflictError(
        'harness handle is not the committed activation.',
      );
    }
  }

  private async requireRunnableAuthorization(): Promise<
    Extract<HarnessRunAuthorization, { status: 'runnable' }>
  > {
    const authorization = await this.authority.harnessRunAuthorization();
    if (authorization.status === 'blocked') {
      throw new ManagedHarnessBlockedError(authorization);
    }
    if (authorization.status !== 'runnable') {
      throw new ManagedHarnessBlockedError({
        status: 'blocked',
        reason: 'missing_checkpoint',
      });
    }
    return authorization;
  }

  private requireModelStart(
    authorization: HarnessRunAuthorization,
  ): HarnessCheckpointV1 {
    if (authorization.status === 'blocked') {
      throw new ManagedHarnessBlockedError(authorization);
    }
    if (authorization.status !== 'runnable') {
      throw new ManagedHarnessBlockedError({
        status: 'blocked',
        reason: 'missing_checkpoint',
      });
    }
    const phase = authorization.checkpoint.continuation.phase;
    if (!HARNESS_MODEL_START_PHASES.has(phase)) {
      throw new ManagedHarnessBlockedError({
        status: 'blocked',
        reason: 'invalid_state',
        message: `${phase} is not a model-start phase for this Harness.`,
      });
    }
    return authorization.checkpoint;
  }

  // 【補足】次のチェックポイントの ID を、現在のコミット済みシーケンス番号から決定的に作る
  // （ckpt-<seq+1>）。決定的な ID にすることで、再送時に同じ ID になり冪等性を保ちやすい。
  private nextCheckpointIdentity(): {
    checkpointId: string;
    coveredSequence: number;
    previousCheckpointId: string | null;
  } {
    const coveredSequence = this.authority.committedSequence;
    return {
      checkpointId: `ckpt-${coveredSequence + 1}`,
      coveredSequence,
      previousCheckpointId:
        this.authority.latestCheckpoint?.checkpointId ?? null,
    };
  }

  private async commitInitialBeforeModel(): Promise<void> {
    const header = this.authority.sessionHeader;
    const identity = this.nextCheckpointIdentity();
    const checkpoint = createInitialHarnessCheckpoint({
      sessionKey: header.sessionKey,
      ...identity,
      activationId: this.activation.activationId,
      turnId: null,
      promptId: null,
      definitionRevision: header.definitionRef.resourceId,
      configRevision: header.rootSnapshotRef.resourceId,
      inputDigest: header.definitionRef.digest,
    });
    await this.commitHarnessCheckpoint(
      `harness:before_model:${this.activation.activationId}`,
      checkpoint,
      null,
    );
  }

  // 【補足】チェックポイントを authority 経由でセッションログへコミットする共通処理。
  // commandId は「プレフィックス + coveredSequence」から作る決定的な ID で、同じ操作の
  // 再送を重複排除するため。contentDigest は永続化される状態バイト列の SHA-256。
  // tool_call 由来の承認待ちでは toolAction も一緒に記録する。
  private async commitHarnessCheckpoint(
    commandPrefix: string,
    checkpoint: HarnessCheckpointV1,
    boundary: string | null,
    action?: ManagedDurableWaitCommit,
  ): Promise<void> {
    const header = this.authority.sessionHeader;
    await this.authority.commitCheckpoint(
      (assignedState, coveredSequence) => ({
        operation: 'commitCheckpoint',
        commandId: managedCommandId(`${commandPrefix}:${coveredSequence}`),
        sessionKey: header.sessionKey,
        contentDigest: createHash('sha256').update(assignedState).digest('hex'),
      }),
      {
        state: checkpoint,
        boundary,
        ...(action
          ? {
              toolAction: {
                requestId: action.requestId,
                kind: action.kind,
                inputRevision: 1,
                optionsRef: action.optionsRef,
              },
            }
          : {}),
      },
      { class: 'harness', activation: this.activation },
    );
  }
}

// 【補足】境界文字列が安全点（turn_complete / durable_wait）かを判定する型ガード。
// 戻り値型 `boundary is ...` により、true の分岐で boundary の型がその 2 値に絞り込まれる。
function isHarnessSafetyBoundary(
  boundary: string | null | undefined,
): boundary is
  | typeof HARNESS_TURN_COMPLETE_BOUNDARY
  | typeof HARNESS_DURABLE_WAIT_BOUNDARY {
  return (
    boundary === HARNESS_TURN_COMPLETE_BOUNDARY ||
    boundary === HARNESS_DURABLE_WAIT_BOUNDARY
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asFunctionResponse(
  value: unknown,
): ManagedRuntimeFunctionResponse | null {
  if (!isObjectRecord(value)) return null;
  const id = value['id'];
  const name = value['name'];
  if (typeof id !== 'string' || typeof name !== 'string') {
    return null;
  }
  const response = value['response'];
  return {
    id,
    name,
    ...(isObjectRecord(response) ? { response } : {}),
  };
}

/**
 * Reads the model-facing functionResponse from a published Runtime
 * outcome. Missing or malformed receipts are not synthesized.
 *
 * 日本語
 * 公開されたランタイム結果から、モデル向けの functionResponse を読み出す。
 * 欠落や不正な受領結果を補って合成することはしない（null を返す）。
 * 【補足】functionResponse はトップレベルか body 配下のどちらかにあり得る。id は呼び出し元が
 * 渡した functionCallId で上書きし、モデルの関数呼び出しと確実に対応付ける。
 */
export function parseManagedRuntimeOutcomePart(
  functionCallId: string,
  parsed: unknown,
): ManagedRuntimeOutcome['part'] | null {
  if (!isObjectRecord(parsed)) return null;
  const nested = isObjectRecord(parsed['body']) ? parsed['body'] : undefined;
  const candidate =
    asFunctionResponse(parsed['functionResponse']) ??
    (nested === undefined
      ? null
      : asFunctionResponse(nested['functionResponse']));
  if (candidate === null) return null;
  return {
    functionResponse: {
      ...candidate,
      id: functionCallId,
    },
  };
}
