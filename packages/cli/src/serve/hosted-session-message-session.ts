/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseChildRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import type { ManagedSessionInputRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS,
  inboundConsumedBody,
  inboundMessageBody,
  isUndeliveredMessage,
  outboundAcceptedBody,
  outboundDeliveryBody,
  outboundHandoverBody,
  outboundMessageBody,
  sessionMessageInputId,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import {
  MANAGED_SESSION_MESSAGE_LIMITS,
  parseSessionMessage,
  type SessionMessage,
  type SessionMessageRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-record.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionEvent,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { escapeXml } from '@qwen-code/qwen-code-core/utils/xml.js';
import {
  boundedNotificationText,
  type HostedChildAgentSession,
  type HostedChildAgentStore,
} from './hosted-child-agent-session.js';
import type { HostedMonitorWakeTurn } from './hosted-monitor-wake.js';
import {
  hasPlanModeBlock,
  HostedChildChains,
  hostedFirstInputText,
  hostedOpenTeamChainMember,
  MEMBER_MESSAGE_ID_PREFIX,
} from './hosted-member-chain.js';

// H4d-b of #12827: the hosted side of durable session messages between a
// parent Session and its child Sessions. A sender commits its outbox entry;
// the control plane's message relay fixes the target at the handover,
// commits the receipt into the target together with the input and wake
// that carry the message, and advances the sender as the target accepts
// and consumes it. Every write rides the child funnel's one writes chain,
// so a message to a child and that child's settlement see one order. See
// docs/design/2026-10-10-managed-session-message-runtime.md.
//
// 日本語
// #12827 の H4d-b: 親 Session と子 Session 間の永続的な（durable）セッションメッセージの
// Hosted 側実装。送信側は自分の送信箱（outbox）エントリをコミットする。コントロールプレーンの
// メッセージ中継（relay）が引き渡し（handover）時に宛先を確定し、受信記録（receipt）を、
// メッセージを運ぶ入力（input）と起床（wake）と一緒に宛先へコミットし、宛先が受理・消費するのに
// 合わせて送信側の状態を進める。すべての書き込みは子ファネル（child funnel）の単一の書き込み
// チェーンに乗るため、子へのメッセージとその子の決着（settlement）は 1 つの順序で観測される。
// docs/design/2026-10-10-managed-session-message-runtime.md を参照。
//
// 【補足】このファイルの役割（まとめ）:
// - 送信側（outbox）の状態遷移: planned → accepting（handover）→ accepted（受信確認）→
//   consumed（宛先のターンが読んだ）。途中で cancelled / rejected / unknown になりうる。
// - 受信側（inbound）: receive() で内容・入力・起床を 1 トランザクションでコミットし、
//   メッセージを読んだ起床ターンが完了したら markConsumed() で consumed にする。
// - 主な利用元:
//   - hosted-harness-session/session-open.ts（new HostedSessionMessageSession）
//   - hosted-harness-session/interaction-routes.ts（中継からの handover / accepted / settle /
//     consume / receive の HTTP ルート）
//   - hosted-workspace-tool-turn.ts（send_message ツールから sendToParent）
//   - hosted-harness-session/wake-scheduler.ts（withSessionMessageConsumption）
// - 冪等性（idempotency）を重視: 同じメッセージの再送・再実行は、内容が一致すれば何もしないか
//   既存の結果を返し、不一致なら ManagedSessionConflictError にする。

/** The child funnel's store, plus the journal reads consumption needs. （子ファネルのストアに、消費判定に必要なジャーナル読み取りを加えたもの） */
// 【補足】`extends` と交差型（&）で、既存の authority 型にメンバーを追加している。
// Java のインターフェース継承に近いが、プロパティ単位で型を合成できる点が異なる。
export interface HostedSessionMessageStore extends HostedChildAgentStore {
  readonly authority: HostedChildAgentStore['authority'] & {
    readonly committedSequence: number;
    eventsInSequenceRange(
      from: number,
      through: number,
    ): readonly ManagedSessionEvent[];
  };
}

/** The wake input source of a message's carrying input. （メッセージを運ぶ入力の、起床入力ソース名） */
export const SESSION_MESSAGE_INPUT_SOURCE = 'session_message';

/** The lineage a child Session was created with, from its definition. （子 Session が作成時に定義から受け取った系譜（親 Session ID と親側の子実行 ID）） */
export interface HostedSessionLineage {
  readonly parentSessionId: string;
  readonly parentChildRunId: string;
}

/**
 * The target cannot take the message yet: a parent receives a message
 * from its child only once that child's run attached (H4d-a decision 4).
 * The relay holds the message and asks again.
 *
 * 日本語
 * 宛先がまだメッセージを受け取れない: 親が子からのメッセージを受け取れるのは、その子の実行
 * （run）がアタッチされた後だけ（H4d-a 決定 4）。中継はメッセージを保持して再度問い合わせる。
 * 【補足】hosted-harness-session/interaction-routes.ts 側でこの例外を HTTP 409
 * 'session_message_not_ready' の応答に変換し、中継に後で再試行させる。
 */
export class SessionMessageNotReadyError extends Error {}

// 【補足】通知テキストが上限を超えて切り詰められたときに末尾へ付ける目印。
const TRUNCATION_MARKER =
  '\n… (truncated: the full message is on the session message record)';

// 【補足】レコードの JSON の SHA-256（コミット時の contentDigest に使う）。
function digest(record: unknown): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

/** The text a message's carrying input holds, bounded like a notification. （メッセージを運ぶ入力が保持するテキスト。通知と同様にサイズ上限付き） */
// 【補足】モデルに見せる XML 風のラッパーを作る。送信元（親 or 子エージェントのタスク ID）、
// チームメンバー名、返信方法（send_message の使い方）を添える。値は escapeXml で
// エスケープし、プロンプトインジェクションで構造を壊されないようにする。
// 例: <session-message>\n<message-id>..</message-id>\n<from>parent</from>\n<reply>..</reply>\n<content>本文</content>\n</session-message>
export function sessionMessageNotificationText(params: {
  readonly messageId: string;
  /** The child task the message came from, or none for the parent. （メッセージ送信元の子タスク ID。親からの場合は null） */
  readonly fromTaskId: string | null;
  /** H4e-b2 decision 6: the member name of a child of the open team. （H4e-b2 決定 6: 開いているチームに属する子のメンバー名） */
  readonly teammate?: string;
  readonly text: string;
}): string {
  const head = [
    '<session-message>',
    `<message-id>${escapeXml(params.messageId)}</message-id>`,
    params.fromTaskId === null
      ? '<from>parent</from>'
      : `<from>child agent ${escapeXml(params.fromTaskId)}</from>`,
    ...(params.teammate === undefined
      ? []
      : [`<teammate>${escapeXml(params.teammate)}</teammate>`]),
    params.fromTaskId === null
      ? '<reply>To answer, use send_message with to "parent".</reply>'
      : `<reply>To answer, use send_message with task_id "${escapeXml(params.fromTaskId)}".</reply>`,
    '<content>',
  ].join('\n');
  return boundedNotificationText(
    head,
    '</content>\n</session-message>',
    params.text,
    TRUNCATION_MARKER,
  );
}

/**
 * B3c decision 8: the content the lead commits for one member message
 * under its `msgc_` id. The header line is fixed and the name is the
 * lead's word (its roster), never the sending member's.
 *
 * 日本語
 * B3c 決定 8: リーダー（lead）が 1 件のメンバーメッセージについて `msgc_` ID でコミットする内容。
 * ヘッダー行は固定形式で、名前はリーダー側の言葉（名簿 roster 上の名前）であり、送信メンバー自身が
 * 名乗った名前ではない。
 * 【補足】チームのメンバー間メッセージはリーダー経由で中継されるため、なりすまし防止に
 * 名前をリーダー側で決める。呼び出し元: hosted-session-command-session.ts、hosted-workspace-tool-turn.ts。
 */
export function memberMessageContent(from: string, text: string): string {
  return `<member-message from="${from}">\n${text}\n</member-message>`;
}

/** The fixed header/footer slice of the member-message content above. （上記メンバーメッセージ内容の固定ヘッダー／フッター部分） */
// 【補足】ヘッダーの正規表現は、メンバー名を小文字英数字とハイフン区切り（kebab-case）に限定する。
const MEMBER_MESSAGE_HEAD =
  /^<member-message from="([a-z0-9]+(?:-[a-z0-9]+)*)">\n/;
const MEMBER_MESSAGE_FOOT = '\n</member-message>';

/**
 * The sender and text of a member message's content, read on the
 * recipient's side: the name comes from the header anchored at the
 * content's start and is limited to the member-name characters. A body
 * without that shape is not a member message — only the lead mints
 * `msgc_` ids, so anything else under one is a fault to fall back on.
 *
 * 日本語
 * 受信側で読み取る、メンバーメッセージ内容の送信者と本文: 名前は内容の先頭に固定されたヘッダー
 * から取り、メンバー名に使える文字に限定する。その形をしていない本文はメンバーメッセージではない —
 * `msgc_` ID を発行するのはリーダーだけなので、それ以外の形のものは異常であり、通常形式に
 * フォールバックする。
 * 【補足】戻り値 undefined は「メンバーメッセージとして解釈できない」の意味。
 */
export function parseMemberMessageContent(
  content: string,
): { readonly from: string; readonly text: string } | undefined {
  const head = MEMBER_MESSAGE_HEAD.exec(content);
  if (head === null) return undefined;
  const rest = content.slice(head[0].length);
  if (!rest.endsWith(MEMBER_MESSAGE_FOOT)) return undefined;
  return {
    from: head[1]!,
    text: rest.slice(0, rest.length - MEMBER_MESSAGE_FOOT.length),
  };
}

/**
 * B3c decision 8: what a member message's recipient reads — who wrote,
 * how to answer (naming the sender, or `"parent"` while the run is in
 * plan mode), with the header and footer stripped. The wrapper also says
 * the answer to the leader's last instruction still follows in full.
 *
 * 日本語
 * B3c 決定 8: メンバーメッセージの受信者が読む内容 — 誰が書いたか、どう返信するか（送信者名を
 * 指定する。実行がプランモード中なら `"parent"` を指定）、ヘッダーとフッターは取り除く。
 * ラッパーには、リーダーの最後の指示への回答も引き続き完全に行うべきことも書く。
 */
export function memberMessageNotificationText(params: {
  readonly messageId: string;
  readonly member: string;
  readonly text: string;
  readonly planMode: boolean;
}): string {
  const member = escapeXml(params.member);
  const head = [
    '<session-message>',
    `<message-id>${escapeXml(params.messageId)}</message-id>`,
    `<from>member ${member}</from>`,
    params.planMode
      ? `<reply>To answer ${member} while your run is in plan mode, use send_message with to "parent"; then answer the leader's last instruction in full.</reply>`
      : `<reply>To answer ${member}, use send_message with to "${member}"; then answer the leader's last instruction in full.</reply>`,
    '<content>',
  ].join('\n');
  return boundedNotificationText(
    head,
    '</content>\n</session-message>',
    params.text,
    TRUNCATION_MARKER,
  );
}

// 【補足】1 つの Session に紐づくセッションメッセージ操作の窓口。
// - store: ジャーナル（authority）とリソースストア
// - key: この Session の識別キー（テナント・セッション・ワークスペース）
// - children: 子エージェント管理。serialized() で書き込みを直列化するために使う
// - lineage: 子 Session の場合だけ存在（親へのメッセージ送信に必要）
// 生成元: hosted-harness-session/session-open.ts。
export class HostedSessionMessageSession {
  constructor(
    private readonly store: HostedSessionMessageStore,
    private readonly key: ManagedSessionKey,
    private readonly children: HostedChildAgentSession,
    /** Present exactly on a child Session, which may message its parent. （子 Session の場合に限り存在する。子は親にメッセージを送れる） */
    readonly lineage: HostedSessionLineage | undefined,
  ) {}

  /** The last committed body of one message chain in this journal. （このジャーナルにおける、1 つのメッセージチェーンの最新コミット内容） */
  message(messageId: string): SessionMessage | undefined {
    const existing = this.store.authority.extensionRecord(
      'session_message',
      messageId,
    );
    return existing ? parseSessionMessage(existing.record) : undefined;
  }

  /**
   * A child's `send_message` to its parent: the outbox entry, before any
   * handover. The control plane checks the lineage at commit, so a Session
   * off its recorded lineage cannot open one.
   *
   * 日本語
   * 子の `send_message` で親へ送る: 引き渡し（handover）前の送信箱エントリを作る。
   * コントロールプレーンがコミット時に系譜を検査するので、記録された系譜から外れた Session は
   * 送信箱エントリを作れない。
   *
   * 【補足】処理の流れ（0 は直列化の前、1〜4 は children.serialized() 内で直列実行）:
   * 0. lineage が無い（子 Session でない）場合と、内容が maxContentBytes を超える場合は拒否
   * 1. 既に同じ messageId の記録があれば、内容（方向・経路・ダイジェスト）が一致すれば何もしない
   *    （ツール呼び出しの再実行に対する冪等性）。不一致なら競合エラー
   * 2. Session が終了処理中なら拒否
   * 3. この実行での送信数上限（maxPerRun）と未配達数上限（maxInFlightPerRun）を検査
   * 4. 内容をリソースとして公開し、outbound レコードをコミット
   * 呼び出し元: hosted-workspace-tool-turn.ts（send_message ツール）。
   */
  async sendToParent(params: {
    readonly text: string;
    readonly messageId: string;
    readonly executionCallId: string;
    /** The Session's close began: like a parent's, it sends no more. （Session の終了処理が始まった: 親と同様、以降は送信しない） */
    readonly closing: boolean;
  }): Promise<void> {
    const lineage = this.lineage;
    if (lineage === undefined) {
      throw new ManagedSessionRecordError(
        'Only a child Session can message its parent.',
      );
    }
    const content = Buffer.from(params.text, 'utf8');
    if (content.byteLength > MANAGED_SESSION_MESSAGE_LIMITS.maxContentBytes) {
      throw new ManagedSessionRecordError(
        `Session message content exceeds ${MANAGED_SESSION_MESSAGE_LIMITS.maxContentBytes} bytes.`,
      );
    }
    await this.children.serialized(async () => {
      const sent = this.message(params.messageId);
      if (sent !== undefined) {
        if (
          sent.direction !== 'outbound' ||
          sent.route !== 'to_parent' ||
          sent.contentDigest !==
            createHash('sha256').update(content).digest('hex')
        ) {
          throw new ManagedSessionConflictError(
            `Session message ${params.messageId} was sent with different evidence.`,
          );
        }
        return;
      }
      if (params.closing) {
        throw new ManagedSessionRecordError(
          'This Session is closing and sends no more messages.',
        );
      }
      const sentBefore = this.store.authority
        .extensionRecordsInDomain('session_message')
        .map((entry) => parseSessionMessage(entry.record))
        .filter(
          (message) =>
            message.direction === 'outbound' &&
            message.childRunId === lineage.parentChildRunId,
        );
      const limits = MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS;
      if (sentBefore.length >= limits.maxPerRun) {
        throw new ManagedSessionRecordError(
          `This Session has sent its parent ${limits.maxPerRun} messages (budget_exhausted).`,
        );
      }
      if (
        sentBefore.filter(isUndeliveredMessage).length >=
        limits.maxInFlightPerRun
      ) {
        throw new ManagedSessionRecordError(
          `This Session has ${limits.maxInFlightPerRun} messages still on their way to its parent (count_limit).`,
        );
      }
      const contentRef = await this.store.resources.publish(
        'managed-message-content',
        content,
      );
      await this.commit(
        outboundMessageBody({
          messageId: params.messageId,
          route: 'to_parent',
          childRunId: lineage.parentChildRunId,
          senderSessionId: this.key.sessionId,
          contentRef,
          executionCallId: params.executionCallId,
        }),
        `${params.messageId}:1`,
        'sendSessionMessage',
      );
    });
  }

  /** The relay fixed the target: planned → accepting, once and identically. （中継が宛先を確定した: planned → accepting。1 回だけ、同一内容で） */
  // 【補足】同じ宛先での再実行は既存レコードをそのまま返して何もしない（cancelled 以外）。
  // 呼び出し元: hosted-harness-session/interaction-routes.ts。
  handover(messageId: string, targetSessionId: string): Promise<void> {
    return this.revise(messageId, (previous) => {
      const state = previous.run.delivery?.state;
      if (state === 'planned') {
        return outboundHandoverBody(previous, targetSessionId);
      }
      if (
        previous.targetSessionId === targetSessionId &&
        state !== 'cancelled'
      ) {
        return previous;
      }
      throw new ManagedSessionConflictError(
        `Session message ${messageId} cannot be handed to ${targetSessionId} from ${state}.`,
      );
    });
  }

  /** The target committed its receipt: the sender names the carrying input. （宛先が受信記録をコミットした: 送信側は、メッセージを運ぶ入力の ID を記録する） */
  accepted(messageId: string, inputId: string): Promise<void> {
    // The receipt's input id derives from the message id alone, so any
    // other id is a relay that drifted from it, never the carrying input.
    // 受信記録の入力 ID はメッセージ ID だけから導出されるので、それ以外の ID は中継側のずれであり、
    // 決してメッセージを運ぶ入力ではない。
    if (inputId !== sessionMessageInputId(messageId)) {
      return Promise.reject(
        new ManagedSessionRecordError(
          `Session message ${messageId} is carried by ${sessionMessageInputId(messageId)}, not ${inputId}.`,
        ),
      );
    }
    return this.revise(messageId, (previous) => {
      const state = previous.run.delivery?.state;
      if (state === 'accepting' || state === 'unknown') {
        return outboundAcceptedBody(previous, inputId);
      }
      if (
        (state === 'accepted' || state === 'consumed') &&
        previous.inputId === inputId
      ) {
        return previous;
      }
      throw new ManagedSessionConflictError(
        `Session message ${messageId} cannot be accepted from ${state}.`,
      );
    });
  }

  /**
   * The outbox entry's last step: consumed once the target's turn read it,
   * cancelled when it was never handed over, rejected when the handed-over
   * message found its target gone.
   *
   * 日本語
   * 送信箱エントリの最終段階: 宛先のターンが読んだら consumed、引き渡されなかったら cancelled、
   * 引き渡し済みのメッセージの宛先が消えていたら rejected。
   */
  settle(
    messageId: string,
    state: 'consumed' | 'cancelled' | 'rejected' | 'unknown',
  ): Promise<void> {
    // `unknown` is the relay's give-up on a handed-over message whose
    // receipt it could not prove either way.
    // `unknown` は、引き渡し済みメッセージについて受信の有無をどちらとも証明できなかった中継が
    // 諦めたことを表す。
    // 【補足】from は「遷移先 → 許される遷移元状態の一覧」の表。Record<K, V> は Java の
    // Map<K, V> に近い型だが、ここではキー集合が state のユニオン型で固定される。
    const from: Record<typeof state, readonly string[]> = {
      consumed: ['accepted'],
      cancelled: ['planned'],
      rejected: ['accepting', 'unknown'],
      unknown: ['accepting'],
    };
    return this.revise(messageId, (previous) => {
      const current = previous.run.delivery?.state ?? '';
      if (current === state) return previous;
      if (!from[state].includes(current)) {
        throw new ManagedSessionConflictError(
          `Session message ${messageId} cannot reach ${state} from ${current}.`,
        );
      }
      return outboundDeliveryBody(previous, state);
    });
  }

  /**
   * The target's receipt: the content copy, the input that carries it and
   * the wake the authority generates, in one transaction (H4d-a decision
   * 6). A redelivery of the same message answers the committed input; any
   * other content under a taken id conflicts.
   *
   * 日本語
   * 宛先側の受信記録: 内容のコピー、それを運ぶ入力、authority が生成する起床を 1 トランザクションで
   * コミットする（H4d-a 決定 6）。同じメッセージの再配達には、コミット済みの入力で答える。
   * 使用済み ID に別の内容が来たら競合とする。
   *
   * 【補足】処理の流れ:
   * 1. 保留中の追記を確定させ、内容のダイジェストを検証
   * 2. 子→親（to_parent）なら、子実行レコードが存在しアタッチ済みであることを確認
   *    （未アタッチなら SessionMessageNotReadyError で中継に再試行させる）。送信元タスク ID と、
   *    開いているチームのメンバーならメンバー名を求める
   * 3. 親→子なら、送信元と子実行 ID が記録された系譜と一致することを確認
   * 4. 既に受信済みなら証拠が一致する場合に限り既存の入力 ID を返す
   * 5. 内容を公開し、通知テキスト（モデルが読む XML 風テキスト）を作って入力として公開し、
   *    inbound レコードと入力を一緒にコミット
   * 戻り値: メッセージを運ぶ入力の ID。呼び出し元: hosted-harness-session/interaction-routes.ts。
   */
  receive(params: {
    readonly messageId: string;
    readonly route: SessionMessageRoute;
    readonly childRunId: string;
    readonly senderSessionId: string;
    readonly content: Buffer;
    readonly contentDigest: string;
  }): Promise<string> {
    return this.children.serialized(async () => {
      await this.store.authority.settlePendingAppend();
      const contentDigest = createHash('sha256')
        .update(params.content)
        .digest('hex');
      if (contentDigest !== params.contentDigest) {
        throw new ManagedSessionRecordError(
          `Session message ${params.messageId} content does not match its digest.`,
        );
      }
      let fromTaskId: string | null = null;
      let teammate: string | undefined;
      if (params.route === 'to_parent') {
        const run = this.store.authority.extensionRecord(
          'child_run',
          params.childRunId,
        );
        const record = run && parseChildRun(run.record);
        if (record === undefined || record.kind === 'shell') {
          throw new ManagedSessionRecordError(
            'Session message must name a child Session run of this Session.',
          );
        }
        if (record.childSessionId === null) {
          throw new SessionMessageNotReadyError(
            `Child run ${params.childRunId} has not attached yet.`,
          );
        }
        fromTaskId = this.children.taskIdOf(params.childRunId);
        // H4e-b2 decision 6: a member's message names it while its chain
        // root is on the open team's roster. The reply hint stays H4d-b's
        // task id: a later team may reuse both names, and the task id
        // always reaches the chain that wrote.
        // H4e-b2 決定 6: メンバーのメッセージは、そのチェーンのルートが開いているチームの名簿に
        // 載っている間はメンバー名を示す。返信のヒントは H4d-b のタスク ID のまま: 後のチームが
        // 両方の名前を再利用するかもしれないが、タスク ID は常に書いたチェーンに届く。
        teammate = hostedOpenTeamChainMember(
          this.store.authority.extensionRecordsInDomain('team_state'),
          new HostedChildChains(
            this.store.authority.extensionRecordsInDomain('child_run'),
          ),
          params.childRunId,
        )?.name;
      } else if (
        this.lineage?.parentSessionId !== params.senderSessionId ||
        this.lineage.parentChildRunId !== params.childRunId
      ) {
        throw new ManagedSessionRecordError(
          'Session message to a child must follow its recorded lineage.',
        );
      }
      const received = this.message(params.messageId);
      if (received !== undefined) {
        if (
          received.direction !== 'inbound' ||
          received.route !== params.route ||
          received.childRunId !== params.childRunId ||
          received.senderSessionId !== params.senderSessionId ||
          received.contentDigest !== contentDigest
        ) {
          throw new ManagedSessionConflictError(
            `Session message ${params.messageId} was received with different evidence.`,
          );
        }
        return received.inputId!;
      }
      const contentRef = await this.store.resources.publish(
        'managed-message-content',
        params.content,
      );
      const body = inboundMessageBody({
        messageId: params.messageId,
        route: params.route,
        childRunId: params.childRunId,
        senderSessionId: params.senderSessionId,
        targetSessionId: this.key.sessionId,
        contentRef,
      });
      const inputId = sessionMessageInputId(params.messageId);
      // b3c: a member message (its msgc_ id) renders who wrote it, never
      // the leader it traveled through (decision 8); a malformed header
      // falls back to the leader's form, which only the lead could commit.
      // b3c: メンバーメッセージ（msgc_ ID のもの）は書いた本人を表示し、経由したリーダーは
      // 表示しない（決定 8）。ヘッダーが不正なら、リーダーしかコミットできない通常の形式に
      // フォールバックする。
      const memberMessage = params.messageId.startsWith(
        MEMBER_MESSAGE_ID_PREFIX,
      )
        ? parseMemberMessageContent(params.content.toString('utf8'))
        : undefined;
      const notificationText =
        memberMessage === undefined ||
        // The name rides the to_parent render; member messages are to_child.
        // 名前は to_parent の表示に乗る。メンバーメッセージは to_child である。
        params.route === 'to_parent'
          ? sessionMessageNotificationText({
              messageId: params.messageId,
              fromTaskId,
              ...(teammate === undefined ? {} : { teammate }),
              text: params.content.toString('utf8'),
            })
          : memberMessageNotificationText({
              messageId: params.messageId,
              member: memberMessage.from,
              text: memberMessage.text,
              planMode: await this.inPlanMode(),
            });
      // 【補足】メッセージを運ぶ入力。turnId を inputId と同じにし、source を
      // 'session_message' にすることで、後で withSessionMessageConsumption が
      // 「メッセージ由来のターン」と判別できる。wakeReason: 'input' で Session を起床させる。
      const input: ManagedSessionInputRequest = {
        inputId,
        turnId: inputId,
        source: SESSION_MESSAGE_INPUT_SOURCE,
        contentRef: await this.store.resources.publish(
          'managed-input',
          Buffer.from(JSON.stringify({ text: notificationText }), 'utf8'),
        ),
        deadline: null,
        admissionRef: await this.store.resources.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      };
      await this.commit(
        body,
        `${params.messageId}:receive`,
        'receiveSessionMessage',
        input,
      );
      return inputId;
    });
  }

  /**
   * b3c decision 9: whether this Session's run is in plan mode — its
   * first input carries an unescaped plan-mode block. One shared reader
   * (R1-10) carries the read; an unreadable body still fails closed:
   * the reply hint that always works is "parent".
   *
   * 日本語
   * b3c 決定 9: この Session の実行がプランモードかどうか — 最初の入力にエスケープされていない
   * プランモードブロックが含まれるか。読み取りは共通のリーダー（R1-10）が担う。本文が読めない場合も
   * 安全側に倒す（fail closed）: 常に機能する返信先ヒントは "parent" だから。
   */
  private async inPlanMode(): Promise<boolean> {
    try {
      const text = await hostedFirstInputText(this.store);
      return text !== undefined && hasPlanModeBlock(text);
    } catch {
      return true;
    }
  }

  /**
   * The relay's reconciliation of a receipt that stays accepted: consumed
   * once the turn that read it settled completed (the commit after that
   * turn may have been lost), not yet while it has not settled, and never
   * when it ended otherwise. The call also reloads a Session a replaced
   * Harness no longer holds, so its wake pump reads a waiting message.
   *
   * 日本語
   * accepted のまま残った受信記録に対する中継側の照合（reconciliation）: それを読んだターンが
   * completed で決着していれば consumed にする（そのターン後のコミットが失われた可能性がある）。
   * まだ決着していなければまだ消費しない。それ以外の終わり方なら決して消費しない。
   * この呼び出しは、差し替えられた Harness がもう保持していない Session を再ロードする効果もあり、
   * その起床ポンプ（wake pump）が待機中のメッセージを読めるようになる。
   *
   * 【補足】ジャーナルのイベントを全範囲走査し、turnId が受信記録の inputId と一致する最後の
   * 'turn.settled' イベントを探す。`.at(-1)` は配列の末尾要素（Java の list.get(size-1)）。
   */
  async consume(messageId: string): Promise<void> {
    await this.store.authority.settlePendingAppend();
    const receipt = this.message(messageId);
    if (receipt === undefined || receipt.direction !== 'inbound') {
      throw new ManagedSessionRecordError(
        `Session message ${messageId} has no receipt here.`,
      );
    }
    if (receipt.run.delivery?.state === 'consumed') return;
    const authority = this.store.authority;
    const settled = authority
      .eventsInSequenceRange(1, authority.committedSequence)
      .filter(
        (event) =>
          event.kind === 'turn.settled' &&
          event.payload['turnId'] === receipt.inputId,
      )
      .at(-1);
    if (settled === undefined) {
      throw new SessionMessageNotReadyError(
        `Session message ${messageId} has not been read yet.`,
      );
    }
    if (settled.payload['outcome'] !== 'completed') {
      throw new ManagedSessionRecordError(
        `Session message ${messageId}'s turn ended ${String(settled.payload['outcome'])}.`,
      );
    }
    await this.markConsumed(receipt.inputId!);
  }

  /**
   * The wake turn that read a message settled: its receipt moves to
   * consumed. An input that carries no receipt here is not a message's.
   *
   * 日本語
   * メッセージを読んだ起床ターンが決着した: その受信記録を consumed にする。ここに受信記録を
   * 持たない入力は、メッセージ由来の入力ではない（何もしない）。
   */
  async markConsumed(inputId: string): Promise<void> {
    const receipt = this.store.authority
      .extensionRecordsInDomain('session_message')
      .map((entry) => parseSessionMessage(entry.record))
      .find(
        (message) =>
          message.direction === 'inbound' && message.inputId === inputId,
      );
    if (receipt === undefined) return;
    await this.revise(receipt.messageId, (previous) =>
      previous.run.delivery?.state === 'consumed'
        ? previous
        : inboundConsumedBody(previous),
    );
  }

  // 【補足】既存メッセージレコードを step 関数で更新してコミットする共通処理。
  // step が返した内容が前と同一（深い比較）なら何もしない（冪等）。commandId に次のリビジョン番号を
  // 含め、同じ更新の二重適用を authority 側で検出できるようにしている【推測】。
  private revise(
    messageId: string,
    step: (previous: SessionMessage) => SessionMessage,
  ): Promise<void> {
    return this.children.serialized(async () => {
      const existing = this.store.authority.extensionRecord(
        'session_message',
        messageId,
      );
      if (existing === undefined) {
        throw new ManagedSessionRecordError(
          `Session message ${messageId} has no record to revise.`,
        );
      }
      const previous = parseSessionMessage(existing.record);
      const next = step(previous);
      if (isDeepStrictEqual(previous, next)) return;
      await this.commit(
        next,
        `${messageId}:${existing.revision + 1}`,
        'commitSessionMessage',
      );
    });
  }

  // 【補足】'session_message' ドメインの拡張レコードとしてジャーナルにコミットする。
  // input があれば同じトランザクションで入力（と起床）も登録する。
  private async commit(
    record: SessionMessage,
    commandId: string,
    operation: string,
    input?: ManagedSessionInputRequest,
  ): Promise<void> {
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      {
        domain: 'session_message',
        record,
        ...(input === undefined ? {} : { input }),
      },
      { class: 'trusted_entry' },
    );
  }
}

// 【補足】起床ターンの実行結果。'settled' だけが正常完了を表す。
type WakeOutcome =
  | 'settled'
  | 'busy'
  | 'recovery'
  | 'held'
  | 'settled_incomplete';

/**
 * The receipt's consumption follows the wake turn's real settle: a turn
 * that ended incomplete leaves the receipt accepted, owed evidence never
 * widened into consumed (H4b decision 6).
 *
 * 日本語
 * 受信記録の消費は、起床ターンの実際の決着に従う: 不完全に終わったターンは受信記録を accepted の
 * まま残し、未提出の証拠を consumed に広げることは決してない（H4b 決定 6）。
 *
 * 【補足】起床ターン実行関数をラップする高階関数（デコレーター的な役割）。結果が 'settled' で、
 * Session がブロックされておらず、入力元が session_message なら markConsumed() を呼ぶ。
 * 消費に失敗してもターン結果は変えず、stderr に記録するだけ（後で consume() による照合で回復できる）。
 * 呼び出し元: hosted-harness-session/wake-scheduler.ts。
 */
export function withSessionMessageConsumption(
  runWakeTurn: (turn: HostedMonitorWakeTurn) => Promise<WakeOutcome>,
  session: { blocked: boolean; messages?: HostedSessionMessageSession },
  writeStderr: (line: string) => void = () => {},
): (turn: HostedMonitorWakeTurn) => Promise<WakeOutcome> {
  return async (turn) => {
    const outcome = await runWakeTurn(turn);
    if (
      outcome === 'settled' &&
      !session.blocked &&
      turn.source === SESSION_MESSAGE_INPUT_SOURCE &&
      session.messages
    ) {
      try {
        await session.messages.markConsumed(turn.turnId);
      } catch (cause) {
        writeStderr(
          'qwen serve: Hosted session message consumption faltered (receipt stays accepted): ' +
            String(cause),
        );
      }
    }
    return outcome;
  };
}
