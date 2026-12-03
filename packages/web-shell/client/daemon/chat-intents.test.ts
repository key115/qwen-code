import { describe, expect, it } from 'vitest';
import type {
  Admission,
  IntentResult,
  IntentTarget,
} from '../chat-core/contract.js';
import { createDaemonChatIntents } from './chat-intents.js';

// 【補足】このファイルの役割: ./chat-intents.ts の createDaemonChatIntents()（チャット操作の
// 「意図（intent）」ライフサイクルエンジン）を検証する。中心となる不変条件は
// 「受理（admission: POST がサーバーに受け付けられた）≠ 確立（establishment: 効果が起きた証拠が届いた）」。
// 用語:
// - dispatch(kind, target, transport): 操作（submit 送信 / cancel 中断 / approval 承認）を 1 回の試行として記録し、
//   transport（実際の POST）を実行して受理結果を得る。戻り値は { result, operationId }。
// - settle(operationId, 'settled' | 'failed'): daemon のイベント（ターン終了・承認適用など）＝証拠（witness）を渡す。
// - outcome: 'unsettled'（証拠待ち）/ 'established'（確立）/ 'failed'（失敗）。
// - 行の state: 'pending'（POST 中）/ 'running'（受理済み・証拠待ち）/ 'established' / 'failed'。
// - phase(settled): 行の集合から UI の状態（idle / submitting / running / cancelling / failed）を導出する。
// - setApprovalRequestLive(requestId, live): 承認リクエストがまだ有効か（置き換えられていないか）を伝える。
// - abandon(id): 結果が分からない試行を諦めて failed にする / acknowledge(id): 終了済みの行を UI が消費して解放する。
// 呼び出し元は ./chat-controller.ts で、ここの結果がチャット UI の送信中表示や承認ボタンの状態に影響する。

// 【補足】submit/cancel 用の対象（セッション s1 のターン t1）と、承認用の対象（requestId 付き）。
const target: IntentTarget = { sessionId: 's1', turnId: 't1' };
const approvalTarget = (requestId: string): IntentTarget => ({
  sessionId: 's1',
  requestId,
});
// 【補足】常に「受理された」を返すトランスポート（POST 成功を模す）。
const accepted = async () => 'accepted' as const;

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Deferred パターン）。
// 「POST がまだ応答していない（in-flight）」状態を作り、その間に証拠が届くなどの順序を再現するのに使う。
// Java の CompletableFuture を手動で complete するのに近い。
function deferredAdmission() {
  let resolve!: (admission: Admission) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Admission>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('daemon intents: admission is not establishment', () => {
  // 【補足】送信 POST が受理されても outcome は 'unsettled' のまま、phase は 'running'。
  // ターン終了の証拠を settle で渡して初めて 'established' になり、phase が 'idle' に戻る。
  it('a resolved submit transport alone stays unsettled until the turn settles', async () => {
    const intents = createDaemonChatIntents();
    const { result, operationId } = await intents.dispatch(
      'submit',
      target,
      accepted,
    );
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('unsettled');
    expect(intents.operations.some((op) => op.kind === 'submit')).toBe(true);
    expect(intents.phase('idle')).toBe('running');

    expect(intents.settle(operationId, 'settled')?.outcome).toBe('established');
    expect(intents.phase('idle')).toBe('idle');
  });

  // 【補足】中断も同様に、受理だけでは 'cancelling' 表示を続け、証拠が来てから idle に戻る。
  it('a resolved cancel transport keeps cancelling until settlement evidence', async () => {
    const intents = createDaemonChatIntents();
    const { result, operationId } = await intents.dispatch(
      'cancel',
      target,
      accepted,
    );
    expect(result.outcome).toBe('unsettled');
    expect(intents.phase('idle')).toBe('cancelling');

    expect(intents.settle(operationId, 'settled')?.outcome).toBe('established');
    expect(intents.phase('idle')).toBe('idle');
  });

  // 【補足】置き換えられた（superseded）承認リクエスト r1 への回答は、肯定的な証拠が来ても確立しない。
  // 古い承認ダイアログへの回答を「適用された」と誤表示しないため。新しい r2 への回答は確立する。
  it('a superseded approval decision never establishes on positive evidence', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const first = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    // r2 supersedes r1: r1 is no longer awaiting a decision.
    // r2 が r1 を置き換えた: r1 はもう決定を待っていない。
    intents.setApprovalRequestLive('r1', false);
    intents.setApprovalRequestLive('r2', true);

    expect(intents.settle(first.operationId, 'settled')?.outcome).toBe(
      'unsettled',
    );

    const second = await intents.dispatch(
      'approval',
      approvalTarget('r2'),
      accepted,
    );
    expect(intents.settle(second.operationId, 'settled')?.outcome).toBe(
      'established',
    );
  });

  // 【補足】requestId の無い承認は、どのリクエストへの回答か判定できないので確立させない。
  it('an approval whose request identity is unknown never establishes', async () => {
    const intents = createDaemonChatIntents();
    const { operationId } = await intents.dispatch(
      'approval',
      { sessionId: 's1' },
      accepted,
    );
    expect(intents.settle(operationId, 'settled')?.outcome).toBe('unsettled');
    // The row must terminalize so acknowledge can release it (no permanent leak).
    // 行は終了状態にならなければならない。そうすれば acknowledge で解放できる（永久に残るリークを防ぐ）。
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'failed',
    );
    intents.acknowledge(operationId);
    expect(intents.operations.some((op) => op.id === operationId)).toBe(false);
  });

  // 【補足】同時に有効な複数の承認リクエストは、それぞれ自分の回答で独立に確立する。
  it('concurrently live approval requests each establish on their own decision', async () => {
    const intents = createDaemonChatIntents();
    // The daemon keeps several permission requests pending at once.
    // daemon は複数の権限リクエストを同時に保留にしておける。
    intents.setApprovalRequestLive('r1', true);
    intents.setApprovalRequestLive('r2', true);
    const first = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    const second = await intents.dispatch(
      'approval',
      approvalTarget('r2'),
      accepted,
    );

    expect(intents.settle(first.operationId, 'settled')?.outcome).toBe(
      'established',
    );
    expect(intents.settle(second.operationId, 'settled')?.outcome).toBe(
      'established',
    );
  });

  // 【補足】置き換えられた承認でも、失敗の証拠はそのまま failed として反映される。
  it('a superseded decision that genuinely failed still terminalizes', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const first = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    intents.setApprovalRequestLive('r1', false);
    intents.setApprovalRequestLive('r2', true);

    // Negative evidence is not rewritten by the supersede guard.
    // 否定的な証拠は、置き換えのガードによって書き換えられない。
    expect(intents.settle(first.operationId, 'failed')?.outcome).toBe('failed');
    expect(
      intents.operations.find((op) => op.id === first.operationId)?.state,
    ).toBe('failed');
  });
});

// 【補足】証拠（witness）と試行の対応付け: 証拠は operationId で特定の試行に結び付き、別の試行に影響しない。
describe('daemon intents: witness correlation', () => {
  // 【補足】失敗で終わった試行への遅れて届いた証拠が、その後の再試行（retry）を確立させてはならない。
  it('a late witness for a finished attempt cannot establish a later attempt', async () => {
    const intents = createDaemonChatIntents();
    const finished = await intents.dispatch('submit', target, accepted);
    intents.settle(finished.operationId, 'failed');
    const retry = await intents.dispatch('submit', target, accepted);

    expect(intents.settle(finished.operationId, 'settled')).toBeUndefined();
    expect(
      intents.operations.find((op) => op.id === retry.operationId)?.state,
    ).toBe('running');
    expect(intents.settle(retry.operationId, 'settled')?.outcome).toBe(
      'established',
    );
  });

  // 【補足】一度確立した試行は、後から失敗の証拠が来ても覆らない（終了状態は不変）。
  it('an already-established attempt cannot be re-settled to failed', async () => {
    const intents = createDaemonChatIntents();
    const { operationId } = await intents.dispatch('submit', target, accepted);
    intents.settle(operationId, 'settled');
    expect(intents.settle(operationId, 'failed')).toBeUndefined();
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'established',
    );
  });

  // 【補足】同じ対象への 2 つの試行に、first=failed / second=settled の証拠を「順番どおり」と「逆順」で
  // 渡し、どちらでも結果が同じになることを確認する。1 つ目の証拠を渡した直後は、もう一方がまだ
  // running のままであること（他の試行を巻き込まない）も検査する。最終的に保持されるのは
  // 同じ対象の最新の終了行（second の established）だけ。
  it('out-of-order evidence keeps its effect on its own attempt', async () => {
    const settleInOrder = async (order: readonly ('first' | 'second')[]) => {
      const intents = createDaemonChatIntents();
      const dispatched = {
        first: (await intents.dispatch('submit', target, accepted)).operationId,
        second: (await intents.dispatch('submit', target, accepted))
          .operationId,
      };
      const witnessFor = { first: 'failed', second: 'settled' } as const;
      const outcomes = new Map<string, IntentResult['outcome']>();
      const terminalOf = (name: 'first' | 'second') =>
        witnessFor[name] === 'settled' ? 'established' : 'failed';
      for (const [index, name] of order.entries()) {
        outcomes.set(
          name,
          intents.settle(dispatched[name], witnessFor[name])?.outcome,
        );
        if (index === 0) {
          const states = new Map(
            intents.operations.map((op) => [op.id, op.state]),
          );
          const other = name === 'first' ? 'second' : 'first';
          expect(states.get(dispatched[name])).toBe(terminalOf(name));
          expect(states.get(dispatched[other])).toBe('running');
        }
      }
      expect(intents.operations.map((op) => [op.id, op.state])).toEqual([
        [dispatched.second, 'established'],
      ]);
      return { first: outcomes.get('first'), second: outcomes.get('second') };
    };

    const expected = { first: 'failed', second: 'established' };
    expect(await settleInOrder(['first', 'second'])).toEqual(expected);
    expect(await settleInOrder(['second', 'first'])).toEqual(expected);
  });
});

// 【補足】送信順序と、POST 応答待ち（in-flight）中の試行の識別。
describe('daemon intents: dispatch order and in-flight identity', () => {
  // 【補足】POST の応答を待つ前に行を 'pending' で記録する。送信中表示を即座に出すため。
  it('records a pending attempt before the transport resolves', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('submit', target, () => gate.promise);
    // The row exists and the phase is submitting while the request is in flight.
    // リクエストが応答待ちの間も行は存在し、phase は submitting（送信中）になる。
    expect(intents.operations.some((op) => op.state === 'pending')).toBe(true);
    expect(intents.phase('idle')).toBe('submitting');
    gate.resolve('accepted');
    await pending;
    expect(intents.phase('idle')).toBe('running');
  });

  // 【補足】同じ対象への試行のうち保持されるのは「後に送信した方」であり「後に応答が返った方」ではない。
  // ネットワークの応答順の揺らぎで、新しい送信の結果が古い送信の結果に上書きされないため。
  it('retention keeps the later-dispatched attempt, not the later-resolved one', async () => {
    const intents = createDaemonChatIntents();
    const slow = deferredAdmission();
    const firstPromise = intents.dispatch('submit', target, () => slow.promise);
    // A second submit on the same target completes while the first is in flight.
    // 1 つ目が応答待ちの間に、同じ対象への 2 つ目の送信が完了する。
    const second = await intents.dispatch('submit', target, accepted);
    slow.resolve('accepted');
    const first = await firstPromise;

    intents.settle(first.operationId, 'failed');
    intents.settle(second.operationId, 'settled');
    expect(intents.operations.map((op) => [op.id, op.state])).toEqual([
      [second.operationId, 'established'],
    ]);
  });
});

// 【補足】POST が例外で終わり受理されたか不明（admission: 'unknown'）な場合でも、abandon で
// 抜け出せること（UI が送信中/中断中のまま固まらないこと）を確認する。
describe('daemon intents: unknown admission has an exit', () => {
  it('a thrown submit transport can be abandoned so the phase does not latch', async () => {
    const intents = createDaemonChatIntents();
    const { result, operationId } = await intents.dispatch(
      'submit',
      target,
      async () => {
        throw new Error('daemon restarting');
      },
    );
    expect(result.admission).toBe('unknown');
    expect(result.outcome).toBe('unsettled');
    expect(intents.phase('idle')).toBe('running');
    // No witness can terminalize an unknown admission through settle.
    // 受理が不明な試行は、どの証拠を settle で渡しても終了状態にできない。
    expect(intents.settle(operationId, 'settled')?.outcome).toBe('unsettled');
    expect(intents.settle(operationId, 'failed')?.outcome).toBe('unsettled');

    intents.abandon(operationId);
    expect(intents.phase('idle')).toBe('idle');
    expect(
      intents.operations.some(
        (op) =>
          op.kind === 'submit' &&
          op.state !== 'failed' &&
          op.state !== 'established',
      ),
    ).toBe(false);
  });

  it('a thrown cancel transport can be abandoned so cancelling clears', async () => {
    const intents = createDaemonChatIntents();
    const { operationId } = await intents.dispatch(
      'cancel',
      target,
      async () => {
        throw new Error('daemon restarting');
      },
    );
    expect(intents.phase('idle')).toBe('cancelling');
    intents.abandon(operationId);
    expect(intents.phase('idle')).toBe('idle');
  });

  // 【補足】abandon は確立済みの行や存在しない id には何もしない（undefined を返す）。
  it('abandon never establishes and is a no-op on terminal or unknown ids', async () => {
    const intents = createDaemonChatIntents();
    const { operationId } = await intents.dispatch('submit', target, accepted);
    intents.settle(operationId, 'settled');
    expect(intents.abandon(operationId)).toBeUndefined();
    expect(intents.abandon('daemon-intent-404')).toBeUndefined();
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'established',
    );
  });
});

// 【補足】受理結果ごとの扱い。
describe('daemon intents: admission handling', () => {
  // 【補足】受理されなかった（rejected）送信は outcome を持たず、行も記録しない（UI に何も残さない）。
  it('a rejected admission carries no outcome and is not tracked', async () => {
    const intents = createDaemonChatIntents();
    const { result, operationId } = await intents.dispatch(
      'submit',
      target,
      async () => 'rejected',
    );
    expect(result.admission).toBe('rejected');
    expect(result.outcome).toBeUndefined();
    expect(intents.operations).toEqual([]);
    expect(intents.phase('idle')).toBe('idle');
    expect(intents.settle(operationId, 'settled')).toBeUndefined();
  });

  it('a failed witness produces a failed outcome', async () => {
    const intents = createDaemonChatIntents();
    const { operationId } = await intents.dispatch('submit', target, accepted);
    expect(intents.settle(operationId, 'failed')?.outcome).toBe('failed');
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'failed',
    );
  });

  it('settling an unknown intent is a no-op', () => {
    const intents = createDaemonChatIntents();
    expect(intents.settle('daemon-intent-404', 'settled')).toBeUndefined();
  });
});

// 【補足】operations スナップショットの参照の安定性と、保持する行の上限。
describe('daemon intents: observable snapshot and retention', () => {
  // 【補足】状態が変わらない限り operations は同じ配列参照を返し、変わったときだけ新しい参照にする。
  // React の useSyncExternalStore が参照比較で再描画を判断するため、毎回新しい配列だと無限再描画になる。
  it('keeps a stable operations snapshot identity between state changes', async () => {
    const intents = createDaemonChatIntents();
    expect(intents.operations).toBe(intents.operations);
    const { operationId } = await intents.dispatch('submit', target, accepted);
    const snapshot = intents.operations;
    expect(intents.operations).toBe(snapshot);
    intents.settle(operationId, 'settled');
    expect(intents.operations).not.toBe(snapshot);
    expect(intents.operations).toBe(intents.operations);
  });

  // 【補足】同じ対象の送信は最新の終了行 1 つだけ保持し、古い行が溜まり続けないようにする。
  it('keeps at most the latest terminal submit per target', async () => {
    const intents = createDaemonChatIntents();
    const first = await intents.dispatch('submit', target, accepted);
    intents.settle(first.operationId, 'settled');
    const second = await intents.dispatch('submit', target, accepted);
    intents.settle(second.operationId, 'failed');
    const submits = intents.operations.filter((op) => op.kind === 'submit');
    expect(submits).toHaveLength(1);
    expect(submits[0].state).toBe('failed');
  });

  // 【補足】acknowledge は UI が結果を表示し終えた終了行を解放する。未終了の行は対象外で残る。
  it('acknowledge releases a consumed terminal row and keeps the rest', async () => {
    const intents = createDaemonChatIntents();
    const first = await intents.dispatch(
      'submit',
      { sessionId: 's1', turnId: 't1' },
      accepted,
    );
    const second = await intents.dispatch(
      'submit',
      { sessionId: 's1', turnId: 't2' },
      accepted,
    );
    intents.settle(first.operationId, 'settled');
    intents.settle(second.operationId, 'settled');
    expect(intents.operations).toHaveLength(2);

    intents.acknowledge(first.operationId);
    expect(intents.operations.map((op) => op.id)).toEqual([second.operationId]);
    // Acknowledging a non-terminal row keeps it.
    // 終了していない行を acknowledge しても残る。
    const third = await intents.dispatch(
      'submit',
      { sessionId: 's1', turnId: 't3' },
      accepted,
    );
    intents.acknowledge(third.operationId);
    expect(intents.operations.some((op) => op.id === third.operationId)).toBe(
      true,
    );
  });
});

// 【補足】記録した対象の不変性と、証拠が届くタイミングの境界条件（POST 中・abandon 後など）。
describe('daemon intents: recorded-target and evidence boundaries', () => {
  // 【補足】dispatch 後に呼び出し側が target オブジェクトを書き換えても、エンジンは記録時のコピーを使う。
  it('a caller mutating its target object cannot revive a superseded approval', async () => {
    const intents = createDaemonChatIntents();
    // A mutable fixture: the scenario guards a caller mutating the object it
    // passed, so it must not be typed as the readonly IntentTarget.
    // 変更可能なフィクスチャ: このシナリオは呼び出し側が渡したオブジェクトを書き換える場合を
    // 守るものなので、readonly の IntentTarget 型にしてはならない。
    const mutableTarget = { sessionId: 's1', requestId: 'r1' };
    intents.setApprovalRequestLive('r1', true);
    const { operationId } = await intents.dispatch(
      'approval',
      mutableTarget,
      accepted,
    );
    intents.setApprovalRequestLive('r1', false);
    intents.setApprovalRequestLive('r2', true);
    // The caller retargets the object it still holds after dispatch.
    // 呼び出し側が、dispatch 後も保持しているオブジェクトの対象を差し替える。
    mutableTarget.requestId = 'r2';

    expect(intents.settle(operationId, 'settled')?.outcome).toBe('unsettled');
    // The recorded row still claims the identity it was dispatched for.
    // 記録された行は、送信時の識別子を保ったまま。
    expect(
      intents.operations.find((op) => op.id === operationId)?.target.requestId,
    ).toBe('r1');
  });

  // 【補足】POST の応答より先に証拠（イベント）が届くことは実際にある（SSE の方が速い場合など）。
  // その証拠は保留しておき、受理が判明した時点で適用して確立させる。
  it('evidence delivered during the POST is applied once admission resolves', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('cancel', target, () => gate.promise);
    // Settlement arrives while the transport is still in flight.
    // トランスポートがまだ応答待ちの間に確定の証拠が届く。
    const early = intents.settle(
      intents.operations.find((op) => op.kind === 'cancel')!.id,
      'settled',
    );
    expect(early?.outcome).toBe('unsettled');
    gate.resolve('accepted');
    const { operationId } = await pending;
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'established',
    );
    expect(intents.phase('idle')).toBe('idle');
  });

  // 【補足】受理済みの試行は abandon できない（証拠がこれから届く可能性があるため）。
  it('abandon is a no-op on an accepted attempt so its evidence can still land', async () => {
    const intents = createDaemonChatIntents();
    const { operationId } = await intents.dispatch('submit', target, accepted);
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'running',
    );
    expect(intents.abandon(operationId)).toBeUndefined();
    expect(intents.operations.find((op) => op.id === operationId)?.state).toBe(
      'running',
    );
    expect(intents.settle(operationId, 'settled')?.outcome).toBe('established');
  });

  it('an approval establishes while its request is live and the engine releases it on settle', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const first = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    // Answering the request (settling it) while it is still live establishes;
    // the caller does not clear liveness on answer.
    // リクエストがまだ有効なうちに回答（確定）すれば確立する。呼び出し側は回答時に有効性を解除しない。
    expect(intents.settle(first.operationId, 'settled')?.outcome).toBe(
      'established',
    );
    // The engine released the identity, so a re-delivered decision for the
    // same settled request no longer establishes.
    // エンジンが識別子を解放したので、確定済みの同じリクエストへの決定が再配信されても、もう確立しない。
    const again = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    expect(intents.settle(again.operationId, 'settled')?.outcome).toBe(
      'unsettled',
    );
  });

  // 【補足】失敗 → 再試行成功の後、成功行を acknowledge しても、置き換えられた古い失敗行が復活しない。
  it('acknowledging the successful retry does not resurrect the superseded failure', async () => {
    const intents = createDaemonChatIntents();
    const first = await intents.dispatch('submit', target, accepted);
    intents.settle(first.operationId, 'failed');
    const retry = await intents.dispatch('submit', target, accepted);
    intents.settle(retry.operationId, 'settled');
    expect(intents.operations.map((op) => op.id)).toEqual([retry.operationId]);

    intents.acknowledge(retry.operationId);
    expect(intents.operations).toEqual([]);
  });

  it('a late transport response cannot revive an abandoned in-flight cancel', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('cancel', target, () => gate.promise);
    const cancelId = intents.operations.find((op) => op.kind === 'cancel')!.id;
    // Abandon while the POST is still in flight.
    // POST がまだ応答待ちの間に abandon する。
    intents.abandon(cancelId);
    expect(intents.phase('idle')).toBe('idle');
    // The transport then resolves accepted; it must not revive the attempt, and
    // the returned result must agree with the published failed row.
    // その後トランスポートが accepted で応答する。試行を復活させてはならず、返される結果も
    // 公開済みの failed 行と一致しなければならない。
    gate.resolve('accepted');
    const { result } = await pending;
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('failed');
    expect(intents.operations.find((op) => op.id === cancelId)?.state).toBe(
      'failed',
    );
    expect(intents.phase('idle')).toBe('idle');
    expect(intents.settle(cancelId, 'settled')).toBeUndefined();
  });

  // 【補足】「失敗」と「置き換え」は別物。失敗した承認の再試行は確立できる。
  it('a retry after a failed decision still establishes (failed is not supersession)', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const first = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    expect(intents.settle(first.operationId, 'failed')?.outcome).toBe('failed');
    // The failed decision did not supersede r1; a retry can still establish.
    // 失敗した決定は r1 を置き換えたわけではないので、再試行はまだ確立できる。
    const retry = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    expect(intents.settle(retry.operationId, 'settled')?.outcome).toBe(
      'established',
    );
  });

  it('an establishment via in-flight evidence also releases the request identity', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const gate = deferredAdmission();
    const pending = intents.dispatch(
      'approval',
      approvalTarget('r1'),
      () => gate.promise,
    );
    const id = intents.operations.find((op) => op.kind === 'approval')!.id;
    intents.settle(id, 'settled');
    gate.resolve('accepted');
    await pending;
    expect(intents.operations.find((op) => op.id === id)?.state).toBe(
      'established',
    );
    // The in-flight path released the identity, so a re-delivered decision for
    // the same request no longer establishes.
    // 応答待ち中の経路でも識別子が解放されるので、同じリクエストへの決定が再配信されても、もう確立しない。
    const again = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    expect(intents.settle(again.operationId, 'settled')?.outcome).toBe(
      'unsettled',
    );
  });

  // 【補足】置き換えられた承認も、acknowledge で行を解放できる（行が残り続けない）。
  it('a superseded approval decision gets a terminal exit and can be acknowledged', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const { operationId } = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    intents.setApprovalRequestLive('r1', false);
    expect(intents.settle(operationId, 'settled')?.outcome).toBe('unsettled');
    intents.acknowledge(operationId);
    expect(intents.operations.some((op) => op.id === operationId)).toBe(false);
  });

  // 【補足】abandon 後に POST が rejected で応答したら、行は削除される。
  it('an abandoned in-flight attempt whose POST rejects is not tracked', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('submit', target, () => gate.promise);
    const id = intents.operations.find((op) => op.kind === 'submit')!.id;
    intents.abandon(id);
    gate.resolve('rejected');
    const { result } = await pending;
    expect(result.admission).toBe('rejected');
    expect(intents.operations.some((op) => op.id === id)).toBe(false);
  });

  // 【補足】承認の有効性は settle した時点の値で固定される。settle 時に無効だった決定は、後で
  // 有効に戻されても確立しない。
  it('in-flight approval currency is frozen at settle time', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const gate = deferredAdmission();
    const pending = intents.dispatch(
      'approval',
      approvalTarget('r1'),
      () => gate.promise,
    );
    const id = intents.operations.find((op) => op.kind === 'approval')!.id;
    intents.setApprovalRequestLive('r1', false);
    intents.settle(id, 'settled');
    // Re-marking the request live after the settle must not revive the decision.
    // settle の後にリクエストを再び有効にしても、決定を復活させてはならない。
    intents.setApprovalRequestLive('r1', true);
    gate.resolve('accepted');
    const { result } = await pending;
    expect(result.outcome).toBe('unsettled');
    expect(intents.operations.find((op) => op.id === id)?.state).not.toBe(
      'established',
    );
  });

  it('an in-flight establishment settled while live survives a later supersede', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const gate = deferredAdmission();
    const pending = intents.dispatch(
      'approval',
      approvalTarget('r1'),
      () => gate.promise,
    );
    const id = intents.operations.find((op) => op.kind === 'approval')!.id;
    // Settled while the request is live: currency is frozen at settle time.
    // リクエストが有効な間に確定した: 有効性は settle 時点で固定される。
    intents.settle(id, 'settled');
    // Superseding after the settle must not discard the legitimate establishment.
    // settle の後に置き換えられても、正当な確立を破棄してはならない。
    intents.setApprovalRequestLive('r1', false);
    gate.resolve('accepted');
    const { result } = await pending;
    expect(result.outcome).toBe('established');
  });

  // 【補足】POST 中に証拠が届いても、受理が判明するまでは 'pending'・phase 'submitting' のまま。
  it('in-flight evidence keeps a pending submit in submitting until admission', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('submit', target, () => gate.promise);
    const id = intents.operations.find((op) => op.kind === 'submit')!.id;
    intents.settle(id, 'settled');
    expect(intents.phase('idle')).toBe('submitting');
    expect(intents.operations.find((op) => op.id === id)?.state).toBe(
      'pending',
    );
    gate.resolve('accepted');
    const { result } = await pending;
    expect(result.outcome).toBe('established');
  });

  // 【補足】保留中の確定証拠を持つ試行は abandon できない（証拠を捨てない）。
  it('abandon cannot discard held settlement evidence', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('submit', target, () => gate.promise);
    const id = intents.operations.find((op) => op.kind === 'submit')!.id;
    intents.settle(id, 'settled');
    expect(intents.abandon(id)).toBeUndefined();
    gate.resolve('accepted');
    const { result } = await pending;
    expect(result.outcome).toBe('established');
  });

  it('a transport that throws after an in-flight settle stays abandonable', async () => {
    const intents = createDaemonChatIntents();
    const gate = deferredAdmission();
    const pending = intents.dispatch('submit', target, () => gate.promise);
    const id = intents.operations.find((op) => op.kind === 'submit')!.id;
    // The turn-end event arrives while the POST is in flight…
    // POST の応答待ち中にターン終了イベントが届き…
    intents.settle(id, 'settled');
    // …then the POST throws. Admission is unknown, so the held witness can
    // never certify and the row must remain abandonable (no latched phase).
    // …その後 POST が例外を投げる。受理が不明なので、保留中の証拠は決して確定に使えず、
    // 行は abandon 可能なままでなければならない（phase が固まらないように）。
    gate.reject(new Error('daemon restarting'));
    await pending;
    expect(intents.abandon(id)).toBeDefined();
    expect(intents.operations.find((op) => op.id === id)?.state).toBe('failed');
    expect(intents.phase('idle')).toBe('idle');
    intents.acknowledge(id);
    expect(intents.operations.some((op) => op.id === id)).toBe(false);
  });

  // 【補足】証拠が再配信されたら、置き換えの判定はその時点の有効性で計算し直す。
  it('a re-delivered in-flight decision recomputes supersession', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const gate = deferredAdmission();
    const pending = intents.dispatch(
      'approval',
      approvalTarget('r1'),
      () => gate.promise,
    );
    const id = intents.operations.find((op) => op.kind === 'approval')!.id;
    intents.setApprovalRequestLive('r1', false);
    intents.settle(id, 'settled'); // superseded -> flag set （置き換え済み → フラグが立つ）
    intents.setApprovalRequestLive('r1', true);
    intents.settle(id, 'settled'); // re-delivered while live -> flag recomputed （有効な間に再配信 → フラグ再計算）
    gate.resolve('accepted');
    const { result } = await pending;
    // The returned outcome and the published row state must agree, and the
    // identity must be released so a re-delivery cannot establish twice.
    // 返される結果と公開される行の状態は一致しなければならず、識別子は解放されて、
    // 再配信で二重に確立できないようにしなければならない。
    expect(result.outcome).toBe('established');
    expect(intents.operations.find((op) => op.id === id)?.state).toBe(
      'established',
    );
    const again = await intents.dispatch(
      'approval',
      approvalTarget('r1'),
      accepted,
    );
    expect(intents.settle(again.operationId, 'settled')?.outcome).toBe(
      'unsettled',
    );
  });

  // 【補足】有効な間に確定した後、置き換え → 重複配信が来ても、正当な確定を弱めない（established のまま）。
  it('a duplicate delivery after a supersede does not weaken a validly-settled pending approval', async () => {
    const intents = createDaemonChatIntents();
    intents.setApprovalRequestLive('r1', true);
    const gate = deferredAdmission();
    const pending = intents.dispatch(
      'approval',
      approvalTarget('r1'),
      () => gate.promise,
    );
    const id = intents.operations.find((op) => op.kind === 'approval')!.id;
    intents.settle(id, 'settled'); // settled while live （有効な間に確定）
    intents.setApprovalRequestLive('r1', false); // supersede （置き換え）
    intents.settle(id, 'settled'); // duplicate delivery must not weaken it （重複配信で弱めてはならない）
    gate.resolve('accepted');
    const { result } = await pending;
    expect(result.outcome).toBe('established');
    expect(intents.operations.find((op) => op.id === id)?.state).toBe(
      'established',
    );
  });

  // 【補足】行が無いときは、渡された確定状態（ここでは 'failed'）をそのまま phase として返す。
  it('phase passes the failed settled state through', () => {
    expect(createDaemonChatIntents().phase('failed')).toBe('failed');
  });

  // 【補足】記録された target は Object.freeze 済みで、operations 経由でも書き換えられない。
  it('the recorded target is frozen against writes through operations', async () => {
    const intents = createDaemonChatIntents();
    await intents.dispatch('approval', approvalTarget('r1'), accepted);
    const recorded = intents.operations[0].target;
    expect(Object.isFrozen(recorded)).toBe(true);
    expect(() => {
      (recorded as { requestId?: string }).requestId = 'r2';
    }).toThrow();
  });
});
