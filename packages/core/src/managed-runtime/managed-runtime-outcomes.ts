/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ローカルホスト（qwen-acp-managed）で、managed セッションがワーカーへ送出する
// ランタイムツール呼び出しの「受け入れ（admit）」と「確定（settle）」をジャーナルに記録する。
// これにより、プロセスが落ちても復元したログだけで「どの呼び出しが実際に効果を持ったか」が分かる。
// また、再起動時の修復（recoverCommittedReceipts）と、未確定の呼び出しが残っていればセッションを
// ブロックする判定（unresolvedRuntimeWorkReason）を提供する。
// 主な呼び出し元: packages/core/src/config/config.ts（getManagedRuntimeOutcomes()、セッション復元時の
// recoverCommittedReceipts() と unresolvedRuntimeWorkReason()）。
import { createHash } from 'node:crypto';
import {
  createManagedHarnessHandle,
  type ManagedHarnessHandle,
} from './managed-harness-factory.js';
import {
  createNextTurnReadyHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  HARNESS_TURN_COMPLETE_BOUNDARY,
  type HarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import type { ManagedSession } from './managed-session-assembly.js';
import type { LocalManagedSessionAuthority } from './managed-session-authority.js';
import type { ToolErrorType } from '../tools/tool-error.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import {
  managedToolDigest,
  managedToolFailureMessage,
  managedToolResponseParts,
} from '../tools/managed-tool-protocol.js';
import {
  convertToFunctionErrorResponse,
  convertToFunctionResponse,
} from '../core/coreToolScheduler.js';
import { getCachedGitBranch } from '../utils/gitUtils.js';
import { readManagedMessageBody } from './managed-message-chunks.js';
import { managedCommandId } from './managed-command-id.js';

/** The tool protocol the local host dispatches over. （ローカルホストが送出に使うツールプロトコルの版。） */
export const MANAGED_RUNTIME_TOOL_CAPABILITY_VERSION =
  'managed-runtime-tool-v2';
/** The approval contract the host answers for every call it admits. （ホストが受け入れるすべての呼び出しについて応える承認契約の版。） */
export const MANAGED_RUNTIME_HOST_POLICY_VERSION = 'host-approval-v1';

// 【補足】admit() の入力: 送出しようとしている 1 回のツール呼び出しの情報。
export interface ManagedRuntimeCallAdmission {
  /** The scheduler's call id, shared by the intent, the binding and the worker reference. （スケジューラの呼び出し ID。intent・バインディング・ワーカー参照で共有される。） */
  readonly functionCallId: string;
  readonly toolName: string;
  readonly promptId: string;
  /** The final parameters as the wire carries them. （通信路で運ばれる最終的なパラメータ。） */
  readonly params: Record<string, unknown>;
  /** The tool's declaration for the model: its name and parameter schema. （モデル向けのツール宣言: 名前とパラメータスキーマ。） */
  readonly toolDefinition: Record<string, unknown>;
  /** The incarnation of the worker the call goes to. （呼び出しの送り先ワーカーの実体（インカーネーション）識別子。） */
  readonly workerIncarnation: string;
}

// 【補足】settle() の入力: 呼び出しの実行結果。
export interface ManagedRuntimeCallOutcome {
  readonly functionCallId: string;
  readonly executionStatus: string;
  /** The worker's payload with the model content and the error detail. （モデル向け内容とエラー詳細を含むワーカーのペイロード。） */
  readonly payload: unknown;
}

// 【補足】実行ルート（どのホスト・どのプロトコル版で実行したか）のリソース本文。全呼び出しで共通。
const ROUTE_BODY = {
  v: 1,
  host: 'qwen-acp-managed',
  capabilityVersion: MANAGED_RUNTIME_TOOL_CAPABILITY_VERSION,
  policyVersion: MANAGED_RUNTIME_HOST_POLICY_VERSION,
} as const;

/**
 * The local host's Runtime outcome writer: every call a Managed session
 * dispatches to its worker is admitted before it leaves, settled before the
 * model continues, and forgotten by the worker afterwards. It writes through
 * the same Managed Session authority as the recorder, in the Hosted schema
 * and with the Hosted dispatch gate, so a restored log answers which calls
 * took effect without any process still running.
 *
 * 日本語
 * ローカルホストのランタイム結果の書き込み役: managed セッションがワーカーへ送出するすべての呼び出しは、
 * 送出前に受け入れ（admit）られ、モデルが続行する前に確定（settle）され、その後ワーカーからは忘れられる。
 * レコーダーと同じ Managed Session authority を通じて、Hosted のスキーマと Hosted の送出ゲートで書き込むので、
 * 復元したログだけで、プロセスが何も動いていなくても、どの呼び出しが効果を持ったかに答えられる。
 */
export class LocalManagedRuntimeOutcomes {
  private readonly harness: ManagedHarnessHandle;
  // 【補足】ツール名 → 公開済みツール定義リソースのキャッシュ（同じ定義を何度も公開しないため）。
  // routeRef は ROUTE_BODY の公開結果（Promise をキャッシュ）、admitTail は admit を直列化するチェーン。
  private readonly definitionRefs = new Map<string, ManagedSessionDurableRef>();
  private routeRef?: Promise<ManagedSessionDurableRef>;
  private admitTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly session: ManagedSession) {
    this.harness = createManagedHarnessHandle(session);
  }

  /**
   * Admits one call before its dispatch: publishes its final parameters and
   * its tool's definition, appends the `tool.intent`, and commits the
   * `await_runtime` checkpoint that covers the accumulating batch of the
   * prompt. Admissions serialize so two parallel calls cannot claim the same
   * ordinal or leapfrog each other's checkpoint contribution.
   *
   * 日本語
   * 1 つの呼び出しを送出前に受け入れる: 最終パラメータとツール定義を公開し、`tool.intent` を追記し、
   * プロンプトの蓄積中のバッチを含む `await_runtime` チェックポイントをコミットする。受け入れは直列化されるので、
   * 並行する 2 つの呼び出しが同じ序数（ordinal）を取ったり、互いのチェックポイントへの寄与を追い越したりできない。
   */
  admit(input: ManagedRuntimeCallAdmission): Promise<void> {
    const run = this.admitTail.then(() => this.admitSerial(input));
    this.admitTail = run.catch(() => undefined);
    return run;
  }

  private async admitSerial(input: ManagedRuntimeCallAdmission): Promise<void> {
    const { session } = this;
    const authority = session.authority;
    const promptId = input.promptId;
    // Slices before this one recorded without checkpoints; the Runtime
    // evidence starts here, covering the committed log. A session whose
    // checkpoint blocks it stops here, before anything is dispatched.
    // これより前のスライスはチェックポイントなしで記録していた。ランタイムの証拠はここから始まり、
    // コミット済みログをカバーする。チェックポイントがブロックしているセッションは、何かを送出する前にここで止まる。
    await this.harness.ensureCheckpoint();
    // The digest is the first per-call refusal: ensureCheckpoint above may
    // already have committed the session's initial before_model checkpoint
    // (so a blocked session reports its block ahead of this size error), but
    // nothing about the refused call — no intent, item or ordinal — is
    // written before the digest passes.
    // ダイジェストは呼び出し単位の最初の拒否点: 上の ensureCheckpoint は既にセッション初期の before_model
    // チェックポイントをコミットしている可能性がある（そのためブロック中のセッションはこのサイズエラーより先に
    // ブロックを報告する）が、拒否された呼び出しについては intent・アイテム・序数のいずれも、ダイジェストが
    // 通るまで書き込まれない。（【補足】managedToolDigest は tools/managed-tool-protocol.ts の関数で、正規化 JSON が
    // サイズ上限を超えると ManagedToolProtocolError を投げる）
    const inputDigest = managedToolDigest(input.params);
    // Results committed but the closing steps never ran — a close or crash
    // between the batch's commits and its consumption — join them now:
    // every outcome is already committed, so closing is not replaying. The
    // close must never fire mid-turn: the live turn's own results_ready is
    // closed by the batch-end finalization after the records are flushed,
    // so only another turn's (or a restored activation's) leftover closes
    // here.
    //
    // 日本語
    // 結果はコミットされたが締めくくりの手順が実行されなかったもの（バッチのコミットと消費の間でのクローズや
    // クラッシュ）を、ここで合流させる: すべての結果は既にコミット済みなので、締めくくりは再実行（replay）ではない。
    // 締めくくりはターンの途中で起きてはならない: 実行中ターン自身の results_ready は、レコードのフラッシュ後に
    // バッチ終了時の最終処理で閉じられるので、ここで閉じるのは別のターン（または復元されたアクティベーション）の
    // 残り物だけである。
    const leftover = await this.latestCheckpoint();
    if (
      leftover?.continuation.phase === 'results_ready' &&
      (leftover.identity.turnId !== promptId ||
        leftover.identity.activationId !== session.activation.activationId)
    ) {
      await this.finalizeBatch();
    }
    const tail = await this.latestCheckpoint();
    // A turn that settled under an earlier prompt ends before this prompt's
    // batch begins, or this prompt would inherit its batch and its attempt.
    // 以前のプロンプトで確定したターンは、このプロンプトのバッチが始まる前に終わらせる。さもないと、
    // このプロンプトがそのバッチと試行（attempt）を引き継いでしまう（next_turn_ready チェックポイントをコミットする）。
    if (
      tail?.continuation.phase === 'turn_settled' &&
      tail.identity.turnId !== promptId
    ) {
      const state = encodeHarnessCheckpointV1(
        createNextTurnReadyHarnessCheckpoint({
          previous: tail,
          checkpointId: `ckpt-${authority.committedSequence + 1}`,
          coveredSequence: authority.committedSequence,
          previousCheckpointId: tail.identity.checkpointId,
          activationId: session.activation.activationId,
          turnId: promptId,
          promptId,
        }),
      );
      await authority.commitCheckpoint(
        {
          operation: 'commitCheckpoint',
          commandId: managedCommandId(
            `harness:next_turn_ready:${session.activation.activationId}:${promptId}:${authority.committedSequence}`,
          ),
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest: createHash('sha256').update(state).digest('hex'),
        },
        { state, boundary: HARNESS_TURN_COMPLETE_BOUNDARY },
        { class: 'harness', activation: session.activation },
      );
    }
    const argsRef = await session.resources.publish(
      'managed-tool-args',
      Buffer.from(JSON.stringify(input.params), 'utf8'),
    );
    const definitionRef =
      this.definitionRefs.get(input.toolName) ??
      (await session.resources.publish(
        'managed-tool-definition',
        Buffer.from(JSON.stringify(input.toolDefinition), 'utf8'),
      ));
    this.definitionRefs.set(input.toolName, definitionRef);
    const checkpoint = await this.latestCheckpoint();
    // The factory assigns the shared batch state; the intent records it.
    // 共有バッチ状態はファクトリが割り当て、intent はそれを記録する（バッチが未作成なら最初の呼び出し ID から作る）。
    const batchId =
      checkpoint?.tools?.batchId ?? `batch-${input.functionCallId}`;
    const ordinal = checkpoint?.tools?.items.length ?? 0;
    await authority.appendExecutionEvent(
      {
        operation: 'recordToolIntent',
        commandId: `tool-intent:${input.functionCallId}`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: argsRef.digest,
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `tool-intent:${input.functionCallId}`,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'tool.intent',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: session.activation.activationId,
          activationId: session.activation.activationId,
          epoch: session.activation.epoch,
        },
        payload: {
          executionCallId: input.functionCallId,
          batchId,
          ordinal,
          toolDefinitionRef: definitionRef,
          argsRef,
          outcomeSource: 'runtime',
        },
      }),
      { class: 'harness', activation: session.activation },
    );
    // Cached like the definitions, except a rejected publish retries: a
    // transient failure of one admission must not wedge later ones.
    // 定義と同様にキャッシュするが、公開が失敗した場合は再試行する: 1 回の受け入れの一時的な失敗が、
    // 以降の受け入れを詰まらせてはならない（失敗時にキャッシュを undefined に戻す）。
    this.routeRef ??= session.resources
      .publish(
        'managed-execution-route',
        Buffer.from(JSON.stringify(ROUTE_BODY), 'utf8'),
      )
      .catch((error: unknown) => {
        this.routeRef = undefined;
        throw error;
      });
    const routeRef = await this.routeRef;
    await this.harness.commitAwaitRuntimeBatch(
      [
        {
          functionCallId: input.functionCallId,
          toolName: input.toolName,
          executionCallId: input.functionCallId,
          // One binding per call: the incarnation it names, adjoined with
          // the call id, answers which physical worker the call went to and
          // stays unique across a session that reuses one worker.
          // 呼び出しごとに 1 つのバインディング: 名前に含むインカーネーションと呼び出し ID の組で、
          // 呼び出しがどの物理ワーカーへ行ったかが分かり、1 つのワーカーを再利用するセッションでも一意になる。
          invocationBindingId: `${input.workerIncarnation}:${input.functionCallId}`,
          capabilityVersion: MANAGED_RUNTIME_TOOL_CAPABILITY_VERSION,
          policyVersion: MANAGED_RUNTIME_HOST_POLICY_VERSION,
          mediaVersion: null,
          modelMessageId: `local-model-message:${promptId}`,
          partIndex: ordinal,
          ordinal,
          inputDigest,
          progressCursor: null,
          attemptId: `attempt:${promptId}`,
          routeRef,
        },
      ],
      { turnId: promptId, promptId },
    );
  }

  /**
   * Settles one call before its result reaches the model loop: publishes its
   * execution status and wire payload as the durable outcome, appends its
   * `tool.receipt`, and settles the checkpoint item. A call that never ran
   * settles the same way, with execution status `not_started`: the log then
   * distinguishes a refused or undelivered call from a tool failure.
   *
   * 日本語
   * 結果がモデルループに届く前に 1 つの呼び出しを確定する: 実行ステータスと通信ペイロードを永続的な結果として
   * 公開し、`tool.receipt` を追記し、チェックポイントのアイテムを確定する。一度も実行されなかった呼び出しも、
   * 実行ステータス `not_started` で同じように確定する: これによりログ上で、拒否・未配達の呼び出しと
   * ツールの失敗とを区別できる。
   */
  async settle(
    input: ManagedRuntimeCallOutcome,
  ): Promise<ManagedSessionDurableRef> {
    const { session } = this;
    const authority = session.authority;
    const outcomeBytes = Buffer.from(
      JSON.stringify({
        version: 1,
        identity: {
          sessionId: authority.sessionHeader.sessionKey.sessionId,
          executionCallId: input.functionCallId,
        },
        executionStatus: input.executionStatus,
        result: input.payload,
      }),
      'utf8',
    );
    const outcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      outcomeBytes,
    );
    await authority.appendExecutionEvent(
      {
        operation: 'recordToolResult',
        commandId: input.functionCallId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256').update(outcomeBytes).digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `tool-receipt:${input.functionCallId}`,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'tool.receipt',
        occurredAt: Date.now(),
        payload: {
          executionCallId: input.functionCallId,
          toolOutcomeRef: outcomeRef,
          resultRef: outcomeRef,
          resources: [outcomeRef],
          historyRevision: sequence,
        },
      }),
      { class: 'trusted_entry' },
    );
    await this.harness.resolveAwaitRuntime(input.functionCallId, outcomeRef);
    return outcomeRef;
  }

  /**
   * Whether the log carries this call's committed receipt: the durable proof
   * the call took effect. A settle that failed after its receipt committed
   * still left that proof behind, and what proves a call may never block —
   * the restore repair settles the checkpoint item from it on the next open.
   *
   * 日本語
   * ログにこの呼び出しのコミット済みレシートがあるか: それは呼び出しが効果を持ったことの永続的な証明である。
   * レシートのコミット後に失敗した settle もその証明を残しており、呼び出しを証明するものは決してブロックしてはならない —
   * 次回オープン時に復元修復がそこからチェックポイントのアイテムを確定する。
   */
  hasCommittedReceipt(executionCallId: string): boolean {
    return this.session.authority
      .eventsInSequenceRange(1, this.session.authority.committedSequence)
      .some(
        (event) =>
          event.kind === 'tool.receipt' &&
          event.payload['executionCallId'] === executionCallId,
      );
  }

  /**
   * Below a restore, a crash may stand between a call's commits: the durable
   * outcome and receipt landed while the checkpoint item never settled, or
   * both settled while the recorded `tool_result` never landed. The receipts
   * prove the calls took effect, and nothing that proves it may block — so
   * the items settle from their receipts, and the missing `tool_result`
   * records are recorded from the settled outcomes, before any gate reads.
   *
   * 日本語
   * 復元より前の段階では、呼び出しのコミットの途中にクラッシュが挟まっている可能性がある: 永続結果とレシートは
   * 書かれたがチェックポイントのアイテムが確定していない、あるいは両方確定したが記録用の `tool_result` が
   * 書かれていない。レシートは呼び出しが効果を持ったことを証明し、それを証明するものは何もブロックしてはならない —
   * よって、どのゲートが読むよりも前に、アイテムをレシートから確定し、欠けている `tool_result` レコードを
   * 確定済みの結果から記録する。
   *
   * 【補足】手順: 1. await_runtime なら未確定アイテムのうちレシートがあるものを resolveAwaitRuntime で確定
   * 2. await_runtime / results_ready なら restoreRecordedResults() で欠けた tool_result を補う。
   */
  async recoverCommittedReceipts(): Promise<void> {
    // A checkpoint that cannot be read or parsed is the restore gate's to
    // classify into a block, not this repair's: recovering against an unknown
    // state could only guess, so the repair leaves the log untouched here.
    // 読めない・解析できないチェックポイントをブロックに分類するのは復元ゲートの役目で、この修復の役目ではない:
    // 不明な状態に対して回復しても推測にしかならないので、ここではログに手を付けない。
    let checkpoint: HarnessCheckpointV1 | undefined;
    try {
      const parsed = await this.session.authority.readParsedCheckpointState();
      if (parsed?.ok) checkpoint = parsed.checkpoint;
    } catch {
      return;
    }
    if (checkpoint === undefined) return;
    const phase = checkpoint.continuation.phase;
    if (phase === 'await_runtime') {
      const pending = (checkpoint.tools?.items ?? []).filter(
        (item) => item.state !== 'settled',
      );
      if (pending.length > 0) {
        const events = this.session.authority.eventsInSequenceRange(
          1,
          this.session.authority.committedSequence,
        );
        for (const item of pending) {
          const receipt = events.find(
            (event) =>
              event.kind === 'tool.receipt' &&
              event.payload['executionCallId'] === item.executionCallId,
          );
          if (!receipt) continue;
          const outcomeRef = assertManagedSessionDurableRef(
            receipt.payload['toolOutcomeRef'],
            'tool.receipt.toolOutcomeRef',
          );
          await this.harness.resolveAwaitRuntime(
            item.executionCallId,
            outcomeRef,
          );
        }
      }
    }
    // A settle may outlive its record on its own: the crash between the
    // resolve commit and the recorder's write leaves no pending item — and
    // a fully settled continuation reads as results_ready — so the record
    // check runs below both unconsumed phases, not only below repairs.
    // settle はそれ自身のレコードより後まで残ることがある: resolve のコミットとレコーダーの書き込みの間の
    // クラッシュでは保留アイテムが残らない — そして完全に確定した継続は results_ready として読まれる — ので、
    // レコードの確認は修復した場合だけでなく、未消費の両フェーズで実行する。
    if (phase === 'await_runtime' || phase === 'results_ready') {
      await this.restoreRecordedResults();
    }
  }

  // 【補足】確定済みアイテムのうち、対応する tool_result メッセージが記録されていないものについて、
  // 永続結果から tool_result レコードを合成して書き込む。
  // 1. 確定済みアイテムを集める（なければ即終了）
  // 2. 最後の message.committed を親（parentUuid）にする
  // 3. 既存の tool_result 本文から記録済みの呼び出し ID を集める
  // 4. 未記録の各アイテムについて結果を読み、functionResponse 形式のパーツを作って sink に書き込む
  private async restoreRecordedResults(): Promise<void> {
    const { session } = this;
    const checkpoint = await this.latestCheckpoint();
    const settled = (checkpoint?.tools?.items ?? []).filter(
      (item) => item.state === 'settled' && item.outcomeRef !== null,
    );
    // Nothing settled means nothing to re-record: return before the recorded
    // scan below reads a single recorded body.
    // 確定済みがなければ再記録するものもない: 下の記録済みスキャンが本文を 1 つでも読む前に戻る。
    if (settled.length === 0) return;
    const events = session.authority.eventsInSequenceRange(
      1,
      session.authority.committedSequence,
    );
    // The recovered record continues the chain the live records built: its
    // parent is the committed tail. A fresh root would truncate the walk the
    // next restore builds the history from.
    // 回復したレコードは、実行中のレコードが築いたチェーンを継続する: 親はコミット済みの末尾である。
    // 新しいルートにすると、次の復元が履歴を組み立てる際のたどり（walk）が途中で切れてしまう。
    let parentUuid: string | null = null;
    for (const event of events) {
      if (event.kind !== 'message.committed') continue;
      const messageId = event.payload['messageId'];
      if (typeof messageId === 'string') parentUuid = messageId;
    }
    // Whether a call already has its record is decided by the ids the
    // recorded bodies carry — the toolCallResult call id, the
    // functionResponse ids and the recovered records' own uuids — never by a
    // substring of a serialized body: a result's text can quote another
    // call's id. A body that cannot be read or parsed contributes no ids
    // rather than failing the restore.
    // 呼び出しが既にレコードを持つかどうかは、記録済み本文が持つ ID（toolCallResult の callId、
    // functionResponse の id、回復レコード自身の uuid）で判定し、シリアライズされた本文の部分文字列では
    // 決して判定しない: 結果のテキストが別の呼び出しの ID を引用している可能性があるため。
    // 読めない・解析できない本文は、復元を失敗させるのではなく、ID を何も寄与しない。
    const recorded = new Set<string>();
    for (const event of events) {
      if (
        event.kind !== 'message.committed' ||
        event.payload['role'] !== 'tool_result'
      ) {
        continue;
      }
      const ref = assertManagedSessionDurableRef(
        event.payload['contentRef'],
        'message.committed.contentRef',
      );
      const body = await readManagedMessageBody(
        (bodyRef) => session.resources.read(bodyRef),
        ref,
      )
        .then((bytes) => bytes.toString())
        .catch(() => undefined);
      if (body === undefined) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(body) as Record<string, unknown>;
      } catch {
        continue;
      }
      const toolCallResult = record['toolCallResult'] as
        | Record<string, unknown>
        | undefined;
      if (typeof toolCallResult?.['callId'] === 'string') {
        recorded.add(toolCallResult['callId']);
      }
      const parts = (
        record['message'] as Record<string, unknown> | undefined
      )?.['parts'];
      if (Array.isArray(parts)) {
        for (const part of parts) {
          const functionResponse = (
            part as Record<string, unknown> | null | undefined
          )?.['functionResponse'] as Record<string, unknown> | undefined;
          if (typeof functionResponse?.['id'] === 'string') {
            recorded.add(functionResponse['id']);
          }
        }
      }
      const uuid = record['uuid'];
      if (
        typeof uuid === 'string' &&
        uuid.startsWith('recovered-tool-result:')
      ) {
        recorded.add(uuid.slice('recovered-tool-result:'.length));
      }
    }
    const envelope = session.authority.recordEnvelope;
    // Read for a record this restore writes, never for the check itself:
    // the lookup blocks on a `git rev-parse`, and a restore with nothing to
    // re-record must not pay it.
    // ブランチ名はこの復元が書くレコードのためだけに読み、確認そのもののためには読まない: 取得は
    // `git rev-parse` でブロックするので、再記録するものがない復元がそのコストを払ってはならない（遅延取得）。
    let branch: string | undefined;
    let branchRead = false;
    const branchForRecord = () => {
      if (!branchRead) {
        branchRead = true;
        branch = getCachedGitBranch(envelope.cwd);
      }
      return branch;
    };
    for (const item of settled) {
      if (recorded.has(item.executionCallId)) continue;
      const outcome = await session.resources
        .read(item.outcomeRef!)
        .then((bytes) => bytes.toString())
        .then((body) => {
          try {
            return JSON.parse(body) as {
              result?: {
                executionStatus?: unknown;
                responseParts?: unknown;
                error?: { message?: string; type?: string };
              };
            };
          } catch {
            return undefined;
          }
        })
        .catch(() => undefined);
      // A settled outcome whose body no longer reads still owes the model
      // its functionResponse: without one the projected history pairs the
      // assistant's functionCall with nothing, and the provider rejects the
      // next request as malformed with no gate left to say why.
      // 本文がもう読めない確定済み結果でも、モデルに functionResponse を返す義務がある: それがないと、
      // 投影された履歴でアシスタントの functionCall の相手がいなくなり、プロバイダーは次のリクエストを
      // 不正な形式として拒否し、その理由を示すゲートも残っていない。
      const result = outcome?.result ?? {
        executionStatus: 'error',
        error: {
          message: 'The tool call outcome cannot be read from the session log.',
        },
      };
      const executionStatus =
        typeof result.executionStatus === 'string'
          ? result.executionStatus
          : 'error';
      const status =
        executionStatus === 'success'
          ? 'success'
          : executionStatus === 'cancelled'
            ? 'cancelled'
            : 'error';
      // A part that is not an object is dropped rather than failing the
      // open: the durable body is already committed, and the live result
      // path reports the same payload as an ordinary tool error.
      // オブジェクトでないパーツはオープンを失敗させずに捨てる: 永続本文は既にコミット済みであり、
      // 実行中の結果経路は同じペイロードを通常のツールエラーとして報告する。
      const responseParts = managedToolResponseParts(
        (Array.isArray(result.responseParts)
          ? result.responseParts
          : []
        ).filter((part) => typeof part === 'object' && part !== null),
      );
      // The message the live path would have reported, synthesized from the
      // same durable payload.
      // 実行中の経路が報告したはずのメッセージを、同じ永続ペイロードから合成する。
      const failureMessage =
        status === 'success'
          ? undefined
          : managedToolFailureMessage({
              executionStatus,
              error: result.error,
            });
      // The model-facing parts are functionResponses in the scheduler's call
      // id space, as the live recorder writes them; the mapped parts stay on
      // the toolCallResult for UI recovery.
      // モデル向けのパーツは、実行中のレコーダーが書くのと同じく、スケジューラの呼び出し ID 空間の
      // functionResponse である。マッピングしたパーツは UI 回復用に toolCallResult 側に残す。
      const parts =
        failureMessage === undefined
          ? convertToFunctionResponse(
              item.toolName,
              item.executionCallId,
              responseParts,
            )
          : convertToFunctionErrorResponse(
              item.toolName,
              item.executionCallId,
              responseParts.length > 0 ? responseParts : failureMessage,
              failureMessage,
            );
      // The durable outcome is the recorded history: same tool_result shape
      // the recorder writes, idempotent by its deterministic id.
      // 永続結果こそが記録された履歴: レコーダーが書くのと同じ tool_result の形で、決定的な ID により冪等。
      const uuid = `recovered-tool-result:${item.executionCallId}`;
      const gitBranch = branchForRecord();
      await session.sink.write({
        ...envelope,
        uuid,
        parentUuid,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        provenance: 'tool_result',
        ...(gitBranch === undefined ? {} : { gitBranch }),
        message: {
          role: 'user',
          parts,
        },
        toolCallResult: {
          callId: item.executionCallId,
          status,
          responseParts,
          ...(failureMessage === undefined
            ? {}
            : { error: new Error(failureMessage) }),
          errorType:
            result.error?.type === undefined
              ? undefined
              : (result.error.type as ToolErrorType),
          resultDisplay: undefined,
        },
      });
      recorded.add(item.executionCallId);
      parentUuid = uuid;
    }
  }

  /**
   * Closes a recorded batch: marks the settled receipts consumed and the
   * continuation settled, so the model's next round starts from a checkpoint
   * that names no pending Runtime work. Both steps are no-ops until every
   * call of the batch settled.
   *
   * 日本語
   * 記録済みのバッチを閉じる: 確定済みレシートを消費済みにし、継続（continuation）を確定済みにする。これにより
   * モデルの次のラウンドは、保留中のランタイム作業を含まないチェックポイントから始まる。バッチのすべての
   * 呼び出しが確定するまで、どちらの手順も何もしない（no-op）。
   */
  async finalizeBatch(): Promise<void> {
    // A batch with no admission at all — every call refused before
    // dispatch — has no checkpoint to close.
    // 受け入れが 1 件もないバッチ（すべての呼び出しが送出前に拒否された）には、閉じるチェックポイントがない。
    if (this.session.authority.latestCheckpoint === undefined) return;
    await this.harness.consumeRuntimeResults();
    await this.harness.settleConsumedRuntimeContinuation();
  }

  // 【補足】最新チェックポイントを読む。存在しなければ undefined、解析できなければ例外。
  private async latestCheckpoint(): Promise<HarnessCheckpointV1 | undefined> {
    const parsed = await this.session.authority.readParsedCheckpointState();
    if (!parsed) return undefined;
    if (!parsed.ok) {
      throw new ManagedSessionRecordError(
        parsed.message ?? 'Runtime checkpoint cannot be parsed.',
      );
    }
    return parsed.checkpoint;
  }
}

/**
 * Whether a reopened log carries Runtime work that never settled. The answer
 * is durable: an `await_runtime` checkpoint with an unsettled item names a
 * call whose outcome nobody can learn anymore — its worker is a past
 * generation — so the session must block rather than replay it. A log at
 * `results_ready` answers no: every outcome is committed and nothing replays.
 *
 * 日本語
 * 再オープンしたログが、確定しなかったランタイム作業を含むか。この答えは永続的である: 未確定アイテムを持つ
 * `await_runtime` チェックポイントは、もう誰も結果を知り得ない呼び出しを指している — そのワーカーは過去の
 * 世代である — ので、セッションはそれを再実行せずにブロックしなければならない。`results_ready` のログは
 * 「いいえ」と答える: すべての結果はコミット済みで、何も再実行しない。
 *
 * 【補足】戻り値はブロック理由の文字列（ブロック不要なら undefined）。config.ts でセッション復元時に使われる。
 */
export async function unresolvedRuntimeWorkReason(
  authority: LocalManagedSessionAuthority,
): Promise<string | undefined> {
  if (authority.latestCheckpoint === undefined) return undefined;
  let parsed: Awaited<
    ReturnType<LocalManagedSessionAuthority['readParsedCheckpointState']>
  >;
  try {
    parsed = await authority.readParsedCheckpointState();
  } catch {
    return 'its checkpoint state cannot be read';
  }
  if (parsed === undefined) {
    return 'its checkpoint state cannot be read';
  }
  if (!parsed.ok) {
    // An unparseable checkpoint is an unknowable Runtime state, which is
    // exactly the case this gate blocks for: the session opens blocked, its
    // history readable, nothing replayed.
    // 解析できないチェックポイントは知り得ないランタイム状態であり、まさにこのゲートがブロックする対象:
    // セッションはブロックされた状態で開き、履歴は読めるが、何も再実行されない。
    return 'its checkpoint state cannot be parsed as a Harness v1 checkpoint';
  }
  const checkpoint = parsed.checkpoint;
  if (checkpoint.continuation.phase !== 'await_runtime') return undefined;
  // The parser's phase shape already proved the disjunction a check here
  // would recompute: an await_runtime checkpoint it admits always carries an
  // in-progress item with its dispatch binding.
  // パーサーのフェーズ形状検証が、ここで再計算するはずの論理和を既に証明している: パーサーが受け入れる
  // await_runtime チェックポイントは、必ず送出バインディング付きの進行中アイテムを持つ。
  return 'it recorded Runtime dispatches that never settled';
}
