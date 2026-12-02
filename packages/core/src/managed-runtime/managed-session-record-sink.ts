/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話記録サービス（ChatRecordingService）が Managed Session
// に紐付いているときの書き込み先（sink）。従来は JSONL の transcript に直接追記していた
// ChatRecord を、種類ごとに権威ログの適切なイベントやドメインレコードへ振り分けてコミットする。
//   - custom_title → session_metadata ドメイン / goal_state → goal_state ドメイン
//   - file_history_snapshot → file_history ドメイン / session_source → session_source ドメイン
//   - turn_result → `turn.settled` イベント（または Harness のターン完了コミット）
//   - chat_compression → `context.compacted` イベント
//   - branch_checkpoint・通常メッセージ → `message.committed`（ManagedSessionMessageProjection 経由）
// 主な利用元: ../services/chatRecordingService.ts、managed-session-assembly.ts、
// packages/cli/src/acp-integration/acpAgent.ts、packages/cli/src/serve/hosted-monitor-wake*.ts。
import { createHash } from 'node:crypto';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { parseBranchCheckpointPayload } from '../services/branch-points.js';
import type {
  LocalManagedSessionAuthority,
  ManagedSessionActor,
} from './managed-session-authority.js';
import {
  createNextTurnReadyHarnessCheckpoint,
  HARNESS_MODEL_START_PHASES,
  HARNESS_TURN_COMPLETE_BOUNDARY,
} from './managed-harness-checkpoint.js';
import { ManagedSessionMessageProjection } from './managed-session-message-projection.js';
import { buildSessionHistoryFromConversation } from '../services/session-api-history.js';
import {
  MANAGED_MESSAGE_INLINE_BYTES,
  publishManagedMessageBody,
} from './managed-message-chunks.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import { getManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import type { ManagedInvocationObservation } from './managed-execution-diagnostics.js';

/**
 * The record shapes the message projection can carry today.
 *
 * A Managed log keeps domain content once and projects reader-facing records
 * back out of it, so a record may only be routed here if the projection can
 * reproduce it. Shapes with their own home in the event union or the domain
 * registry are routed there instead; anything still unmapped is refused rather
 * than falling back to a direct append.
 *
 * 日本語
 * メッセージ射影が現在運べるレコードの形。
 *
 * Managed ログはドメインの内容を 1 度だけ保持し、読者向けレコードはそこから射影し直す。
 * そのため、射影がレコードを再現できる場合に限りここへ振り分けてよい。イベントの
 * ユニオンやドメインレジストリに専用の居場所を持つ形はそちらへ振り分ける。
 * まだ対応付けのないものは、直接追記へフォールバックするのではなく拒否する。
 */
const CARRIED_SYSTEM_SUBTYPES = new Set([
  'memory_catalog_snapshot',
  'permission_context_snapshot',
  'slash_command',
  'at_command',
  'ui_telemetry',
  'attribution_snapshot',
  'turn_attempt',
]);

/**
 * Message subtypes the projection restores as they were. A subtype on a user
 * record marks where the message came from rather than making it another kind
 * of content, so it belongs on the message channel.
 *
 * 日本語
 * 射影がそのまま復元するメッセージの subtype。user レコードの subtype は、別種の
 * 内容にするのではなくメッセージの出どころを示すものなので、メッセージチャネルに属する。
 */
// `agent_mention` / `agent_message` (session multi-agent) are deliberately
// absent: a Managed session refuses them, and the daemon reports agents as not
// supported in managed sessions.
// TODO(multi-agent): map them if managed sessions ever host agents.
//
// 日本語
// `agent_mention` / `agent_message`（Session のマルチエージェント）は意図的に含めていない:
// Managed Session はそれらを拒否し、デーモンは Managed Session ではエージェント非対応と報告する。
// TODO(multi-agent): Managed Session がエージェントをホストするようになったら対応付ける。
const CARRIED_MESSAGE_SUBTYPES = new Set([
  'goal_runtime',
  'mid_turn_user_message',
  'code_mode_tool_result',
]);

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

// 【補足】Managed Session に対応付けのないレコードを書こうとしたときのエラー。
// code プロパティで呼び出し側（CLI/デーモン）が種別を判別できる。
export class ManagedSessionUnmappedRecordError extends Error {
  readonly code = 'managed_session_unmapped_record';

  constructor(record: ChatRecord) {
    super(
      `Managed sessions have no mapping yet for a ${record.type} record` +
        `${record.subtype ? ` with subtype ${record.subtype}` : ''}.`,
    );
    this.name = 'ManagedSessionUnmappedRecordError';
  }
}

/**
 * The controlled sink a Managed-bound recorder writes through.
 *
 * Routing the recorder here is what stops a Managed session from keeping a
 * second, legacy copy of its history beside the authoritative log.
 *
 * 日本語
 * Managed に紐付いた記録係（recorder）が書き込む、制御された書き込み先（sink）。
 *
 * 記録係をここへ振り向けることで、Managed Session が権威ログとは別に旧形式の
 * 履歴の 2 つ目のコピーを持つことを防ぐ。
 */
export class ManagedSessionRecordSink {
  private readonly projection: ManagedSessionMessageProjection;

  constructor(
    private readonly authority: LocalManagedSessionAuthority,
    private readonly resources: ManagedSessionResourceStore,
    /** Supplied by the binder, which is the only party that knows the activation. （バインダーが渡す。アクティベーションを知っているのはバインダーだけ） */
    // 【補足】関数として受け取るのは、書き込み時点の最新の actor（アクティベーション）を
    // 毎回取得するため（遅延評価）。
    private readonly actor: () => ManagedSessionActor,
  ) {
    this.projection = new ManagedSessionMessageProjection(authority, resources);
  }

  /**
   * Whether the record has a mapping and the shape that mapping needs. `write`
   * rejects every record this answers false for before it changes the log, so a
   * caller can refuse such a record before it queues the write.
   *
   * 日本語
   * レコードに対応付けがあり、その対応付けが必要とする形をしているか。`write` は
   * これが false を返すレコードをログを変更する前にすべて拒否するので、呼び出し側は
   * 書き込みをキューに積む前にそのレコードを拒否できる。
   */
  canCarry(record: ChatRecord): boolean {
    if (record.type === 'system') {
      const payload = record.systemPayload as
        | Record<string, unknown>
        | undefined;
      switch (record.subtype) {
        case 'custom_title':
          return isNonEmptyString(payload?.['customTitle']);
        case 'turn_result':
          return (
            isNonEmptyString(payload?.['promptId']) &&
            isNonEmptyString(payload?.['state'])
          );
        case 'chat_compression':
          return Boolean(payload?.['compressedHistory']);
        case 'branch_checkpoint':
          return (
            parseBranchCheckpointPayload(record.systemPayload) !== undefined
          );
        case 'goal_state':
        case 'file_history_snapshot':
        case 'session_source':
          return record.systemPayload !== undefined;
        default:
          return (
            record.subtype !== undefined &&
            CARRIED_SYSTEM_SUBTYPES.has(record.subtype)
          );
      }
    }
    if (
      record.type === 'user' ||
      record.type === 'assistant' ||
      record.type === 'tool_result'
    ) {
      return (
        record.subtype === undefined ||
        CARRIED_MESSAGE_SUBTYPES.has(record.subtype)
      );
    }
    return false;
  }

  /**
   * Refuses rather than falling back. A silent fallback to a direct append
   * would put content in the transcript that the authoritative log does not
   * account for, which is the divergence this layer exists to prevent.
   *
   * 日本語
   * フォールバックせずに拒否する。直接追記へ黙ってフォールバックすると、権威ログが
   * 把握していない内容が transcript に入ってしまう。それこそがこの層が防ぐために
   * 存在する食い違い（divergence）である。
   *
   * 【補足】subtype ごとに専用の commit* メソッドへ振り分け、どれにも該当しなければ
   * `message.committed` として射影へコミットする。commandId を `recorder:<uuid>` に
   * することで、同じレコードの再書き込みが同一コマンドとして冪等に扱われる【推測】。
   */
  async write(
    record: ChatRecord,
    diagnostics?: readonly ManagedInvocationObservation[],
  ): Promise<void> {
    if (!this.canCarry(record)) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    if (record.subtype === 'custom_title') {
      await this.commitTitle(record);
      return;
    }
    if (record.subtype === 'goal_state') {
      await this.commitGoalState(record);
      return;
    }
    if (record.subtype === 'file_history_snapshot') {
      await this.commitFileHistory(record);
      return;
    }
    if (record.subtype === 'session_source') {
      await this.commitSessionSource(record);
      return;
    }
    if (record.subtype === 'turn_result') {
      await this.commitTurnSettled(record);
      return;
    }
    if (record.subtype === 'chat_compression') {
      await this.commitContextCompacted(record);
      return;
    }
    if (record.subtype === 'branch_checkpoint') {
      await this.commitBranchCheckpoint(record);
      return;
    }
    await this.projection.commit(
      {
        operation: 'commitMessage',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: this.authority.sessionHeader.definitionRef.digest,
      },
      { record, diagnostics },
      this.actor(),
    );
  }

  /**
   * A title is not message content: it belongs to the `session_metadata` domain
   * record the session directory reads, so it is committed there rather than
   * projected as a message.
   *
   * 日本語
   * タイトルはメッセージの内容ではない: Session ディレクトリが読む `session_metadata`
   * ドメインレコードに属するので、メッセージとして射影せずそこへコミットする。
   */
  private async commitTitle(record: ChatRecord): Promise<void> {
    const payload = record.systemPayload as
      | { customTitle?: unknown; titleSource?: unknown }
      | undefined;
    const title = payload?.customTitle;
    if (typeof title !== 'string' || title.length === 0) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    await this.authority.commitDomainRecord(
      {
        operation: 'renameSession',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: this.authority.sessionHeader.definitionRef.digest,
      },
      {
        domain: 'session_metadata',
        content: {
          title,
          ...(payload?.titleSource === 'auto' ||
          payload?.titleSource === 'manual'
            ? { titleSource: payload.titleSource }
            : {}),
        },
      },
      { class: 'trusted_entry' },
    );
  }

  /**
   * A goal snapshot is the goal domain's state, so it is committed there rather
   * than projected as a message. The body carries the whole record, because goal
   * recovery reads the original record and the domain holds the complete goal
   * state.
   *
   * 日本語
   * ゴールのスナップショットはゴールドメインの状態なので、メッセージとして射影せず
   * そこへコミットする。ゴールの復元処理は元のレコードを読み、ドメインはゴールの
   * 完全な状態を保持するので、本文にはレコード全体を載せる。
   */
  private async commitGoalState(record: ChatRecord): Promise<void> {
    if (record.systemPayload === undefined) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    await this.authority.commitDomainRecord(
      {
        operation: 'commitGoalState',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: this.authority.sessionHeader.definitionRef.digest,
      },
      {
        domain: 'goal_state',
        // Nested rather than spread: the authority composes its envelope
        // (operationId, revision, previousRecordRef) around the content, and a
        // spread record would sit beside those fields and could collide.
        // スプレッドではなく入れ子にする: authority は内容の周りに自身のエンベロープ
        // （operationId, revision, previousRecordRef）を組み立てるので、スプレッドした
        // レコードはそれらのフィールドと並び、衝突しうる。
        // 【補足】`as unknown as X` は TypeScript の二段キャスト（型の互換性検査を回避）。
        content: { record: record as unknown as Record<string, unknown> },
      },
      // A domain record admits only a trusted entry: the update reaches the log
      // through the authorised entry, and the activation is an eligibility
      // condition rather than the author.
      // ドメインレコードは信頼済みエントリ（trusted entry）しか受け付けない: 更新は
      // 認可されたエントリを通じてログに届き、アクティベーションは書き手ではなく
      // 適格性の条件である。
      { class: 'trusted_entry' },
    );
  }

  /**
   * A file history batch records which backups a prompt took, so it is
   * committed to the file history domain rather than projected as a message.
   *
   * Each batch is its own record instead of one folded latest-wins state: a
   * folded body would force this writer to re-read the accumulated snapshots
   * after every cold reopen, and a body written from partial knowledge would
   * silently drop earlier prompts' backups. The reader folds the records with
   * the same bounded accumulator it uses on a legacy transcript, so the
   * restored snapshot set is identical.
   *
   * 日本語
   * ファイル履歴のバッチは、あるプロンプトがどのバックアップを取ったかを記録するので、
   * メッセージとして射影せずファイル履歴ドメインへコミットする。
   *
   * 各バッチは、1 つに畳み込んだ「最新が勝つ（latest-wins）」状態ではなく個別の
   * レコードにする: 畳み込んだ本文だと、コールドリオープン（再起動後の再オープン）の
   * たびにこの書き手が蓄積済みスナップショットを読み直す必要があり、部分的な知識から
   * 書いた本文は以前のプロンプトのバックアップを黙って落としてしまう。読み手は旧形式の
   * transcript と同じ上限付きアキュムレーターでレコードを畳み込むので、復元される
   * スナップショット集合は同一になる。
   */
  private async commitFileHistory(record: ChatRecord): Promise<void> {
    if (record.systemPayload === undefined) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    await this.authority.commitDomainRecord(
      {
        operation: 'commitFileHistory',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: this.authority.sessionHeader.definitionRef.digest,
      },
      {
        domain: 'file_history',
        content: { record: record as unknown as Record<string, unknown> },
      },
      { class: 'trusted_entry' },
    );
  }

  /**
   * The source a session was created from is session identity, not message
   * content, so it is committed to its own domain. The recorder re-anchors the
   * same record periodically so the session list, which scans the ends of the
   * log, still finds the source; those repeats commit again here, and the
   * reader keeps the latest, so a repeat is expected rather than a fault.
   *
   * 日本語
   * Session の作成元（source）はメッセージ内容ではなく Session の識別情報なので、専用の
   * ドメインへコミットする。記録係は、ログの両端を走査する Session 一覧が作成元を
   * 見つけられるよう同じレコードを定期的に再アンカー（re-anchor）する。その繰り返しも
   * ここで再びコミットされ、読み手は最新のものを採用するので、繰り返しは異常ではなく想定内。
   */
  private async commitSessionSource(record: ChatRecord): Promise<void> {
    if (record.systemPayload === undefined) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    await this.authority.commitDomainRecord(
      {
        operation: 'commitSessionSource',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: this.authority.sessionHeader.definitionRef.digest,
      },
      {
        domain: 'session_source',
        content: { record: record as unknown as Record<string, unknown> },
      },
      { class: 'trusted_entry' },
    );
  }

  /**
   * A turn result is the turn's terminal state, so it is committed as
   * `turn.settled` rather than projected as a message. The whole record becomes
   * the result body, which keeps the error detail and timings the payload
   * carries beyond the fields the event indexes.
   *
   * 日本語
   * ターン結果はターンの終端状態なので、メッセージとして射影せず `turn.settled` として
   * コミットする。レコード全体を結果本文にすることで、イベントが索引にするフィールド
   * 以外にペイロードが持つエラー詳細やタイミング情報も保持される。
   *
   * 【補足】診断が有効なら diagnostics.serialCommit で直列化する。【推測】統計スナップショットの
   * 公開（publishTurnFallback）とターン完了のコミットが、他の serialCommit 利用箇所
   * （managed-hook-activation.ts、packages/cli/src/serve/hosted-context-compression.ts）の
   * コミットと交錯しないため。
   */
  private async commitTurnSettled(record: ChatRecord): Promise<void> {
    const diagnostics = getManagedSessionDiagnostics(this.authority);
    const commit = () => this.commitTurnSettledOwned(record);
    return diagnostics ? diagnostics.serialCommit(commit) : commit();
  }

  // 【補足】ターン完了の実処理:
  //   1. promptId（=turnId）と state（=outcome）を検証
  //   2. レコード全体を `managed-turn-result` リソースとして公開
  //   3. 統計スナップショットを（変更があれば）公開し usageRef を得る
  //   4. actor が Harness でアクティベーションを持ち、Harness がモデル開始可能フェーズで
  //      実行可能なら、commitTurnComplete で turn.settled と「次ターン準備完了」の
  //      Harness チェックポイントをまとめてコミットして終了
  //   5. それ以外は appendExecutionEvent で `turn.settled` イベントだけを追記する
  private async commitTurnSettledOwned(record: ChatRecord): Promise<void> {
    const payload = record.systemPayload as
      | { promptId?: unknown; state?: unknown; stopReason?: unknown }
      | undefined;
    const turnId = payload?.promptId;
    const outcome = payload?.state;
    if (
      typeof turnId !== 'string' ||
      turnId.length === 0 ||
      typeof outcome !== 'string' ||
      outcome.length === 0
    ) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    const resultRef = await this.resources.publish(
      'managed-turn-result',
      Buffer.from(JSON.stringify(record), 'utf8'),
    );
    const actor = this.actor();
    const held = actor.activation;
    const command = {
      operation: 'settleTurn',
      commandId: `recorder:${record.uuid}`,
      sessionKey: this.authority.sessionHeader.sessionKey,
      contentDigest: resultRef.digest,
    };
    const turn = {
      turnId,
      outcome,
      stopReason:
        typeof payload?.stopReason === 'string' ? payload.stopReason : null,
      resultRef,
      occurredAt: Date.parse(record.timestamp) || Date.now(),
      eventId: `turn:${turnId}`,
    };
    const usageRef =
      (await getManagedSessionDiagnostics(this.authority)?.publishTurnFallback(
        turnId,
      )) ?? null;
    if (actor.class === 'harness' && held !== undefined) {
      const authorization = await this.authority.harnessRunAuthorization();
      if (
        authorization.status === 'runnable' &&
        HARNESS_MODEL_START_PHASES.has(
          authorization.checkpoint.continuation.phase,
        )
      ) {
        await this.authority.commitTurnComplete(
          command,
          {
            turn: { ...turn, usageRef },
            boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
            state: (identity, previous) =>
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: held.activationId,
                turnId,
                promptId: turnId,
              }),
          },
          actor,
        );
        return;
      }
    }
    await this.authority.appendExecutionEvent(
      command,
      (sequence) => ({
        v: 1,
        sequence,
        eventId: turn.eventId,
        sessionKey: this.authority.sessionHeader.sessionKey,
        kind: 'turn.settled',
        occurredAt: turn.occurredAt,
        ...(actor.class === 'harness' && held !== undefined
          ? {
              subject: {
                type: 'activation',
                scopeId: held.activationId,
                activationId: held.activationId,
                epoch: held.epoch,
              },
            }
          : {}),
        payload: {
          turnId: turn.turnId,
          outcome: turn.outcome,
          stopReason: turn.stopReason,
          resultRef,
          usageRef,
          pendingOwnersRef: null,
        },
      }),
      actor,
    );
  }

  /**
   * A compaction replaces a range of history rather than adding to it, so it is
   * committed as `context.compacted` naming that range and the messages inside
   * it. The whole record becomes the summary body: a reader rebuilds the model
   * history from the snapshot it carries, so a record without one is refused.
   *
   * 日本語
   * 圧縮（compaction）は履歴に追加するのではなく履歴の範囲を置き換えるので、その範囲と
   * 内部のメッセージを指す `context.compacted` としてコミットする。レコード全体がサマリー
   * 本文になる: 読み手はそこに含まれるスナップショットからモデル履歴を再構築するので、
   * スナップショットを持たないレコードは拒否する。
   *
   * 【補足】サマリーがインライン上限以下なら単一リソース、超えるならチャンク分割の
   * メッセージ本文として公開する。
   */
  private async commitContextCompacted(record: ChatRecord): Promise<void> {
    const payload = record.systemPayload as
      | { compressedHistory?: unknown }
      | undefined;
    if (!payload?.compressedHistory) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    // The range is the history the summary covers, read before the summary
    // is published. The event itself is numbered where it commits: another
    // writer, such as an activation renewal, can commit meanwhile, and the
    // event must continue whatever sequence stands then.
    // 範囲はサマリーが対象とする履歴で、サマリーを公開する前に読み取る。イベント自体の
    // 番号はコミット時点で振られる: その間に別の書き手（アクティベーションの更新など）が
    // コミットしうるので、イベントはその時点の連番に続けなければならない。
    const fromSequence = this.authority.compactedThroughSequence + 1;
    const toSequence = this.authority.committedSequence;
    const replacedMessageIds = this.authority
      .eventsInSequenceRange(fromSequence, toSequence)
      .filter((event) => event.kind === 'message.committed')
      .map((event) => event.payload['messageId'] as string);
    const bytes = Buffer.from(JSON.stringify(record), 'utf8');
    const summaryRef =
      bytes.byteLength <= MANAGED_MESSAGE_INLINE_BYTES
        ? await this.resources.publish('managed-compaction-summary', bytes)
        : await publishManagedMessageBody(this.resources, bytes);
    const actor = this.actor();
    const held = actor.activation;
    await this.authority.appendExecutionEvent(
      {
        operation: 'compactContext',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: summaryRef.digest,
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `compaction:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        kind: 'context.compacted',
        occurredAt: Date.parse(record.timestamp) || Date.now(),
        ...(held === undefined
          ? {}
          : {
              subject: {
                type: 'activation',
                scopeId: held.activationId,
                activationId: held.activationId,
                epoch: held.epoch,
              },
            }),
        payload: {
          compactionId: record.uuid,
          fromSequence,
          toSequence,
          summaryRef,
          replacedMessageIds,
          tokenCountsRef: null,
        },
      }),
      actor,
    );
  }

  private async commitBranchCheckpoint(record: ChatRecord): Promise<void> {
    if (parseBranchCheckpointPayload(record.systemPayload) === undefined) {
      throw new ManagedSessionUnmappedRecordError(record);
    }
    // Preserve the old operation and byte digest for retries across cold reopen.
    // コールドリオープンをまたぐ再試行のため、旧来の operation 名とバイトダイジェストを維持する。
    await this.projection.commit(
      {
        operation: 'commitBranchCheckpoint',
        commandId: `recorder:${record.uuid}`,
        sessionKey: this.authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256')
          .update(JSON.stringify(record), 'utf8')
          .digest('hex'),
      },
      { record },
      this.actor(),
    );
  }

  /** Reader-facing records rebuilt from the authoritative log. （権威ログから再構築した読者向けレコード） */
  project(throughSequence?: number): Promise<ChatRecord[]> {
    return this.projection.project(throughSequence);
  }

  /** See `ManagedSessionMessageProjection.rememberBody`. （`ManagedSessionMessageProjection.rememberBody` を参照） */
  rememberMessageBody(ref: ManagedSessionDurableRef, body: Buffer): void {
    this.projection.rememberBody(ref, body);
  }

  projectModelRecords(throughSequence?: number): Promise<ChatRecord[]> {
    return this.projection.projectModelRecords(throughSequence);
  }

  // 【補足】モデル向けレコードから LLM に渡す会話履歴（Content 配列等）を組み立てる。
  // includeRecord でフィルタする場合でも、chat_compression（圧縮サマリー）は常に残す
  // （【推測】圧縮後の履歴の起点として必要なため）。
  async projectModelHistory(
    options: {
      throughSequence?: number;
      includeRecord?: (record: ChatRecord) => boolean;
    } = {},
  ) {
    const records = await this.projectModelRecords(options.throughSequence);
    return buildSessionHistoryFromConversation({
      messages: options.includeRecord
        ? records.filter(
            (record) =>
              record.subtype === 'chat_compression' ||
              options.includeRecord!(record),
          )
        : records,
    });
  }
}
