/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * How fast a peer may talk to this session.
 *
 * Everything downstream of here — the gate's policy, the hold buffer, the
 * input queue — costs something per message, and the one thing none of
 * them bounds is the *arrival rate*. A peer that writes as fast as a
 * socket accepts does not need to be malicious to hurt: two sessions in
 * the same review class replying to each other automatically is a loop
 * that auto-delivers, and a model in a retry loop re-sends the same
 * sentence until something changes. Both fill the receiver's queue, and
 * both starve the receipts that would tell their senders to stop —
 * receipts share one outbound ceiling with everything else this session
 * sends, so under a flood the messages that lose their receipt first are
 * the legitimate ones.
 *
 * So arrival is metered before policy runs. Three numbers do it:
 *
 *   per sender   30 at once, then one every two seconds
 *   all senders  32 at once, then one a second
 *   duplicates   the same body from one peer inside 30 seconds
 *
 * The per-sender bucket is what an ordinary conversation meets; the
 * global one exists because a sender is self-asserted. `from` is a field in a frame (see the note
 * in `uds-inbox.ts`), so a peer that wants a fresh bucket only has to
 * write a different one — the global bucket is what makes rotating it
 * pointless. It sits barely above one sender's burst deliberately: every
 * admitted message draws a receipt, and those share one outbound ceiling
 * with everything else this session sends. Neither is a security boundary: a hostile same-uid process
 * has better options than flooding a socket. They bound the damage an
 * ordinary bug does.
 *
 * A duplicate is judged on the body because the id is not evidence: the
 * gate already ignores a re-sent `msgId`, and a model looping on "are you
 * done yet" mints a fresh one every time. Only messages from another
 * session are compared. A process this session started, and a controller
 * the user granted a token to, are exempt: a hook that reports two builds
 * in thirty seconds is reporting two facts, and a user who says
 * "continue" twice to a voice front-end means it twice. Neither is the
 * model-driven repetition this check exists to stop, and both are already
 * limited by the buckets, which apply to every sender alike.
 *
 * Nothing here reports anything. A verdict is returned; the gate decides
 * what to tell the sender and the user (`peer-drop-reports.ts` folds
 * both, so a burst does not become a burst of notices).
 *
 * 日本語
 * ピアがこのセッションにどれだけの速さで話しかけてよいかを決める（受信レート制御）。
 *
 * ここより下流のすべて — ゲートのポリシー、保留バッファ（hold buffer）、入力キュー — は
 * メッセージごとにコストがかかるが、そのどれも *到着レート* を制限していない。ソケットが受け付ける
 * 限りの速さで書き込むピアは、悪意が無くても害になる: 同じレビュー分類の 2 つのセッションが
 * 自動で返信し合えば自動配送されるループになり、再試行ループに入ったモデルは何かが変わるまで
 * 同じ文を送り続ける。どちらも受信側のキューを埋め、送信者に「止まれ」と伝えるはずの受領通知
 * （receipt）を枯渇させる — 受領通知はこのセッションが送る他のすべてと 1 つの送信上限を共有しており、
 * 洪水状態では先に受領通知を失うのは正当なメッセージの方になる。
 *
 * そこで、ポリシーを実行する前に到着を計量する。使う数値は 3 つ:
 *
 *   送信者ごと     一度に 30 件、その後は 2 秒に 1 件
 *   全送信者合計   一度に 32 件、その後は 1 秒に 1 件
 *   重複          同じピアからの同一本文が 30 秒以内に来たもの
 *
 * 送信者ごとのバケットは通常の会話が当たる制限であり、グローバルなバケットは送信者が自己申告で
 * あるために存在する。`from` はフレーム中のフィールド（`uds-inbox.ts` の注記参照）なので、新しい
 * バケットが欲しいピアは別の値を書くだけでよい — グローバルバケットがあるからそのすり替えが無意味になる。
 * 意図的に 1 送信者のバースト量をわずかに上回る値にしてある: 受け入れたメッセージはすべて受領通知を
 * 生み、それはこのセッションが送る他のすべてと 1 つの送信上限を共有するからだ。どちらもセキュリティ
 * 境界ではない: 同一 uid の悪意あるプロセスにはソケットを洪水させるよりましな手段がある。これらは
 * 普通のバグが起こす被害を抑えるためのものだ。
 *
 * 重複は本文で判定する。ID は証拠にならないからだ: ゲートは再送された `msgId` をすでに無視しており、
 * 「もう終わった？」とループするモデルは毎回新しい ID を発行する。比較対象は別セッションからの
 * メッセージだけ。このセッションが起動したプロセスと、ユーザーがトークンを与えたコントローラーは
 * 免除される: 30 秒以内に 2 回のビルドを報告するフックは 2 つの事実を報告しているのであり、音声
 * フロントエンドに 2 回「続けて」と言うユーザーは本当に 2 回言っている。どちらもこのチェックが
 * 止めたいモデル駆動の繰り返しではなく、どちらも全送信者に等しく適用されるバケットで既に制限されている。
 *
 * ここでは何も報告しない。判定結果（verdict）を返すだけで、送信者とユーザーに何を伝えるかは
 * ゲートが決める（`peer-drop-reports.ts` が両方を集約するので、バーストが通知のバーストにはならない）。
 *
 * 【補足】このファイルの役割: トークンバケット（token bucket）方式のレート制限と、本文ハッシュによる
 * 重複排除を行う PeerAdmission クラスを提供する。呼び出し元は ipc/inbound-gate.ts の InboundGate
 * （コンストラクタで new PeerAdmission()、ロールバック時に forgetBody/forgetMessage）。
 * refillBucket と PEER_BURST_WINDOW_MS は送信側のペース制御（ipc/peer-send.ts）でも共有される。
 * トークンバケット: 容量 C のバケットに毎秒 r 個のトークンが補充され、1 メッセージで 1 個消費する。
 * 空なら拒否。バースト（最大 C 件の連続送信）を許しつつ長期平均を r 件/秒に抑える仕組み。
 */

import { createHash } from 'node:crypto';
import { createDebugLogger } from '../utils/debugLogger.js';
import { canonicalizeMsgId } from './peer-frames.js';

const debugLogger = createDebugLogger('PEER_ADMISSION');

/**
 * Why a message never reached the gate's policy.
 *
 * `queue-full` is not decided here — it is what the gate reports when an
 * accepted message cannot be handed to the session's input queue — but it
 * travels on the same receipt and belongs to the same vocabulary.
 *
 * 日本語
 * メッセージがゲートのポリシーに到達しなかった理由。
 *
 * `queue-full` はここで判定するものではない — 受け入れたメッセージをセッションの入力キューに
 * 渡せなかったときにゲートが報告する理由だ — が、同じ受領通知に乗って運ばれ、同じ語彙に属する。
 * 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが実体はただの文字列。
 */
export type PeerDropReason = 'rate-limited' | 'duplicate' | 'queue-full';

/**
 * The metering constants.
 *
 * Deliberately not settings. A session's protection against a peer that
 * outruns it is not something the peer's user, or a repository, should be
 * able to widen, and these are far above what a person or a well-behaved
 * model reaches: thirty messages at once is more than a session can read
 * in a turn, and one every two seconds sustained is faster than any
 * useful conversation between two agents.
 *
 * 日本語
 * 計量用の定数。
 *
 * 意図的に設定項目にはしていない。自分より速く送ってくるピアからセッションを守る仕組みは、
 * そのピアのユーザーやリポジトリが緩められてよいものではない。また、これらの値は人間や行儀のよい
 * モデルが到達する量をはるかに上回る: 一度に 30 件は 1 ターンでセッションが読める量を超えており、
 * 2 秒に 1 件の持続レートは、2 つのエージェント間の有益な会話のどれよりも速い。
 */
export interface PeerAdmissionLimits {
  /** Burst a single sender may land before the sustained rate applies. （持続レートが適用される前に 1 送信者が一気に送れるバースト量） */
  bucketCapacity: number;
  /** Sustained per-sender rate once the burst is spent. （バーストを使い切った後の送信者ごとの持続レート〔件/秒〕） */
  refillPerSecond: number;
  /** The same body from the same peer inside this window is a duplicate. （この時間窓内に同じピアから同じ本文が来たら重複とみなす〔ミリ秒〕） */
  dedupWindowMs: number;
  /**
   * Burst across every sender combined — `from` is self-asserted.
   *
   * Kept at half the 64-send outbound ceiling so an admitted burst cannot
   * occupy every receipt slot. The downstream buffers are larger (50 each),
   * so the meter remains the first bound a rotating sender reaches.
   *
   * 日本語
   * 全送信者合計のバースト量 — `from` は自己申告だからこれが必要。
   *
   * 送信上限 64 件の半分に抑えてあり、受け入れたバーストが受領通知の枠をすべて占有できないようにする。
   * 下流のバッファはより大きい（各 50）ので、`from` をすり替える送信者が最初に当たる上限は
   * 引き続きこの計量になる。
   */
  globalBucketCapacity: number;
  globalRefillPerSecond: number;
  /** Sender buckets kept at once; see the eviction note in `trackSender`. （同時に保持する送信者バケットの最大数。追い出し方は `trackSender` の注記参照） */
  maxTrackedSenders: number;
}

// Annotated rather than `as const`: the literal types a const assertion
// infers would make `Partial<PeerAdmissionLimits>` accept only these exact
// values, so a caller could not narrow one for a test.
//
// 日本語
// `as const` ではなく型注釈を付けている: const アサーションで推論されるリテラル型だと、
// `Partial<PeerAdmissionLimits>` がこの値ちょうどしか受け付けなくなり、呼び出し側がテスト用に
// 値を絞ることができなくなるため。
// 【補足】`Readonly<T>` は全プロパティを読み取り専用にする型。`30_000` の `_` は数値の桁区切り。
export const PEER_ADMISSION_LIMITS: Readonly<PeerAdmissionLimits> = {
  bucketCapacity: 30,
  refillPerSecond: 0.5,
  dedupWindowMs: 30_000,
  globalBucketCapacity: 32,
  globalRefillPerSecond: 1,
  maxTrackedSenders: 256,
};

/**
 * How long a burst takes to refill completely, in milliseconds.
 *
 * The sender-side pacer uses it to decide when a burst it counted is over.
 *
 * 日本語
 * バーストが完全に回復するまでの時間（ミリ秒）。
 *
 * 送信側のペース制御（peer-send.ts）が、自分が数えたバーストが終わったかを判断するのに使う。
 * 【補足】30 / 0.5 * 1000 = 60,000 ms（60 秒）。
 */
export const PEER_BURST_WINDOW_MS =
  (PEER_ADMISSION_LIMITS.bucketCapacity /
    PEER_ADMISSION_LIMITS.refillPerSecond) *
  1000;

/**
 * A token bucket's level, brought forward to `now`.
 *
 * Shared with the sender-side pacer in `peer-send.ts` so the two sides
 * cannot drift: a sender that models the receiver's limit with different
 * arithmetic would refuse sends the receiver would have taken, or let
 * through sends it drops.
 *
 * Elapsed time is floored at zero. The callers pass a monotonic clock, but
 * a caller that passes a wall clock must not be handed *more* than the
 * capacity by a backward step.
 *
 * 日本語
 * トークンバケットの残量を `now` 時点まで進めた値を返す。
 *
 * 送信側のペース制御（`peer-send.ts`）と共有しているので、双方がずれることはない: 受信側の制限を
 * 異なる計算式でモデル化した送信者は、受信側が受け付けたはずの送信を拒否したり、受信側が捨てる送信を
 * 通してしまったりする。
 *
 * 経過時間は 0 未満にならないよう切り上げる。呼び出し側は単調時計（monotonic clock）を渡すが、
 * 壁時計（wall clock）を渡す呼び出し側でも、時刻が逆行したことで容量 *以上* を与えてはならない。
 * 【補足】計算: min(容量, 残量 + 経過秒 × 補充レート)。
 */
export function refillBucket(
  tokens: number,
  lastRefill: number,
  now: number,
  capacity: number,
  perSecond: number,
): number {
  const elapsedSeconds = Math.max(0, now - lastRefill) / 1000;
  return Math.min(capacity, tokens + elapsedSeconds * perSecond);
}

/** A bucket has something to spend only at a whole token. （バケットはトークンが丸 1 個以上あるときだけ消費できる） */
export function hasToken(tokens: number): boolean {
  return tokens >= 1;
}

// 【補足】単調時計の差と壁時計の差の大きい方で判定する（スリープ復帰後も正しく期限切れにするため。
// 理由は PeerAdmission コンストラクタ内のコメント参照）。
/** Whether a remembered body is still inside the shared repeat window. （記録済みの本文が、まだ共通の重複判定の時間窓内にあるか） */
export function isBodyWithinWindow(
  at: number,
  atWall: number,
  now: number,
  wallNow: number,
  windowMs: number,
): boolean {
  return Math.max(now - at, wallNow - atWall) < windowMs;
}

/**
 * A sender's meter.
 *
 * The body is kept as a digest rather than as itself: a frame may carry a
 * megabyte, and remembering the last one for each of 256 senders would be
 * a quarter of a gigabyte held to answer a question that only needs
 * "same or not". A digest collision would drop one message as a repeat,
 * and the sender is told; the memory is not worth the difference.
 *
 * 日本語
 * 送信者ごとの計量器。
 *
 * 本文はそのままではなくダイジェスト（ハッシュ値）として保持する: 1 フレームは最大 1 MB になり得て、
 * 256 送信者それぞれの直近の本文を覚えると 256 MB を保持することになるが、答えたい問いは
 * 「同じか否か」だけだ。ダイジェストの衝突が起きれば 1 件が重複として捨てられ、送信者にはそれが
 * 通知される。その差のためにメモリを使う価値はない。
 * 【注意: 実装との差異】この JSDoc は「A sender's meter（送信者ごとの計量器）」で始まるが、付いているのは
 * 受け入れた本文 1 件分の記録である AdmittedBody インターフェースであり、計量器本体は下の SenderMeter。
 * 本文のダイジェスト化の説明は AdmittedBody.hash に当てはまる。
 */
interface AdmittedBody {
  messageId: string | undefined;
  hash: string;
  at: number;
  atWall: number;
}

// 【補足】送信者 1 人分の計量状態: トークン残量、最終補充時刻、重複判定用の本文記録。
interface SenderMeter {
  tokens: number;
  lastRefill: number;
  /**
   * Bodies admitted inside the dedup window, in arrival order.
   *
   * The gate can roll back admitted messages in any order, so one previous
   * slot is not enough. The latest record is the duplicate baseline; older
   * records remain only long enough to become the baseline if a later
   * undelivered message is removed.
   *
   * 日本語
   * 重複判定の時間窓内に受け入れた本文の記録（到着順）。
   *
   * ゲートは受け入れたメッセージを任意の順序でロールバックし得るので、直前 1 件分の枠では足りない。
   * 最新の記録が重複判定の基準になる。古い記録は、それより後の未配送メッセージが取り除かれたときに
   * 基準へ繰り上がれる間だけ残しておく。
   */
  bodies: AdmittedBody[];
}

// 【補足】admit() への入力。
export interface AdmissionRequest {
  /**
   * Stable identity for the sender. The frame's `from` when it gave one,
   * otherwise what the transport established — see `peerSenderKey`.
   *
   * 日本語
   * 送信者の安定した識別子。フレームが `from` を持っていればそれ、なければトランスポート層で
   * 確定した値 — `peerSenderKey` を参照。
   */
  senderKey: string;
  body: string;
  /** Message identity used to roll back this exact admission. （この受け入れをピンポイントでロールバックするためのメッセージ ID） */
  messageId?: string;
  /**
   * Skip the duplicate check. Set for this session's own processes and
   * for trusted controllers; the buckets still apply.
   *
   * 日本語
   * 重複チェックを省略する。このセッション自身のプロセスと信頼済みコントローラーに対して設定する。
   * バケット（レート制限）は引き続き適用される。
   */
  exemptFromDedup?: boolean;
}

// 【補足】admit() の結果。`admitted` を判別子とする判別共用体で、拒否時だけ `reason` を持つ。
export type AdmissionVerdict =
  | { admitted: true }
  | { admitted: false; reason: 'rate-limited' | 'duplicate' };

// 【補足】コンストラクタのオプション。時計を注入可能にしているのはテストで時刻を制御するため。
export interface PeerAdmissionOptions {
  /** Injectable monotonic clock. Production uses `performance.now()`. （注入可能な単調時計。本番は `performance.now()`） */
  now?: () => number;
  /**
   * Injectable wall clock, read only for the repeat window. Production
   * uses `Date.now()`.
   *
   * 日本語
   * 注入可能な壁時計。重複判定の時間窓にだけ使う。本番は `Date.now()`。
   */
  wallNow?: () => number;
  limits?: Partial<PeerAdmissionLimits>;
}

/**
 * Per-session meter. In memory only, like the hold buffer: a rate limit
 * describes a conversation in progress, and there is no conversation to
 * carry across a restart.
 *
 * 日本語
 * セッション単位の計量器。保留バッファと同じくメモリ上のみで保持する: レート制限は進行中の会話を
 * 表すものであり、再起動をまたいで引き継ぐ会話は存在しないからである。
 * 【補足】InboundGate（inbound-gate.ts）が 1 インスタンスを保持し、受信メッセージごとに admit() を呼ぶ。
 */
export class PeerAdmission {
  private readonly now: () => number;
  private readonly wallNow: () => number;
  private readonly limits: PeerAdmissionLimits;
  private readonly senders = new Map<string, SenderMeter>();
  private globalTokens: number;
  private globalRefill: number;

  constructor(options: PeerAdmissionOptions = {}) {
    // The buckets run on performance.now(), not Date.now(): a wall-clock
    // step would either hand a flooding peer a full bucket or freeze a
    // well-behaved one out for as long as the step, and neither is about
    // how fast it is actually sending. The repeat window cannot: a
    // monotonic clock does not tick across a system suspend, so a re-send
    // after a resume would be judged against only the seconds the machine
    // was awake. There the larger of the wall and monotonic deltas is
    // what counts — the same max the hold buffer's `ageOf` takes. A
    // forward wall step can then admit one repeat, which the
    // still-monotonic buckets bound.
    //
    // 日本語
    // バケットは Date.now() ではなく performance.now() で動かす: 壁時計が飛ぶと、洪水を起こしている
    // ピアに満タンのバケットを与えるか、行儀のよいピアを飛んだ時間だけ締め出すかのどちらかになり、
    // どちらも実際の送信速度とは無関係だからだ。重複判定の時間窓はそうはいかない: 単調時計はシステムの
    // サスペンド中は進まないので、復帰後の再送はマシンが起きていた秒数だけで判定されてしまう。そこでは
    // 壁時計と単調時計の差分の大きい方を採用する — 保留バッファの `ageOf` と同じ max の取り方だ。
    // 壁時計が前に飛ぶと重複が 1 件通り得るが、それは単調時計のままのバケットが抑える。
    // 【補足】`options.limits` で一部だけ上書きできるよう、スプレッド構文で既定値とマージしている。
    this.now = options.now ?? (() => performance.now());
    this.wallNow = options.wallNow ?? (() => Date.now());
    this.limits = { ...PEER_ADMISSION_LIMITS, ...options.limits };
    this.globalTokens = this.limits.globalBucketCapacity;
    this.globalRefill = this.now();
  }

  /**
   * Whether this message may go on to the gate's policy.
   *
   * The order matters. The global bucket is checked first, so a flood
   * that rotates `from` is stopped before it can mint a meter per name.
   * The duplicate check comes before the sender's bucket is charged: a
   * repeat should not also cost the sender the allowance it would need to
   * say something new. Nothing is charged unless every check passes.
   *
   * 日本語
   * このメッセージがゲートのポリシー判定へ進んでよいかを判定する。
   *
   * 順序が重要である。グローバルバケットを最初に確認するので、`from` をすり替える洪水は、
   * 名前ごとに計量器を作らせる前に止められる。重複チェックは送信者のバケットを消費する前に行う:
   * 繰り返しのせいで、新しいことを言うのに必要な枠まで送信者が失うべきではないからだ。
   * すべてのチェックを通過しない限り、何も消費しない。
   * 【補足】手順: (1) グローバルバケット補充・残量確認 → (2) 送信者の計量器を取得（LRU 更新）
   * → (3) 時間窓外の本文記録を除去 → (4) 直前の本文ハッシュと一致なら duplicate
   * → (5) 送信者バケット補充・残量確認 → (6) 両バケットから 1 消費し、本文記録を追加して admitted。
   */
  admit(request: AdmissionRequest): AdmissionVerdict {
    const now = this.now();
    const wallNow = this.wallNow();

    this.globalTokens = refillBucket(
      this.globalTokens,
      this.globalRefill,
      now,
      this.limits.globalBucketCapacity,
      this.limits.globalRefillPerSecond,
    );
    this.globalRefill = now;
    if (!hasToken(this.globalTokens)) {
      debugLogger.debug(
        `dropping a peer message from ${request.senderKey}: every sender combined is over the rate limit`,
      );
      return { admitted: false, reason: 'rate-limited' };
    }

    const meter = this.trackSender(request.senderKey, now);

    meter.bodies = meter.bodies.filter((record) =>
      isBodyWithinWindow(
        record.at,
        record.atWall,
        now,
        wallNow,
        this.limits.dedupWindowMs,
      ),
    );

    const bodyHash = request.exemptFromDedup
      ? undefined
      : hashBody(request.body);
    // 【補足】`at(-1)` は配列の末尾要素（空なら undefined）。比較するのは直前 1 件だけで、
    // A→B→A のような交互の繰り返しは重複扱いにならない。
    const lastBody = meter.bodies.at(-1);
    if (bodyHash !== undefined && lastBody?.hash === bodyHash) {
      debugLogger.debug(
        `dropping a peer message from ${request.senderKey}: identical to its previous message`,
      );
      return { admitted: false, reason: 'duplicate' };
    }

    meter.tokens = refillBucket(
      meter.tokens,
      meter.lastRefill,
      now,
      this.limits.bucketCapacity,
      this.limits.refillPerSecond,
    );
    meter.lastRefill = now;
    if (!hasToken(meter.tokens)) {
      debugLogger.debug(
        `dropping a peer message from ${request.senderKey}: over its rate limit`,
      );
      return { admitted: false, reason: 'rate-limited' };
    }

    this.globalTokens -= 1;
    meter.tokens -= 1;
    if (bodyHash !== undefined) {
      meter.bodies.push({
        messageId: request.messageId,
        hash: bodyHash,
        at: now,
        atWall: wallNow,
      });
    }
    return { admitted: true };
  }

  /** How many senders are metered right now. For tests and diagnostics. （現在計量中の送信者数。テストと診断用） */
  trackedSenderCount(): number {
    return this.senders.size;
  }

  /**
   * Undo the repeat record `body` left when it was admitted, leaving the
   * bucket alone.
   *
   * The gate calls this wherever it settles an admitted message as
   * anything other than delivered or held — a full input queue, a
   * standing refusal, a hold buffer with no room, a shutdown, a session
   * swap. In every one of those the far model never saw the message, so a
   * `duplicate` verdict on the sender's honest retry would assert
   * something false: that identical content is already over there. The
   * retry then meets the repeat check it would have met had this message
   * never arrived.
   *
   * Removes only this message's record. A later admitted message remains
   * the duplicate baseline, and the body admitted before this one keeps
   * the protection it earned if it becomes the latest remaining record.
   *
   * The token stays spent. It is the only bound on how often a peer can
   * make the receiver attempt, and fail, a delivery.
   *
   * 日本語
   * 受け入れ時に `body` が残した重複判定用の記録を取り消す。バケットには触れない。
   *
   * ゲートは、受け入れたメッセージを「配送済み」「保留」以外の結果で決着させたとき — 入力キューが
   * 満杯、恒常的な拒否、保留バッファに空きなし、シャットダウン、セッションの切り替え — に必ずこれを
   * 呼ぶ。いずれの場合も相手のモデルはメッセージを見ていないので、送信者の正直な再試行に `duplicate`
   * 判定を下すと「同一内容がすでに向こうにある」という誤った主張になる。再試行は、このメッセージが
   * 届かなかった場合と同じ重複チェックを受けることになる。
   *
   * 取り除くのはこのメッセージの記録だけ。後で受け入れたメッセージは引き続き重複判定の基準であり、
   * これより前に受け入れた本文は、残った最新の記録になれば、得ていた保護をそのまま保つ。
   *
   * トークンは消費されたままにする。ピアが受信側に配送を試みさせ失敗させる頻度を制限する唯一の手段だからだ。
   * 【補足】呼び出し元: inbound-gate.ts の InboundGate（ロールバック処理）。
   */
  forgetBody(senderKey: string, body: string, messageId?: string): void {
    const meter = this.senders.get(senderKey);
    if (meter === undefined) return;
    const bodyHash = hashBody(body);
    for (let index = meter.bodies.length - 1; index >= 0; index -= 1) {
      const record = meter.bodies[index];
      if (
        record?.hash === bodyHash &&
        (messageId === undefined || record.messageId === messageId)
      ) {
        meter.bodies.splice(index, 1);
      }
    }
  }

  // 【補足】ID は canonicalizeMsgId（peer-frames.ts）で正規化してから比較する。
  /** Undo every repeat record owned by one admitted message. （受け入れた 1 メッセージに属する重複判定用の記録をすべて取り消す） */
  forgetMessage(senderKey: string, messageId: string): void {
    const meter = this.senders.get(senderKey);
    if (meter === undefined) return;
    const canonicalId = canonicalizeMsgId(messageId);
    meter.bodies = meter.bodies.filter(
      (record) =>
        record.messageId === undefined ||
        canonicalizeMsgId(record.messageId) !== canonicalId,
    );
  }

  /** Start a fresh per-session conversation without replacing the gate. （ゲートを作り直さずに、セッション単位の会話状態を初期化する） */
  reset(): void {
    this.senders.clear();
    this.globalTokens = this.limits.globalBucketCapacity;
    this.globalRefill = this.now();
  }

  /**
   * The meter for `key`, creating one and making room if needed.
   *
   * The map is an LRU: a hit is re-inserted so iteration order is
   * least-recently-seen first. When it is full, a meter whose bucket has
   * refilled completely goes first — it is not limiting anyone, so
   * forgetting it changes no verdict except that its last body is
   * forgotten too, which can admit one repeat. Losing a repeat check is
   * the right thing to trade for a bounded map; losing a *bucket* that is
   * currently holding a flood back is not, which is why a full bucket is
   * preferred over a merely old one.
   *
   * 日本語
   * `key` に対応する計量器を返す。無ければ作成し、必要なら空きを作る。
   *
   * この Map は LRU として扱う: ヒットしたら入れ直すので、反復順は「最も長く見ていない順」になる。
   * 満杯のときは、バケットが完全に回復した計量器を優先して追い出す — それは誰も制限していないので、
   * 忘れても判定は変わらない。例外は最後の本文も忘れることで、重複が 1 件通り得る。重複チェックを
   * 1 つ失うことは Map のサイズを有限に保つ代償として妥当だが、いま洪水を抑えている *バケット* を
   * 失うのは妥当ではない。だから単に古いだけのものより、満タンのバケットを優先して追い出す。
   * 【補足】JS の Map は挿入順で反復されるため、delete→set で末尾に移すと LRU を実現できる
   * （Java の LinkedHashMap(accessOrder=true) に相当）。満タンのものが無ければ最古（先頭）を追い出す。
   */
  private trackSender(key: string, now: number): SenderMeter {
    const existing = this.senders.get(key);
    if (existing !== undefined) {
      this.senders.delete(key);
      this.senders.set(key, existing);
      return existing;
    }

    const limit = Math.max(1, this.limits.maxTrackedSenders);
    while (this.senders.size >= limit) {
      let victim: string | undefined;
      for (const [candidate, meter] of this.senders) {
        const level = refillBucket(
          meter.tokens,
          meter.lastRefill,
          now,
          this.limits.bucketCapacity,
          this.limits.refillPerSecond,
        );
        if (level >= this.limits.bucketCapacity) {
          victim = candidate;
          break;
        }
      }
      victim ??= this.senders.keys().next().value;
      if (victim === undefined) break;
      this.senders.delete(victim);
    }

    const fresh: SenderMeter = {
      tokens: this.limits.bucketCapacity,
      lastRefill: now,
      bodies: [],
    };
    this.senders.set(key, fresh);
    return fresh;
  }
}

/** The digest a body is remembered by; see `SenderMeter`. （本文を記憶する際のダイジェスト〔SHA-256 の 16 進〕。`SenderMeter` 参照） */
export function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}
