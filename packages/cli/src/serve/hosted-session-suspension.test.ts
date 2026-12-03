/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTED_IDLE_SUSPEND_MS,
  admitSuspensionWork,
  armIdleSuspension,
  beginSuspensionClose,
  clearSuspension,
  createSuspension,
  disarmIdleSuspension,
  escalateSuspension,
  idleSuspensionDelay,
  markSuspensionTeardown,
  recordSuspensionActivity,
  releaseSuspensionWork,
  revertSuspension,
  runSuspensionAttempt,
  suspensionReconcileMs,
  suspensionRefusalCode,
  type SuspensionAttemptDeps,
} from './hosted-session-suspension.js';

// 【補足】このファイルの役割: hosted-session-suspension.ts（Hosted セッションのアイドル停止
// （idle suspension）用の状態機械）のユニットテスト。
// 対象モジュールは HTTP ルートやストアに依存しない純粋なロジックなので、依存関数
// （SuspensionAttemptDeps）をすべてテスト側で差し替え、競合状態（race）を決定的に再現している。
// 検証の柱は次の 4 つ:
// 1. 照合待ち時間（suspensionReconcileMs）がリース期間＋Store タイムアウトを必ず上回ること
// 2. ゲート（open → closing → blocked）の遷移と、作業の受け付け/解放のカウント
// 3. アイドルタイマー（ジッター付き）の発火・再設定・解除（Vitest のフェイクタイマーを使用）
// 4. runSuspensionAttempt() が「不可逆境界（最初の teardown 呼び出し）」の前なら必ず revert し、
//    後なら決して revert せず、再試行上限で blocked にエスカレーションすること
// 実運用での呼び出し元は hosted-harness-session/session-suspension.ts。

// 【補足】再試行上限到達後に「どれだけ待てば安全にゲートを解除できるか」の計算を検証する。
// 待ち時間がリースより短いと、まだ有効なリースの下で古い seal が後から書き込まれ得るため危険。
describe('suspension reconciliation bound', () => {
  it('exceeds the lease plus the Store request timeout at every lease', () => {
    // The lease is client-supplied up to MAX_LEASE_MILLIS (300s). A bound
    // tuned for the 60s default would clear the gate under a live lease.
    //
    // 日本語
    // リース期間はクライアント指定で最大 MAX_LEASE_MILLIS（300 秒）まで取りうる。既定の 60 秒に
    // 合わせた上限値だと、まだ有効なリースの下でゲートを解除してしまう。
    // 【補足】そのため 60s / 120s / 300s の各リースで「リース + 30 秒（Store タイムアウト）」を
    // 超えることを確認している。
    for (const lease of [60_000, 120_000, 300_000]) {
      expect(suspensionReconcileMs(lease)).toBeGreaterThan(lease + 30_000);
    }
    // The 60s default lease is the candidate the design names (100s).
    // 既定の 60 秒リースでは、設計書が挙げる候補値（100 秒 = 60 + 30 + 余裕 10）になる。
    expect(suspensionReconcileMs(60_000)).toBe(100_000);
    expect(suspensionReconcileMs(300_000)).toBeGreaterThan(
      suspensionReconcileMs(60_000),
    );
  });
});

// 【補足】ゲート状態の遷移と、それに対応する拒否コード・作業カウントの基本動作を検証する。
describe('suspension gate', () => {
  // 【補足】open の間は拒否なし（undefined）、closing では 'hosted_session_closing'、
  // 上限到達（escalate）後は 'hosted_session_teardown_blocked' を返すこと。
  // HTTP 呼び出し元はこのコードを見て「少し待てば再開できる」か「運用者の復旧が必要」かを区別する。
  it('answers closing while converging and teardown_blocked at the cap', () => {
    const suspension = createSuspension(0);
    expect(suspensionRefusalCode(suspension)).toBeUndefined();
    beginSuspensionClose(suspension);
    expect(suspensionRefusalCode(suspension)).toBe('hosted_session_closing');
    escalateSuspension(suspension);
    expect(suspensionRefusalCode(suspension)).toBe(
      'hosted_session_teardown_blocked',
    );
  });

  // 【補足】作業の受け付けは open の間だけで、closing 後は false（カウントも増えない）。
  // 解放は受け付け数より多く呼んでも 0 未満にならない（二重 finally などへの防御）ことも確認する。
  it('admits work only while open and counts it until release', () => {
    const suspension = createSuspension(0);
    expect(admitSuspensionWork(suspension)).toBe(true);
    expect(admitSuspensionWork(suspension)).toBe(true);
    expect(suspension.admittedWork).toBe(2);
    beginSuspensionClose(suspension);
    expect(admitSuspensionWork(suspension)).toBe(false);
    expect(suspension.admittedWork).toBe(2);
    releaseSuspensionWork(suspension);
    releaseSuspensionWork(suspension);
    releaseSuspensionWork(suspension);
    expect(suspension.admittedWork).toBe(0);
  });

  // 【補足】closing → open への取り消し（revert）は teardown 開始前だけ可能。revert 時は
  // lastActivity が更新されアイドル期間がやり直しになる。markSuspensionTeardown() 後は
  // revert が false を返し、ゲートは closing のまま残ること（不可逆境界の保証）。
  it('reverts only before the first teardown call', () => {
    const suspension = createSuspension(0);
    beginSuspensionClose(suspension);
    expect(revertSuspension(suspension, 50)).toBe(true);
    expect(suspension.gate).toBe('open');
    expect(suspension.lastActivity).toBe(50);
    beginSuspensionClose(suspension);
    markSuspensionTeardown(suspension);
    expect(revertSuspension(suspension, 60)).toBe(false);
    expect(suspension.gate).toBe('closing');
    expect(suspension.teardownStarted).toBe(true);
  });

  // 【補足】clearSuspension()（後始末の完了確認時の経路）が gate・teardownStarted・
  // teardownAttempts をすべて初期状態に戻し、次回のコールドオープンを許すことを確認する。
  it('clears the gate only through the confirmed-complete path', () => {
    const suspension = createSuspension(0);
    beginSuspensionClose(suspension);
    markSuspensionTeardown(suspension);
    suspension.teardownAttempts = 3;
    clearSuspension(suspension);
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
    expect(suspension.teardownAttempts).toBe(0);
  });
});

// 【補足】アイドルタイマーの検証。vi.useFakeTimers() で setTimeout を仮想時間に置き換え、
// vi.advanceTimersByTime() で時間を進めて、10 分待たずに発火タイミングを確認する。
// afterEach で実タイマーに戻し、他のテストへ影響が漏れないようにしている。
describe('idle timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】random を常に 1（ジッター最大）に固定し、
  // アイドル期間ちょうど手前では発火せず、期間 ×1.1 を過ぎたら 1 回だけ発火することを確認する。
  it('fires after the idle period with at most 10% jitter', () => {
    const suspension = createSuspension(0);
    let fired = 0;
    armIdleSuspension(suspension, {
      idleMs: HOSTED_IDLE_SUSPEND_MS,
      onTimeout: () => {
        fired += 1;
      },
      random: () => 1,
    });
    vi.advanceTimersByTime(HOSTED_IDLE_SUSPEND_MS - 1);
    expect(fired).toBe(0);
    vi.advanceTimersByTime(HOSTED_IDLE_SUSPEND_MS * 0.1 + 1);
    expect(fired).toBe(1);
  });

  // 【補足】乱数が 0 / 0.5 / 1 のどれでも遅延が [idleMs, idleMs × 1.1] に収まること。
  // ジッターは同時にアイドルになった多数のセッションが一斉に停止するのを避けるためのもの。
  it('keeps the jitter within the fraction for any draw', () => {
    for (const draw of [0, 0.5, 1]) {
      const delay = idleSuspensionDelay(1000, () => draw);
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(1100);
    }
  });

  // 【補足】900ms 時点で再設定（rearm）すると期間が最初からやり直しになり、合計 1800ms では
  // まだ発火しない（再設定から 1000ms で発火）。その後 disarm すれば、時間が進んでも発火しない。
  it('rearming resets the period and disarming cancels it', () => {
    const suspension = createSuspension(0);
    let fired = 0;
    const options = {
      idleMs: 1000,
      onTimeout: () => {
        fired += 1;
      },
      random: () => 0,
    };
    armIdleSuspension(suspension, options);
    vi.advanceTimersByTime(900);
    recordSuspensionActivity(suspension, 900);
    armIdleSuspension(suspension, options);
    vi.advanceTimersByTime(900);
    expect(fired).toBe(0);
    vi.advanceTimersByTime(100);
    expect(fired).toBe(1);
    armIdleSuspension(suspension, options);
    disarmIdleSuspension(suspension);
    vi.advanceTimersByTime(2000);
    expect(fired).toBe(1);
  });

  // 【補足】すでに closing のセッションにはタイマーを設定しない（停止処理中に二重で停止試行が
  // 走るのを防ぐ）。idleTimer が undefined のままであることも確認する。
  it('does not arm a gated session', () => {
    const suspension = createSuspension(0);
    beginSuspensionClose(suspension);
    let fired = 0;
    armIdleSuspension(suspension, {
      idleMs: 1000,
      onTimeout: () => {
        fired += 1;
      },
    });
    vi.advanceTimersByTime(2000);
    expect(fired).toBe(0);
    expect(suspension.idleTimer).toBeUndefined();
  });
});

// 【補足】runSuspensionAttempt()（停止試行 1 回分の本体）の検証。
// 各テストは harness() で作った依存一式を、必要な部分だけ overrides で差し替えて使う。
describe('suspension attempt driver', () => {
  // 【補足】テスト用の依存（SuspensionAttemptDeps）を組み立てるヘルパー。
  // - 既定では「保留入力なし・実行中作業なし・teardown 成功」の、停止できる状態を表す。
  // - markClosing / teardown / removeResident / rearm は呼ばれた順に calls へ記録し、
  //   テストでは呼び出し順序（どこで止まったか）を toEqual で厳密に比較する。
  // - now / sleep は仮想時計 clock を使い、sleep は待たずに時計を進めるだけにする
  //   （実時間を消費せず、上限付き待機やバックオフを即座に通過させるため）。
  // - waitMs=1000, retryCap=3 と小さくし、random は 0 固定でジッターを排除する。
  // - Partial<T> は「T の全プロパティを省略可能にした型」。`...overrides` のスプレッド構文で
  //   既定値を後勝ちで上書きする（Java のビルダーで一部だけ設定するイメージ）。
  function harness(overrides: Partial<SuspensionAttemptDeps> = {}) {
    const suspension = createSuspension(0);
    let clock = 0;
    const calls: string[] = [];
    const deps: SuspensionAttemptDeps = {
      pendingInputs: async () => false,
      markClosing: (attemptStart) => {
        calls.push(`markClosing:${attemptStart}`);
        return beginSuspensionClose(suspension);
      },
      liveWork: () => false,
      teardown: async () => {
        calls.push('teardown');
      },
      removeResident: () => {
        calls.push('removeResident');
      },
      rearm: () => {
        calls.push('rearm');
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      waitMs: 1000,
      retryCap: 3,
      random: () => 0,
      ...overrides,
    };
    return { suspension, deps, calls };
  }

  // 【補足】正常系: markClosing → teardown → removeResident の順に呼ばれ、結果は 'suspended'。
  // 停止完了後はゲートが open に戻る（次の要求でストアからコールドオープンできる）ことを確認する。
  it('suspends an idle session and clears the gate for a cold open', async () => {
    const { suspension, deps, calls } = harness();
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('suspended');
    expect(calls).toEqual(['markClosing:0', 'teardown', 'removeResident']);
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
  });

  // 【補足】beforeTeardown（最後の取り消し可能ステップ）が teardown より前に呼ばれる順序を検証する。
  it('runs the reversible hook before the irreversible teardown', async () => {
    const { suspension, deps, calls } = harness({
      beforeTeardown: () => {
        calls.push('beforeTeardown');
        return true;
      },
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('suspended');
    expect(calls).toEqual([
      'markClosing:0',
      'beforeTeardown',
      'teardown',
      'removeResident',
    ]);
  });

  // 【補足】beforeTeardown が false を返したら、teardown を呼ばずに revert し、rearm で
  // アイドルタイマーを再設定して稼働を続けること（結果 'reverted'）。
  it('reverts when the reversible hook refuses the freeze', async () => {
    const { suspension, deps, calls } = harness({
      beforeTeardown: () => {
        calls.push('beforeTeardown');
        return false;
      },
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('reverted');
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
    expect(calls).toEqual(['markClosing:0', 'beforeTeardown', 'rearm']);
  });

  // 【補足】beforeTeardown が例外を投げた場合も、closing のまま放置せず revert してから
  // 例外を呼び出し元へ再送出（rethrow）すること。
  // `rejects.toThrow()` は「返された Promise が指定メッセージで reject される」ことの検証。
  it('reverts and rethrows when the reversible hook fails', async () => {
    const { suspension, deps, calls } = harness({
      beforeTeardown: () => {
        calls.push('beforeTeardown');
        throw new Error('hook failed');
      },
    });
    await expect(runSuspensionAttempt(suspension, deps)).rejects.toThrow(
      'hook failed',
    );
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
    expect(calls).toEqual(['markClosing:0', 'beforeTeardown', 'rearm']);
  });

  // 【補足】ジャーナルに保留入力（未処理メッセージや予約済みの起床）があれば、ゲートを
  // closing にすらせず（markClosing が呼ばれない）そのまま稼働を続けること。
  it('keeps serving when pending inputs exist, without gating', async () => {
    const { suspension, deps, calls } = harness({
      pendingInputs: async () => true,
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('reverted');
    expect(suspension.gate).toBe('open');
    expect(calls).toEqual(['rearm']);
  });

  // 【補足】markClosing（実行中作業や直近アクティビティの同期再確認）が false の場合も、
  // rearm だけ呼んで稼働を続けること。
  it('keeps serving when the synchronous mark refuses', async () => {
    const { suspension, deps, calls } = harness({
      markClosing: () => false,
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('reverted');
    expect(suspension.gate).toBe('open');
    expect(calls).toEqual(['rearm']);
  });

  // 【補足】受け付け済み作業が 1 件ある状態で開始し、2 回目のポーリング（sleep）で作業が
  // 解放されると、待機ループを抜けて teardown まで進み 'suspended' になることを確認する。
  // HTTP 呼び出し元が切断済みでも、作業自身の finally まで待つ設計の検証。
  // `deps.sleep!` の `!` は「undefined ではない」と TypeScript に断言する非 null アサーション。
  it('waits for admitted work to finish on its own clock', async () => {
    const { suspension, deps, calls } = harness();
    admitSuspensionWork(suspension);
    let polls = 0;
    const outcome = await runSuspensionAttempt(suspension, {
      ...deps,
      sleep: async (ms) => {
        polls += 1;
        if (polls === 2) releaseSuspensionWork(suspension);
        await deps.sleep!(ms);
      },
    });
    expect(outcome).toBe('suspended');
    expect(calls).toContain('teardown');
  });

  // 【補足】作業が解放されないまま waitMs（1000ms、仮想時計）を超えたら、teardown せずに
  // revert すること。revert でアクティビティ時刻が更新される（lastActivity > 0）ことも確認する。
  it('reverts when admitted work outlasts the bounded wait', async () => {
    const { suspension, deps, calls } = harness();
    admitSuspensionWork(suspension);
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('reverted');
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
    expect(calls).toEqual(['markClosing:0', 'rearm']);
    expect(suspension.lastActivity).toBeGreaterThan(0);
  });

  // 【補足】待機中に作業は解放されたが、新たに実行中の作業（liveWork）が現れた場合は revert。
  // 待機後の再確認が無いと、実行中のターンを途中で落としてしまう。
  it('reverts when live work appears during the wait', async () => {
    let live = false;
    const { suspension, deps } = harness({ liveWork: () => live });
    admitSuspensionWork(suspension);
    const outcome = await runSuspensionAttempt(suspension, {
      ...deps,
      sleep: async (ms) => {
        releaseSuspensionWork(suspension);
        live = true;
        await deps.sleep!(ms);
      },
    });
    expect(outcome).toBe('reverted');
    expect(suspension.gate).toBe('open');
  });

  // 【補足】待機中に新しい入力がジャーナルへコミットされた場合も revert すること
  // （待機後に pendingInputs を再確認していることの検証）。
  it('reverts when inputs commit during the wait', async () => {
    let pending = false;
    const { suspension, deps } = harness({
      pendingInputs: async () => pending,
    });
    admitSuspensionWork(suspension);
    const outcome = await runSuspensionAttempt(suspension, {
      ...deps,
      sleep: async (ms) => {
        releaseSuspensionWork(suspension);
        pending = true;
        await deps.sleep!(ms);
      },
    });
    expect(outcome).toBe('reverted');
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
  });

  // 【補足】最初の pendingInputs（closing マーク前）が例外を投げた場合: rearm してから再送出し、
  // markClosing は呼ばれないこと。
  it('reverts and rethrows when an eligibility dep fails before the mark', async () => {
    const { suspension, deps, calls } = harness({
      pendingInputs: async () => {
        throw new Error('store gone');
      },
    });
    await expect(runSuspensionAttempt(suspension, deps)).rejects.toThrow(
      'store gone',
    );
    expect(suspension.gate).toBe('open');
    expect(calls).toEqual(['rearm']);
  });

  // 【補足】2 回目の pendingInputs（closing マーク後の再確認）が例外を投げた場合: closing の
  // ままゲートが取り残されず open に戻ること。取り残されると以後のすべての要求が
  // 'hosted_session_closing' で拒否され続けてしまう。
  it('reverts the closing mark when a dep fails after it', async () => {
    let probes = 0;
    const { suspension, deps, calls } = harness({
      pendingInputs: async () => {
        probes += 1;
        if (probes === 2) throw new Error('store gone');
        return false;
      },
    });
    await expect(runSuspensionAttempt(suspension, deps)).rejects.toThrow(
      'store gone',
    );
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
    expect(calls).toEqual(['markClosing:0', 'rearm']);
  });

  // 【補足】liveWork の再確認が例外を投げた場合も同様に revert して再送出すること。
  it('reverts when the live-work recheck throws', async () => {
    const { suspension, deps, calls } = harness({
      liveWork: () => {
        throw new Error('authority gone');
      },
    });
    await expect(runSuspensionAttempt(suspension, deps)).rejects.toThrow(
      'authority gone',
    );
    expect(suspension.gate).toBe('open');
    expect(suspension.teardownStarted).toBe(false);
    expect(calls).toEqual(['markClosing:0', 'rearm']);
  });

  // 【補足】teardown が 1 回目だけ失敗（例: seal のタイムアウト）した場合、同じ teardown を
  // 再試行し 2 回目で成功すれば 'suspended'。成功後は teardownAttempts が 0 に戻り、
  // removeResident は 1 回だけ呼ばれることを確認する。
  it('retries the same teardown and suspends when it lands', async () => {
    let attempts = 0;
    const { suspension, deps, calls } = harness({
      teardown: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('seal timeout');
      },
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('suspended');
    expect(attempts).toBe(2);
    expect(suspension.teardownAttempts).toBe(0);
    expect(calls.filter((call) => call === 'removeResident')).toHaveLength(1);
  });

  // 【補足】teardown が毎回失敗すると、retryCap（3）回で諦めて 'blocked' になること。
  // ゲートは blocked のまま残り、以後の要求は 'hosted_session_teardown_blocked' で拒否される。
  // 後始末の成否が不明な状態でコールドオープンすると、古い状態と新しい状態が二重に書き込まれる
  // 恐れがあるため、運用者の復旧（または照合時間の経過）まで拒否を続ける。
  it('escalates to operator recovery at the cap and keeps the gate', async () => {
    let attempts = 0;
    const { suspension, deps, calls } = harness({
      teardown: async () => {
        attempts += 1;
        throw new Error('seal timeout');
      },
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('blocked');
    expect(suspension.gate).toBe('blocked');
    expect(suspensionRefusalCode(suspension)).toBe(
      'hosted_session_teardown_blocked',
    );
    expect(suspension.teardownAttempts).toBe(3);
    expect(attempts).toBe(3);
    // The resident is dropped but the gate registry entry survives it.
    // 常駐オブジェクトは破棄されるが、ゲートのレジストリ項目はそれより長く残る。
    expect(calls.filter((call) => call === 'removeResident')).toHaveLength(1);
  });

  it('never reverts past the first teardown call', async () => {
    // Observe inside the callback and assert after the attempt: an
    // assertion thrown inside teardown is swallowed by the retry loop,
    // which would let the guard's removal pass unnoticed.
    //
    // 日本語
    // コールバック内では観測（記録）だけを行い、検証（assert）は試行の後で行う: teardown 内で
    // 投げた assert の例外は再試行ループに握りつぶされるため、ガード（teardownStarted による
    // revert 禁止）が削除されても気付けなくなってしまう。
    // 【補足】teardown 実行中に revertSuspension() を呼んでも false（取り消し不可）であり、
    // teardownStarted がすでに true であることを確認している。
    const observations: Array<{ started: boolean; reverted: boolean }> = [];
    const { suspension, deps } = harness({
      teardown: async () => {
        observations.push({
          started: suspension.teardownStarted,
          reverted: revertSuspension(suspension, 99),
        });
      },
    });
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('suspended');
    expect(observations).toEqual([{ started: true, reverted: false }]);
  });

  // 【補足】別の停止試行がすでに closing にしている（同時実行中）場合、2 つ目の試行は
  // 何も呼ばずに 'reverted' を返し、ゲートも closing のまま触らないこと。
  // ここで revert してしまうと、先行する試行のゲートを勝手に開けてしまう。
  it('leaves a concurrent attempt alone', async () => {
    const { suspension, deps, calls } = harness();
    beginSuspensionClose(suspension);
    const outcome = await runSuspensionAttempt(suspension, deps);
    expect(outcome).toBe('reverted');
    expect(calls).toEqual([]);
    expect(suspension.gate).toBe('closing');
  });
});
