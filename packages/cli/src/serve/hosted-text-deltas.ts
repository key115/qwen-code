/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { managedCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-command-id.js';

// 【補足】このファイルの役割: モデルがストリーミングで返すアシスタントのテキスト差分（delta）を、
// Hosted セッションのジャーナルに `message.delta` イベントとして逐次コミットするクラス
// HostedTextDeltaStream を提供する。クライアントはジャーナルを購読してテキストを逐次表示でき、
// プロセスが落ちても既に公開した部分は残る。モデル呼び出しをやり直す場合は `message.retracted`
// で公開済み部分を撤回する。
// 主な呼び出し元: hosted-harness-session/turn.ts（Turn 実行時のストリーミングと、再開時の
// retractOriginal）、hosted-harness-session/takeover-routes.ts（引き継ぎ時の再実行）。

// A published chunk must survive its writer immediately, so every model delta
// commits; only the journal's payload text limit forces a split.
// 公開したチャンクは書き手（プロセス）が死んでも直ちに残っていなければならないため、
// モデルの差分は毎回コミットする。分割が必要になるのはジャーナルのペイロード文字数制限だけ。
const DELTA_MAX_BYTES = 3072;

/**
 * Commits streamed assistant text as activation-scoped `message.delta` journal
 * events so a published prefix survives its writer and a dead owner's prefix
 * stays attributable to its epoch. The final `message.committed` record
 * carries the same pre-assigned messageId and does not project again.
 *
 * 日本語
 * ストリーミングされたアシスタントのテキストを、アクティベーション（activation、ハーネス実行世代）
 * スコープの `message.delta` ジャーナルイベントとしてコミットする。これにより、公開済みの先頭部分は
 * 書き手が死んでも残り、死んだ所有者の先頭部分はそのエポック（epoch）に帰属したままになる。
 * 最終的な `message.committed` レコードは、事前に割り当てた同じ messageId を持ち、再度投影
 * （project）はされない。
 *
 * 【補足】状態:
 *   - messageId: 現在ストリーム中のメッセージ ID（最初の delta で randomUUID により採番、
 *     またはモデルリクエスト保存時に bindMessageId で固定）
 *   - ordinal: メッセージ内の delta 連番（commandId の冪等キーに使う）
 *   - firstSequence: 最初の delta のジャーナル番号（撤回範囲の起点）
 * コンストラクタ引数の `private readonly session` は TypeScript のパラメータプロパティで、
 * 宣言とフィールド代入を同時に行う（Java でフィールド宣言 + this.session = session に相当）。
 */
export class HostedTextDeltaStream {
  private messageId: string | undefined;
  private ordinal = 0;
  private firstSequence: number | undefined;

  constructor(
    private readonly session: ManagedSession,
    private readonly turnId: string,
  ) {}

  // 【補足】これから公開する delta の messageId を固定する（保存済みモデルリクエストと一致させるため）。
  // 既に delta を公開済みのメッセージがある状態で切り替えるとデータが混ざるため例外にする。
  bindMessageId(messageId: string): void {
    if (this.firstSequence !== undefined)
      throw new Error('Stream message still owns published deltas.');
    this.messageId = messageId;
    this.ordinal = 0;
  }

  // 【補足】前のアクティベーション（クラッシュ前など）が公開した delta を撤回する。
  // turn.ts が保存済みモデルリクエストを再発行する直前に呼ぶ。手順:
  //   1. 既に同じ messageId の撤回があれば何もしない（冪等）。
  //   2. この Turn・messageId の delta を集め、無ければ何もしない。
  //   3. delta がすべて source のアクティベーション（ID とエポック）由来か確認し、違えば例外。
  //   4. 最初〜最後の sequence 範囲と元のブート ID 等を記録した `message.retracted` を追記する。
  async retractOriginal(
    messageId: string,
    source: {
      sourceBootId: string;
      sourceEventEpoch: string;
      sourceActivation: ManagedSession['activation'];
    },
  ): Promise<void> {
    const authority = this.session.authority;
    const events = authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    );
    if (
      events.some(
        (event) =>
          event.kind === 'message.retracted' &&
          event.payload['messageId'] === messageId,
      )
    )
      return;
    const deltas = events.filter(
      (event) =>
        event.kind === 'message.delta' &&
        event.payload['messageId'] === messageId &&
        event.payload['turnId'] === this.turnId,
    );
    if (!deltas.length) return;
    if (
      deltas.some(
        (event) =>
          event.subject?.type !== 'activation' ||
          event.subject.activationId !== source.sourceActivation.activationId ||
          event.subject.epoch !== source.sourceActivation.epoch,
      )
    )
      throw new Error('Original stream owner conflicts.');
    const fromSequence = deltas[0].sequence;
    const throughSequence = deltas.at(-1)!.sequence;
    const activation = this.session.activation;
    const commandId = managedCommandId(
      `assistant-retract:${this.turnId}:${messageId}`,
    );
    await authority.appendExecutionEvent(
      {
        operation: 'assistantRetract',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256')
          .update(`${messageId}:${fromSequence}:${throughSequence}`)
          .digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'message.retracted',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          messageId,
          turnId: this.turnId,
          fromSequence,
          throughSequence,
          sourceBootId: source.sourceBootId,
          sourceEventEpoch: source.sourceEventEpoch,
        },
      }),
      { class: 'harness', activation },
    );
  }

  /** The messageId the in-flight assistant message must commit under. （進行中のアシスタントメッセージをコミットするときに使うべき messageId。） */
  // 【補足】取得と同時に内部状態をリセットする（「take」= 所有権を受け取る）。次の delta は新しいメッセージになる。
  takeMessageId(): string | undefined {
    const id = this.messageId;
    this.messageId = undefined;
    this.firstSequence = undefined;
    return id;
  }

  /**
   * Journal the retraction of the current message's published deltas
   * (#13319): a restarted model attempt replays the request and publishes a
   * fresh answer, and the server blanks every delta at or after
   * `fromSequence` on the durable public feed. The stream resets so the
   * replay publishes under a fresh message identity.
   *
   * 日本語
   * 現在のメッセージで公開済みの delta の撤回をジャーナルに記録する（#13319）。モデル呼び出しを
   * 再試行するとリクエストが再生され新しい回答が公開されるため、サーバーは耐久化された公開フィード上で
   * `fromSequence` 以降のすべての delta を空にする。ストリームはリセットされ、再生分は新しい
   * メッセージ ID の下で公開される。
   */
  async retract(): Promise<void> {
    const messageId = this.messageId;
    const fromSequence = this.firstSequence;
    this.messageId = undefined;
    this.ordinal = 0;
    this.firstSequence = undefined;
    if (messageId === undefined || fromSequence === undefined) return;
    const authority = this.session.authority;
    const activation = this.session.activation;
    const commandId = managedCommandId(
      `assistant-retract:${this.turnId}:${messageId}`,
    );
    await authority.appendExecutionEvent(
      {
        operation: 'assistantRetract',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256')
          .update(`${messageId}:${fromSequence}`)
          .digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'message.retracted',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          messageId,
          turnId: this.turnId,
          fromSequence,
        },
      }),
      { class: 'harness', activation },
    );
  }

  // 【補足】モデルから受け取ったテキスト差分 1 回分を公開する。UTF-8 で DELTA_MAX_BYTES を超える場合は
  // 複数のチャンクに分けて順にコミットする。`??=` は左辺が null/undefined のときだけ代入する演算子。
  async delta(text: string): Promise<void> {
    if (!text) return;
    this.messageId ??= randomUUID();
    let rest = text;
    while (rest.length > 0) {
      // Binary-search the longest prefix within the byte cap: walking one
      // character at a time re-measures the whole prefix per step.
      // バイト上限に収まる最長の先頭部分を二分探索で求める: 1 文字ずつ進めると
      // 毎回先頭部分全体を測り直すことになるため。
      let end = Math.min(rest.length, DELTA_MAX_BYTES);
      if (Buffer.byteLength(rest.slice(0, end), 'utf8') > DELTA_MAX_BYTES) {
        let lo = 0;
        let hi = end;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (Buffer.byteLength(rest.slice(0, mid), 'utf8') <= DELTA_MAX_BYTES)
            lo = mid;
          else hi = mid - 1;
        }
        end = lo;
      }
      // Never split a surrogate pair across two durable chunks.
      // サロゲートペア（UTF-16 で 2 単位になる絵文字など）を 2 つの耐久チャンクにまたがって分割しない。
      // 【補足】0xd800 系が上位（high）、0xdc00 系が下位（low）サロゲート。境界がペアの間なら 1 つ戻す。
      if (
        end > 0 &&
        end < rest.length &&
        (rest.charCodeAt(end - 1) & 0xfc00) === 0xd800 &&
        (rest.charCodeAt(end) & 0xfc00) === 0xdc00
      ) {
        end -= 1;
      }
      await this.commit(rest.slice(0, end));
      rest = rest.slice(end);
    }
  }

  // 【補足】チャンク 1 件を `message.delta` としてジャーナルに追記する。commandId は
  // Turn・messageId・ordinal から決まるため、同じチャンクの再送は冪等に扱われる。
  private async commit(text: string): Promise<void> {
    const messageId = this.messageId;
    if (messageId === undefined) return;
    const authority = this.session.authority;
    const activation = this.session.activation;
    const ordinal = this.ordinal;
    this.ordinal += 1;
    const commandId = managedCommandId(
      `assistant-delta:${this.turnId}:${messageId}:${ordinal}`,
    );
    const receipt = await authority.appendExecutionEvent(
      {
        operation: 'assistantDelta',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256').update(text).digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'message.delta',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          messageId,
          turnId: this.turnId,
          role: 'assistant',
          text,
        },
      }),
      { class: 'harness', activation },
    );
    // The first delta's journal sequence keys the retraction range a later
    // restarted attempt publishes through `retract()`.
    // 最初の delta のジャーナル番号が、後で再試行時に `retract()` で公開する撤回範囲の起点になる。
    this.firstSequence ??= receipt.firstSequence;
  }
}
