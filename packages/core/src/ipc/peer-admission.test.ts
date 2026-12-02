/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  PEER_ADMISSION_LIMITS,
  PeerAdmission,
  refillBucket,
  type AdmissionRequest,
  type PeerAdmissionOptions,
} from './peer-admission.js';
import { MAX_CONCURRENT_SENDS } from './uds-client.js';

// 【補足】このファイルの役割: peer-admission.ts（ピア＝別の Qwen Code セッション等から UDS 経由で届く
// メッセージの「到着レート制限」と「同一本文の重複排除」）の単体テスト。
// PeerAdmission は ipc/inbound-gate.ts の InboundGate が受信メッセージごとに admit() を呼び、
// 配送できなかったメッセージについては forgetBody()/forgetMessage() で重複記録をロールバックする。
// 検証の柱:
// 1. refillBucket(): トークンバケット（token bucket）の補充計算（容量上限・時計の逆行）。
// 2. 定数どうしの関係: グローバルバーストが送信上限（MAX_CONCURRENT_SENDS）の半分以下であること。
// 3. admit(): 送信者ごと/全体のバケット、重複判定の時間窓、判定の順序（重複は課金しない等）、
//    送信者表（LRU）の追い出し方針、単調時計と壁時計の使い分け。
// 4. forgetBody(): 未配送メッセージの重複記録だけを正確に取り消し、トークンは返さないこと。
// 時計を注入（now / wallNow）して時間を手動で進めるので、「1 分単位」の制限も待ち時間なしで検証できる。

/** A clock the test drives, so the minute-wide limits stay instant. （テストが進める時計。分単位の制限でも待たずに即座に検証できる） */
function stubClock() {
  let value = 0;
  return {
    now: () => value,
    advance(ms: number) {
      value += ms;
    },
  };
}

// 【補足】admit() の判定結果（AdmissionVerdict）の期待値。toEqual で中身を比較する。
const ADMITTED = { admitted: true };
const LIMITED = { admitted: false, reason: 'rate-limited' };
const DUPLICATE = { admitted: false, reason: 'duplicate' };

/** A PeerAdmission whose monotonic clock the test drives. （単調時計をテストが進める PeerAdmission を作る。wallNow を渡さなければ壁時計は本物の Date.now()） */
function onClock(options: PeerAdmissionOptions = {}) {
  const clock = stubClock();
  const admission = new PeerAdmission({ now: clock.now, ...options });
  return { clock, admission };
}

/** Admits `body` from `senderKey` and returns the verdict. （`senderKey` からの `body` を受け入れ判定し、結果を返す） */
const admit = (
  admission: PeerAdmission,
  body: string,
  senderKey = 'peer',
  messageId?: string,
) => admission.admit({ senderKey, body, messageId });

/** Admits `count` messages, the i-th being `request(i)`. （`count` 件のメッセージを判定にかける。i 件目は `request(i)`） */
function admitMany(
  admission: PeerAdmission,
  count: number,
  request: (index: number) => AdmissionRequest,
) {
  for (let index = 0; index < count; index++) admission.admit(request(index));
}

/** Spends `peer`'s whole default burst on distinct bodies. （送信者 `peer` の既定のバースト量を、すべて異なる本文で使い切る） */
const spendBurst = (admission: PeerAdmission) =>
  admitMany(admission, PEER_ADMISSION_LIMITS.bucketCapacity, (index) => ({
    senderKey: 'peer',
    body: `message ${index}`,
  }));

/** One message of a flood that rotates its sender key. （送信者キーを毎回変えて送ってくる洪水の 1 件。`from` は自己申告なので偽装できる） */
const rotating = (index: number) => ({
  senderKey: `peer-${index}`,
  body: 'hello',
});

// 【補足】refillBucket(残量, 最終補充時刻, 現在時刻, 容量, 毎秒の補充量) の計算確認。
// 例: 2000ms 経過 × 0.5/秒 = +1、10 秒 × 0.5 = +5、容量 30 を超える分は切り捨て。
describe('refillBucket', () => {
  it('adds the elapsed time at the configured rate, up to the capacity', () => {
    expect(refillBucket(0, 0, 2000, 30, 0.5)).toBe(1);
    expect(refillBucket(10, 0, 10_000, 30, 0.5)).toBe(15);
    expect(refillBucket(29, 0, 10_000, 30, 0.5)).toBe(30);
  });

  it('treats a backward clock step as no time passing', () => {
    // Callers pass a monotonic clock, but one that did not must never be
    // handed more than it had.
    // 呼び出し側は単調時計（monotonic clock）を渡すが、そうでない時計を渡した場合でも、
    // 持っていた以上のトークンを与えてはならない。
    // 【補足】現在時刻が最終補充時刻より前（時計が逆行）でも経過時間は 0 として扱い、残量は 5 のまま。
    expect(refillBucket(5, 10_000, 0, 30, 0.5)).toBe(5);
  });
});

// 【補足】定数の値そのものの整合性チェック（設定値を変えたときに設計上の前提が崩れないよう固定する）。
describe('the limits themselves', () => {
  it('leaves room on the outbound ceiling for an admitted burst', () => {
    // Every admitted message draws its own receipt, sharing one
    // process-wide ceiling with everything else this session sends
    // (including a close's burst of expiry receipts). A global burst above
    // half of it would let one flood occupy the slots legitimate traffic
    // needs — the starvation this file exists to prevent.
    //
    // 日本語
    // 受け入れたメッセージにはそれぞれ受領通知（receipt）が送られ、このセッションが送る他のすべて
    // （クローズ時にまとめて出る期限切れの受領通知を含む）とプロセス全体で 1 つの送信上限を共有する。
    // グローバルなバーストがその半分を超えると、1 つの洪水が正当な通信に必要な枠を占有できてしまう —
    // それこそがこのファイル（peer-admission.ts）が防ぐために存在する枯渇（starvation）である。
    expect(PEER_ADMISSION_LIMITS.globalBucketCapacity).toBeLessThanOrEqual(
      MAX_CONCURRENT_SENDS / 2,
    );
  });
});

describe('PeerAdmission', () => {
  // 【補足】送信者ごとのバケット: 容量（30 件）までは一気に通り、その次は rate-limited になる。
  it('takes a full burst and then limits the sender', () => {
    const { admission } = onClock();
    for (let index = 0; index < PEER_ADMISSION_LIMITS.bucketCapacity; index++) {
      expect(admit(admission, `message ${index}`)).toEqual(ADMITTED);
    }
    expect(admit(admission, 'one more')).toEqual(LIMITED);
  });

  // 【補足】バーストを使い切った後は補充レート（0.5 件/秒＝2 秒に 1 件）でしか通らない。1 秒では足りず、2 秒で 1 件だけ。
  it('lets one more through per refill interval once the burst is spent', () => {
    const { clock, admission } = onClock();
    spendBurst(admission);

    clock.advance(1000);
    expect(admit(admission, 'too soon')).toEqual(LIMITED);
    clock.advance(1000);
    expect(admit(admission, 'now ok')).toEqual(ADMITTED);
    expect(admit(admission, 'but not two')).toEqual(LIMITED);
  });

  // 【補足】重複判定: 時間窓（30 秒）内に同じ送信者から同じ本文が来たら duplicate。
  // 比較対象は直前に受け入れた 1 件だけなので A→B→A は通る（次のテスト）。窓を過ぎれば同じ本文も通る。
  it('drops a repeat of the previous body inside the window', () => {
    const { clock, admission } = onClock();
    expect(admit(admission, 'are you done')).toEqual(ADMITTED);
    clock.advance(1000);
    expect(admit(admission, 'are you done')).toEqual(DUPLICATE);
  });

  it('compares repeats only with the latest admitted body', () => {
    const admission = new PeerAdmission();
    expect(admit(admission, 'A')).toEqual(ADMITTED);
    expect(admit(admission, 'B')).toEqual(ADMITTED);
    expect(admit(admission, 'A')).toEqual(ADMITTED);
  });

  it('lets the same body through once the window has passed', () => {
    const { clock, admission } = onClock();
    admit(admission, 'ping');
    clock.advance(PEER_ADMISSION_LIMITS.dedupWindowMs + 1);
    expect(admit(admission, 'ping')).toEqual(ADMITTED);
  });

  it('judges the repeat window across a system suspend', () => {
    // A monotonic clock does not tick while the machine is asleep, so a
    // re-send right after a resume must not be judged against only the
    // seconds it was awake: the window runs on the larger of the wall
    // and monotonic deltas, the way the hold buffer's age does.
    //
    // 日本語
    // 単調時計はマシンのスリープ中は進まないので、復帰直後の再送を起きていた秒数だけで判定してはならない:
    // 時間窓は、保留バッファ（hold buffer）の経過時間と同じく、壁時計と単調時計の差分の大きい方で測る。
    const wall = stubClock();
    const { admission } = onClock({ wallNow: wall.now });
    expect(admit(admission, 'ping')).toEqual(ADMITTED);
    // Slept past the repeat window; the monotonic clock barely moved.
    // 重複判定の時間窓を超えてスリープした。単調時計はほとんど進んでいない（このテストでは 0）。
    wall.advance(PEER_ADMISSION_LIMITS.dedupWindowMs + 1);
    expect(admit(admission, 'ping')).toEqual(ADMITTED);
  });

  // 【補足】判定順序の確認: 重複チェックはバケット消費より前に行うので、重複で捨てたメッセージはトークンを消費しない。
  it('does not charge a sender for a message it dropped as a repeat', () => {
    const { admission } = onClock({ limits: { bucketCapacity: 2 } });
    expect(admit(admission, 'same')).toEqual(ADMITTED);
    // Ten repeats: if any spent a token there would be nothing left for
    // the different message below.
    // 10 回の繰り返し: どれか 1 つでもトークンを消費していたら、下の別メッセージに使う分が残らないはず。
    for (let index = 0; index < 10; index++) {
      expect(admit(admission, 'same')).toEqual(DUPLICATE);
    }
    expect(admit(admission, 'different')).toEqual(ADMITTED);
  });

  // 【補足】exemptFromDedup（自セッションが起動したプロセスや信頼済みコントローラー向け）は重複チェックだけを免除し、
  // レート制限（バケット）は他の送信者と同様に適用されることの確認。
  it('exempts a sender from the repeat check without exempting it from the rate', () => {
    const { admission } = onClock({ limits: { bucketCapacity: 3 } });
    const request = {
      senderKey: 'own-process',
      body: 'build finished',
      exemptFromDedup: true,
    };
    for (let index = 0; index < 3; index++) {
      expect(admission.admit(request)).toEqual(ADMITTED);
    }
    expect(admission.admit(request)).toEqual(LIMITED);
  });

  // 【補足】`from`（送信者キー）を毎回変える洪水は、送信者ごとのバケットでは止まらないが、全体（グローバル）バケットで止まる。
  it('stops a flood that rotates its sender key at the global limit', () => {
    const { admission } = onClock();
    const capacity = PEER_ADMISSION_LIMITS.globalBucketCapacity;
    for (let index = 0; index < capacity; index++) {
      expect(admission.admit(rotating(index))).toEqual(ADMITTED);
    }
    expect(admission.admit(rotating(capacity))).toEqual(LIMITED);
    // Rejected before a meter was minted, so the flood cannot fill the
    // sender table either.
    // 計量器が作られる前に拒否されるので、洪水が送信者表を埋めることもできない。
    expect(admission.trackedSenderCount()).toBe(capacity);
  });

  // 【補足】送信者表（上限 maxTrackedSenders、ここでは 2）が満杯のときの追い出し方針（LRU + 満タン優先）の確認。
  // noisy は 4 件送ってトークン 0、quiet は 1 件でトークン 3。2 秒後、quiet は満タン（4）、noisy は 1。
  // 新規の newcomer を入れる際、最古の noisy ではなく「誰も制限していない」満タンの quiet が追い出されるべき。
  it('evicts a refilled meter before one that is still holding a sender back', () => {
    const { clock, admission } = onClock({
      limits: {
        bucketCapacity: 4,
        refillPerSecond: 0.5,
        maxTrackedSenders: 2,
        globalBucketCapacity: 1000,
        globalRefillPerSecond: 1000,
      },
    });
    admitMany(admission, 4, (index) => ({
      senderKey: 'noisy',
      body: `message ${index}`,
    }));
    admit(admission, 'just one', 'quiet');

    // Two seconds on: `quiet` is back to full, `noisy` has one token.
    // 2 秒後: `quiet` は満タンに戻り、`noisy` はトークン 1 個。
    clock.advance(2000);
    expect(admit(admission, 'hi', 'newcomer')).toEqual(ADMITTED);
    expect(admission.trackedSenderCount()).toBe(2);

    // `noisy` kept its meter: a fresh one would have given it four.
    // `noisy` は計量器を保持したまま: もし新しく作り直されていたら 4 個与えられていたはず
    // （＝追い出されていれば 2 件目も通ってしまう）。
    expect(admit(admission, 'next', 'noisy')).toEqual(ADMITTED);
    expect(admit(admission, 'and next', 'noisy')).toEqual(LIMITED);
  });

  it('refills the global bucket over time', () => {
    // Without this the first 60 messages a long-lived session ever takes
    // would be its last: every later arrival dropped `rate-limited`, with
    // no recovery short of a restart.
    // これが無ければ、長時間動くセッションが受け取る最初の 60 件が最後のメッセージになってしまう:
    // それ以降の到着はすべて `rate-limited` で捨てられ、再起動しない限り回復しない。
    // 【補足】英語コメントの「60」は古い容量値の名残と【推測】される（現在の globalBucketCapacity は 32）。
    // テストは定数を参照しているので値に依存しない。
    const { clock, admission } = onClock();
    admitMany(admission, PEER_ADMISSION_LIMITS.globalBucketCapacity, rotating);
    expect(admit(admission, 'hello', 'fresh')).toEqual(LIMITED);

    clock.advance(1000 / PEER_ADMISSION_LIMITS.globalRefillPerSecond);
    expect(admit(admission, 'hello', 'fresh')).toEqual(ADMITTED);
    expect(admit(admission, 'hello', 'fresher')).toEqual(LIMITED);
  });

  it('does not charge the global bucket for a message it dropped as a repeat', () => {
    // Otherwise one peer's retry loop starves every other sender.
    // そうしないと、1 つのピアの再試行ループが他のすべての送信者を枯渇させる。
    // 【補足】グローバル容量 3 に対して noisy の重複 3 件がグローバルトークンを消費しないので、quiet の 1 件が通る。
    const { admission } = onClock({
      limits: { bucketCapacity: 2, globalBucketCapacity: 3 },
    });
    expect(admit(admission, 'same', 'noisy')).toEqual(ADMITTED);
    for (let index = 0; index < 3; index++) {
      expect(admit(admission, 'same', 'noisy')).toEqual(DUPLICATE);
    }
    expect(admit(admission, 'hello', 'quiet')).toEqual(ADMITTED);
  });

  it('keeps the buckets on the monotonic clock alone', () => {
    // The repeat window takes the larger of the two clocks so a suspend
    // cannot freeze it. The buckets must not: a forward wall-clock step —
    // an NTP correction, a VM resuming — would hand a peer that is
    // mid-flood a whole fresh burst.
    //
    // 日本語
    // 重複判定の時間窓はサスペンドで止まらないよう 2 つの時計の大きい方を使う。バケットはそうしてはならない:
    // 壁時計が前に飛ぶと（NTP による時刻補正や VM の再開など）、洪水の最中にあるピアに丸ごと新しいバーストを与えてしまう。
    // 【補足】壁時計だけをバケット満タンに十分な時間進めても、単調時計は進んでいないので rate-limited のまま。
    const wall = stubClock();
    const { admission } = onClock({ wallNow: wall.now });
    spendBurst(admission);

    const { bucketCapacity, refillPerSecond } = PEER_ADMISSION_LIMITS;
    wall.advance((bucketCapacity / refillPerSecond) * 1000 + 1);
    expect(admit(admission, 'after the step')).toEqual(LIMITED);
  });

  // 【補足】forgetBody(): 受け入れたが相手に届かなかった（入力キュー満杯・シャットダウン等）メッセージの
  // 重複記録を取り消す。取り消さないと、送信者の正当な再送が「既に届いている」と誤って duplicate 扱いされる。
  describe('forgetBody', () => {
    // 【補足】X→Y と受け入れて Y を取り消すと、基準は X に戻る（記録を全消去してしまうと X の保護も失われる）。
    // そのため再送 Y は通り、その Y も取り消した後の X は duplicate になる。
    it('restores the record the failed message displaced', () => {
      // Clearing instead would drop the protection of the body admitted
      // before it — which may already be in the far model's queue.
      // 代わりに全消去すると、その前に受け入れた本文（既に相手モデルのキューにあるかもしれない）の保護が失われる。
      const { admission } = onClock();
      admit(admission, 'X');
      admit(admission, 'Y');
      admission.forgetBody('peer', 'Y');

      expect(admit(admission, 'Y')).toEqual(ADMITTED);
      admission.forgetBody('peer', 'Y');
      expect(admit(admission, 'X')).toEqual(DUPLICATE);
    });

    // 【補足】古い X を取り消しても、後から受け入れた Y の記録（現在の基準）は残る。
    it('leaves a record a later message owns', () => {
      const { admission } = onClock();
      admit(admission, 'X');
      admit(admission, 'Y');
      admission.forgetBody('peer', 'X');
      expect(admit(admission, 'Y')).toEqual(DUPLICATE);
    });

    // 【補足】messageId 付きで複数の未配送メッセージを順に取り消すと、記録が空になり A も通る。
    it('removes multiple undelivered admissions in arrival order', () => {
      const { admission } = onClock();
      admit(admission, 'A', 'peer', 'a');
      admit(admission, 'B', 'peer', 'b');
      admission.forgetBody('peer', 'A', 'a');
      admission.forgetBody('peer', 'B', 'b');
      expect(admit(admission, 'A')).toEqual(ADMITTED);
    });

    // 【補足】同じ messageId 'a' が再利用されて X が 2 回記録されていても、forgetBody で両方とも消えること。
    it('removes every record owned by a re-used message id', () => {
      const admission = new PeerAdmission();
      admit(admission, 'X', 'peer', 'a');
      admit(admission, 'Y', 'peer', 'b');
      admit(admission, 'X', 'peer', 'a');
      admission.forgetBody('peer', 'X', 'a');
      admission.forgetBody('peer', 'Y', 'b');
      expect(admit(admission, 'X')).toEqual(ADMITTED);
    });

    // 【補足】保留（parked）された X と、時間窓の後に改めて配送（delivered）された同じ本文 X は別の記録。
    // 'parked' の ID で取り消しても 'delivered' の記録は残るので、その直後の X は duplicate になる。
    it('does not remove a later delivered copy with the same body', () => {
      const clock = stubClock();
      const admission = new PeerAdmission({
        now: clock.now,
        wallNow: clock.now,
      });
      admit(admission, 'X', 'peer', 'parked');
      clock.advance(PEER_ADMISSION_LIMITS.dedupWindowMs + 1000);
      admit(admission, 'X', 'peer', 'delivered');
      admission.forgetBody('peer', 'X', 'parked');

      clock.advance(500);
      expect(admit(admission, 'X')).toEqual(DUPLICATE);
    });

    // 【補足】取り消すのは重複記録だけで、消費したトークンは返さない（配送失敗を繰り返させる頻度の上限を保つため）。
    it('leaves the bucket alone', () => {
      const { admission } = onClock({ limits: { bucketCapacity: 1 } });
      admit(admission, 'X');
      admission.forgetBody('peer', 'X');
      expect(admit(admission, 'Z')).toEqual(LIMITED);
    });

    it('is a no-op for a sender it never metered', () => {
      const admission = new PeerAdmission();
      expect(() => admission.forgetBody('nobody', 'X')).not.toThrow();
    });
  });

  // 【補足】送信者キーを 200 通り使っても、メモリ使用量を抑えるため送信者表は上限（8）を超えない。
  it('never tracks more senders than the cap', () => {
    const { admission } = onClock({
      limits: {
        maxTrackedSenders: 8,
        globalBucketCapacity: 1000,
        globalRefillPerSecond: 1000,
      },
    });
    admitMany(admission, 200, rotating);
    expect(admission.trackedSenderCount()).toBe(8);
  });
});
