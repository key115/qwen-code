/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Telling people about dropped messages without becoming the flood.
 *
 * A message the admission meter turns away has two audiences. The sender
 * has to learn that its message is not coming back — silence reads
 * exactly like "delivered and ignored", and a model that cannot tell the
 * two apart re-sends. The receiving user has to learn that something is
 * hammering their session, or the only symptom is a session that feels
 * busy.
 *
 * Both are reports about a flood, so neither may scale with it. A receipt
 * is itself an outbound connection competing for the same ceiling that
 * carries the receipts of legitimate messages, and a transcript notice
 * per drop would push the user's own work off the screen faster than the
 * flood would.
 *
 * So both are folded. A sender hears immediately the first time, then at
 * most once every few seconds, with the ids it missed listed in the one
 * receipt; the user is told once a minute per sender, with a count of
 * what was suppressed. Both are also capped globally, because a flood
 * that rotates its `from` would otherwise mint a fresh budget per name.
 *
 * Receipts are best-effort: over the global budget they wait for the
 * next window rather than going out at once — a drop noted under someone
 * else's flood is still owed its answer — and a session that closes
 * first may never send them. The sender is already being told to stop,
 * and the budget exists precisely because more receipts would not help.
 *
 * 日本語
 * 破棄したメッセージについて、自分が洪水（flood）にならないように関係者へ知らせる。
 *
 * 受け入れ計量（admission meter）が拒否したメッセージには 2 種類の聞き手がいる。送信者は、自分の
 * メッセージが戻ってこないことを知る必要がある — 沈黙は「配送されたが無視された」とまったく同じに見え、
 * 両者を区別できないモデルは再送する。受信側のユーザーは、何かがセッションを叩き続けていることを知る
 * 必要がある。そうでなければ症状は「なんだかセッションが忙しい」だけになる。
 *
 * どちらも洪水についての報告なので、どちらも洪水に比例して増えてはならない。受領通知（receipt）は
 * それ自体が送信接続であり、正当なメッセージの受領通知を運ぶのと同じ上限を奪い合う。破棄 1 件ごとの
 * トランスクリプト通知は、洪水そのものより速くユーザー自身の作業を画面外へ押し出してしまう。
 *
 * そこで両方を集約（fold）する。送信者には初回は即座に、その後は数秒に 1 回まで、取りこぼした ID を
 * 1 つの受領通知にまとめて知らせる。ユーザーには送信者ごとに 1 分に 1 回、抑制した件数付きで知らせる。
 * どちらにも全体の上限もある。`from` をすり替える洪水が、名前ごとに新しい予算を得てしまうのを防ぐためだ。
 *
 * 受領通知はベストエフォート（best-effort）である: 全体予算を超えたものは即座には送らず次の時間窓を待つ —
 * 他人の洪水に巻き込まれて記録された破棄にも答えは返すべきだ — そして先に閉じたセッションは送らずに
 * 終わることもある。送信者にはすでに止まるよう伝えており、予算があるのはまさに受領通知を増やしても
 * 役に立たないからだ。
 *
 * 【補足】このファイルの役割: 送信者向け受領通知を間引く DropReceiptCoalescer と、ユーザー向け通知を
 * 間引く DropNoticeThrottle の 2 クラスを提供する。どちらも packages/cli/src/peerMessaging/peer-messaging.ts
 * で生成され、inbound-gate.ts の InboundGate が rate-limited / duplicate / queue-full で破棄したときに
 * InboundGateOptions の reportDropped / onDropped（peer-messaging.ts で結線）経由で note() が呼ばれる。
 * 破棄理由は peer-admission.ts の PeerDropReason。
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import type { PeerDropReason } from './peer-admission.js';
import {
  MAX_SENDER_KEY_CHARS,
  peerSenderKey,
  type PeerOrigin,
} from './inbound-gate.js';
import {
  MAX_DROPPED_MSG_IDS,
  MAX_RETAINED_REPLY_TOKEN_CHARS,
  type PeerUserFrame,
} from './peer-frames.js';

const debugLogger = createDebugLogger('PEER_DROP_REPORTS');

/**
 * The period both budgets are measured over, and the gap after which a
 * sender earns another immediate receipt.
 *
 * 日本語
 * 2 つの予算を測る期間（時間窓）であり、送信者が再び即時の受領通知を得られるまでの間隔でもある（60 秒）。
 */
export const DROP_REPORT_WINDOW_MS = 60_000;

/**
 * How long a batch waits for more drops before it is sent.
 *
 * Long enough that a burst lands in one receipt, short enough that a
 * sender blocked on the answer is not left guessing.
 *
 * 日本語
 * バッチ（まとめ送り）が、送信前に追加の破棄を待つ時間（5 秒）。
 *
 * バーストが 1 つの受領通知に収まる程度には長く、答えを待って止まっている送信者を
 * 迷わせない程度には短い。
 */
export const DROP_RECEIPT_TRAIL_MS = 5_000;

/** How long `flush` waits for in-flight receipts at shutdown. （シャットダウン時に `flush` が送信中の受領通知を待つ時間） */
export const DROP_FLUSH_BOUND_MS = 500;

/**
 * How long a receipt may be held back by a spent budget before it is
 * abandoned.
 *
 * A deferred receipt is not just late news: the sender turns a
 * `rate-limited` one into a live throttle on itself. Past this the
 * receiver's own bucket has long since refilled, so the receipt would
 * make an innocent sender pace itself against a wall that is no longer
 * there. Comfortably above one trail plus one window, which is the
 * longest an ordinary deferral takes.
 *
 * 日本語
 * 予算切れで保留された受領通知を、あきらめるまで保持してよい時間。
 *
 * 保留された受領通知は単なる遅いニュースではない: 送信者は `rate-limited` の受領通知を、自分自身への
 * 実際のスロットリングに変える。この時間を過ぎると受信側のバケットはとっくに回復しており、受領通知は
 * 無実の送信者に、もう存在しない壁に合わせて送信ペースを落とさせてしまう。値は「trail 1 回 + 時間窓 1 回」
 * （通常の保留にかかる最長時間）を十分に上回る（120 秒）。
 */
export const MAX_DEFERRED_RECEIPT_AGE_MS = 2 * DROP_REPORT_WINDOW_MS;

/**
 * Receipts `flush` starts at once.
 *
 * Each one is an outbound connection, and the close path fires its own
 * burst of corrective receipts straight afterwards against a shared
 * ceiling that must stay above `MAX_HELD_MESSAGES`. Draining in slices
 * keeps that headroom instead of occupying it.
 *
 * 日本語
 * `flush` が同時に開始する受領通知の数。
 *
 * 1 件ごとが送信接続であり、クローズ処理はその直後に独自の訂正用受領通知のバーストを、
 * `MAX_HELD_MESSAGES` を上回っていなければならない共有上限に対して発射する。小分けに流すことで、
 * その余裕を占有せずに残しておける。
 */
export const FLUSH_CONCURRENCY = 8;

/** Most dropped-receipts sent per window, across every sender. （時間窓あたりに送る破棄の受領通知の最大数〔全送信者合計〕） */
export const MAX_DROP_RECEIPTS_PER_WINDOW = 40;

/** Most drop notices shown to the user per window, across every sender. （時間窓あたりにユーザーへ表示する破棄通知の最大数〔全送信者合計〕） */
export const MAX_DROP_NOTICES_PER_WINDOW = 20;

/** Most (sender, reason) pairs either reporter tracks at once. （各レポーターが同時に追跡する〔送信者, 理由〕の組の最大数） */
export const MAX_DROP_REPORT_KEYS = 256;

/**
 * What a receipt needs to reach its sender, and nothing else.
 *
 * Deliberately not the frame. A waiting batch outlives the drop by the
 * trail, and longer while the budget is spent; holding the whole frame
 * would pin up to a megabyte of the rejected message per waiting sender,
 * so a flood the meter turned away would live on in the heap of the
 * session that turned it away. The digest in `SenderMeter` exists for the
 * same reason.
 *
 * 日本語
 * 受領通知を送信者に届けるのに必要なもの。それ以外は含めない。
 *
 * 意図的にフレーム全体ではない。待機中のバッチは破棄から trail 分、予算切れの間はさらに長く生き残る。
 * フレーム全体を保持すると、待機中の送信者 1 人あたり最大 1 MB の拒否メッセージを掴んだままになり、
 * 計量が追い返した洪水が、追い返したセッションのヒープ上で生き続けてしまう。`SenderMeter` の
 * ダイジェストも同じ理由で存在する。
 * 【補足】`Pick<T, K>` は型 T から指定プロパティ K だけを取り出した型を作るユーティリティ型。
 */
export type DropReceiptTarget = Pick<
  PeerUserFrame,
  'msgId' | 'from' | 'replyToken'
>;

// 【補足】送信コールバック（DropReceiptCoalescer のコンストラクタ引数 send）に渡す受領通知 1 件分。
export interface DroppedReceipt {
  /** The message the receipt is addressed for: the first of the batch. （この受領通知の宛先となるメッセージ: バッチの最初の 1 件） */
  frame: DropReceiptTarget;
  reason: PeerDropReason;
  /** Later ids folded into this receipt; empty for an immediate one. （この受領通知にまとめた後続の ID。即時のものでは空） */
  droppedMsgIds: string[];
}

// 【補足】（送信者, 理由）ごとのバッチ状態。
interface ReceiptBatch {
  lastImmediateAt: number;
  /** The first drop still waiting, whose id addresses the receipt. （まだ待機中の最初の破棄。その ID が受領通知の宛先になる） */
  frame: DropReceiptTarget | undefined;
  reason: PeerDropReason | undefined;
  /** When that first drop was noted, for the deferral's age bound. （その最初の破棄を記録した時刻。保留期限の判定用） */
  firstNotedAt: number;
  /** Ids of the drops after the first. （最初以降の破棄の ID） */
  ids: string[];
  pending: number;
  timer: NodeJS.Timeout | undefined;
  /**
   * Evicted from the table, so nothing tracks it any more. It must not
   * re-arm: `flush` and `dispose` iterate the table, so a timer on a
   * batch that left it would outlive both.
   *
   * 日本語
   * テーブルから追い出され、もう何からも追跡されていない。タイマーを再設定してはならない:
   * `flush` と `dispose` はテーブルを走査するので、テーブルを離れたバッチのタイマーは両方より長生きしてしまう。
   */
  detached: boolean;
}

// 【補足】フレームから受領通知の宛先情報だけを取り出す。replyToken は長すぎなければ保持する
// （長すぎるトークンを保持し続けないため）。
function receiptTargetOf(
  frame: PeerUserFrame,
  from: string,
): DropReceiptTarget {
  return {
    msgId: frame.msgId,
    from,
    ...(frame.replyToken !== undefined &&
    frame.replyToken.length <= MAX_RETAINED_REPLY_TOKEN_CHARS
      ? { replyToken: frame.replyToken }
      : {}),
  };
}

export interface DropReceiptCoalescerOptions {
  /** Injectable clock. Production uses `performance.now()`. （注入可能な時計。本番は `performance.now()`） */
  now?: () => number;
  /** Override for tests; production uses {@link DROP_RECEIPT_TRAIL_MS}. （テスト用の上書き。本番は {@link DROP_RECEIPT_TRAIL_MS}） */
  trailMs?: number;
}

/**
 * Folds a burst of drops from one sender into few receipts.
 *
 * Keyed by (reply address, reason): a sender being rate-limited and the
 * same sender repeating itself are two different things to say, and a
 * sender with no reply address has nowhere to hear either.
 *
 * 日本語
 * 1 送信者からの破棄のバーストを、少数の受領通知にまとめる。
 *
 * キーは（返信アドレス, 理由）: レート制限されている送信者と、同じ送信者が繰り返していることは
 * 別々に伝えるべきことであり、返信アドレスの無い送信者にはどちらも届ける先が無い。
 * 【注意: 実装との差異】実際のキーは note() 内で `peerSenderKey(frame, origin)` + NUL + reason で作られる。
 * peerSenderKey（inbound-gate.ts）は `peer:<from>`・`own:<from>`・`controller:<id>` の形式なので、
 * 通常のピアでは返信アドレスに対応するが、厳密には「返信アドレス」そのものではなく送信者キーである
 * （コントローラーは返信アドレスではなく権限 ID 単位でまとめられる）。
 * 【補足】動作の概要: 時間窓内の最初の破棄は即時に受領通知を送り、以降はバッチに溜めて trail（5 秒）後に
 * まとめて送る。全体予算（40 件/60 秒）切れなら次の窓まで再待機する。
 */
export class DropReceiptCoalescer {
  private readonly now: () => number;
  private readonly trailMs: number;
  private readonly batches = new Map<string, ReceiptBatch>();
  private windowStartedAt: number;
  private sentInWindow = 0;
  private disposed = false;
  /**
   * Receipts already handed to the transport. `flush` waits on these too:
   * one started from the immediate path is exactly as easy to cut off
   * mid-write as one it starts itself.
   *
   * 日本語
   * すでにトランスポートへ渡した受領通知。`flush` はこれらも待つ: 即時経路で開始したものも、
   * flush 自身が開始したものとまったく同様に書き込み途中で切断され得るからだ。
   */
  private readonly inFlight = new Set<Promise<void>>();

  // 【補足】`private readonly send` はコンストラクタ引数で宣言されるフィールド（parameter property）。
  // send は実際に受領通知を書き込むコールバック（同期 or Promise を返す）。
  constructor(
    private readonly send: (receipt: DroppedReceipt) => Promise<void> | void,
    options: DropReceiptCoalescerOptions = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.trailMs = options.trailMs ?? DROP_RECEIPT_TRAIL_MS;
    this.windowStartedAt = this.now();
  }

  /** Record a drop. Sends now, or joins the batch already waiting. （破棄を記録する。即座に送るか、待機中のバッチに加える） */
  note(frame: PeerUserFrame, origin: PeerOrigin, reason: PeerDropReason): void {
    if (this.disposed) return;
    // No reply address, no receipt. Nothing is lost that could have been
    // delivered: a sender that gave no `from` cannot be told anything.
    //
    // 日本語
    // 返信アドレスが無ければ受領通知も無い。届けられたはずのものは何も失われない:
    // `from` を示さなかった送信者には何も伝えようがないからだ。
    const replyAddress = frame.from?.slice(0, MAX_SENDER_KEY_CHARS);
    if (!replyAddress) return;

    const now = this.now();
    const batch = this.touch(`${peerSenderKey(frame, origin)}\u0000${reason}`);

    // The first drop in a window answers at once — a sender that has just
    // started overrunning should learn immediately, while it can still
    // stop. After that the trailing batch is what answers, so a sender
    // that keeps going costs one receipt per trail rather than one per
    // message. When the window's receipt budget is spent, the immediate
    // answer is deferred to the trailing batch instead of discarded: the
    // drop it answers may be a legitimate message caught in someone
    // else's flood, and its sender is still owed the receipt.
    //
    // 日本語
    // 時間窓内の最初の破棄には即座に答える — 送りすぎ始めたばかりの送信者は、まだ止まれるうちに
    // すぐ知るべきだ。その後は後続のバッチが答えるので、送り続ける送信者のコストはメッセージごとではなく
    // trail ごとに受領通知 1 件で済む。時間窓の受領通知予算を使い切っているときは、即時の答えを捨てずに
    // 後続のバッチへ回す: それが答える破棄は、他人の洪水に巻き込まれた正当なメッセージかもしれず、
    // その送信者には依然として受領通知を返す義務がある。
    // 【補足】即時送信の条件: バッチが空 かつ 前回の即時送信から 60 秒以上経過 かつ 全体予算に余裕あり。
    if (
      batch.pending === 0 &&
      now - batch.lastImmediateAt >= DROP_REPORT_WINDOW_MS &&
      !this.budgetSpent(now)
    ) {
      batch.lastImmediateAt = now;
      ignore(
        this.dispatch({
          frame: receiptTargetOf(frame, replyAddress),
          reason,
          droppedMsgIds: [],
        }),
      );
      return;
    }

    // 【補足】バッチに追加: 最初の 1 件ならそれを宛先にしてタイマーを設定し、2 件目以降は ID を
    // MAX_DROPPED_MSG_IDS 件まで溜める（件数 pending は上限なしで数える）。
    batch.pending += 1;
    if (batch.frame === undefined) {
      batch.frame = receiptTargetOf(frame, replyAddress);
      batch.reason = reason;
      batch.firstNotedAt = now;
      this.arm(batch);
    } else if (batch.ids.length < MAX_DROPPED_MSG_IDS) {
      batch.ids.push(frame.msgId);
    }
  }

  /**
   * Wait one trail, then try to send. Never on a detached batch: nothing
   * would clear the timer afterwards.
   *
   * 日本語
   * trail 1 回分待ってから送信を試みる。切り離された（detached）バッチには決して設定しない:
   * その後でタイマーを解除するものが何も無いからだ。
   */
  private arm(batch: ReceiptBatch): void {
    if (batch.detached || batch.timer !== undefined) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      ignore(this.sendBatch(batch));
    }, this.trailMs);
    // A session with a batch waiting should still be able to exit; the
    // close path flushes what is left.
    //
    // 日本語
    // バッチが待機中でもセッションは終了できるべきである。残りはクローズ処理が flush する。
    // 【補足】unref() したタイマーは Node.js のイベントループを生かし続けない（これだけが残っていても
    // プロセスは終了できる）。`?.()` は unref が無い環境（テストの偽タイマー等）への備え。
    batch.timer.unref?.();
  }

  /**
   * Send every batch still waiting, giving them at most `boundMs`.
   *
   * Called before the socket goes away. A receipt still in flight when
   * the process exits is a receipt the sender never receives, and a
   * sender left waiting on one cannot tell a drop from a delivery.
   *
   * 日本語
   * 待機中のバッチをすべて送る。ただし最大 `boundMs` までしか待たない。
   *
   * ソケットが閉じられる前に呼ばれる。プロセス終了時にまだ送信中の受領通知は送信者に届かず、
   * それを待たされた送信者は破棄と配送を区別できない。
   * 【補足】手順: (1) 全タイマーを止め、未送信分があるバッチを集める (2) boundMs 後に resolve する
   * deadline を用意 (3) FLUSH_CONCURRENCY 件ずつ強制送信（予算・期限を無視）
   * (4) 「全送信完了（既存の inFlight を含む）」と deadline の早い方まで待つ（Promise.race）。
   */
  async flush(boundMs = DROP_FLUSH_BOUND_MS): Promise<void> {
    const waiting: ReceiptBatch[] = [];
    for (const batch of this.batches.values()) {
      if (batch.timer !== undefined) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
      if (batch.pending > 0) waiting.push(batch);
    }

    let overdue = false;
    const deadline = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, boundMs);
      timer.unref?.();
    });
    void deadline.then(() => {
      overdue = true;
    });

    // In slices: each receipt is an outbound connection, and the close
    // path fires its own corrective burst straight after this against a
    // ceiling that has to stay above the hold buffer's size.
    //
    // 日本語
    // 小分けに送る: 受領通知 1 件ごとが送信接続であり、クローズ処理はこの直後に独自の訂正用バーストを、
    // 保留バッファのサイズを上回っていなければならない上限に対して発射するからだ。
    // 【補足】`(async () => { ... })()` は即時実行の非同期関数（IIFE）で、その Promise を draining に保持する。
    const draining = (async () => {
      for (let at = 0; at < waiting.length; at += FLUSH_CONCURRENCY) {
        if (overdue) return;
        const slice = waiting.slice(at, at + FLUSH_CONCURRENCY);
        const sends = slice
          // Forced: the budget bounds how loud this session is while it is
          // running, and it is not running after this. The senders still
          // owed a receipt are the ones the same budget silenced.
          //
          // 日本語
          // 強制送信: 予算はセッションが稼働中にどれだけ騒がしくてよいかを制限するもので、この後セッションは
          // もう稼働しない。受領通知をまだ受け取るべき送信者は、まさに同じ予算で黙らされた者たちだ。
          .map((batch) => this.sendBatch(batch, true))
          .filter((value): value is Promise<void> => value instanceof Promise);
        if (sends.length > 0) await Promise.allSettled(sends);
      }
    })();

    await Promise.race([
      Promise.allSettled([draining, ...this.inFlight]),
      deadline,
    ]);
  }

  /** Drop every timer and forget every batch. （すべてのタイマーを解除し、すべてのバッチを破棄する） */
  dispose(): void {
    this.disposed = true;
    for (const batch of this.batches.values()) {
      if (batch.timer !== undefined) clearTimeout(batch.timer);
      batch.timer = undefined;
      batch.detached = true;
    }
    this.batches.clear();
  }

  // 【補足】バッチを送信する。force=true（flush 時）は期限切れ・予算切れの判定を無視する。
  // 期限切れなら破棄、予算切れならタイマーを再設定して次の窓を待ち、それ以外はバッチを空にして dispatch する。
  private sendBatch(batch: ReceiptBatch, force = false): Promise<void> | void {
    if (this.disposed) return;
    const frame = batch.frame;
    const reason = batch.reason;
    if (frame === undefined || reason === undefined) {
      batch.pending = 0;
      batch.ids = [];
      if (batch.timer !== undefined) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
      return;
    }
    const now = this.now();
    const age = now - batch.firstNotedAt;
    if (!force && age >= MAX_DEFERRED_RECEIPT_AGE_MS) {
      // Too old to be worth holding. Nothing here decides how much of a
      // late receipt still applies: the ids it names are always worth
      // settling, since a sender left in silence cannot tell a drop from
      // a delivery that was ignored. The one part that does go stale —
      // the throttle a `rate-limited` receipt implies — is judged on the
      // sending side, which knows when it wrote each message. The close
      // path forces these out regardless, because there the sender is
      // about to lose its only chance at any answer.
      //
      // 日本語
      // 古すぎて保持する価値がない。遅れた受領通知のどこまでが今も有効かをここで判断することはない:
      // それが示す ID は常に決着させる価値がある。沈黙に置かれた送信者は、破棄と「配送されたが無視された」を
      // 区別できないからだ。古くなる唯一の部分 — `rate-limited` の受領通知が意味するスロットリング — は、
      // 各メッセージをいつ書いたかを知っている送信側で判断される。クローズ処理はこれらも関係なく強制送信する。
      // そこでは送信者が、何らかの答えを得る唯一の機会を失おうとしているからだ。
      // 【注意: 実装との差異】コメントは「ID は常に決着させる価値がある」と述べるが、この分岐（force=false かつ
      // 期限切れ）では clearBatch でバッチを捨てて受領通知を送らない。送られるのはクローズ時の強制送信だけ。
      debugLogger.debug(
        `abandoning a dropped receipt held ${Math.round(age)} ms by a spent budget`,
      );
      this.clearBatch(batch);
      return;
    }
    if (!force && this.budgetSpent(now)) {
      // The window's budget is still spent: keep the batch and re-arm the
      // trail, so these drops are receipted once the window rolls rather
      // than vanishing. The budget bounds receipts per window, not which
      // drops ever get one.
      //
      // 日本語
      // 時間窓の予算はまだ使い切ったまま: バッチを保持して trail を再設定し、これらの破棄が消えるのではなく
      // 時間窓が切り替わった後に受領通知されるようにする。予算が制限するのは時間窓あたりの受領通知数であり、
      // どの破棄がいずれ受領通知を得るかではない。
      this.arm(batch);
      return;
    }
    const droppedMsgIds = batch.ids;
    batch.frame = undefined;
    batch.reason = undefined;
    batch.ids = [];
    batch.pending = 0;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    return this.dispatch({ frame, reason, droppedMsgIds });
  }

  /**
   * Roll the receipt window if it has passed, then whether this window's
   * budget is gone. The accounting itself stays in `dispatch`.
   *
   * 日本語
   * 受領通知の時間窓が過ぎていれば新しい窓に切り替え、そのうえで現在の窓の予算が尽きているかを返す。
   * カウント自体は `dispatch` で行う。
   * 【補足】固定時間窓（fixed window）方式のカウンタ。
   */
  private budgetSpent(now: number): boolean {
    if (now - this.windowStartedAt >= DROP_REPORT_WINDOW_MS) {
      this.windowStartedAt = now;
      this.sentInWindow = 0;
    }
    return this.sentInWindow >= MAX_DROP_RECEIPTS_PER_WINDOW;
  }

  // 【補足】受領通知を実際に送る唯一の場所。予算カウントを 1 増やし、send コールバックを呼ぶ。
  private dispatch(receipt: DroppedReceipt): Promise<void> | void {
    this.sentInWindow += 1;
    let result: Promise<void> | void;
    try {
      result = this.send(receipt);
    } catch (error) {
      // A `send` that throws synchronously must not take the caller down:
      // one of them is a timer callback, where it would surface as an
      // uncaught exception rather than as an error anyone can attribute.
      //
      // 日本語
      // 同期的に例外を投げる `send` が呼び出し元を巻き込んではならない: 呼び出し元の 1 つはタイマーの
      // コールバックであり、そこでは誰の責任か分かるエラーではなく、捕捉されない例外として表面化してしまう。
      debugLogger.debug(`sending a dropped receipt threw: ${describe(error)}`);
      return;
    }
    if (!(result instanceof Promise)) return result;
    // Tracked so `flush` can wait for receipts it did not start itself,
    // and cleaned up either way.
    //
    // 日本語
    // `flush` が自分で開始していない受領通知も待てるよう追跡し、成功・失敗どちらでも後片付けする。
    this.inFlight.add(result);
    void result.catch(() => {}).finally(() => this.inFlight.delete(result));
    return result;
  }

  private clearBatch(batch: ReceiptBatch): void {
    batch.frame = undefined;
    batch.reason = undefined;
    batch.ids = [];
    batch.pending = 0;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
  }

  // 【補足】キーに対応するバッチを返す（LRU: ヒット時は Map の末尾へ移動）。満杯なら最古のものを追い出し、
  // 追い出したバッチに未送信分があれば（強制ではなく）送信を 1 回試みる。
  private touch(key: string): ReceiptBatch {
    const existing = this.batches.get(key);
    if (existing !== undefined) {
      this.batches.delete(key);
      this.batches.set(key, existing);
      return existing;
    }
    while (this.batches.size >= MAX_DROP_REPORT_KEYS) {
      const oldest = this.batches.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.batches.get(oldest);
      this.batches.delete(oldest);
      if (!evicted) continue;
      // Detached first: nothing tracks this batch any more, so a timer it
      // re-armed would outlive both `flush` and `dispose` and keep a
      // rejected message's ids alive for the life of the session.
      //
      // 日本語
      // まず切り離す: このバッチはもう何からも追跡されないので、再設定されたタイマーは `flush` と `dispose`
      // の両方より長生きし、拒否されたメッセージの ID をセッションの存続中ずっと保持し続けてしまう。
      evicted.detached = true;
      if (evicted.timer !== undefined) {
        clearTimeout(evicted.timer);
        evicted.timer = undefined;
      }
      // Send what it was holding rather than forgetting it: the sender is
      // owed the answer whether or not this session still has room to
      // remember who it was. Not forced — an eviction is driven by the
      // flood itself, so forcing here would hand a rotating `from` an
      // unbounded supply of receipts, which is the one thing the budget
      // exists to stop. One attempt, since a detached batch cannot wait.
      //
      // 日本語
      // 保持していた分は忘れずに送る: このセッションに送信者を覚えておく余裕があるかどうかに関係なく、
      // 送信者には答えを返す義務がある。強制ではない — 追い出しは洪水そのものが引き起こすので、ここで強制すると
      // `from` をすり替える者に無制限の受領通知を与えることになり、それこそ予算が防ぐべき唯一のことだ。
      // 切り離されたバッチは待てないので試行は 1 回だけ。
      if (evicted.pending > 0) ignore(this.sendBatch(evicted));
    }
    const fresh: ReceiptBatch = {
      // Negative infinity, not `now`: the first drop from a sender is the
      // one most worth answering at once.
      //
      // 日本語
      // `now` ではなく負の無限大: 送信者からの最初の破棄こそ、最も即座に答える価値があるから
      // （「前回の即時送信から 60 秒以上」の条件を必ず満たす）。
      lastImmediateAt: Number.NEGATIVE_INFINITY,
      frame: undefined,
      reason: undefined,
      firstNotedAt: 0,
      ids: [],
      pending: 0,
      timer: undefined,
      detached: false,
    };
    this.batches.set(key, fresh);
    return fresh;
  }
}

// 【補足】ユーザー向け通知 1 件分（DropNoticeThrottle の emit コールバックに渡される）。
export interface DropNotice {
  frame: Pick<PeerUserFrame, 'from' | 'fromName'>;
  origin: PeerOrigin;
  reason: PeerDropReason;
  /**
   * Drops not announced since the last notice: this sender's suppressed
   * repeats, plus anything the global budget swallowed. Zero on a notice
   * that stands for one drop.
   *
   * 日本語
   * 前回の通知以降に告知されなかった破棄の数: この送信者の抑制された繰り返し分に、全体予算が
   * 飲み込んだ分を加えたもの。破棄 1 件だけを表す通知では 0。
   */
  suppressed: number;
}

export interface DropNoticeThrottleOptions {
  /** Injectable clock. Production uses `performance.now()`. （注入可能な時計。本番は `performance.now()`） */
  now?: () => number;
}

// 【補足】（送信者, 理由）ごとの通知状態: 最後に通知した時刻と、それ以降に抑制した件数。
interface NoticeState {
  lastReportAt: number;
  suppressed: number;
}

/**
 * Throttles what the receiving user is told.
 *
 * One line per sender per minute, carrying the count of what it stands
 * for. The user needs to know a peer is misbehaving and roughly how
 * badly; they do not need a line per message, which is the thing the
 * flood was going to do to their transcript anyway.
 *
 * 日本語
 * 受信側のユーザーに伝える内容を間引く。
 *
 * 送信者ごとに 1 分に 1 行で、その行が代表する件数を添える。ユーザーが知るべきなのは、あるピアが
 * 不正な振る舞いをしていることとその大まかな程度であり、メッセージごとの 1 行は必要ない —
 * それはどのみち洪水がトランスクリプトに対してやろうとしていたことだ。
 * 【補足】呼び出し元: packages/cli/src/peerMessaging/peer-messaging.ts で生成し、emit で UI 通知に流す。
 */
export class DropNoticeThrottle {
  private readonly now: () => number;
  private readonly states = new Map<string, NoticeState>();
  private windowStartedAt: number;
  private emittedInWindow = 0;
  private globalSuppressed = 0;

  constructor(
    private readonly emit: (notice: DropNotice) => void,
    options: DropNoticeThrottleOptions = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.windowStartedAt = this.now();
  }

  // 【補足】破棄を記録し、必要ならユーザー通知を出す。
  // 手順: (1) 同じ（送信者, 理由）で 60 秒以内に通知済みなら件数だけ加算 (2) 全体の時間窓を必要なら更新
  // (3) 全体予算（20 件/窓）切れなら globalSuppressed に加算 (4) それ以外は抑制件数を添えて emit。
  note(frame: PeerUserFrame, origin: PeerOrigin, reason: PeerDropReason): void {
    const now = this.now();
    const key = `${peerSenderKey(frame, origin)}\u0000${reason}`;
    const state = this.touch(key);

    if (now - state.lastReportAt < DROP_REPORT_WINDOW_MS) {
      state.suppressed += 1;
      return;
    }

    if (now - this.windowStartedAt >= DROP_REPORT_WINDOW_MS) {
      this.windowStartedAt = now;
      this.emittedInWindow = 0;
    }
    if (this.emittedInWindow >= MAX_DROP_NOTICES_PER_WINDOW) {
      // Held against the next notice that does get through, whichever
      // sender it is about, so the total stays honest even when the
      // sender that caused it is never announced again.
      //
      // 日本語
      // どの送信者についての通知であれ、次に通過する通知に持ち越す。そうすれば、原因の送信者が二度と
      // 告知されなくても合計数は正しく保たれる。
      this.globalSuppressed += 1;
      return;
    }
    this.emittedInWindow += 1;

    const suppressed = state.suppressed + this.globalSuppressed;
    this.globalSuppressed = 0;
    state.suppressed = 0;
    state.lastReportAt = now;

    try {
      this.emit({
        frame: {
          ...(frame.from !== undefined ? { from: frame.from } : {}),
          ...(frame.fromName !== undefined ? { fromName: frame.fromName } : {}),
        },
        origin,
        reason,
        suppressed,
      });
    } catch (error) {
      debugLogger.debug(`drop-notice listener threw: ${describe(error)}`);
    }
  }

  // 【補足】DropReceiptCoalescer.touch と同様の LRU。追い出した状態の未告知件数は globalSuppressed に引き継ぐ。
  private touch(key: string): NoticeState {
    const existing = this.states.get(key);
    if (existing !== undefined) {
      this.states.delete(key);
      this.states.set(key, existing);
      return existing;
    }
    while (this.states.size >= MAX_DROP_REPORT_KEYS) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.states.get(oldest);
      this.states.delete(oldest);
      // Its unannounced drops are carried, not discarded: the count this
      // reporter promises is a total, and a flood rotating `from` is
      // exactly what evicts a quiet sender that was still owed one.
      //
      // 日本語
      // 未告知の破棄は捨てずに持ち越す: このレポーターが約束する件数は合計であり、`from` をすり替える
      // 洪水こそが、まだ告知を受けるべき静かな送信者を追い出すものだからだ。
      if (evicted) this.globalSuppressed += evicted.suppressed;
    }
    const fresh: NoticeState = {
      lastReportAt: Number.NEGATIVE_INFINITY,
      suppressed: 0,
    };
    this.states.set(key, fresh);
    return fresh;
  }
}

/**
 * Start a receipt nobody is waiting on.
 *
 * A receipt is best-effort by contract, so a rejected one is not an error
 * anyone can act on — but an unobserved rejection is reported to the user
 * as a crash worth filing a bug about, which is a worse lie than the
 * silence.
 *
 * 日本語
 * 誰も待っていない受領通知を開始する。
 *
 * 受領通知は契約上ベストエフォートなので、拒否（reject）されても誰かが対処できるエラーではない —
 * しかし観測されない reject は、バグ報告に値するクラッシュとしてユーザーに報告されてしまい、
 * それは沈黙よりもたちの悪い嘘になる。
 * 【補足】Node.js は catch されない Promise の reject を unhandledRejection として扱うため、
 * 空の catch を付けて握りつぶす。`void` 演算子は「戻り値を意図的に使わない」ことを示す。
 */
function ignore(result: Promise<void> | void): void {
  if (result instanceof Promise) void result.catch(() => {});
}

// 【補足】エラーをログ用の文字列にする。
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
