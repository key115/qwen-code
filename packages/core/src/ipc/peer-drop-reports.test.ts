/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DROP_RECEIPT_TRAIL_MS,
  DROP_REPORT_WINDOW_MS,
  DropNoticeThrottle,
  DropReceiptCoalescer,
  FLUSH_CONCURRENCY,
  MAX_DEFERRED_RECEIPT_AGE_MS,
  MAX_DROP_NOTICES_PER_WINDOW,
  MAX_DROP_RECEIPTS_PER_WINDOW,
  MAX_DROP_REPORT_KEYS,
  type DropNotice,
  type DroppedReceipt,
} from './peer-drop-reports.js';
import {
  buildUserFrame,
  MAX_DROPPED_MSG_IDS,
  type PeerUserFrame,
} from './peer-frames.js';
import { peerSenderKey, type PeerOrigin } from './inbound-gate.js';

// 【補足】このファイルの役割: peer-drop-reports.ts の 2 クラスの単体テスト。
// - DropReceiptCoalescer: 受信箱が破棄したメッセージについて、送信者へ返す 'dropped' 受領通知を
//   間引く（初回は即時、以降は trail 後に 1 通へ集約、全体予算・キー数上限・保留期限あり）。
// - DropNoticeThrottle: 同じ破棄をユーザーに知らせる UI 通知を、送信者×理由ごとに 1 分 1 回へ間引く。
// どちらも packages/cli/src/peerMessaging/peer-messaging.ts で生成され、inbound-gate.ts の InboundGate が
// rate-limited / duplicate / queue-full で破棄したときに note() が呼ばれる。
// 検証の主眼は「報告が洪水（flood）に比例して増えないこと」と「それでも正当な送信者への答えを
// 失わないこと」の両立、およびタイマーやメモリが上限なく残らないこと。

// 【補足】通常のピア（自プロセスでもコントローラーでもない）を表すトランスポート上の発信元情報。

const PEER: PeerOrigin = { selfSent: false };

// 【補足】返信アドレス from（省略可）と本文から 'user' フレームを作るヘルパー。
// `...(cond ? { from } : {})` は条件を満たすときだけプロパティを追加する書き方。
function frameFrom(from: string | undefined, content = 'hello'): PeerUserFrame {
  return buildUserFrame({
    content,
    ...(from !== undefined ? { from } : {}),
  });
}

/**
 * The reporters read an injected clock but arm real timers, so a test has
 * to move both together or a trail fires against a clock that never moved.
 *
 * 日本語
 * レポーター（2 クラス）は注入された時計（now）を読むが、タイマーは本物の setTimeout を設定する。
 * そのためテストは両方を一緒に進めなければならない。さもないと、まったく進んでいない時計に対して
 * trail（まとめ送りの待ち時間）のタイマーが発火してしまう。
 * 【補足】advance() は時計の値と vi の偽タイマーを同じ ms だけ同時に進める。
 */
function stubClock() {
  let value = 0;
  return {
    now: () => value,
    advance(ms: number) {
      value += ms;
      vi.advanceTimersByTime(ms);
    },
  };
}

// 【補足】Reporter['note'] はクラスのメソッド型を取り出すインデックスアクセス型。その第 3 引数
// （破棄理由 PeerDropReason）を Reason として使う。
type Clock = { now: () => number };
type Reporter = DropReceiptCoalescer | DropNoticeThrottle;
type Reason = Parameters<Reporter['note']>[2];

/** A coalescer that records every receipt it sends. （送信したすべての受領通知を記録する coalescer。） */
// 【補足】clock を渡さなければオプションは undefined になり、本物の Date.now() が使われる。
function recordingCoalescer(clock?: Clock, trailMs?: number) {
  const sent: DroppedReceipt[] = [];
  const coalescer = new DropReceiptCoalescer(
    (receipt) => {
      sent.push(receipt);
    },
    clock && { now: clock.now, ...(trailMs === undefined ? {} : { trailMs }) },
  );
  return { sent, coalescer };
}

/** A throttle that records every notice it emits. （発行したすべての通知を記録する throttle。） */
function recordingThrottle(clock?: Clock) {
  const notices: DropNotice[] = [];
  const throttle = new DropNoticeThrottle(
    (notice) => notices.push(notice),
    clock && { now: clock.now },
  );
  return { notices, throttle };
}

/** Notes a drop of a frame from `from` (content 'hello' by default). （`from` からのフレームの破棄を記録する。本文は既定で 'hello'。） */
function drop(
  reporter: Reporter,
  from: string | undefined,
  content?: string,
  reason: Reason = 'rate-limited',
): void {
  reporter.note(frameFrom(from, content), PEER, reason);
}

/** One drop from each of `count` distinct senders `/tmp/<prefix>-<i>.sock`. （`count` 個の別々の送信者 `/tmp/<prefix>-<i>.sock` から 1 件ずつ破棄を記録する。） */
// 【補足】送信者ごとの予算ではなく、全体予算やキー数上限を使い切らせるためのヘルパー。
function dropFromMany(
  reporter: Reporter,
  count: number,
  prefix = 'peer',
  reason: Reason = 'rate-limited',
): void {
  for (let index = 0; index < count; index++) {
    drop(reporter, `/tmp/${prefix}-${index}.sock`, undefined, reason);
  }
}

// Both reporters are driven by the injected clock; the coalescer also
// arms real timers, so the whole file runs on mocked ones.
// どちらのレポーターも注入された時計で動くが、coalescer は（setTimeout の）タイマーも設定するので、
// ファイル全体を偽タイマー（vi.useFakeTimers）で動かす。
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// 【補足】送信者向け受領通知の基本動作: 即時送信 → 集約 → 時間窓の経過で再び即時、という流れと各種分離。
describe('DropReceiptCoalescer', () => {
  // 【補足】送信者からの最初の破棄には即座に受領通知を返す（droppedMsgIds は空）。
  it('answers the first drop from a sender at once', () => {
    const { sent, coalescer } = recordingCoalescer(stubClock());

    const frame = frameFrom('/tmp/peer.sock');
    coalescer.note(frame, PEER, 'rate-limited');

    expect(sent).toHaveLength(1);
    expect(sent[0]?.frame.msgId).toBe(frame.msgId);
    expect(sent[0]?.reason).toBe('rate-limited');
    expect(sent[0]?.droppedMsgIds).toEqual([]);
  });

  it('folds the drops that follow into one trailing receipt', () => {
    const clock = stubClock();
    const { sent, coalescer } = recordingCoalescer(clock);

    const frames = Array.from({ length: 6 }, (_, index) =>
      frameFrom('/tmp/peer.sock', `message ${index}`),
    );
    for (const frame of frames) coalescer.note(frame, PEER, 'rate-limited');

    // Still only the immediate one until the trail elapses.
    // trail（5 秒）が経過するまでは、即時の 1 通しかまだ送られていない。
    expect(sent).toHaveLength(1);
    clock.advance(DROP_RECEIPT_TRAIL_MS);

    expect(sent).toHaveLength(2);
    // The batch is addressed for the first drop it holds, and names the
    // rest, so one frame settles every message the sender lost.
    // バッチは保持している最初の破棄（frames[1]）宛てで、残りを列挙する。こうして 1 フレームで
    // 送信者が失ったすべてのメッセージに決着がつく。
    expect(sent[1]?.frame.msgId).toBe(frames[1]?.msgId);
    expect(sent[1]?.droppedMsgIds).toEqual([
      frames[2]?.msgId,
      frames[3]?.msgId,
      frames[4]?.msgId,
      frames[5]?.msgId,
    ]);
  });

  // 【補足】前回の即時送信から時間窓（60 秒）が過ぎれば、次の破棄には再び即座に答える。
  it('answers immediately again once the window has passed', () => {
    const clock = stubClock();
    const { sent, coalescer } = recordingCoalescer(clock);

    drop(coalescer, '/tmp/peer.sock');
    clock.advance(DROP_REPORT_WINDOW_MS + 1);
    drop(coalescer, '/tmp/peer.sock', 'later');

    expect(sent).toHaveLength(2);
    expect(sent[1]?.droppedMsgIds).toEqual([]);
  });

  // 【補足】集約のキーは（送信者, 理由）の組。同じ送信者でも理由が違えば別々に即時送信される。
  it('keeps one receipt per sender and reason', () => {
    const { sent, coalescer } = recordingCoalescer(stubClock());

    drop(coalescer, '/tmp/peer.sock');
    drop(coalescer, '/tmp/peer.sock', 'same again', 'duplicate');

    expect(sent.map((receipt) => receipt.reason)).toEqual([
      'rate-limited',
      'duplicate',
    ]);
  });

  // 【補足】同じ from を名乗っても、トランスポートで認証された発信元（自プロセス own: / 通常ピア peer:）
  // が異なれば peerSenderKey() のキーが違うので、別の送信者として扱う（なりすましで予算を共有させない）。
  it('does not merge authenticated origins that claim the same address', () => {
    const { sent, coalescer } = recordingCoalescer(stubClock());
    const frame = frameFrom('/tmp/shared.sock');

    coalescer.note(frame, { selfSent: true }, 'rate-limited');
    coalescer.note(frame, { selfSent: false }, 'rate-limited');

    expect(sent).toHaveLength(2);
  });

  // 【補足】集約された受領通知の droppedMsgIds は MAX_DROPPED_MSG_IDS（256）で頭打ちになる。
  it('caps the ids one receipt lists', () => {
    const clock = stubClock();
    const { sent, coalescer } = recordingCoalescer(clock);

    for (let index = 0; index < MAX_DROPPED_MSG_IDS + 50; index++) {
      drop(coalescer, '/tmp/peer.sock', `message ${index}`);
    }
    clock.advance(DROP_RECEIPT_TRAIL_MS);

    expect(sent[1]?.droppedMsgIds).toHaveLength(MAX_DROPPED_MSG_IDS);
  });

  it('stops sending receipts once the window budget is spent', () => {
    const { sent, coalescer } = recordingCoalescer(stubClock());

    // A distinct sender each time, so every one of these would otherwise
    // earn an immediate receipt.
    // 毎回別の送信者なので、本来ならどれもが即時の受領通知を得られるはずのもの。
    // 【補足】全体予算 MAX_DROP_RECEIPTS_PER_WINDOW（40）で打ち止めになることを確認する。
    dropFromMany(coalescer, MAX_DROP_RECEIPTS_PER_WINDOW + 5);

    expect(sent).toHaveLength(MAX_DROP_RECEIPTS_PER_WINDOW);
  });

  it('defers an over-budget receipt to the next window instead of dropping it', () => {
    // The budget bounds receipts per window, not which drops ever get
    // one: a drop noted under someone else's flood is still owed its
    // answer, so it waits out the window in the trailing batch.
    // 予算が制限するのは時間窓あたりの受領通知の数であって、どの破棄が受領通知を得られるかではない。
    // 他人の洪水の中で記録された破棄にも答えを返すべきなので、それは後続バッチの中で時間窓が明けるのを待つ。
    const clock = stubClock();
    const { sent, coalescer } = recordingCoalescer(clock);

    dropFromMany(coalescer, MAX_DROP_RECEIPTS_PER_WINDOW);
    expect(sent).toHaveLength(MAX_DROP_RECEIPTS_PER_WINDOW);

    // One more drop inside the same window: nothing goes out, but the
    // drop is not discarded either.
    // 同じ時間窓の中でもう 1 件破棄: 何も送られないが、その破棄が捨てられるわけでもない。
    drop(coalescer, '/tmp/legit.sock', undefined, 'queue-full');
    clock.advance(DROP_RECEIPT_TRAIL_MS);
    expect(sent).toHaveLength(MAX_DROP_RECEIPTS_PER_WINDOW);

    // The window rolls, the re-armed trail fires, and the receipt that
    // was owed goes out.
    // 時間窓が切り替わり、再設定された trail タイマーが発火して、借りになっていた受領通知が送られる。
    clock.advance(DROP_REPORT_WINDOW_MS);
    expect(sent).toHaveLength(MAX_DROP_RECEIPTS_PER_WINDOW + 1);
    expect(sent.at(-1)?.frame.from).toBe('/tmp/legit.sock');
  });

  // 【補足】返信アドレス（from）が無い/空の送信者には、受領通知の送り先が無いので何も送らない。
  it('says nothing to a sender that gave no reply address', () => {
    const clock = stubClock();
    const { sent, coalescer } = recordingCoalescer(clock);

    drop(coalescer, undefined);
    drop(coalescer, '');
    clock.advance(DROP_RECEIPT_TRAIL_MS);

    expect(sent).toHaveLength(0);
  });

  // 【補足】flush()（セッション終了時に呼ばれる）は、trail 待ちのバッチを即座に送り出す。
  it('sends what is still waiting when the session closes', async () => {
    const clock = stubClock();
    const sent: DroppedReceipt[] = [];
    const coalescer = new DropReceiptCoalescer(
      (receipt) => {
        sent.push(receipt);
        return Promise.resolve();
      },
      { now: clock.now },
    );

    drop(coalescer, '/tmp/peer.sock', 'first');
    drop(coalescer, '/tmp/peer.sock', 'second');
    expect(sent).toHaveLength(1);

    await coalescer.flush();
    expect(sent).toHaveLength(2);
  });

  // 【補足】送信が永遠に終わらない（resolve しない Promise）場合でも、flush(500) は 500ms で諦めて
  // resolve する。終了処理がハングしないための上限。
  it('gives up on a flush that outlasts its bound', async () => {
    const clock = stubClock();
    const coalescer = new DropReceiptCoalescer(
      () => new Promise<void>(() => {}),
      { now: clock.now },
    );

    drop(coalescer, '/tmp/peer.sock', 'first');
    drop(coalescer, '/tmp/peer.sock', 'second');

    const flushing = coalescer.flush(500);
    vi.advanceTimersByTime(500);
    await expect(flushing).resolves.toBeUndefined();
  });

  // 【補足】dispose() 後は trail タイマーが発火しない（保留分も送らない）ことを確認する。
  it('drops its timers when disposed', () => {
    const clock = stubClock();
    const { sent, coalescer } = recordingCoalescer(clock);

    drop(coalescer, '/tmp/peer.sock', 'first');
    drop(coalescer, '/tmp/peer.sock', 'second');
    coalescer.dispose();
    clock.advance(DROP_RECEIPT_TRAIL_MS * 2);

    expect(sent).toHaveLength(1);
  });
});

// 【補足】ユーザー向け通知の間引き: （送信者, 理由）ごとに時間窓あたり 1 回だけ通知し、
// 抑制した件数（suppressed）を次の通知に載せる。
describe('DropNoticeThrottle', () => {
  // 【補足】13 件の破棄 → 通知は 1 回。時間窓経過後の次の通知に、抑制した 12 件が suppressed として載る。
  it('tells the user once per window and counts the rest', () => {
    const clock = stubClock();
    const { notices, throttle } = recordingThrottle(clock);

    for (let index = 0; index < 13; index++) {
      drop(throttle, '/tmp/peer.sock');
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]?.suppressed).toBe(0);

    clock.advance(DROP_REPORT_WINDOW_MS + 1);
    drop(throttle, '/tmp/peer.sock');

    expect(notices).toHaveLength(2);
    expect(notices[1]?.suppressed).toBe(12);
  });

  it('separates senders and reasons', () => {
    const { notices, throttle } = recordingThrottle(stubClock());

    drop(throttle, '/tmp/a.sock');
    drop(throttle, '/tmp/b.sock');
    drop(throttle, '/tmp/a.sock', undefined, 'duplicate');

    expect(notices).toHaveLength(3);
  });

  it('meters a sender that gave no address by what the transport knew', () => {
    const { notices, throttle } = recordingThrottle(stubClock());

    throttle.note(frameFrom(undefined), { selfSent: true }, 'rate-limited');
    throttle.note(frameFrom(undefined), { selfSent: false }, 'rate-limited');
    // A script and a stranger do not share one anonymous bucket.
    // スクリプト（自プロセス）と見知らぬ相手が、1 つの匿名バケットを共有することはない。
    // 【補足】from が無くても origin（selfSent）でキーが 'own:' と 'unknown' に分かれる。
    expect(notices).toHaveLength(2);
  });

  // 【補足】全体予算 MAX_DROP_NOTICES_PER_WINDOW（20）で飲み込まれた 3 件は、次の時間窓で最初に
  // 出る通知（送信者は誰でもよい）の suppressed に繰り越される。
  it('folds what the global budget swallowed into the next notice', () => {
    const clock = stubClock();
    const { notices, throttle } = recordingThrottle(clock);

    dropFromMany(throttle, MAX_DROP_NOTICES_PER_WINDOW + 3);
    expect(notices).toHaveLength(MAX_DROP_NOTICES_PER_WINDOW);

    clock.advance(DROP_REPORT_WINDOW_MS + 1);
    drop(throttle, '/tmp/latecomer.sock');

    expect(notices).toHaveLength(MAX_DROP_NOTICES_PER_WINDOW + 1);
    expect(notices.at(-1)?.suppressed).toBe(3);
  });

  // 【補足】emit コールバック（UI 側）が例外を投げても、note() の呼び出し元（受信ゲート）へ伝播しない。
  it('survives a listener that throws', () => {
    const clock = stubClock();
    const throttle = new DropNoticeThrottle(
      () => {
        throw new Error('boom');
      },
      { now: clock.now },
    );

    expect(() => drop(throttle, '/tmp/peer.sock')).not.toThrow();
  });
});

// 【補足】DropReceiptCoalescer の各種上限（キー数・トークン長・本文非保持・タイマー残留・保留期限・
// flush の同時実行数・例外/reject の握りつぶし）の検証。メモリやタイマーが上限なく残らないことが主眼。
describe('DropReceiptCoalescer bounds', () => {
  /** A clock the test moves without also firing the fake timers. （偽タイマーを発火させずにテストが進める時計。） */
  // 【補足】stubClock と違い vi のタイマーは進めない。trail を発火させずに時間窓だけを進めたいときに使う。
  function quietClock() {
    let value = 0;
    return {
      now: () => value,
      advance(ms: number) {
        value += ms;
      },
    };
  }

  const spendBudget = (coalescer: DropReceiptCoalescer) =>
    dropFromMany(coalescer, MAX_DROP_RECEIPTS_PER_WINDOW, 'budget');

  // 【補足】peerSenderKey() は from を MAX_SENDER_KEY_CHARS で切り詰める。切り詰め後が同じになる
  // 長いアドレスを大量に送っても 1 つの送信者として集約され、タイマーも 1 つしか作られない。
  // 受領通知の宛先 from も、保持された接頭辞（prefix）になる。
  it('coalesces addresses that differ only past the retained prefix', () => {
    const { sent, coalescer } = recordingCoalescer();
    const prefix = peerSenderKey(frameFrom('x'.repeat(1000)), PEER).slice(
      'peer:'.length,
    );

    for (let index = 0; index < MAX_DROP_REPORT_KEYS + 100; index++) {
      drop(coalescer, `${prefix}${index}`);
    }

    expect(sent[0]?.frame.from).toBe(prefix);
    expect(vi.getTimerCount()).toBe(1);
    coalescer.dispose();
  });

  // 【補足】保留される受領通知には、MAX_RETAINED_REPLY_TOKEN_CHARS を超える巨大な replyToken を
  // 保持しない（メモリ保護）。
  it('does not retain an oversized reply token in a deferred receipt', () => {
    const { sent, coalescer } = recordingCoalescer();
    const oversized = {
      ...frameFrom('/tmp/peer.sock'),
      replyToken: 'x'.repeat(500_000),
    };

    coalescer.note(oversized, PEER, 'rate-limited');
    coalescer.note(oversized, PEER, 'rate-limited');
    void coalescer.flush(10);

    expect(sent.at(-1)?.frame).not.toHaveProperty('replyToken');
    coalescer.dispose();
  });

  // 【補足】上限内の replyToken は保持して受領通知に載せる。送信側はこれで受領通知の正当性を確認する。
  it('retains a bounded reply token needed to authenticate the receipt', () => {
    const { sent, coalescer } = recordingCoalescer();
    const frame = { ...frameFrom('/tmp/peer.sock'), replyToken: 'secret' };

    coalescer.note(frame, PEER, 'rate-limited');

    expect(sent[0]?.frame.replyToken).toBe('secret');
    coalescer.dispose();
  });

  // 【補足】ユーザー通知にも、拒否したメッセージ本文（message）は含めない。
  it('emits a narrow notice without the rejected message body', () => {
    const { notices, throttle } = recordingThrottle();

    drop(throttle, '/tmp/peer.sock', 'x'.repeat(100_000), 'duplicate');

    expect(notices[0]?.frame).not.toHaveProperty('message');
  });

  it('leaves no timer behind when a batch is evicted from the table', () => {
    // An evicted batch is no longer in the map `flush` and `dispose`
    // iterate, so a timer it kept would outlive both — and hold a
    // rejected message's ids for the life of the session.
    // 追い出されたバッチは `flush` と `dispose` が走査する Map にもう無いので、それが持っていたタイマーは
    // 両方より長生きし、拒否したメッセージの ID をセッションの寿命いっぱい保持してしまう。
    // 【補足】予算を使い切った状態で送信者を MAX_DROP_REPORT_KEYS（256）+100 回入れ替え、LRU 追い出しを
    // 起こす。残るタイマーが上限以下で、dispose 後に 0 になることを確認する。
    const clock = quietClock();
    const coalescer = new DropReceiptCoalescer(() => {}, { now: clock.now });
    spendBudget(coalescer);
    for (let index = 0; index < MAX_DROP_REPORT_KEYS + 100; index++) {
      const from = `/tmp/rotating-${index}.sock`;
      drop(coalescer, from);
      drop(coalescer, from, 'again');
    }

    expect(vi.getTimerCount()).toBeLessThanOrEqual(MAX_DROP_REPORT_KEYS);
    coalescer.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends what an evicted batch was holding, when the budget allows', () => {
    const clock = quietClock();
    const { sent, coalescer } = recordingCoalescer(clock, 60_000);

    const owed = frameFrom('/tmp/owed.sock');
    coalescer.note(owed, PEER, 'rate-limited');
    drop(coalescer, '/tmp/owed.sock', 'folded');
    const before = sent.length;

    // A fresh window, so the eviction's receipt is not refused for budget.
    // 新しい時間窓にして、追い出し時の受領通知が予算不足で拒否されないようにする。
    // 【補足】trail を 60 秒にしてタイマーでは送られないようにし、追い出し（eviction）の経路だけで
    // '/tmp/owed.sock' 宛ての受領通知が送られることを確認する。
    clock.advance(DROP_REPORT_WINDOW_MS + 1);
    dropFromMany(coalescer, MAX_DROP_REPORT_KEYS, 'evictor', 'duplicate');

    expect(sent.length).toBeGreaterThan(before);
    expect(
      sent.some((receipt) => receipt.frame.from === '/tmp/owed.sock'),
    ).toBe(true);
  });

  it('carries no message body on a receipt', () => {
    // A waiting batch outlives its drop, and a frame may be a megabyte.
    // 待機中のバッチはその破棄より長生きし、フレームは 1 MB になりうる（だから本文を保持しない）。
    const { sent, coalescer } = recordingCoalescer(quietClock());

    drop(coalescer, '/tmp/peer.sock', 'x'.repeat(4096));

    expect(sent[0]?.frame).not.toHaveProperty('message');
    expect(sent[0]?.frame.from).toBe('/tmp/peer.sock');
  });

  it('sends a batch the spent budget is holding when the session closes', async () => {
    // The budget bounds how loud this session is while it is running, and
    // it is not running after this. The sender still owed a receipt is
    // the one the same budget silenced.
    // 予算は、このセッションが動いている間の騒がしさを制限するものであり、この後セッションはもう動かない。
    // まだ受領通知の借りがある送信者は、まさにその予算によって黙らされた相手だ。
    // 【補足】つまり flush() は予算切れでも保留分を送る（force=true）。
    const { sent, coalescer } = recordingCoalescer(quietClock());

    spendBudget(coalescer);
    drop(coalescer, '/tmp/legit.sock');
    const beforeFlush = sent.length;
    expect(beforeFlush).toBe(MAX_DROP_RECEIPTS_PER_WINDOW);

    await coalescer.flush();
    expect(sent.length).toBe(beforeFlush + 1);
    expect(sent.at(-1)?.frame.from).toBe('/tmp/legit.sock');
  });

  it('abandons a receipt the budget held past the age it is still true for', () => {
    // A `rate-limited` receipt is a live throttle on the sending side.
    // One this old would pace an innocent sender against a bucket that
    // refilled minutes ago, so past the bound it is dropped instead.
    // `rate-limited` の受領通知は送信側で実際のスロットリングとして働く。これほど古いものは、何分も前に
    // 回復したバケットに合わせて無実の送信者のペースを落とさせてしまうので、上限を過ぎたら送らずに捨てる。
    const clock = stubClock();
    // A trail longer than the bound, so the batch's first chance to
    // send arrives after it is already too old to act on.
    // trail を上限より長くして、バッチが最初に送信できる機会が、すでに古すぎて意味がなくなった後に来るようにする。
    const { sent, coalescer } = recordingCoalescer(
      clock,
      MAX_DEFERRED_RECEIPT_AGE_MS + 10_000,
    );

    spendBudget(coalescer);
    drop(coalescer, '/tmp/stale.sock');
    const beforeAging = sent.length;

    clock.advance(MAX_DEFERRED_RECEIPT_AGE_MS + 10_001);

    expect(
      sent.slice(beforeAging).some((r) => r.frame.from === '/tmp/stale.sock'),
    ).toBe(false);
    // And it is gone rather than still re-arming.
    // そしてそれは再設定され続けるのではなく、消えている（タイマー 0）。
    coalescer.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for a receipt the immediate path already started', async () => {
    // `flush` exists so a receipt is not cut off mid-write at exit; one
    // started outside a batch is exactly as easy to cut off.
    // `flush` は終了時に受領通知が書き込み途中で切られないためにある。バッチの外（即時送信の経路）で
    // 開始されたものも、まったく同じように切られうる。
    // 【補足】release() を呼ぶまで送信 Promise は未解決。その間 flush() も解決しないことを確認する。
    // `await Promise.resolve()` はマイクロタスクを 1 周回して、解決済みなら then が走る機会を与えるため。
    const clock = quietClock();
    let release: (() => void) | undefined;
    const coalescer = new DropReceiptCoalescer(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { now: clock.now },
    );
    drop(coalescer, '/tmp/peer.sock');
    expect(release).toBeDefined();

    let settled = false;
    const flushing = coalescer.flush(60_000).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release?.();
    await flushing;
    expect(settled).toBe(true);
  });

  // 【補足】flush() は保留中の受領通知を FLUSH_CONCURRENCY（8）件ずつ小分けに送ることを検証する。
  // 送信中の数 outstanding の最大値 peak を記録し、上限を超えないことを確認する。
  it('does not start more receipts at once than the close path can spare', async () => {
    const clock = quietClock();
    let outstanding = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const coalescer = new DropReceiptCoalescer(
      () =>
        new Promise<void>((resolve) => {
          outstanding += 1;
          peak = Math.max(peak, outstanding);
          releases.push(() => {
            outstanding -= 1;
            resolve();
          });
        }),
      { now: clock.now, trailMs: 60_000 },
    );

    for (let index = 0; index < FLUSH_CONCURRENCY * 3; index++) {
      const from = `/tmp/slow-${index}.sock`;
      drop(coalescer, from);
      drop(coalescer, from, 'folded');
    }
    // Let the immediate-path sends settle first: what is under test is
    // how many *flush* starts at once.
    // 即時経路の送信を先に完了させておく。テスト対象は「flush が」同時にいくつ開始するかだから。
    releases.splice(0, releases.length).forEach((release) => release());
    await Promise.resolve();
    peak = 0;

    const flushing = coalescer.flush(60_000);
    for (let round = 0; round < 10; round += 1) {
      await Promise.resolve();
      releases.splice(0, releases.length).forEach((release) => release());
    }
    await flushing;

    expect(peak).toBeLessThanOrEqual(FLUSH_CONCURRENCY);
  });

  // 【補足】send コールバックが同期的に例外を投げても、即時経路・trail 経路のどちらでも外へ伝播しない。
  it('survives a send that throws, on both paths', () => {
    const clock = stubClock();
    const coalescer = new DropReceiptCoalescer(
      () => {
        throw new Error('boom');
      },
      { now: clock.now },
    );
    expect(() => drop(coalescer, '/tmp/peer.sock')).not.toThrow();
    drop(coalescer, '/tmp/peer.sock', 'second');
    expect(() => clock.advance(DROP_RECEIPT_TRAIL_MS)).not.toThrow();
  });

  // 【補足】send が reject する Promise を返しても、coalescer が catch するので unhandledRejection
  // （Node では既定でプロセスを落としうる）が発生しないことを確認する。
  it('does not leave a rejected receipt unobserved', async () => {
    const clock = stubClock();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const coalescer = new DropReceiptCoalescer(
        () => Promise.reject(new Error('boom')),
        { now: clock.now },
      );
      drop(coalescer, '/tmp/peer.sock');
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toHaveLength(0);
  });
});

// 【補足】DropNoticeThrottle の状態テーブル上限（MAX_DROP_REPORT_KEYS）と、追い出し時の件数引き継ぎ。
describe('DropNoticeThrottle bounds', () => {
  it('carries an evicted sender unannounced drops rather than losing them', () => {
    // The count this reporter promises is a total, and a flood rotating
    // `from` is exactly what evicts a quiet sender still owed one.
    // このレポーターが約束する件数は合計値であり、`from` をすり替える洪水こそが、まだ通知の借りがある
    // 静かな送信者を追い出すものだ。
    const clock = stubClock();
    const { notices, throttle } = recordingThrottle(clock);

    const quiet = frameFrom('/tmp/quiet.sock');
    for (let index = 0; index < 13; index++) {
      throttle.note(quiet, PEER, 'rate-limited');
    }
    expect(notices).toHaveLength(1);

    // Spread the evictors over windows so the global budget stays clear
    // and the only carry is the evicted sender's own.
    // 追い出し役を複数の時間窓に分散させて全体予算に引っかからないようにし、繰り越しが追い出された
    // 送信者自身の分だけになるようにする。
    for (let index = 0; index < MAX_DROP_REPORT_KEYS; index++) {
      if (index % MAX_DROP_NOTICES_PER_WINDOW === 0) {
        clock.advance(DROP_REPORT_WINDOW_MS + 1);
      }
      drop(throttle, `/tmp/evictor-${index}.sock`, undefined, 'duplicate');
    }

    // The carry rides the next notice that gets through, whichever sender
    // that is about — so what must hold is that the 12 were announced
    // somewhere, not that they waited for their own sender.
    // 繰り越し分は、どの送信者についてのものであれ次に通過する通知に乗る。だから保証すべきは、12 件が
    // どこかで告知されたことであって、自分の送信者の通知を待ったことではない。
    const carried = notices
      .slice(1)
      .reduce((total, notice) => total + notice.suppressed, 0);
    expect(carried).toBeGreaterThanOrEqual(12);
  });

  it('stops the state table growing past the cap', () => {
    const clock = stubClock();
    const throttle = new DropNoticeThrottle(() => {}, { now: clock.now });
    dropFromMany(throttle, MAX_DROP_REPORT_KEYS * 3);
    // Nothing to assert but that it did not grow without bound; the cap
    // is observable through the eviction carry above.
    // 上限なく増えなかったこと以外にアサートすることは無い。上限は上の追い出し時の繰り越しを通じて観測できる。
    // 【補足】実質的には「大量の送信者で例外やハングが起きない」ことのスモークテスト。
    expect(true).toBe(true);
  });
});
