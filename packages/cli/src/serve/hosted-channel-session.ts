/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスにおける「チャネル（Slack/GitHub などの外部メッセージング連携）」の
// セッション単位のファネル HostedChannelSession。制御面のチャネルアダプターからの操作を受け、
//   - 受信: submitInput() で外部メッセージ（添付含む）を入力エンベロープとして公開し、ルート（channel_route）
//     レコードと入力・wake をジャーナルにコミットする。
//   - 返信: Turn 決着後に planReply() で返信（channel_delivery）を計画し、claim → receipt/settle/cancel/resend で
//     配信の状態機械（planned → sending → partial/delivered/unknown/rejected/cancelled）を進める。
// すべての操作は導出コマンド ID で冪等、判断はコミット済みチェーンを読んで行い、書き込みは serial() で直列化する。
// 主な呼び出し元: ./hosted-harness-session/session-open.ts（生成・reconcileReplies）、wake-scheduler.ts
// （settleInterruptedWake・planReply）、interaction-routes.ts（claim など配信操作の HTTP ルート）。
// 同系統の実装として ./hosted-automation-session.ts がある（構造がよく似ている）。

import { createHash, randomUUID } from 'node:crypto';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type {
  ChannelDelivery,
  ChannelDeliveryReceipt,
  ChannelRoute,
  ChannelRouteScope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-record.js';
import {
  parseChannelDelivery,
  parseChannelRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-record.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  CHANNEL_INPUT_SOURCE,
  CHANNEL_RESOURCE_KINDS,
  MANAGED_CHANNEL_LIMITS,
  channelDeliveryCancelRequestedBody,
  channelDeliveryCancelledBody,
  channelDeliveryId,
  channelDeliveryPlanBody,
  channelDeliveryReceiptBody,
  channelDeliveryRejectedBody,
  channelDeliveryResendBody,
  channelDeliveryResendable,
  channelDeliverySendingBody,
  channelDeliveryUnknownBody,
  channelInputText,
  channelResendDeliveryId,
  channelRouteId,
  CHANNEL_CAPACITY_NOTICE,
  CHANNEL_TRUNCATION_NOTICE,
  channelRouteOpenBody,
  channelRouteRolloverBody,
  decodeChannelInputEnvelope,
  decodeChannelReply,
  encodeChannelInputEnvelope,
  encodeChannelPolicy,
  encodeChannelReply,
  planChannelSegments,
  truncateChannelTextUtf8,
  type ChannelAttachment,
  type ChannelInputEnvelope,
  type ChannelPolicy,
  type ChannelReply,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import type {
  ManagedSessionActor,
  ManagedSessionCommand,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedSessionDomain,
  ManagedSessionDurableRef,
  ManagedSessionEvent,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// H5b/H5c of #12827: the hosted funnel of a Session's channel routes and
// deliveries. The control plane's adapter surface drives it through one
// operation route; every verb commits a record revision (or the input and
// its wake) as facts arrive, replays by its derived command id, and reads
// the committed chain before acting — never its own memory. See
// docs/design/2026-10-07-managed-channel-runtime.md.
//
// 日本語
// #12827 の H5b/H5c: セッションのチャネルルートと配信を扱う Hosted のファネル。制御面のアダプター層は 1 つの操作ルートを
// 通じてこれを駆動する。各動詞は事実が届くたびにレコードのリビジョン（または入力とその wake）をコミットし、導出した
// コマンド ID で再生し、行動する前に自分のメモリではなくコミット済みのチェーンを読む。
// docs/design/2026-10-07-managed-channel-runtime.md を参照。

/** The narrow Session slice a HostedChannelSession commits through. （HostedChannelSession がコミットに使う、セッションの必要最小限の部分。） */
// 【補足】authority: ジャーナル（イベント列・拡張レコード・入力投入）、resources: 耐久リソースストア、
// sink: トランスクリプト（返信テキストの読み出しと、中断 Turn の turn_result 書き込みに使う）。
export interface HostedChannelStore {
  readonly authority: {
    readonly committedSequence: number;
    eventsInSequenceRange(
      from: number,
      to: number,
    ): readonly ManagedSessionEvent[];
    extensionRecord(
      domain: ManagedSessionDomain,
      recordId: string,
    ): { readonly record: unknown; readonly revision: number } | undefined;
    extensionRecordsInDomain(
      domain: ManagedSessionDomain,
    ): ReadonlyArray<{ readonly record: unknown }>;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: {
        readonly domain: ManagedSessionDomain;
        readonly record: unknown;
        readonly input?: ManagedSessionInputRequest;
      },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
    submitInput(
      command: ManagedSessionCommand,
      input: ManagedSessionInputRequest,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
  readonly sink: {
    project(): Promise<ChatRecord[]>;
    write(record: ChatRecord): Promise<unknown>;
  };
}

export interface ChannelInboundAttachment {
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

// 【補足】受信 1 件分のパラメーター。accountGeneration はチャネルアカウントの世代（再接続などで増える）で、
// 古い世代からの受信は拒否される。scope はルートの単位（DM・スレッドなど）、replyContext は返信先を特定する
// アダプター固有の不透明な値。inputId はそのまま Turn の ID にもなる。
export interface ChannelSubmitInputParams {
  readonly inputId: string;
  readonly channelInstanceId: string;
  readonly accountId: string;
  readonly accountGeneration: number;
  readonly platformEventId: string;
  readonly semanticRevision: number;
  readonly scope: ChannelRouteScope;
  readonly policy: ChannelPolicy;
  readonly senderId: string;
  readonly chatId: string | null;
  readonly threadId: string | null;
  readonly subject: string | null;
  readonly text: string;
  readonly attachments: readonly ChannelInboundAttachment[];
  readonly replyContext: unknown;
}

export interface ChannelSubmitInputResult {
  readonly inputId: string;
  readonly turnId: string;
  readonly routeId: string;
  readonly routeRevision: number;
  readonly replayed: boolean;
  readonly attachments: readonly ChannelAttachment[];
}

/** What the adapter needs to send: the outstanding segments' text. （アダプターが送信に必要とするもの: 未送信セグメントのテキスト。） */
export interface ChannelClaimResult {
  readonly delivery: ChannelDelivery;
  readonly reply: ChannelReply;
  readonly segments: ReadonlyArray<{
    readonly ordinal: number;
    readonly segmentId: string;
    readonly text: string;
  }>;
}

/** An older account generation admits nothing new (H5 decision 6). （古いアカウント世代では新しいものは何も受け付けない（H5 の決定 6）。） */
export class ChannelGenerationStaleError extends Error {
  constructor(routeId: string, committed: number, offered: number) {
    super(
      `Channel route ${routeId} is at account generation ${committed}; generation ${offered} admits nothing new (channel_generation_stale).`,
    );
  }
}

const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// 【補足】セッション 1 つ分のチャネル・ファネル。状態はジャーナル側にあり、インスタンスは書き込み直列化用の Promise だけを持つ。
export class HostedChannelSession {
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: HostedChannelStore,
    private readonly key: ManagedSessionKey,
  ) {}

  route(routeId: string): ChannelRoute | undefined {
    const existing = this.store.authority.extensionRecord(
      'channel_route',
      routeId,
    );
    return existing ? parseChannelRoute(existing.record) : undefined;
  }

  delivery(deliveryId: string): ChannelDelivery | undefined {
    const existing = this.store.authority.extensionRecord(
      'channel_delivery',
      deliveryId,
    );
    return existing ? parseChannelDelivery(existing.record) : undefined;
  }

  /** The committed admission of one input, or undefined. （1 つの入力のコミット済み受理イベント。無ければ undefined。） */
  acceptedInput(inputId: string): ManagedSessionEvent | undefined {
    const authority = this.store.authority;
    return authority
      .eventsInSequenceRange(1, authority.committedSequence)
      .find(
        (event) =>
          event.kind === 'input.accepted' &&
          event.payload['inputId'] === inputId &&
          event.payload['source'] === CHANNEL_INPUT_SOURCE,
      );
  }

  // 【補足】受理済み入力の contentRef から入力エンベロープ（受信内容・ルート情報・添付）を読み戻す。
  // 受理されていなければ undefined。submitInput の再生判定や返信計画で使う。
  async envelopeOf(inputId: string): Promise<ChannelInputEnvelope | undefined> {
    const accepted = this.acceptedInput(inputId);
    if (accepted === undefined) return undefined;
    const ref = assertManagedSessionDurableRef(
      accepted.payload['contentRef'],
      'channel input contentRef',
    );
    return decodeChannelInputEnvelope(await this.store.resources.read(ref));
  }

  /**
   * `submitChannelInput`: stages the attachments, publishes the envelope,
   * and commits — in one transaction — the route revision the event owes
   * (its opening or its generation rollover) together with the input and
   * its wake; an event on a committed route at the same generation commits
   * the input alone. A redelivery answers the committed admission.
   *
   * 日本語
   * `submitChannelInput`: 添付をステージし、エンベロープを公開し、そのイベントが必要とするルートのリビジョン（新規オープン、
   * または世代のロールオーバー）を入力とその wake と一緒に 1 トランザクションでコミットする。同じ世代のコミット済みルート上の
   * イベントは入力だけをコミットする。再配送（redelivery）にはコミット済みの受理で答える。
   *
   * 【補足】ルートのリビジョンの決め方: ルートが無ければ 1、同じ世代なら現在のリビジョン（入力だけ投入）、
   * 新しい世代なら +1（ロールオーバーしてポリシーを再公開）。既存より古い世代なら ChannelGenerationStaleError。
   */
  submitInput(
    params: ChannelSubmitInputParams,
  ): Promise<ChannelSubmitInputResult> {
    return this.serial(async () => {
      const replayed = await this.envelopeOf(params.inputId);
      if (replayed !== undefined) {
        return {
          inputId: params.inputId,
          turnId: params.inputId,
          routeId: replayed.routeId,
          routeRevision: replayed.routeRevision,
          replayed: true,
          attachments: replayed.attachments,
        };
      }
      const routeId = channelRouteId({
        channelInstanceId: params.channelInstanceId,
        accountId: params.accountId,
        scope: params.scope,
      });
      const existing = this.route(routeId);
      if (
        existing !== undefined &&
        existing.accountGeneration > params.accountGeneration
      ) {
        throw new ChannelGenerationStaleError(
          routeId,
          existing.accountGeneration,
          params.accountGeneration,
        );
      }
      const routeRevision =
        existing === undefined
          ? 1
          : existing.accountGeneration === params.accountGeneration
            ? existing.routeRevision
            : existing.routeRevision + 1;
      // The byte verdict of the envelope must land before any attachment
      // byte is published: encode with each publishable attachment's
      // eventual (fixed-width, 36-char) identity, so an over-bound input
      // refuses here — the staging below then publishes nothing behind a
      // refusal (R10 P1).
      // エンベロープのバイト数判定は、添付のバイトを 1 つでも公開する前に済ませなければならない: 公開予定の各添付について
      // 最終的に付く（固定幅 36 文字の）識別子でエンコードしてみることで、上限超過の入力はここで拒否される — その結果、
      // 下のステージ処理が拒否の裏で何かを公開してしまうことがない（R10 P1）。
      // 【補足】ダミーの resourceId（UUID 形式の 0 埋め）を入れて試しにエンコードするだけで、戻り値は捨てている。
      // サイズ超過なら encodeChannelInputEnvelope が byte_limit の例外を投げる。
      encodeChannelInputEnvelope({
        channelInstanceId: params.channelInstanceId,
        accountId: params.accountId,
        accountGeneration: params.accountGeneration,
        platformEventId: params.platformEventId,
        semanticRevision: params.semanticRevision,
        routeId,
        routeRevision,
        senderId: params.senderId,
        chatId: params.chatId,
        threadId: params.threadId,
        subject: params.subject,
        text: params.text,
        attachments: params.attachments.map((attachment) => {
          const digest = sha256(attachment.bytes);
          return attachment.bytes.byteLength >
            MANAGED_CHANNEL_LIMITS.maxInlineAttachmentBytes
            ? {
                fileName: attachment.fileName,
                mimeType: attachment.mimeType,
                byteLength: attachment.bytes.byteLength,
                digest,
                omitted: 'too_large' as const,
              }
            : {
                fileName: attachment.fileName,
                mimeType: attachment.mimeType,
                byteLength: attachment.bytes.byteLength,
                digest,
                ref: {
                  kind: CHANNEL_RESOURCE_KINDS.attachment,
                  resourceId: '00000000-0000-4000-8000-000000000000',
                  schemaVersion: 1,
                  byteLength: attachment.bytes.byteLength,
                  digest,
                },
              };
        }),
        replyContext: params.replyContext,
      });
      const attachments = await this.stageAttachments(params.attachments);
      const envelope: ChannelInputEnvelope = {
        channelInstanceId: params.channelInstanceId,
        accountId: params.accountId,
        accountGeneration: params.accountGeneration,
        platformEventId: params.platformEventId,
        semanticRevision: params.semanticRevision,
        routeId,
        routeRevision,
        senderId: params.senderId,
        chatId: params.chatId,
        threadId: params.threadId,
        subject: params.subject,
        text: params.text,
        attachments,
        replyContext: params.replyContext,
      };
      const bytes = encodeChannelInputEnvelope(envelope);
      const input: ManagedSessionInputRequest = {
        inputId: params.inputId,
        turnId: params.inputId,
        source: CHANNEL_INPUT_SOURCE,
        contentRef: await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.input,
          bytes,
        ),
        deadline: null,
        admissionRef: await this.store.resources.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      };
      // 【補足】同じ世代の既存ルート → 入力だけ投入。それ以外 → ルートのレコード（open/rollover）と入力を同時コミット。
      if (existing !== undefined && routeRevision === existing.routeRevision) {
        await this.store.authority.submitInput(
          {
            operation: 'submitChannelInput',
            commandId: params.inputId,
            sessionKey: this.key,
            contentDigest: sha256(bytes),
          },
          input,
        );
      } else {
        const policyRef = await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.policy,
          encodeChannelPolicy(params.policy),
        );
        const record =
          existing === undefined
            ? channelRouteOpenBody({
                routeId,
                channelInstanceId: params.channelInstanceId,
                accountId: params.accountId,
                accountGeneration: params.accountGeneration,
                rootSessionId: this.key.sessionId,
                sessionId: this.key.sessionId,
                scope: params.scope,
                policyRef,
              })
            : channelRouteRolloverBody(existing, {
                accountGeneration: params.accountGeneration,
                policyRef,
              });
        await this.store.authority.commitExtensionRecord(
          {
            operation: 'bindChannelRoute',
            commandId: `${routeId}:${routeRevision}`,
            sessionKey: this.key,
            contentDigest: digest(record),
          },
          { domain: 'channel_route', record, input },
          TRUSTED,
        );
      }
      return {
        inputId: params.inputId,
        turnId: params.inputId,
        routeId,
        routeRevision,
        replayed: false,
        attachments,
      };
    });
  }

  /** The text the wake turn runs for one channel input. （1 つのチャネル入力に対して wake された Turn が実行するテキスト。） */
  async turnText(inputId: string): Promise<string | undefined> {
    const envelope = await this.envelopeOf(inputId);
    return envelope === undefined ? undefined : channelInputText(envelope);
  }

  /**
   * F5/direction (a): settle an interrupted channel wake turn with its
   * terminal settlement. A text turn has no checkpoint to continue and
   * minting its user record a second time is forbidden, so the one honest
   * terminal for a channel turn that died mid-flight is a cancelled
   * result — it never plans a reply, and its thread resumes immediately.
   * True always means the turn is settled — by this call or a racing one.
   *
   * 日本語
   * F5/方針 (a): 中断されたチャネルの wake Turn を終端の決着で確定させる。テキスト Turn には続きを再開するチェックポイントが無く、
   * ユーザーレコードを二度作ることは禁止されているので、途中で死んだチャネル Turn に対する唯一の誠実な終端は「取消（cancelled）」の
   * 結果である — 返信は計画されず、そのスレッドはすぐに再開する。true は常に、この呼び出しか競合する呼び出しのどちらかによって
   * Turn が決着済みであることを意味する。
   *
   * 【補足】sink に stopReason 'harness_interruption' の turn_result を書き込むことで決着させる。
   * 呼び出し元: ./hosted-harness-session/wake-scheduler.ts。
   */
  settleInterruptedWake(turnId: string): Promise<boolean> {
    return this.serial(async () => {
      const authority = this.store.authority;
      const alreadySettled = authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .some(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
        );
      // An already-settled turn is the answer itself: the input consumes,
      // and the pump continues — never a second tombstone or a freeze for
      // a reply the racing path already answered terminally.
      // 既に決着済みの Turn はそれ自体が答え: 入力は消費され、ポンプは続行する — 競合した経路が既に終端的に答えた返信に対して、
      // 二つ目の墓標（tombstone）を書いたり凍結したりすることは決してない。
      if (alreadySettled) return true;
      await this.store.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: this.key.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        cwd: '/workspace',
        version: 'hosted-harness/1',
        subtype: 'turn_result',
        systemPayload: {
          promptId: turnId,
          state: 'cancelled',
          stopReason: 'harness_interruption',
          endedAt: Date.now(),
        },
      } as unknown as ChatRecord);
      return true;
    });
  }

  /**
   * `planChannelDelivery` for the reply of one settled channel turn: one
   * delivery per input, derived from the turn's own settled result, so a
   * crash between settle and plan re-plans the same chain on open. A turn
   * that settled without a completed answer plans nothing.
   *
   * 日本語
   * 決着したチャネル Turn の返信に対する `planChannelDelivery`: 入力ごとに 1 つの配信を、Turn 自身の決着結果から導出する。
   * そのため決着と計画の間でクラッシュしても、オープン時に同じチェーンを計画し直せる。完了した回答なしで決着した Turn は何も計画しない。
   */
  planReply(turnId: string): Promise<ChannelDelivery | undefined> {
    return this.serial(() => this.planReplyUnserialized(turnId));
  }

  private async planReplyUnserialized(
    turnId: string,
  ): Promise<ChannelDelivery | undefined> {
    const deliveryId = channelDeliveryId(turnId);
    const existing = this.delivery(deliveryId);
    if (existing !== undefined) return existing;
    const envelope = await this.envelopeOf(turnId);
    if (envelope === undefined) return undefined;
    // The settle gate reads the journal, not the record projection: the
    // production sink commits turn results as `turn.settled` events and
    // never projects them, so only the journal knows the turn ended.
    // 決着の判定はレコードの投影ではなくジャーナルを読む: 本番の sink は Turn の結果を `turn.settled` イベントとして
    // コミットし、投影には出さないので、Turn が終わったことを知っているのはジャーナルだけ。
    const settled = this.store.authority
      .eventsInSequenceRange(1, this.store.authority.committedSequence)
      .findLast(
        (event) =>
          event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
      );
    if (settled?.payload['outcome'] !== 'completed') return undefined;
    // The envelope pin must still hold before any byte is published: a
    // plan whose route re-keyed since its input was admitted would be
    // refused at commitDelivery, and every refused attempt would orphan a
    // fresh reply+segment resource pair behind it (R10 P2).
    // バイトを公開する前に、エンベロープのピン（ルートのリビジョン）がまだ有効でなければならない: 入力の受理後にルートの
    // キーが変わった計画は commitDelivery で拒否され、拒否された試行のたびに新しい返信＋セグメントのリソースが孤立してしまう（R10 P2）。
    const route = this.route(envelope.routeId);
    if (route === undefined || route.routeRevision !== envelope.routeRevision)
      return undefined;
    // 【補足】この Turn のアシスタント発話から、思考（thought）パートを除いたテキストを連結して返信本文にする。
    const text = (await this.store.sink.project())
      .filter(
        (entry) =>
          entry.type === 'assistant' && entry.daemonPromptId === turnId,
      )
      .flatMap((entry) =>
        (entry.message?.parts ?? [])
          .filter((part) => !part.thought)
          .map((part) => (typeof part.text === 'string' ? part.text : '')),
      )
      .join('')
      .trim();
    if (text.length === 0) return undefined;
    // The representative reply is envelope-fitted while the segments carry
    // the full answer. The reply resource must satisfy the inline bound
    // itself, and that bound is measured on the serialized reply: JSON
    // escaping can push an escape-heavy answer past the inline limit even
    // when the raw text is well under it. The plan no longer truncates the
    // answer, so this loop is what bounds the reply; every shrink re-runs a
    // bounded code-point cut and (re)appends the truncation notice.
    // 代表返信（reply）はエンベロープの上限に収め、セグメントが回答全体を運ぶ。返信リソース自身がインライン上限を満たす
    // 必要があり、その上限はシリアライズ後の返信で測られる: 元のテキストが上限を十分下回っていても、エスケープの多い回答は
    // JSON エスケープによってインライン上限を超え得る。計画はもはや回答を切り詰めないので、返信の大きさを抑えるのはこのループ。
    // 縮めるたびに上限付きのコードポイント単位の切り詰めをやり直し、切り詰め通知を（再）付加する。
    // 【補足】最大 4 回、予算（budget）を半分ずつにしながら試す。
    const pieces = planChannelSegments(text);
    let replyText = pieces.join('');
    let budget = MANAGED_CHANNEL_LIMITS.maxSegmentBytes / 2;
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidate = encodeChannelReply({
        text: replyText,
        replyContext: envelope.replyContext,
      });
      if (
        candidate.byteLength <= MANAGED_CHANNEL_LIMITS.maxEnvelopeBytes ||
        replyText.length === 0
      ) {
        break;
      }
      // Strip the notice the planned text carries before re-cutting, so it is
      // never re-cut mid-wording, and re-append that same notice: an
      // over-capacity answer keeps the capacity wording on the reply too,
      // while an envelope-only shrink keeps the size wording.
      // 切り直す前に、計画済みテキストが持つ通知文を取り除き（通知文の途中で切らないため）、同じ通知文を付け直す:
      // 容量超過の回答は返信でも容量に関する文言を保ち、エンベロープのためだけの縮小ではサイズに関する文言を保つ。
      const planNotice = replyText.endsWith(CHANNEL_CAPACITY_NOTICE)
        ? CHANNEL_CAPACITY_NOTICE
        : CHANNEL_TRUNCATION_NOTICE;
      let core = replyText;
      if (core.endsWith(planNotice)) {
        core = core.slice(0, core.length - planNotice.length);
      }
      if (core.length === 0) return undefined;
      replyText = truncateChannelTextUtf8(core, budget, planNotice);
      budget = Math.floor(budget / 2);
    }
    if (replyText.length === 0) return undefined;
    const reply: ChannelReply = {
      text: replyText,
      replyContext: envelope.replyContext,
    };
    const contentRef = await this.store.resources.publish(
      CHANNEL_RESOURCE_KINDS.reply,
      encodeChannelReply(reply),
    );
    // One ledger segment per planned piece: the segments carry the full
    // answer while the representative reply above stays envelope-fitted.
    // Publish concurrently (each publish is a durability round trip) and
    // await them all before the commit; Promise.all keeps the ordinal order.
    // 計画した断片ごとに台帳（ledger）セグメントを 1 つ作る: セグメントが回答全体を運び、上の代表返信はエンベロープに収まる大きさのまま。
    // 公開は並行に行い（各公開は永続化の往復通信）、コミット前にすべてを待つ。Promise.all は結果を ordinal の順序どおりに保つ。
    const segments = await Promise.all(
      pieces.map(async (piece, ordinal) => ({
        segmentId: `${deliveryId}:${ordinal}`,
        contentRef: await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.segment,
          Buffer.from(piece, 'utf8'),
        ),
      })),
    );
    const record = channelDeliveryPlanBody({
      deliveryId,
      routeId: envelope.routeId,
      routeRevision: envelope.routeRevision,
      sourceTurnId: turnId,
      contentRef,
      segments,
    });
    await this.commitDelivery(record, 1, 'planChannelDelivery');
    return record;
  }

  /**
   * Every settled channel turn without its delivery gets one: the open
   * path's reconciliation of the settle → plan crash window.
   *
   * 日本語
   * 配信を持たない決着済みのチャネル Turn すべてに配信を 1 つずつ与える: open 経路での「決着 → 計画」の間のクラッシュの隙間の整合処理。
   */
  async reconcileReplies(): Promise<string[]> {
    const authority = this.store.authority;
    const planned: string[] = [];
    for (const event of authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    )) {
      if (
        event.kind !== 'input.accepted' ||
        event.payload['source'] !== CHANNEL_INPUT_SOURCE
      )
        continue;
      const turnId = event.payload['turnId'];
      if (typeof turnId !== 'string') continue;
      if (this.delivery(channelDeliveryId(turnId)) !== undefined) continue;
      try {
        if ((await this.planReply(turnId)) !== undefined) planned.push(turnId);
      } catch {
        // A turn that can never plan — its route re-keyed since the input,
        // say — must not break the reconciliation of every turn behind it.
        // 決して計画できない Turn（たとえば入力後にルートのキーが変わったもの）が、その後ろのすべての Turn の整合処理を壊してはならない。
      }
    }
    return planned;
  }

  /** The deliveries still owed to a dispatcher: planned, or partial. （ディスパッチャーにまだ送るべき配信: planned または partial。） */
  pendingDeliveries(): ChannelDelivery[] {
    return this.store.authority
      .extensionRecordsInDomain('channel_delivery')
      .map((entry) => parseChannelDelivery(entry.record))
      .filter((delivery) => {
        const state = delivery.run.delivery?.state;
        return state === 'planned' || state === 'partial';
      });
  }

  /**
   * `dispatchChannelDelivery`: the dispatcher claimed the delivery (or
   * resumed a partial one). Answers the outstanding segments' text.
   *
   * 日本語
   * `dispatchChannelDelivery`: ディスパッチャーが配信を確保した（または partial の配信を再開した）。未送信セグメントのテキストを返す。
   *
   * 【補足】planned/partial なら sending に遷移させてから返す。既に sending なら（再 claim として）そのまま返す。
   * それ以外の状態は claim できないので例外。
   */
  claim(deliveryId: string): Promise<ChannelClaimResult> {
    return this.serial(async () => {
      let delivery = this.mustDelivery(deliveryId);
      const state = delivery.run.delivery?.state;
      if (state === 'planned' || state === 'partial') {
        delivery = await this.revise(
          delivery,
          channelDeliverySendingBody(delivery),
          'dispatchChannelDelivery',
        );
      } else if (state !== 'sending') {
        throw new Error(
          `Channel delivery ${deliveryId} is ${state} and cannot be claimed.`,
        );
      }
      return this.claimResult(delivery);
    });
  }

  private async claimResult(
    delivery: ChannelDelivery,
  ): Promise<ChannelClaimResult> {
    const reply = decodeChannelReply(
      await this.store.resources.read(delivery.contentRef),
    );
    const segments = [];
    let remaining = MANAGED_CHANNEL_LIMITS.maxClaimTextBytes;
    for (const segment of delivery.segments) {
      if (segment.receipt !== null) continue;
      const text = (
        await this.store.resources.read(segment.contentRef)
      ).toString('utf8');
      // The control plane reads this answer through a 1 MiB JSON response
      // cap, so carry only the leading unreceipted segments that fit the
      // claim text budget; the adapter re-claims the rest after each receipt
      // (the partial/resume protocol). Always answer at least one segment so
      // a claim can make progress, and stop reading once the budget is spent.
      // 制御面はこの応答を 1 MiB の JSON 応答上限の下で読むので、claim のテキスト予算に収まる先頭の未受領セグメントだけを運ぶ。
      // 残りはアダプターが各レシートの後に再 claim する（partial/resume プロトコル）。claim が前進できるよう常に少なくとも
      // 1 セグメントは返し、予算を使い切ったら読み込みをやめる。
      const cost = Buffer.byteLength(JSON.stringify(text), 'utf8');
      if (segments.length > 0 && cost > remaining) break;
      segments.push({
        ordinal: segment.ordinal,
        segmentId: segment.segmentId,
        text,
      });
      remaining -= cost;
    }
    return { delivery, reply, segments };
  }

  /**
   * `acceptChannelReceipt` for one segment: partial while segments remain,
   * delivered with the last. A receipt that arrives while the line is
   * partial resumes it first — one allowed step per revision.
   *
   * 日本語
   * 1 セグメントに対する `acceptChannelReceipt`: セグメントが残っている間は partial、最後のセグメントで delivered。
   * 配信が partial の間に届いたレシートは、まず再開（sending へ）させる — リビジョンごとに許される遷移は 1 ステップだけ。
   *
   * 【補足】同じセグメントに同じ providerMessageId のレシートが再送されたら何もせず返す（冪等）。
   * 別のレシートなら二重送信の疑いとして例外。
   */
  receipt(
    deliveryId: string,
    ordinal: number,
    receipt: ChannelDeliveryReceipt,
  ): Promise<ChannelDelivery> {
    return this.serial(async () => {
      let delivery = this.mustDelivery(deliveryId);
      const segment = delivery.segments[ordinal];
      if (segment === undefined) {
        // Refuse before any revision: a partial line commits `sending`
        // before the receipt body below could name the missing segment.
        // どのリビジョンよりも前に拒否する: partial の配信は、下のレシート本文が存在しないセグメントを指摘する前に `sending` をコミットしてしまうため。
        throw new Error(
          `Channel delivery ${deliveryId} has no segment ${ordinal}.`,
        );
      }
      if (segment?.receipt !== null && segment?.receipt !== undefined) {
        if (segment.receipt.providerMessageId === receipt.providerMessageId)
          return delivery;
        throw new Error(
          `Channel delivery segment ${segment.segmentId} already has a receipt.`,
        );
      }
      if (delivery.run.delivery?.state === 'partial') {
        delivery = await this.revise(
          delivery,
          channelDeliverySendingBody(delivery),
          'dispatchChannelDelivery',
        );
      }
      return this.revise(
        delivery,
        channelDeliveryReceiptBody(delivery, ordinal, receipt),
        'acceptChannelReceipt',
      );
    });
  }

  /** The outcome the adapter or the lease reconciler proved short of a receipt. （アダプターまたはリース整合処理が、レシート無しで確定させた結果。） */
  // 【補足】unknown: 送信されたか分からない、rejected: 送信先に拒否された。reconciliationId があればそれをコマンド ID にして冪等化する。
  settle(
    deliveryId: string,
    outcome: 'unknown' | 'rejected',
    reconciliationId?: string,
  ): Promise<ChannelDelivery> {
    return this.serial(async () => {
      const delivery = this.mustDelivery(deliveryId);
      const state = delivery.run.delivery?.state;
      if (state === outcome) return delivery;
      if (isTerminalRunState(delivery.run.state)) {
        // A settled, failed or cancelled chain admits no further revision:
        // answer it unchanged, so the caller's ledger can follow the
        // authority instead of looping on a 4xx.
        // 確定・失敗・取消済みのチェーンはそれ以上のリビジョンを受け付けない: 変更せずにそのまま答え、呼び出し側の台帳が
        // 4xx でループするのではなく authority に追従できるようにする。
        return delivery;
      }
      return this.revise(
        delivery,
        outcome === 'unknown'
          ? channelDeliveryUnknownBody(delivery)
          : channelDeliveryRejectedBody(delivery),
        'acceptChannelReceipt',
        reconciliationId,
      );
    });
  }

  /** `cancelChannelDelivery`: a planned one settles; a sending one records the request. （`cancelChannelDelivery`: planned なら取消で確定し、sending なら取消要求を記録する。） */
  cancel(deliveryId: string): Promise<ChannelDelivery> {
    return this.serial(async () => {
      const delivery = this.mustDelivery(deliveryId);
      const state = delivery.run.delivery?.state;
      if (state === 'cancelled') return delivery;
      // A delivered, failed or cancelled chain admits no further revision,
      // and a flag-only flip fails the successor rule forever — answer it
      // unchanged, the same terminal guard settle() uses.
      // 配信済み・失敗・取消済みのチェーンはそれ以上のリビジョンを受け付けず、フラグだけを反転させる変更は後継規則
      // （successor rule）を永遠に満たせない — settle() と同じ終端ガードで、変更せずに答える。
      if (isTerminalRunState(delivery.run.state)) return delivery;
      if (state === 'planned') {
        return this.revise(
          delivery,
          channelDeliveryCancelledBody(delivery),
          'cancelChannelDelivery',
        );
      }
      if (delivery.cancelRequested) return delivery;
      return this.revise(
        delivery,
        channelDeliveryCancelRequestedBody(delivery),
        'cancelChannelDelivery',
      );
    });
  }

  /**
   * An explicit resend: a new chain beside the unknown or rejected one,
   * carrying only the segments proven unsent (decision 11).
   *
   * 日本語
   * 明示的な再送: unknown または rejected のチェーンとは別に新しいチェーンを作り、未送信と証明されたセグメントだけを運ぶ（決定 11）。
   *
   * 【補足】再送 ID は channelResendDeliveryId(元 ID, attempt) で、既に存在する attempt を飛ばして次の番号を使う。
   */
  resend(deliveryId: string): Promise<ChannelDelivery> {
    return this.serial(async () => {
      const original = this.mustDelivery(deliveryId);
      if (!channelDeliveryResendable(original)) {
        throw new Error(
          `Channel delivery ${deliveryId} is ${original.run.delivery?.state} and cannot be resent.`,
        );
      }
      let attempt = 1;
      while (
        this.delivery(channelResendDeliveryId(deliveryId, attempt)) !==
        undefined
      ) {
        attempt += 1;
      }
      const record = channelDeliveryResendBody(
        original,
        channelResendDeliveryId(deliveryId, attempt),
      );
      await this.commitDelivery(record, 1, 'planChannelDelivery');
      return record;
    });
  }

  // 【補足】受信添付をリソースストアに公開する。件数上限を超えたら例外、1 件がインライン上限を超えたら
  // 本体を公開せず omitted: 'too_large'（メタ情報とダイジェストだけ）として記録する。
  private async stageAttachments(
    attachments: readonly ChannelInboundAttachment[],
  ): Promise<ChannelAttachment[]> {
    if (attachments.length > MANAGED_CHANNEL_LIMITS.maxAttachments) {
      throw new Error(
        `Channel input carries more than ${MANAGED_CHANNEL_LIMITS.maxAttachments} attachments (byte_limit).`,
      );
    }
    const staged: ChannelAttachment[] = [];
    for (const attachment of attachments) {
      const common = {
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        byteLength: attachment.bytes.byteLength,
        digest: sha256(attachment.bytes),
      };
      if (
        attachment.bytes.byteLength >
        MANAGED_CHANNEL_LIMITS.maxInlineAttachmentBytes
      ) {
        staged.push({ ...common, omitted: 'too_large' });
        continue;
      }
      staged.push({
        ...common,
        ref: await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.attachment,
          attachment.bytes,
        ),
      });
    }
    return staged;
  }

  private mustDelivery(deliveryId: string): ChannelDelivery {
    const delivery = this.delivery(deliveryId);
    if (delivery === undefined) {
      throw new Error(`Channel delivery ${deliveryId} has no record.`);
    }
    return delivery;
  }

  // 【補足】配信レコードを次のリビジョンとしてコミットし、新しいレコードを返す。
  private async revise(
    previous: ChannelDelivery,
    next: ChannelDelivery,
    operation: string,
    commandId?: string,
  ): Promise<ChannelDelivery> {
    const existing = this.store.authority.extensionRecord(
      'channel_delivery',
      previous.deliveryId,
    );
    await this.commitDelivery(
      next,
      (existing?.revision ?? 0) + 1,
      operation,
      commandId,
    );
    return next;
  }

  private async commitDelivery(
    record: ChannelDelivery,
    revision: number,
    operation: string,
    commandId?: string,
  ): Promise<void> {
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId: commandId ?? `${record.deliveryId}:${revision}`,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      { domain: 'channel_delivery', record },
      TRUSTED,
    );
  }

  // 【補足】書き込み操作の直列化（./hosted-automation-session.ts の serial() と同じ実装）。前の操作の成否に関わらず次を実行する。
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
