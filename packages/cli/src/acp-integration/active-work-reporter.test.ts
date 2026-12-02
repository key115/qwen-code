/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: active-work-reporter.ts の ActiveWorkReporter（ACP 接続ごとに
// 「どのセッションがまだ作業中か」の完全スナップショットをデーモンへ定期送信するハートビート送信器）の
// 単体テスト。送信関数 send はモックで、送られた通知を配列 sent に記録して内容を検査する。
// 重点は (1) スナップショットの中身と seq の単調増加、(2) 交渉済みカテゴリでの絞り込み、
// (3) 収集・送信の失敗がタイマー/notifyChanged/flush の外に漏れないこと、
// (4) 失敗時に部分スナップショットを送らないこと（デーモンが生きた作業を回収しないため）。
// 本体の生成箇所: packages/cli/src/acp-integration/acpAgent.ts の new ActiveWorkReporter(...)。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  type ActiveWorkHoldV1,
  type ActiveWorkSnapshotV1,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  ActiveWorkReporter,
  type ActiveWorkSource,
} from './active-work-reporter.js';

// 【補足】定期送信の周期（ミリ秒）。偽タイマー（fake timers）で進める時間の基準にもなる。
const INTERVAL_MS = 5_000;

// 【補足】ホールド（hold: セッションを回収させない理由）を返す正常なソースを作るヘルパー。
function source(
  sessionId: string,
  collect: () => ActiveWorkHoldV1[],
): ActiveWorkSource {
  return { sessionId, collectActiveWorkHolds: collect };
}

// 【補足】収集時に必ず例外を投げる壊れたソース。失敗時の振る舞いの検証に使う。
function throwingSource(sessionId: string): ActiveWorkSource {
  return {
    sessionId,
    collectActiveWorkHolds: () => {
      throw new Error('registry exploded');
    },
  };
}

describe('ActiveWorkReporter', () => {
  let sent: Array<{ method: string; params: Record<string, unknown> }>;
  let send: (method: string, params: Record<string, unknown>) => Promise<void>;

  beforeEach(() => {
    sent = [];
    send = async (method, params) => {
      sent.push({ method, params });
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】記録された通知のうち、アクティブ作業通知メソッドのものだけを取り出して
  // スナップショット型として返す。
  function snapshots(): ActiveWorkSnapshotV1[] {
    return sent
      .filter((call) => call.method === ACTIVE_WORK_NOTIFICATION_METHOD)
      .map((call) => call.params as unknown as ActiveWorkSnapshotV1);
  }

  it('repeats the finished execution ID after a heartbeat send fails', async () => {
    // 【補足】最初の送信（コンストラクタ内の即時発行）が失敗しても、次のスナップショットに
    // finishedBackgroundTurnId が再び載ることを確認する。毎回ソースから導出する完全スナップショット
    // 方式なので、送信失敗に再送処理が不要であることの検証。
    const flakySend = vi
      .fn()
      .mockRejectedValueOnce(new Error('dropped'))
      .mockImplementation(send);
    const reporter = new ActiveWorkReporter(
      flakySend,
      () => [
        {
          sessionId: 's1',
          collectActiveWorkHolds: () => [],
          getFinishedBackgroundTurnId: () => 'finished-1',
        },
      ],
      INTERVAL_MS,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    try {
      await reporter.flush();
      await reporter.flush();
      expect(snapshots().at(-1)?.sessions[0]).toMatchObject({
        finishedBackgroundTurnId: 'finished-1',
        holds: [],
      });
    } finally {
      reporter.dispose();
    }
  });

  it('publishes running state transitions independently of retained holds', async () => {
    // 【補足】ホールド（通知 a1）が残ったままでも、hasRunningBackgroundTasks の true→false の
    // 変化が notifyChanged() 後のスナップショットに反映されることを確認する。
    let running = true;
    const reporter = new ActiveWorkReporter(
      send,
      () => [
        {
          sessionId: 's1',
          collectActiveWorkHolds: () => [
            { category: 'notification' as const, id: 'a1' },
          ],
          hasRunningBackgroundTasks: () => running,
        },
      ],
      INTERVAL_MS,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await reporter.flush();
    expect(snapshots().at(-1)?.sessions[0]?.hasRunningBackgroundTasks).toBe(
      true,
    );
    running = false;
    reporter.notifyChanged();
    await reporter.flush();
    expect(snapshots().at(-1)?.sessions[0]).toMatchObject({
      hasRunningBackgroundTasks: false,
      holds: [{ category: 'notification', id: 'a1' }],
    });
    reporter.dispose();
  });

  it('publishes a full snapshot of every source immediately', async () => {
    // 【補足】全ソース（ホールド無しの s2 も含む）が 1 つのスナップショットに載り、
    // バージョン番号 v も付くことを確認する。ホールド空のセッションも省略してはいけない
    // （省略は「解放済み」を意味してしまう）。
    const reporter = new ActiveWorkReporter(
      send,
      () => [
        source('s1', () => [{ category: 'agent', id: 'a1' }]),
        source('s2', () => []),
      ],
      INTERVAL_MS,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await reporter.flush();

    const last = snapshots().at(-1)!;
    expect(last.v).toBe(ACTIVE_WORK_HEARTBEAT_VERSION);
    expect(last.sessions).toEqual([
      { sessionId: 's1', holds: [{ category: 'agent', id: 'a1' }] },
      { sessionId: 's2', holds: [] },
    ]);
    reporter.dispose();
  });

  it('increases seq monotonically across reports', async () => {
    // 【補足】seq が昇順かつ重複なしであること。デーモンは seq で順序入れ替わりを検出・破棄する。
    const reporter = new ActiveWorkReporter(
      send,
      () => [],
      INTERVAL_MS,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await reporter.flush();
    await reporter.flush();

    const seqs = snapshots().map((s) => s.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    reporter.dispose();
  });

  it('filters only the wire snapshot to negotiated categories', async () => {
    // 【補足】接続時に交渉（negotiate）されたカテゴリ（agent, notification）だけが送信される。
    // 収集自体は行われ（collect は呼ばれる）、送信データ（wire）だけが絞り込まれることを確認する。
    // `satisfies` は値の型を変えずに型適合だけを検査する TypeScript 構文（Java には無い）。
    const collect = vi.fn().mockReturnValue([
      { category: 'agent', id: 'a1' },
      { category: 'shell', id: 'background-shells' },
    ] satisfies ActiveWorkHoldV1[]);
    const reporter = new ActiveWorkReporter(
      send,
      () => [source('s1', collect)],
      INTERVAL_MS,
      ['agent', 'notification'],
    );
    await reporter.flush();

    expect(collect).toHaveBeenCalled();
    expect(snapshots().at(-1)?.sessions).toEqual([
      { sessionId: 's1', holds: [{ category: 'agent', id: 'a1' }] },
    ]);
    reporter.dispose();
  });

  // 【補足】収集中にソースが例外を投げた場合のグループ。報告の失敗がプロセスのクラッシュや
  // プロンプトの失敗に波及しないこと、部分スナップショットを送らないことを検証する。
  describe('when a source throws while collecting', () => {
    it('does not let the failure escape the interval timer', async () => {
      // 【補足】setInterval のコールバック内の例外が uncaughtException にならないことを、
      // 偽タイマーで 3 周期進めて確認する。
      vi.useFakeTimers();
      const onUncaught = vi.fn();
      process.on('uncaughtException', onUncaught);
      try {
        const reporter = new ActiveWorkReporter(
          send,
          () => [throwingSource('s1')],
          INTERVAL_MS,
          ACTIVE_WORK_HOLD_CATEGORIES,
        );
        // The constructor already published once; drive several more ticks.
        // コンストラクタで既に 1 回発行済み。さらに数ティック進める。
        await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
        expect(onUncaught).not.toHaveBeenCalled();
        reporter.dispose();
      } finally {
        process.off('uncaughtException', onUncaught);
      }
    });

    it('does not let the failure escape notifyChanged', async () => {
      const reporter = new ActiveWorkReporter(
        send,
        () => [throwingSource('s1')],
        INTERVAL_MS,
        ACTIVE_WORK_HOLD_CATEGORIES,
      );
      reporter.notifyChanged();
      // The coalesced publish runs in a microtask; if it threw, this await
      // would surface it as an unhandled rejection rather than resolving.
      // まとめられた（coalesced）発行はマイクロタスクで実行される。もしそこで例外が出れば、
      // この await は正常に解決せず、未処理の reject（unhandled rejection）として表面化する。
      await Promise.resolve();
      await Promise.resolve();
      reporter.dispose();
    });

    it('does not reject flush, so a prompt never fails over reporting', async () => {
      // 【補足】flush() はプロンプト処理経路で await されるので、収集失敗でも reject せず
      // undefined で解決することを確認する。
      const reporter = new ActiveWorkReporter(
        send,
        () => [throwingSource('s1')],
        INTERVAL_MS,
        ACTIVE_WORK_HOLD_CATEGORIES,
      );
      await expect(reporter.flush()).resolves.toBeUndefined();
      reporter.dispose();
    });

    it('abandons the whole snapshot rather than sending a partial one', async () => {
      // A session omitted from a report reads as "released" and one reported
      // with no holds reads as "safe to close", so a partial snapshot would
      // invite the daemon to destroy the very work it could not enumerate.
      // 報告から漏れたセッションは「解放済み」、ホールド無しで報告されたセッションは「閉じても安全」と
      // 解釈される。そのため部分的なスナップショットを送ると、列挙できなかった作業そのものを
      // デーモンに破棄させかねない。
      // 【補足】healthy と broken が混在しても、1 件も送信されないこと（全体破棄）を確認する。
      const reporter = new ActiveWorkReporter(
        send,
        () => [
          source('healthy', () => [{ category: 'agent', id: 'a1' }]),
          throwingSource('broken'),
        ],
        INTERVAL_MS,
        ACTIVE_WORK_HOLD_CATEGORIES,
      );
      await reporter.flush();

      expect(snapshots()).toHaveLength(0);
      reporter.dispose();
    });

    it('resumes reporting once collection recovers', async () => {
      // 【補足】一度失敗しても内部状態が壊れず、収集が回復した次の flush から通常どおり送信されること。
      let broken = true;
      const reporter = new ActiveWorkReporter(
        send,
        () => [
          broken
            ? throwingSource('s1')
            : source('s1', () => [{ category: 'agent', id: 'a1' }]),
        ],
        INTERVAL_MS,
        ACTIVE_WORK_HOLD_CATEGORIES,
      );
      await reporter.flush();
      expect(snapshots()).toHaveLength(0);

      broken = false;
      await reporter.flush();

      expect(snapshots()).toHaveLength(1);
      expect(snapshots()[0]?.sessions).toEqual([
        { sessionId: 's1', holds: [{ category: 'agent', id: 'a1' }] },
      ]);
      reporter.dispose();
    });
  });

  it('does not let a failing transport escape either', async () => {
    // 【補足】送信（トランスポート）自体が失敗しても flush は reject しないこと。
    // 送信 Promise チェーン（#tail）が失敗状態のまま残らず、2 回目も正常に解決することも確認する。
    const reporter = new ActiveWorkReporter(
      async () => {
        throw new Error('stream closed');
      },
      () => [source('s1', () => [])],
      INTERVAL_MS,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await expect(reporter.flush()).resolves.toBeUndefined();
    await expect(reporter.flush()).resolves.toBeUndefined();
    reporter.dispose();
  });

  it('stops publishing after dispose', async () => {
    // 【補足】dispose() 後はタイマーが止まり、時間を進めても送信数が増えないこと。
    vi.useFakeTimers();
    const reporter = new ActiveWorkReporter(
      send,
      () => [source('s1', () => [])],
      INTERVAL_MS,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    const before = snapshots().length;
    reporter.dispose();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(snapshots()).toHaveLength(before);
  });
});
