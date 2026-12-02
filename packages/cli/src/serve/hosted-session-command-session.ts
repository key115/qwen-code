/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントチームの「メンバー（子セッション）→ リーダー（親セッション）」間の
// コマンドチャネル（session_command ドメインのレコード）を、ジャーナル上でコミット・状態遷移させる。
// - メンバー側: runCommand で送信箱（outbound）エントリーを planned でコミット → リレーが handover
//   （accepting）→ answered（accepted）→ 読み終えたら commitConsumed（consumed）。失敗時は settle で
//   cancelled / rejected / unknown に終端化する。
// - リーダー側: execute でボード読み書き・計画提出・メンバー間メッセージを実行し、inbound の受領
//   （receipt）をコミットして冪等性を保つ。
// - 主な利用箇所: hosted-harness-session/session-open.ts（インスタンス生成）、
//   hosted-harness-session/interaction-routes.ts（リレー用 HTTP ルート: handover / execute 等）、
//   hosted-workspace-tool-turn.ts（ツールターン中の送信と返信待ち）、hosted-runtime-recovery.ts
//   （中断ターンの回答に sessionCommandEvidenceText を使う）。
// - 書き込みはすべて HostedChildAgentSession.serialized() の単一書き込みチェーン上で直列化される。

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  answeredCommandReply,
  inboundCommandBody,
  MANAGED_SESSION_COMMAND_RUNTIME_LIMITS,
  outboundCommandAnsweredBody,
  outboundCommandBody,
  outboundCommandConsumedBody,
  outboundCommandFinishedBody,
  outboundCommandHandoverBody,
  refusedCommandReply,
  sessionCommandReplyFromBytes,
  type SessionCommandReply,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import {
  MANAGED_SESSION_COMMAND_LIMITS,
  parseSessionCommand,
  type SessionCommand,
  type SessionCommandKind,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-record.js';
import {
  isChildSessionRun,
  parseChildRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { MANAGED_CHILD_LIMITS } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import {
  assertManagedSessionDomainEnabled,
  ManagedSessionRecordError,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { sanitizeName } from '@qwen-code/qwen-code-core/agents/team/teamHelpers.js';
import {
  type HostedChildAgentSession,
  type HostedChildAgentStore,
} from './hosted-child-agent-session.js';
import {
  memberMessageContent,
  type HostedSessionLineage,
} from './hosted-session-message-session.js';
import {
  HOSTED_BROADCAST_POSITIONS,
  HOSTED_MEMBER_MESSAGE_IN_FLIGHT,
  HOSTED_MEMBER_MESSAGE_PER_RUN,
  HostedChildChains,
  hostedMemberView,
  hostedOpenTeamChainMember,
  memberMessageId,
} from './hosted-member-chain.js';
import {
  HostedTeamRefusal,
  type HostedTeamSession,
} from './hosted-team-session.js';

// H4e-b3 of #12827: the command channel a member Session takes to its
// leader. The member commits its outbound entry and parks; the control
// plane's message relay fixes the target at the handover (`handover`),
// drives the leader's `execute`, and copies the reply back (`answered`).
// The leader's `execute` runs on this funnel too: an already committed
// receipt answers first, half-applied board writes re-validate or commit
// their remaining places, and a fresh command gates on the member being
// a live chain head of the open team. Every write rides the children
// funnel's one writes chain. See
// docs/design/2026-10-11-managed-agent-team-member-commands.md.
//
// 日本語
// #12827 の H4e-b3: メンバーセッションがリーダーへ送るコマンドチャネル。メンバーは送信エントリーをコミットして
// 駐車する。コントロールプレーンのメッセージリレーが引き渡し時に宛先を確定し（`handover`）、リーダーの
// `execute` を駆動し、返信をコピーして戻す（`answered`）。リーダーの `execute` もこの合流処理（funnel）上で
// 動く: 既にコミット済みの受領があればそれが先に回答し、途中まで適用されたボード書き込みは再検証するか残りの
// 箇所をコミットし、新しいコマンドはメンバーが開いているチームの生きたチェーン先頭であることを条件にする。
// すべての書き込みは children 合流処理の単一書き込みチェーンに乗る。
// 詳細は docs/design/2026-10-11-managed-agent-team-member-commands.md を参照。

// 【補足】コマンド引数と返信を保存するリソースの種類名（セッションストアに publish される）。
const ARGS_RESOURCE_KIND = 'managed-command-args';
const REPLY_RESOURCE_KIND = 'managed-command-reply';

/**
 * Decision 4's timeout lock: once one command call of a Turn timed out,
 * every later command call of that Turn refuses at once, so a Turn never
 * holds the mount through a string of waits.
 *
 * 日本語
 * 決定 4 のタイムアウトロック: ターン内のあるコマンド呼び出しが一度タイムアウトしたら、そのターンの以降の
 * コマンド呼び出しはすべて即座に拒否する。これにより、ターンが一連の待ちの間ずっとマウントを握り続ける
 * ことがない。
 * 【補足】hosted-workspace-tool-turn.ts でモデルへの回答文として使われる。
 */
export const SESSION_COMMAND_LEADER_UNANSWERING_TEXT =
  'The leader is not answering; end your turn.';

/**
 * Decision 14's member-facing answer of a command that ended without a
 * reply — the live wait's arm, the resumed wait and the interrupted-turn
 * settle all say exactly this, word for word.
 *
 * 日本語
 * 決定 14 の、返信無しで終わったコマンドに対するメンバー向けの回答。ライブの待ち分岐、再開された待ち、
 * 中断ターンの決着のすべてが、一字一句まったく同じ文言を使う。
 * 【補足】state は配信状態、kind はコマンド種別（member_message かそれ以外で文言が変わる）。
 */
export function sessionCommandEvidenceText(
  state: 'planned' | 'accepting' | 'rejected' | 'cancelled' | 'unknown',
  kind: SessionCommandKind = 'board_write',
): string {
  switch (state) {
    case 'planned':
      return 'The leader did not take the command before the wait ended; it was not sent and nothing happened. Send it again in a fresh turn.';
    case 'accepting':
      if (kind === 'member_message')
        return 'The message reached the leader, but its reply did not arrive in time; some recipients may already have it or get it later. Do not send it again; end your turn and say so in your result.';
      return 'The command reached the leader, but its reply did not arrive in time; a write may have taken effect. End your turn and say so in your result; read the board again before repeating the write.';
    case 'rejected':
      return 'The leader rejected the command; it was not run.';
    case 'cancelled':
      return 'The command was cancelled before it ran; it never left.';
    default:
      if (kind === 'member_message')
        return "The message's outcome is unknown; some recipients may already have it or get it later. Do not send it again.";
      return "The command's outcome is unknown; the leader may have run it and a write may have taken effect. Read the board again before repeating the write.";
  }
}

/**
 * The lead cannot accept the command at all — a lineage or evidence
 * mismatch. The route maps it to `session_command_refused`, and the relay
 * walks such an entry into `rejected`, never re-executing it.
 *
 * 日本語
 * リーダーがそのコマンドをまったく受け付けられない（系譜 lineage や証拠の不一致）。ルートはこれを
 * `session_command_refused` に対応付け、リレーはそのエントリーを `rejected` へ進め、再実行はしない。
 */
export class SessionCommandRefusalError extends Error {}

/**
 * The command cannot run yet: its sender's run exists but has not
 * attached. The relay's execute may outrun the control plane's attach
 * commit, so this is a wait, never a rejection — the route maps it to
 * `session_command_blocked` and the relay defers without an attempt.
 *
 * 日本語
 * コマンドはまだ実行できない: 送信者の実行（run）は存在するが、まだ attach していない。リレーの execute が
 * コントロールプレーンの attach コミットを追い越すことがあるので、これは拒否ではなく待ちである。ルートは
 * `session_command_blocked` に対応付け、リレーは試行回数を消費せずに後回しにする。
 */
export class SessionCommandBlockedError extends Error {}

// 【補足】レコードの JSON 表現の SHA-256（16 進）。同じ commandId の再送が同じ証拠かを比べるのに使う。
function digest(record: unknown): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

/**
 * A reply is at most 64 KiB AS STORED — the receipt commits the
 * JSON.stringify of its outcome-and-text envelope, so the cut is
 * measured on the escape-hungry serialized form, never on the raw text:
 * a lone `\` costs one byte raw and two in JSON, and control characters
 * gain even more. The marker itself joins the budget, and the loop
 * floor (an empty head) always fits.
 *
 * 日本語
 * 返信は「保存された形で」最大 64 KiB。受領は outcome と text の封筒（envelope）を JSON.stringify したものを
 * コミットするので、切り詰めは生のテキストではなく、エスケープで膨らむシリアライズ後の形で測る: 単独の `\` は
 * 生では 1 バイトだが JSON では 2 バイトになり、制御文字はさらに増える。切り詰めマーカー自体も予算に含まれ、
 * ループの下限（空の先頭部分）は必ず収まる。
 */
function cutCommandReplyText(text: string): string {
  const max = MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes;
  const envelopeOf = (candidate: string): number =>
    Buffer.byteLength(
      JSON.stringify({ outcome: 'answered', text: candidate }),
      'utf8',
    );
  if (envelopeOf(text) <= max) return text;
  const marker = '\n… (the reply grew past its size limit and was cut)';
  // The escape ratio of the untried text estimates the raw budget; an
  // escaping tail can overshoot it, so each pass re-measures the
  // serialized envelope and shrinks until it fits. The estimate lands
  // inside on the first pass for anything but an all-escape tail.
  // 未試行テキストのエスケープ比率から生バイトの予算を見積もる。エスケープの多い末尾は見積もりを超えることが
  // あるので、毎回シリアライズ後の封筒を測り直し、収まるまで縮める。末尾がすべてエスケープ文字でない限り、
  // 最初のパスで見積もりは収まる。
  // 【補足】UTF-8 の途中でバイト列を切ると不完全な文字が置換文字 U+FFFD になるので、末尾の U+FFFD を
  // 正規表現で取り除いている。
  let budget = Math.max(
    0,
    Math.floor((Buffer.byteLength(text, 'utf8') * max) / envelopeOf(text)),
  );
  for (;;) {
    const head =
      budget > 0
        ? new TextDecoder()
            .decode(Buffer.from(text, 'utf8').subarray(0, budget))
            .replace(/\uFFFD+$/, '')
        : '';
    const candidate = head + marker;
    if (envelopeOf(candidate) <= max) return candidate;
    const overshoot = envelopeOf(candidate) - max;
    budget = Math.max(0, budget - Math.ceil(overshoot / 2) - 1);
  }
}

// 【補足】1 つのセッション（メンバーまたはリーダー）のコマンドチャネル操作をまとめたクラス。
// store はジャーナル（authority）とリソースへのアクセス、key はこのセッションの識別、children は子実行の
// 合流処理（書き込みの直列化と子への送信）、lineage は子セッションのときだけ親の情報を持つ。
export class HostedSessionCommandSession {
  constructor(
    private readonly store: HostedChildAgentStore,
    private readonly key: ManagedSessionKey,
    private readonly children: HostedChildAgentSession,
    /** Present exactly on a child Session, which may command its parent. （子セッションのときだけ存在し、そのセッションは親へコマンドを送れる） */
    readonly lineage: HostedSessionLineage | undefined,
  ) {}

  /** The last committed body of one command chain in this journal. （このジャーナルにおける 1 つのコマンドチェーンの最新コミット本体） */
  command(commandId: string): SessionCommand | undefined {
    const existing = this.store.authority.extensionRecord(
      'session_command',
      commandId,
    );
    return existing ? parseSessionCommand(existing.record) : undefined;
  }

  /** Every command chain in this journal. （このジャーナル内のすべてのコマンドチェーン） */
  commands(): readonly SessionCommand[] {
    return this.store.authority
      .extensionRecordsInDomain('session_command')
      .map((entry) => parseSessionCommand(entry.record));
  }

  /**
   * The wait bound's anchor (decision 4): when this journal committed the
   * command's outbound entry, read from the commit event itself so a
   * resumed wait measures what is left, never a fresh bound. The store's
   * narrowed view stops at commits; the anchor is a journal event read,
   * taken through the authority it actually is.
   *
   * 日本語
   * 待ち上限の基準点（決定 4）: このジャーナルがコマンドの送信エントリーをコミットした時刻を、コミット
   * イベントそのものから読む。これにより再開された待ちは新しい上限ではなく残り時間を測る。store の
   * 絞り込まれたビューはコミットまでしか見せないので、基準点はジャーナルイベントの読み取りとして、実体である
   * authority を通して取得する。
   * 【補足】store.authority の型にはイベント読み取りメソッドが無いため、`as unknown as {...}` で必要な
   * メソッドだけを持つ型に変換している。操作 ID `${commandId}:1` が最初の（送信）コミット。
   */
  outboundCommittedAt(commandId: string): number | undefined {
    const authority = this.store.authority as unknown as {
      eventsInSequenceRange(
        from: number,
        through: number,
      ): ReadonlyArray<{
        readonly kind: string;
        readonly occurredAt: number;
        readonly payload: Record<string, unknown>;
      }>;
      readonly committedSequence: number;
    };
    for (const event of authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    )) {
      if (
        event.kind === 'domain.committed' &&
        event.payload['domain'] === 'session_command' &&
        event.payload['operationId'] === `${commandId}:1`
      ) {
        return event.occurredAt;
      }
    }
    return undefined;
  }

  /**
   * A member's board read/write: the outbound `planned` entry, committed
   * before the call begins waiting, so recovery re-enters it even when
   * the Turn crashes right after. A re-driven call names the same
   * `commandId` with the same kind and arguments and replays.
   *
   * 日本語
   * メンバーのボード読み書き: 送信側の `planned` エントリーを、呼び出しが待ち始める前にコミットする。これにより
   * 直後にターンがクラッシュしても回復処理が再入できる。再駆動された呼び出しは同じ `commandId`・種別・引数を
   * 指定し、再生（replay）される。
   * 【補足】チェック順: 子セッションか → 引数サイズ → 既送信なら証拠一致を確認して終了 → closing なら拒否 →
   * plan_submit の重複提出防止 → 実行（run）あたりの送信数上限 → 引数を publish して送信本体をコミット。
   */
  async runCommand(params: {
    readonly commandId: string;
    readonly kind: SessionCommandKind;
    readonly args: Record<string, unknown>;
    readonly executionCallId: string;
    /** The member's Session is closing: no more commands. （メンバーのセッションが終了処理中: これ以上コマンドを受けない） */
    readonly closing: boolean;
  }): Promise<void> {
    const lineage = this.lineage;
    if (lineage === undefined) {
      throw new ManagedSessionRecordError(
        'Only a child Session can command its parent.',
      );
    }
    const argsBytes = Buffer.from(JSON.stringify(params.args), 'utf8');
    if (argsBytes.byteLength > MANAGED_SESSION_COMMAND_LIMITS.maxArgsBytes) {
      throw new ManagedSessionRecordError(
        `Session command arguments exceed ${MANAGED_SESSION_COMMAND_LIMITS.maxArgsBytes} bytes (byte_limit).`,
      );
    }
    await this.children.serialized(async () => {
      await this.store.authority.settlePendingAppend();
      const sent = this.command(params.commandId);
      if (sent !== undefined) {
        if (
          sent.direction !== 'outbound' ||
          sent.kind !== params.kind ||
          sent.argsDigest !== digest(params.args)
        ) {
          throw new ManagedSessionConflictError(
            `Session command ${params.commandId} was sent with different evidence.`,
          );
        }
        return;
      }
      if (params.closing) {
        throw new ManagedSessionRecordError(
          'This Session is closing and takes no more commands.',
        );
      }
      if (params.kind === 'plan_submit') {
        for (const prior of this.commands()) {
          if (
            prior.direction !== 'outbound' ||
            prior.kind !== 'plan_submit' ||
            prior.childRunId !== lineage.parentChildRunId
          )
            continue;
          const state = prior.run.delivery?.state;
          if (state === 'cancelled' || state === 'rejected') continue;
          if (state === 'accepted' || state === 'consumed') {
            const reply = await this.readReply(prior.commandId);
            if (reply?.outcome === 'refused') continue;
          }
          throw new ManagedSessionRecordError(
            'This run already submitted a plan whose acceptance is confirmed or unresolved; end your turn and wait for the leader.',
          );
        }
      }
      const volume = this.commands().filter(
        (command) =>
          command.direction === 'outbound' &&
          command.childRunId === lineage.parentChildRunId,
      ).length;
      if (volume >= MANAGED_SESSION_COMMAND_RUNTIME_LIMITS.maxPerRun) {
        throw new ManagedSessionRecordError(
          `This Session has issued ${MANAGED_SESSION_COMMAND_RUNTIME_LIMITS.maxPerRun} commands on this run (budget_exhausted).`,
        );
      }
      const argsRef = await this.store.resources.publish(
        ARGS_RESOURCE_KIND,
        argsBytes,
      );
      await this.commit(
        outboundCommandBody({
          commandId: params.commandId,
          kind: params.kind,
          childRunId: lineage.parentChildRunId,
          senderSessionId: this.key.sessionId,
          argsRef,
          executionCallId: params.executionCallId,
        }),
        `${params.commandId}:1`,
        'sendSessionCommand',
      );
    });
  }

  /** The relay fixed the target: planned → accepting, once and identically. （リレーが宛先を確定した: planned → accepting。1 回だけ、かつ同一内容で） */
  // 【補足】既に同じ宛先へ引き渡し済み（cancelled 以外）なら何もしない（冪等）。宛先が親以外なら競合エラー。
  async handover(commandId: string, targetSessionId: string): Promise<void> {
    if (
      this.lineage !== undefined &&
      targetSessionId !== this.lineage.parentSessionId
    ) {
      throw new ManagedSessionConflictError(
        `Session command ${commandId} names ${targetSessionId}, not this Session's parent.`,
      );
    }
    return this.revise(commandId, (previous) => {
      const state = previous.run.delivery?.state;
      if (state === 'planned') {
        return outboundCommandHandoverBody(previous, targetSessionId);
      }
      if (
        previous.targetSessionId === targetSessionId &&
        state !== 'cancelled'
      ) {
        return previous;
      }
      throw new ManagedSessionConflictError(
        `Session command ${commandId} cannot be handed to ${targetSessionId} from ${state}.`,
      );
    });
  }

  /**
   * The relay copied the leader's reply back: the outbound moves to
   * `accepted` with the reply pair. Checked one byte at a time so the
   * stored evidence is the leader's reply, never the relay's paraphrase.
   *
   * 日本語
   * リレーがリーダーの返信をコピーして戻した: 送信エントリーは返信の組とともに `accepted` に進む。1 バイト単位で
   * 照合するので、保存される証拠はリレーの言い換えではなく、リーダーの返信そのものになる。
   * 【補足】同じダイジェストで既に accepted/consumed なら冪等に終了。accepting / unknown 以外からは競合。
   */
  async answered(commandId: string, reply: SessionCommandReply): Promise<void> {
    const replyBytes = Buffer.from(JSON.stringify(reply), 'utf8');
    if (replyBytes.byteLength > MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes) {
      throw new SessionCommandRefusalError(
        `Session command reply exceeds ${MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes} bytes (byte_limit).`,
      );
    }
    const replyDigest = createHash('sha256').update(replyBytes).digest('hex');
    await this.children.serialized(async () => {
      await this.store.authority.settlePendingAppend();
      const existing = this.store.authority.extensionRecord(
        'session_command',
        commandId,
      );
      if (existing === undefined) {
        throw new ManagedSessionRecordError(
          `Session command ${commandId} has no record to revise.`,
        );
      }
      const previous = parseSessionCommand(existing.record);
      const state = previous.run.delivery?.state;
      if (
        (state === 'accepted' || state === 'consumed') &&
        previous.replyDigest === replyDigest
      ) {
        return;
      }
      if (state !== 'accepting' && state !== 'unknown') {
        throw new ManagedSessionConflictError(
          `Session command ${commandId} cannot be answered from ${state}.`,
        );
      }
      const replyRef = await this.store.resources.publish(
        REPLY_RESOURCE_KIND,
        replyBytes,
      );
      await this.commit(
        outboundCommandAnsweredBody(previous, replyRef),
        `${commandId}:${existing.revision + 1}`,
        'commitSessionCommand',
      );
    });
  }

  /**
   * The outbox entry's terminal step: `rejected`, `unknown`, or
   * `cancelled` at the relay's give-up or the tool turn's timeout
   * withdrawal. `cancelled` happens only before the handover; `unknown`
   * and `rejected` only after.
   *
   * 日本語
   * 送信箱エントリーの終端ステップ: リレーの諦めやツールターンのタイムアウトによる取り下げで、`rejected`・
   * `unknown`・`cancelled` のいずれかにする。`cancelled` は引き渡し前だけ、`unknown` と `rejected` は引き渡し
   * 後だけ。
   * 【補足】from は「その終端状態へ遷移してよい元の状態」の表（状態機械の遷移表）。
   * Record<K, V> は K をキー、V を値とするオブジェクト型（Java の Map<K, V> に近いが通常のオブジェクト）。
   */
  settle(
    commandId: string,
    state: 'cancelled' | 'rejected' | 'unknown',
  ): Promise<void> {
    const from: Record<typeof state, readonly string[]> = {
      cancelled: ['planned'],
      rejected: ['accepting', 'unknown'],
      unknown: ['accepting'],
    };
    return this.revise(commandId, (previous) => {
      const current = previous.run.delivery?.state ?? '';
      if (current === state) return previous;
      if (!from[state].includes(current)) {
        throw new ManagedSessionConflictError(
          `Session command ${commandId} cannot reach ${state} from ${current}.`,
        );
      }
      return outboundCommandFinishedBody(previous, state);
    });
  }

  /**
   * The parked call read the reply: the outbox entry is consumed, ending
   * the command for everyone. Calls that ended by timeout, refusal or
   * give-up never call this.
   *
   * 日本語
   * 駐車中の呼び出しが返信を読んだ: 送信箱エントリーは consumed になり、全員にとってコマンドが終わる。
   * タイムアウト・拒否・諦めで終わった呼び出しはこれを呼ばない。
   */
  commitConsumed(commandId: string): Promise<void> {
    return this.revise(commandId, (previous) => {
      const state = previous.run.delivery?.state;
      if (state === 'accepted') return outboundCommandConsumedBody(previous);
      if (state === 'consumed') return previous;
      throw new ManagedSessionConflictError(
        `Session command ${commandId} cannot be consumed from ${state}.`,
      );
    });
  }

  /**
   * The parked call's view: the reply when `answered` landed, null while
   * the relay owes one or while the wait ended by timeout, refusal or
   * give-up.
   *
   * 日本語
   * 駐車中の呼び出しから見た状態: `answered` が届いていれば返信を、リレーがまだ返信を負っている間や、待ちが
   * タイムアウト・拒否・諦めで終わった場合は null を返す。
   */
  async readReply(commandId: string): Promise<SessionCommandReply | null> {
    const command = this.command(commandId);
    if (command === undefined || command.direction !== 'outbound') {
      return null;
    }
    const state = command.run.delivery?.state;
    if (
      (state !== 'accepted' && state !== 'consumed') ||
      command.replyRef === null
    ) {
      return null;
    }
    return sessionCommandReplyFromBytes(
      await this.store.resources.read(command.replyRef),
    );
  }

  /**
   * The leader's receipt for an executing command, committed after the
   * run completes. `execute`'s idempotence anchor: a later `execute`
   * finds it and refetches the stored reply rather than recommitting.
   *
   * 日本語
   * 実行中のコマンドに対するリーダーの受領。実行完了後にコミットされる。`execute` の冪等性の基準点:
   * 後の `execute` はこれを見つけ、再コミットせずに保存済みの返信を取り直す。
   * 【補足】Exclude<U, X> はユニオン型 U から X を除いた型（board_read は受領をコミットしないため除外）。
   */
  async commitInboundReceipt(params: {
    readonly commandId: string;
    readonly kind: Exclude<SessionCommandKind, 'board_read'>;
    readonly childRunId: string;
    readonly senderSessionId: string;
    readonly args: Record<string, unknown>;
    readonly reply: SessionCommandReply;
  }): Promise<void> {
    await this.children.serialized(async () => {
      await this.store.authority.settlePendingAppend();
      const existing = this.command(params.commandId);
      if (existing !== undefined) {
        if (
          existing.direction !== 'inbound' ||
          existing.kind !== params.kind ||
          existing.replyDigest !== digest(params.reply)
        ) {
          throw new ManagedSessionConflictError(
            `Session command ${params.commandId} was answered with different evidence.`,
          );
        }
        return;
      }
      const argsRef = await this.store.resources.publish(
        ARGS_RESOURCE_KIND,
        Buffer.from(JSON.stringify(params.args), 'utf8'),
      );
      const replyRef = await this.store.resources.publish(
        REPLY_RESOURCE_KIND,
        Buffer.from(JSON.stringify(params.reply), 'utf8'),
      );
      await this.commit(
        inboundCommandBody({
          commandId: params.commandId,
          kind: params.kind,
          childRunId: params.childRunId,
          senderSessionId: params.senderSessionId,
          targetSessionId: this.key.sessionId,
          argsRef,
          replyRef,
        }),
        `${params.commandId}:receipt`,
        'commitSessionCommandReceipt',
      );
    });
  }

  /**
   * `execute`'s first check: an inbound receipt for `commandId` exists and
   * its stored reply is the answer, again.
   *
   * 日本語
   * `execute` の最初の確認: `commandId` の inbound 受領が存在すれば、その保存済み返信を再び回答とする。
   */
  async existingReply(
    commandId: string,
  ): Promise<SessionCommandReply | undefined> {
    const receipt = this.command(commandId);
    if (
      receipt === undefined ||
      receipt.direction !== 'inbound' ||
      receipt.replyRef === null
    ) {
      return undefined;
    }
    return sessionCommandReplyFromBytes(
      await this.store.resources.read(receipt.replyRef),
    );
  }

  /**
   * Decision 3: the lead's execution of one command, run on this lead
   * Session's funnels with no model Turn and no lineage. Its answer is
   * derived in three steps, each replay-stable:
   *
   * 1. a committed inbound receipt answers again, stored byte for byte;
   * 2. otherwise any board write the command itself committed (its derived
   *    ids) is found, and what remains re-validates against the current
   *    board — places that no longer fit are named "Not committed";
   * 3. otherwise the fresh admission gates: the sender must be a member
   *    of an open team, on the running, unstopped head of its chain.
   *
   * A board read commits no receipt: it changes nothing and a re-run may
   * answer a newer board. A board write commits its receipt under the
   * same commandId, refused replies included. A `member_message` rides
   * decision 8's sends through the same three steps, its receipt
   * committed like a write; `plan_submit` (b3d) is refused
   * deterministically.
   *
   * 日本語
   * 決定 3: リーダーによる 1 コマンドの実行。モデルのターンも系譜も無しに、このリーダーセッションの合流処理上で
   * 動く。回答は次の 3 段階で導かれ、各段階は再生しても安定している:
   *
   * 1. コミット済みの inbound 受領があれば、保存されたものをバイト単位でそのまま再回答する。
   * 2. そうでなければ、コマンド自身がコミットしたボード書き込み（派生 ID）を探し、残りを現在のボードに
   *    対して再検証する。もう合わない箇所は「Not committed」と示す。
   * 3. そうでなければ新規受理の条件判定: 送信者は開いているチームのメンバーで、そのチェーンの、実行中かつ
   *    停止されていない先頭でなければならない。
   *
   * ボード読み取りは受領をコミットしない（何も変更せず、再実行はより新しいボードで回答してよい）。ボード書き込みは
   * 拒否の返信も含め、同じ commandId で受領をコミットする。`member_message` は決定 8 の送信として同じ 3 段階を
   * 通り、受領は書き込みと同様にコミットされる。`plan_submit`（b3d）は決定的に拒否される。
   * 【補足】【注意: 実装との差異】実装では plan_submit は team_plan ドメインが有効なら teams.submitPlan で
   * 実際に処理され、拒否されるのはドメイン未有効などの場合のみ（コメントは b3d 時点の記述と思われる）。
   * 呼び出し元: hosted-harness-session/interaction-routes.ts（リレーの execute ルート）。
   */
  async execute(
    teams: HostedTeamSession,
    params: {
      readonly commandId: string;
      readonly kind: SessionCommandKind;
      readonly childRunId: string;
      readonly senderSessionId: string;
      readonly args: Record<string, unknown>;
    },
  ): Promise<SessionCommandReply> {
    const existing = await this.existingReply(params.commandId);
    if (existing !== undefined) return existing;
    // The H4d-b inbound rule: the run must be this Session's own child
    // run, attached (once) to the sender. A relay that names anything
    // else has its own bookkeeping bug, so the command is rejected, never
    // run. A run that attached and since settled still proves its sender —
    // its fresh commands fail the running gate below instead.
    // H4d-b の inbound 規則: 実行（run）はこのセッション自身の子実行で、送信者に（一度だけ）attach したもので
    // なければならない。それ以外を指すリレーには自身の帳簿付けのバグがあるので、コマンドは拒否し、実行しない。
    // attach した後に決着した実行も送信者の証明にはなる（その新しいコマンドは代わりに下の実行中ゲートで失敗する）。
    const runRecord = this.store.authority.extensionRecord(
      'child_run',
      params.childRunId,
    );
    const parsed =
      runRecord === undefined ? undefined : parseChildRun(runRecord.record);
    const child =
      parsed !== undefined && isChildSessionRun(parsed) ? parsed : undefined;
    if (child !== undefined && child.childSessionId === null) {
      throw new SessionCommandBlockedError(
        `Session command ${params.commandId} names a run that has not attached yet.`,
      );
    }
    if (
      child === undefined ||
      child.childSessionId !== params.senderSessionId
    ) {
      throw new SessionCommandRefusalError(
        `Session command ${params.commandId} names no run of this Session attached to ${params.senderSessionId}.`,
      );
    }
    // 【補足】receipt: 返信を返す前に（board_read 以外は）inbound 受領をコミットするヘルパー。
    const receipt = async (
      reply: SessionCommandReply,
    ): Promise<SessionCommandReply> => {
      if (params.kind !== 'board_read') {
        await this.commitInboundReceipt({
          commandId: params.commandId,
          kind: params.kind as Exclude<SessionCommandKind, 'board_read'>,
          childRunId: params.childRunId,
          senderSessionId: params.senderSessionId,
          args: params.args,
          reply,
        });
      }
      return reply;
    };
    // 【補足】plan_submit: team_plan ドメインが無効なら拒否（ただし部分コミット済みなら Blocked で待たせる）。
    // 引数は空でない plan だけを許可し、teams.submitPlan に委ねる。
    if (params.kind === 'plan_submit') {
      try {
        if (teams.plan(params.commandId) === undefined)
          assertManagedSessionDomainEnabled('team_plan');
      } catch (cause) {
        if (!(cause instanceof ManagedSessionRecordError)) throw cause;
        if (teams.supersededPlan(params.commandId) !== undefined)
          throw new SessionCommandBlockedError(
            'Plan submission partially committed; recovery awaits team_plan enablement.',
          );
        return receipt(
          refusedCommandReply(
            'This team command is not accepted yet: members cannot send it to their leader.',
          ),
        );
      }
      if (
        Object.keys(params.args).some((key) => key !== 'plan') ||
        typeof params.args['plan'] !== 'string' ||
        !params.args['plan'].trim()
      )
        return receipt(
          refusedCommandReply('Plan submission requires only a nonempty plan.'),
        );
      try {
        const text = await teams.submitPlan(
          params.commandId,
          params.childRunId,
          params.args['plan'],
        );
        return receipt(answeredCommandReply(cutCommandReplyText(text)));
      } catch (cause) {
        if (cause instanceof HostedTeamRefusal) {
          return receipt(
            refusedCommandReply(cutCommandReplyText(cause.message)),
          );
        }
        throw cause;
      }
    }
    if (params.kind === 'member_message') {
      return this.executeMemberMessage(params, receipt);
    }
    const chains = new HostedChildChains(
      this.store.authority.extensionRecordsInDomain('child_run'),
    );
    const membership = hostedOpenTeamChainMember(
      this.store.authority.extensionRecordsInDomain('team_state'),
      chains,
      params.childRunId,
    );
    // 【補足】runsNow: 送信者がチェーンの先頭で、実行中かつ停止処理中でないか。即時実行関数式（IIFE）で計算している。
    const runsNow = (() => {
      if (membership === undefined) return false;
      const view = hostedMemberView(chains, membership.rootChildRunId);
      return (
        view.head?.childRunId === params.childRunId &&
        view.state === 'running' &&
        !view.stopping
      );
    })();
    if (params.kind === 'board_read') {
      if (membership === undefined) {
        return refusedCommandReply(
          'This Session is not a member of an open team.',
        );
      }
      if (!runsNow) {
        return refusedCommandReply(
          'Your run has ended or is being stopped; it takes no more team commands.',
        );
      }
      return answeredCommandReply(
        cutCommandReplyText(
          await teams.memberBoardList(membership.name, params.args),
        ),
      );
    }
    // board_write: `taskId` arrives as a string ("3" or "#3") per the
    // member tool schema — its presence discriminates the update against
    // the create. An update writes one revision per `[self, ...blocks]`,
    // each under `${commandId}:${place + 1}` as the funnel does, so the
    // half-applied probe carries exactly that many landings.
    // board_write: メンバーツールのスキーマにより `taskId` は文字列（"3" や "#3"）で届き、その有無で更新と作成を
    // 区別する。更新は合流処理と同様に `[self, ...blocks]` ごとに 1 リビジョンを `${commandId}:${place + 1}` で
    // 書くので、途中適用の調査はちょうどその数の書き込みを確認する。
    // 【補足】derivedCommitted が true（既に一部書き込み済み）なら、送信者の資格チェックを省いて残りを完了させる。
    const updating =
      typeof params.args['taskId'] === 'string' &&
      params.args['taskId'].trim().length > 0;
    const placeCount = (value: unknown): number =>
      Array.isArray(value) &&
      value.every((each) => typeof each === 'string' && each.trim().length > 0)
        ? value.length
        : 0;
    const derivedCommitted = updating
      ? Array.from(
          { length: 1 + placeCount(params.args['addBlocks']) },
          (_, index) => `${params.commandId}:${index + 1}`,
        ).some((recordId) => teams.commandWriteCommitted(recordId))
      : teams.commandWriteCommitted(`${params.commandId}:create`);
    if (!derivedCommitted) {
      if (membership === undefined) {
        return receipt(
          refusedCommandReply('This Session is not a member of an open team.'),
        );
      }
      if (!runsNow) {
        return receipt(
          refusedCommandReply(
            'Your run has ended or is being stopped; it takes no more team commands.',
          ),
        );
      }
    }
    try {
      const text = updating
        ? await teams.memberTaskUpdate(
            membership?.name ?? '',
            params.commandId,
            params.args,
          )
        : await teams.memberTaskCreate(params.commandId, params.args);
      return receipt(answeredCommandReply(cutCommandReplyText(text)));
    } catch (cause) {
      if (cause instanceof HostedTeamRefusal) {
        return receipt(refusedCommandReply(cutCommandReplyText(cause.message)));
      }
      throw cause;
    }
  }

  /**
   * Decision 8 (b3c): the lead's execution of a member's message. A
   * re-run answers the committed receipt first (the `execute` caller's
   * `existingReply` arm); without one, the messages the earlier runs of
   * this command already committed — the `msgc_` entry of each roster
   * position — are probed, so a recipient reached before the cut is
   * reported as reached and is never sent twice. A first run gates the
   * sender exactly like the board commands do; with sends already
   * committed the remaining ones go out as decision 8 says, whatever the
   * sender's own chain did since.
   *
   * 日本語
   * 決定 8（b3c）: メンバーのメッセージをリーダーが実行する。再実行はまずコミット済みの受領で回答する（`execute`
   * 呼び出し側の `existingReply` 分岐）。受領が無ければ、このコマンドの以前の実行が既にコミットしたメッセージ
   * （名簿の各位置の `msgc_` エントリー）を調べ、中断前に届いた受信者は「届いた」と報告して二重送信しない。
   * 初回の実行はボードコマンドと同じように送信者を条件判定する。既に送信がコミットされていれば、送信者自身の
   * チェーンがその後どうなっていても、残りは決定 8 のとおりに送信される。
   * 【補足】宛先 "*" はチーム全員（自分以外）へのブロードキャスト、それ以外は sanitizeName したメンバー名。
   * 結果は受信者ごとの sent / not reached の行をまとめた返信になり、1 件も送れなければ refused になる。
   */
  private async executeMemberMessage(
    params: {
      readonly commandId: string;
      readonly childRunId: string;
      readonly senderSessionId: string;
      readonly args: Record<string, unknown>;
    },
    receipt: (reply: SessionCommandReply) => Promise<SessionCommandReply>,
  ): Promise<SessionCommandReply> {
    const leadSessionId = this.key.sessionId;
    // Every early refusal is cut as a body would be: `maxArgsBytes` and
    // `maxReplyBytes` are both 64 KiB, so an interpolating refusal must
    // never outgrow what a receipt can hold (R1-1).
    // 早期の拒否はすべて本文と同じように切り詰める: `maxArgsBytes` と `maxReplyBytes` はどちらも 64 KiB なので、
    // 値を埋め込んだ拒否文が受領に収まる大きさを超えてはならない（R1-1）。
    const refused = (text: string): Promise<SessionCommandReply> =>
      receipt(refusedCommandReply(cutCommandReplyText(text)));
    const messageIdOf = (position: number): string =>
      memberMessageId({ leadSessionId, commandId: params.commandId, position });
    // 【補足】committed: 以前の実行で既にメッセージがコミット済みの名簿位置（1 始まり）。
    const committed = new Set<number>();
    for (
      let position = 1;
      position <= HOSTED_BROADCAST_POSITIONS;
      position += 1
    ) {
      if (
        this.store.authority.extensionRecord(
          'session_message',
          messageIdOf(position),
        ) !== undefined
      ) {
        committed.add(position);
      }
    }
    const chains = new HostedChildChains(
      this.store.authority.extensionRecordsInDomain('child_run'),
    );
    const membership = hostedOpenTeamChainMember(
      this.store.authority.extensionRecordsInDomain('team_state'),
      chains,
      params.childRunId,
    );
    if (membership === undefined) {
      if (committed.size === 0) {
        return refused('This Session is not a member of an open team.');
      }
      return receipt(
        answeredCommandReply(
          `The message was sent to ${committed.size} member${committed.size === 1 ? '' : 's'} before its team changed; nothing more was sent.`,
        ),
      );
    }
    const view = hostedMemberView(chains, membership.rootChildRunId);
    const runsNow =
      view.head?.childRunId === params.childRunId &&
      view.state === 'running' &&
      !view.stopping;
    if (committed.size === 0 && !runsNow) {
      return refused(
        'Your run has ended or is being stopped; it takes no more team commands.',
      );
    }
    const senderName = membership.name;
    const team = membership.team;
    const to = params.args['to'];
    const text = params.args['message'];
    if (
      typeof to !== 'string' ||
      to.trim() === '' ||
      typeof text !== 'string' ||
      text.trim() === ''
    ) {
      return refused('A member message takes a nonempty "to" and "message".');
    }
    const content = Buffer.from(memberMessageContent(senderName, text), 'utf8');
    if (content.byteLength > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
      return refused(
        `Message exceeds what a member message can carry (byte_limit): keep it under ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes with its member-message header.`,
      );
    }
    const address = to.trim();
    const recipients: Array<{
      readonly name: string;
      readonly rootChildRunId: string;
      readonly position: number;
    }> = [];
    if (address === '*') {
      for (const [index, member] of team.members.entries()) {
        if (member.name !== senderName) {
          recipients.push({
            name: member.name,
            rootChildRunId: member.childRunId,
            position: index + 1,
          });
        }
      }
      if (recipients.length === 0) {
        return refused(`Team "${team.name}" has no other members to message.`);
      }
    } else {
      const named = sanitizeName(address);
      if (named === '') {
        return refused(
          `Address "${address}" sanitizes to an empty string; name a member of the team, or "*".`,
        );
      }
      if (named === senderName) {
        return refused('A member cannot send a message to itself.');
      }
      const index = team.members.findIndex((member) => member.name === named);
      if (index < 0) {
        return refused(
          `"${address}" is not a member of team "${team.name}". Members: ${team.members.map((each) => each.name).join(', ')}.`,
        );
      }
      const member = team.members[index]!;
      recipients.push({
        name: member.name,
        rootChildRunId: member.childRunId,
        position: index + 1,
      });
    }
    // 【補足】sendToRunningMember が届かなかった理由（reason）ごとの説明文。
    const notReachedText: Record<
      | 'finished'
      | 'ended'
      | 'stopping'
      | 'budget_exhausted'
      | 'count_limit'
      | 'member_budget'
      | 'member_count_limit'
      | 'completed_after_stop',
      string
    > = {
      finished:
        'it has finished; the leader may give it more work, a peer cannot.',
      ended: 'it has ended.',
      stopping: 'it is being stopped.',
      budget_exhausted: `it has received its ${MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS.maxPerRun} messages (budget_exhausted).`,
      count_limit: `it has ${MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS.maxInFlightPerRun} messages still on their way to it (count_limit); wait for them to arrive.`,
      member_budget: `it has received the ${HOSTED_MEMBER_MESSAGE_PER_RUN} member messages one run may hold (budget_exhausted).`,
      member_count_limit: `it has ${HOSTED_MEMBER_MESSAGE_IN_FLIGHT} member messages still on their way (count_limit); wait for them to arrive.`,
      completed_after_stop:
        'it completed after a stop was requested; for more work, the leader can launch a new member under a new name — a peer cannot reach it.',
    };
    const lines: string[] = [];
    let sent = 0;
    for (const recipient of recipients) {
      if (committed.has(recipient.position)) {
        sent += 1;
        lines.push(`- ${recipient.name}: sent.`);
        continue;
      }
      const route = await this.children.sendToRunningMember({
        rootChildRunId: recipient.rootChildRunId,
        content,
        messageId: messageIdOf(recipient.position),
        executionCallId: params.commandId,
      });
      if (route.kind === 'sent') {
        sent += 1;
        lines.push(`- ${recipient.name}: sent.`);
      } else {
        lines.push(
          `- ${recipient.name}: not reached: ${notReachedText[route.reason]}`,
        );
      }
    }
    const heading =
      recipients.length === 1
        ? sent === 1
          ? `Message sent to ${recipients[0]!.name}.`
          : 'The message was not sent:'
        : sent === recipients.length
          ? `Message sent to every other member of team "${team.name}".`
          : sent === 0
            ? `The message reached no member of team "${team.name}":`
            : `Message sent to ${sent} of ${recipients.length} other members of team "${team.name}":`;
    const body = cutCommandReplyText(`${heading}\n${lines.join('\n')}`);
    return receipt(
      sent === 0 ? refusedCommandReply(body) : answeredCommandReply(body),
    );
  }

  // 【補足】既存のコマンドレコードを step 関数で次の状態に変換してコミットする共通処理。変化が無ければ
  // （isDeepStrictEqual で同一）何もしない＝冪等。リビジョン番号を操作 ID に含める楽観的な更新。
  private revise(
    commandId: string,
    step: (previous: SessionCommand) => SessionCommand,
  ): Promise<void> {
    return this.children.serialized(async () => {
      await this.store.authority.settlePendingAppend();
      const existing = this.store.authority.extensionRecord(
        'session_command',
        commandId,
      );
      if (existing === undefined) {
        throw new ManagedSessionRecordError(
          `Session command ${commandId} has no record to revise.`,
        );
      }
      const previous = parseSessionCommand(existing.record);
      const next = step(previous);
      if (isDeepStrictEqual(previous, next)) return;
      await this.commit(
        next,
        `${commandId}:${existing.revision + 1}`,
        'commitSessionCommand',
      );
    });
  }

  // 【補足】session_command ドメインに拡張レコードをコミットする。commandId 引数には実際は操作 ID
  // （`${commandId}:N` など）が渡され、同じ操作の再コミットを authority 側で冪等に扱う【推測】。
  private async commit(
    record: SessionCommand,
    commandId: string,
    operation: string,
  ): Promise<void> {
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      {
        domain: 'session_command',
        record,
      },
      { class: 'trusted_entry' },
    );
  }
}
