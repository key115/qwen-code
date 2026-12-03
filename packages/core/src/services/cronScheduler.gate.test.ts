/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The scheduler's gate path: a job with a gate runs it before onFire, and
 * the gate's result decides whether, and with what text, the fire is
 * delivered. See docs/design/2026-10-21-scheduled-task-gate.md.
 *
 * 日本語
 * スケジューラーのゲート経路のテスト: ゲート付きのジョブは onFire（発火コールバック）の前に
 * ゲートを実行し、その結果によって発火を届けるかどうか・どんなテキストで届けるかが決まる。
 * docs/design/2026-10-21-scheduled-task-gate.md を参照。
 */

// 【補足】このファイルの役割: CronScheduler（cronScheduler.ts）とゲート（cron-gate.ts）の結合部分のテスト。
// 本物のシェルは使わず、scriptedRunner() で「ゲートの結果を手動で返す」偽ランナーを注入する。
// 主な検証観点:
//   1. 結果ごとの挙動: quiet → 発火しない／output → 出力付きで発火／failed・blocked → 連続の初回だけ通知
//   2. gateStatus（最終結果・連続失敗数・quiet 回数など）の記録とタスクファイルへの永続化
//   3. ゲート実行中のジョブ削除・スケジューラー停止・再読み込み時に、遅れた結果を届けないこと
//   4. 同一ジョブのゲートは同時に 1 つだけ実行し、その間の発火スロットは消費すること
// 関連: cronScheduler.test.ts（ゲート以外のスケジューラー全般）、cron-gate.test.ts（ゲート実行そのもの）。

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type {
  CronGateResult,
  CronGateRunOptions,
  CronGateRunner,
} from './cron-gate.js';
import { CronScheduler, type CronJob } from './cronScheduler.js';
import {
  readCronTasks,
  taskHasLegacyCondition,
  updateCronTasks,
  withTaskGate,
  writeCronTasks,
  type DurableCronTask,
} from './cronTasksFile.js';

// 【補足】2025-01-15 のローカル時刻 h:m:sec の Date を作る短縮ヘルパー（月は 0 始まりなので 0 = 1 月）。
const at = (h: number, m: number, sec = 0) => new Date(2025, 0, 15, h, m, sec);

/** Hands each gate run the next scripted result; unscripted runs stay
 * pending until `release` settles them.
 * （各ゲート実行に、用意した結果を先頭から順に返す。用意がない実行は `release` で確定させるまで保留のままになる）
 * 【補足】戻り値: runner（スケジューラーに注入する CronGateRunner）、calls（呼び出し記録。gate 文字列と
 * オプションの approvedInProcess/signal を検査できる）、release（保留中の最古の実行を指定結果で resolve し、
 * スケジューラー側の後続処理が終わるまで待つ）。「ゲート実行中」の状態をテストで自由に作るための仕組み。 */
function scriptedRunner(results: CronGateResult[] = []) {
  const calls: Array<{ gate: string; options: CronGateRunOptions }> = [];
  const pending: Array<(result: CronGateResult) => void> = [];
  const runner: CronGateRunner = (gate, options) => {
    calls.push({ gate, options });
    const next = results.shift();
    if (next) return Promise.resolve(next);
    return new Promise((resolve) => pending.push(resolve));
  };
  const release = async (result: CronGateResult) => {
    pending.shift()!(result);
    await settled();
  };
  return { runner, calls, release };
}

/** Drains the microtask hops between a resolved gate run and its settle.
 * （ゲート実行の Promise が resolve してから、スケジューラー側の確定処理が終わるまでのマイクロタスクを消化する）
 * 【補足】await のたびに処理はマイクロタスクキューへ回されるため、then の連鎖が完了するまで
 * 何回か「空の await」を挟む必要がある。10 回は十分な余裕を持たせた回数【推測】。 */
async function settled(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

// 【補足】よく使うゲート結果のサンプル: 出力あり（output）、出力なし（quiet）、失敗（failed）。
const output = (stdout: string): CronGateResult => ({
  kind: 'output',
  stdout,
  truncated: false,
  durationMs: 50,
});
const quiet: CronGateResult = { kind: 'quiet', durationMs: 20 };
const failed: CronGateResult = {
  kind: 'failed',
  detail: 'exited with code 1',
  stderr: 'boom',
  durationMs: 30,
};

describe('CronScheduler gate', () => {
  let scheduler: CronScheduler;
  let fired: CronJob[];
  const script = scriptedRunner();

  beforeEach(() => {
    // Only Date is faked: the gate settles on real microtasks, and the
    // creation minute must sit before the slots the tests tick.
    // 偽装するのは Date だけ: ゲートの確定は本物のマイクロタスク上で進み、また作成時刻（10:29）は
    // テストで tick するスロット（10:30 以降）より前でなければならない。
    // 【補足】setInterval は偽装しないので、テストは scheduler.tick(時刻) を手動で呼んで発火を進める。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(10, 29));
    script.calls.length = 0;
    scheduler = new CronScheduler(null, undefined, { runGate: script.runner });
    fired = [];
    scheduler.start((job) => fired.push(job));
  });

  afterEach(() => {
    scheduler.destroy();
    vi.useRealTimers();
  });

  // 【補足】毎分発火する繰り返し（recurring=true）のセッション限定ジョブを、ゲート付きで作るヘルパー。
  const createGated = (gate = './probe.sh') =>
    scheduler.create('* * * * *', 'Handle the events below.', true, gate);

  // 【補足】quiet: 発火は届かず、gateStatus に「quiet、前回配信以降の quiet 回数 1、連続失敗 0」と
  // 記録されること。lastAt は tick の時刻（10:30:59）ではなくスロットの時刻（10:30）であることも確認。
  it('skips the fire and records a quiet run when the gate prints nothing', async () => {
    const job = createGated();
    script.calls.length = 0;
    scheduler.tick(at(10, 30, 59));
    expect(script.calls).toHaveLength(1);
    await script.release(quiet);
    expect(fired).toHaveLength(0);
    expect(job.gateStatus).toMatchObject({
      lastOutcome: 'quiet',
      quietSinceDelivery: 1,
      consecutiveFailures: 0,
    });
    expect(job.gateStatus?.lastAt).toBe(at(10, 30).getTime());
  });

  // 【補足】output: 発火コールバックに渡るジョブの prompt は「元のプロンプト + ゲート出力」に差し替えた
  // コピーで、スケジューラーが保持するジョブ本体の prompt は変わらないことを確認する。
  it('delivers the prompt with the output attached when the gate prints', async () => {
    const job = createGated();
    scheduler.tick(at(10, 30, 59));
    await script.release(output('event: comment\n'));
    expect(fired).toHaveLength(1);
    const text = fired[0]!.prompt;
    expect(text.startsWith('Handle the events below.\n\n')).toBe(true);
    expect(text).toContain('(`./probe.sh`, exit 0, 0.1 s)');
    expect(text.endsWith('<gate-output>\nevent: comment\n</gate-output>')).toBe(
      true,
    );
    expect(fired[0]!.id).toBe(job.id);
    // The stored job keeps its own prompt; only the delivered copy carries
    // the output.
    // 保存されているジョブは自分のプロンプトを保持し、出力を載せるのは届けたコピーだけ。
    expect(job.prompt).toBe('Handle the events below.');
    // The task's own prompt rides along, to title a fresh per-run session.
    // タスク本来のプロンプトも一緒に渡される（実行ごとの新規セッションのタイトルに使うため）。
    expect(fired[0]!.taskPrompt).toBe('Handle the events below.');
    expect(job.gateStatus).toMatchObject({
      lastOutcome: 'delivered',
      quietSinceDelivery: 0,
      lastDeliveredAt: at(10, 30).getTime(),
    });
  });

  // 【補足】ジョブの gateApproved フラグ（このプロセスで承認済みか）が、ランナーの approvedInProcess
  // オプションとしてそのまま渡ることの確認。cron-gate.ts の無人実行判定で使われる。
  it('passes the in-process approval to the runner', async () => {
    const job = createGated();
    scheduler.tick(at(10, 30, 59));
    expect(script.calls[0]!.options.approvedInProcess).toBe(false);
    await script.release(quiet);
    job.gateApproved = true;
    scheduler.tick(at(10, 31, 59));
    expect(script.calls[1]!.options.approvedInProcess).toBe(true);
    await script.release(quiet);
  });

  // 【補足】失敗の通知は「連続失敗（streak）の初回」だけ。2 回目以降は通知せず consecutiveFailures を数える。
  // 成功（quiet でも可）で連続が途切れ、次の失敗は再び通知される。毎分失敗するゲートで
  // セッションが通知だらけになるのを防ぐための仕様。
  it('reports a failure once per streak and counts the rest', async () => {
    const job = createGated();
    scheduler.tick(at(10, 30, 59));
    await script.release(failed);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.prompt).toContain(
      'its gate command failed, so the task prompt did not run',
    );
    expect(fired[0]!.prompt).toContain('`./probe.sh` exited with code 1');
    expect(fired[0]!.prompt).toContain('<gate-stderr>\nboom\n</gate-stderr>');

    scheduler.tick(at(10, 31, 59));
    await script.release(failed);
    expect(fired).toHaveLength(1);
    expect(job.gateStatus).toMatchObject({
      lastOutcome: 'failed',
      consecutiveFailures: 2,
      lastError: 'exited with code 1',
    });

    // A success ends the streak; the next failure is reported again.
    // 成功で連続が終わり、次の失敗は再び報告される。
    scheduler.tick(at(10, 32, 59));
    await script.release(quiet);
    expect(job.gateStatus?.consecutiveFailures).toBe(0);
    expect(job.gateStatus?.lastError).toBeUndefined();
    scheduler.tick(at(10, 33, 59));
    await script.release(failed);
    expect(fired).toHaveLength(2);
  });

  // 【補足】blocked もセッションへ通知し、解除に必要な権限ルールを本文に含めること。
  it('reports a blocked gate with the rule to add', async () => {
    createGated();
    scheduler.tick(at(10, 30, 59));
    await script.release({
      kind: 'blocked',
      reason: 'it has not been approved to run unattended in this session',
      rule: 'Monitor(./probe.sh)',
    });
    expect(fired).toHaveLength(1);
    expect(fired[0]!.prompt).toContain('was not run because it has not been');
    expect(fired[0]!.prompt).toContain('`Monitor(./probe.sh)`');
  });

  // 【補足】blocked と failed は同じ連続カウント（consecutiveFailures）に入るが、種類が変わったら
  // 改めて通知する。blocked → failed → failed（通知なし）→ blocked で通知は計 3 回、カウントは 4。
  it('reports again when a blocked streak turns into failures, and back', async () => {
    const job = createGated();
    const blocked: CronGateResult = {
      kind: 'blocked',
      reason: 'it has not been approved to run unattended in this session',
      rule: 'Monitor(./probe.sh)',
    };
    scheduler.tick(at(10, 30, 59));
    await script.release(blocked);
    expect(fired).toHaveLength(1);
    // The rule is added, the gate runs and fails: the blocked notice promised
    // silence only until then.
    // ルールが追加され、ゲートが実行されて失敗した: ブロック通知が約束した「沈黙」はそこまでのはず。
    scheduler.tick(at(10, 31, 59));
    await script.release(failed);
    expect(fired).toHaveLength(2);
    expect(fired[1]!.prompt).toContain('its gate command failed');
    scheduler.tick(at(10, 32, 59));
    await script.release(failed);
    expect(fired).toHaveLength(2);
    scheduler.tick(at(10, 33, 59));
    await script.release(blocked);
    expect(fired).toHaveLength(3);
    expect(fired[2]!.prompt).toContain('was not run because');
    expect(job.gateStatus).toMatchObject({
      lastOutcome: 'blocked',
      consecutiveFailures: 4,
    });
  });

  it('reports a gate blocked for another reason, so the rule to add reaches the session', async () => {
    // A deny rule is removed: the gate is now only unapproved, and that
    // notice is the one that names the rule.
    // deny ルールが削除された: ゲートは「未承認」なだけの状態になり、その通知こそが追加すべきルールを示す。
    // 【補足】つまり blocked のままでも理由（reason）が変われば再通知する。同じ理由が続けば通知しない。
    createGated();
    scheduler.tick(at(10, 30, 59));
    await script.release({
      kind: 'blocked',
      reason: 'a permission rule denies it',
    });
    const unapproved: CronGateResult = {
      kind: 'blocked',
      reason: 'it has not been approved to run unattended in this session',
      rule: 'Monitor(./probe.sh)',
    };
    scheduler.tick(at(10, 31, 59));
    await script.release(unapproved);
    expect(fired).toHaveLength(2);
    expect(fired[1]!.prompt).toContain('`Monitor(./probe.sh)`');
    scheduler.tick(at(10, 32, 59));
    await script.release(unapproved);
    expect(fired).toHaveLength(2);
  });

  // 【補足】runGate を渡さずに作ったスケジューラーでは、ゲート付きの発火をすべて blocked にする。
  // 評価できないゲートを「常に発火」として扱うと、quiet のはずの発火が漏れるため安全側に倒している。
  it('blocks every gated fire when the scheduler has no runner', async () => {
    const bare = new CronScheduler();
    const bareFired: CronJob[] = [];
    bare.start((job) => bareFired.push(job));
    try {
      const job = bare.create('* * * * *', 'watch', true, './probe.sh');
      bare.tick(at(10, 30, 59));
      await settled();
      expect(bareFired).toHaveLength(1);
      expect(bareFired[0]!.prompt).toContain(
        'this session cannot run shell commands',
      );
      expect(job.gateStatus?.lastOutcome).toBe('blocked');
    } finally {
      bare.destroy();
    }
  });

  // 【補足】ゲートが長引いて次の分のスロットが来ても 2 本目は起動せず、そのスロットは「消費済み」になる。
  // ゲートが戻った後に同じスロットを再度 tick しても発火せず、次のスロット（10:32）で新しいゲートが走る。
  it('runs one gate at a time per job and consumes the slots in between', async () => {
    createGated();
    scheduler.tick(at(10, 30, 59));
    expect(script.calls).toHaveLength(1);
    scheduler.tick(at(10, 31, 59));
    expect(script.calls).toHaveLength(1);
    await script.release(output('late\n'));
    expect(fired).toHaveLength(1);
    // The consumed slot does not fire once the gate returns; the next one does.
    // 消費されたスロットはゲートが戻った後も発火しない。次のスロットは発火する。
    scheduler.tick(at(10, 31, 59));
    expect(script.calls).toHaveLength(1);
    scheduler.tick(at(10, 32, 59));
    expect(script.calls).toHaveLength(2);
    await script.release(quiet);
  });

  // 【補足】ゲート実行中に delete() されたら、ゲートの中断シグナルが abort され、実行中カウント
  // （hasGatesInFlight）から外れ、遅れて返った出力は届けない。ただし「スキップされた」リスナーには通知する。
  it('delivers nothing when the job is deleted while its gate runs', async () => {
    // The cancelled settlement still reaches the listener: the deleted job's
    // gate may have been the last work a headless run was waiting on.
    // キャンセルされた確定もリスナーには届く: 削除されたジョブのゲートは、ヘッドレス実行が
    // 待っていた最後の作業だったかもしれないため（リスナーが無いと終了判定が止まる）。
    const skipped = vi.fn();
    scheduler.setGateSkippedListener(skipped);
    const job = createGated();
    scheduler.tick(at(10, 30, 59));
    expect(script.calls[0]!.options.signal.aborted).toBe(false);
    await scheduler.delete(job.id);
    expect(script.calls[0]!.options.signal.aborted).toBe(true);
    expect(scheduler.hasGatesInFlight()).toBe(false);
    await script.release(output('too late\n'));
    expect(fired).toHaveLength(0);
    expect(skipped).toHaveBeenCalledTimes(1);
  });

  // 【補足】stop() 時も実行中のゲートを中断し、遅れた結果は届けない。こちらは実行全体の終わりなので
  // スキップのリスナーは呼ばない（上の delete のケースとの違い）。
  it('delivers nothing when the scheduler stops while a gate runs', async () => {
    const skipped = vi.fn();
    scheduler.setGateSkippedListener(skipped);
    createGated();
    scheduler.tick(at(10, 30, 59));
    scheduler.stop();
    expect(script.calls[0]!.options.signal.aborted).toBe(true);
    await script.release(output('too late\n'));
    expect(fired).toHaveLength(0);
    // stop() is the end of the run, not a settlement to re-check after.
    // stop() は実行の終わりであり、後で再確認すべき「確定」ではない。
    expect(skipped).not.toHaveBeenCalled();
  });

  it('delivers to the consumer a later start() installed while the gate ran', async () => {
    // ACP installs a fresh callback through start() after every turn while
    // the timer keeps running; a gate mid-run must not lose its output to it.
    // ACP はターンごとに start() で新しいコールバックを差し込み、タイマーはその間も動き続ける。
    // 実行途中のゲートの出力が、その差し替えによって失われてはならない。
    // 【補足】つまりゲート開始時点のコールバックではなく、確定時点の最新コールバックへ届ける。
    createGated();
    scheduler.tick(at(10, 30, 59));
    const later: CronJob[] = [];
    scheduler.start((job) => later.push(job));
    await script.release(output('event: push\n'));
    expect(fired).toHaveLength(0);
    expect(later).toHaveLength(1);
    expect(later[0]!.prompt).toContain(
      '<gate-output>\nevent: push\n</gate-output>',
    );
  });

  it('counts a final fire whose gate still runs and reports a quiet settlement', async () => {
    // An expiring recurring job (like a one-shot) leaves the map before its
    // gate runs. Until the gate settles it is still this session's work, and
    // a quiet settlement reaches no consumer, so the listener is what lets a
    // headless run notice it is done.
    // 期限切れになる繰り返しジョブ（ワンショットと同様）は、ゲートが実行される前にマップから外れる。
    // ゲートが確定するまではこのセッションの作業のままであり、quiet な確定はどの利用側にも届かないので、
    // ヘッドレス実行が「もう終わった」と気付くための手段がこのリスナーになる。
    // 【補足】第 2 引数 60_000 は繰り返しジョブの最大寿命（ms）。作成から 1 分で期限切れ＝最後の発火になる。
    scheduler.destroy();
    scheduler = new CronScheduler(null, 60_000, { runGate: script.runner });
    scheduler.start((job) => fired.push(job));
    const skipped = vi.fn();
    scheduler.setGateSkippedListener(skipped);
    createGated();
    expect(scheduler.sessionSize).toBe(1);
    scheduler.tick(at(10, 30, 59)); // past expiresAt (10:29 + 60 s): final fire （期限 10:29 + 60 秒を過ぎた: 最後の発火）
    expect(scheduler.list()).toHaveLength(0);
    expect(scheduler.sessionSize).toBe(1);
    expect(skipped).not.toHaveBeenCalled();
    await script.release(quiet);
    expect(fired).toHaveLength(0);
    expect(skipped).toHaveBeenCalledTimes(1);
    expect(scheduler.sessionSize).toBe(0);
  });

  // 【補足】スキップのリスナーが呼ばれるのは「何も届かなかった確定」だけ。失敗通知が届いた初回や
  // 出力が届いた発火では呼ばれず、カウントのみの 2 回目の失敗では呼ばれる。
  it('tells the listener about a counted failure but not a delivered fire', async () => {
    const skipped = vi.fn();
    scheduler.setGateSkippedListener(skipped);
    createGated();
    scheduler.tick(at(10, 30, 59));
    await script.release(failed); // first of the streak: a notice is delivered （連続の初回: 通知が届く）
    expect(fired).toHaveLength(1);
    expect(skipped).not.toHaveBeenCalled();
    scheduler.tick(at(10, 31, 59));
    await script.release(failed); // counted only （数えるだけ）
    expect(fired).toHaveLength(1);
    expect(skipped).toHaveBeenCalledTimes(1);
    scheduler.tick(at(10, 32, 59));
    await script.release(output('back\n'));
    expect(fired).toHaveLength(2);
    expect(skipped).toHaveBeenCalledTimes(1);
  });

  // 【補足】forceFireJob()（手動の即時実行）でもゲートを通すこと、ゲートの無いジョブは
  // ランナーを呼ばずにプロンプトをそのまま発火することの確認。
  it('gates a forced fire too', async () => {
    const job = createGated();
    expect(scheduler.forceFireJob(job.id)).toBe(true);
    expect(script.calls).toHaveLength(1);
    await script.release(output('forced\n'));
    expect(fired).toHaveLength(1);
    expect(fired[0]!.prompt).toContain('<gate-output>\nforced\n</gate-output>');
  });

  it('leaves jobs without a gate alone', () => {
    scheduler.create('* * * * *', 'plain', true);
    scheduler.tick(at(10, 30, 59));
    expect(script.calls).toHaveLength(0);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.prompt).toBe('plain');
  });

  // 【補足】永続（durable）タスク、つまりタスクファイルに保存されるジョブでのゲート挙動のテスト群。
  // 一時ディレクトリを実行時ベースディレクトリにして本物のファイル読み書きを行い、
  // gateStatus・実行履歴（runs）・lastFiredAt がファイルへ正しく保存されるか、
  // 他プロセス（デーモンの PATCH 等）によるファイル変更と実行中ゲートの競合が正しく扱われるかを見る。
  describe('durable tasks', () => {
    let tmpDir: string;

    // The chain every background write is appended to. Dereferenced per call:
    // the field is reassigned on each tracked write, so a value captured once
    // would await a chain that has already resolved.
    // バックグラウンドの書き込みがすべて連結される Promise チェーン。呼び出しのたびに参照し直す:
    // このフィールドは書き込みのたびに再代入されるので、一度だけ取り出した値では既に完了したチェーンを
    // 待つことになってしまう。
    // 【補足】pendingPersist は private フィールドなので、`as unknown as {...}` で型を偽って読んでいる（テスト専用の抜け道）。
    const persisted = (): Promise<unknown> =>
      (scheduler as unknown as { pendingPersist: Promise<unknown> })
        .pendingPersist;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-gate-test-'));
      Storage.setRuntimeBaseDir(tmpDir);
      scheduler.destroy();
      scheduler = new CronScheduler(tmpDir, undefined, {
        runGate: script.runner,
      });
      fired = [];
    });

    afterEach(async () => {
      scheduler.destroy();
      await persisted();
      Storage.setRuntimeBaseDir(null);
      await fs.rm(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
      });
    });

    // 【補足】private メソッド loadFileTasks(false) を直接呼び、ファイル監視（fs.watch）を待たずに
    // 「ファイルからの再読み込み」を同期的に起こすためのヘルパー。
    const reload = () =>
      (
        scheduler as unknown as {
          loadFileTasks(handleMissed: boolean): Promise<void>;
        }
      ).loadFileTasks(false);

    // 【補足】ファイル上でタスクが無効化・削除・別ゲートに置換されたら、再読み込み時に実行中のゲートを
    // 中断すること。各ケースの第 2 要素は、タスク配列を書き換える関数。
    it.each<[string, (tasks: DurableCronTask[]) => DurableCronTask[]]>([
      ['disabled', (tasks) => tasks.map((t) => ({ ...t, enabled: false }))],
      ['removed', () => []],
      [
        'given another gate',
        (tasks) => tasks.map((t) => withTaskGate(t, './other.sh')),
      ],
    ])(
      'aborts a running gate when the task is %s on disk',
      async (_what, edit) => {
        // The paths another session or the daemon's task controls take:
        // cancelling through the file must stop the command like delete()
        // does, not let it finish and drop the result.
        // 別セッションやデーモンのタスク操作が通る経路: ファイル経由のキャンセルも、delete() と同じく
        // コマンドを止めなければならない。最後まで走らせて結果を捨てるだけではいけない。
        await scheduler.createDurable('* * * * *', 'p', true, './probe.sh');
        await scheduler.enableDurable('session-1');
        scheduler.start((j) => fired.push(j));
        const skipped = vi.fn();
        scheduler.setGateSkippedListener(skipped);
        scheduler.tick(at(10, 30, 59));
        const { signal } = script.calls[0]!.options;
        expect(signal.aborted).toBe(false);
        await updateCronTasks(tmpDir, edit);
        await reload();
        expect(signal.aborted).toBe(true);
        expect(scheduler.hasGatesInFlight()).toBe(false);
        await script.release(output('too late\n'));
        expect(fired).toHaveLength(0);
        // Nothing reaches a consumer, so a headless run waiting on this gate
        // re-checks from the listener.
        // どの利用側にも何も届かないので、このゲートを待っていたヘッドレス実行はリスナー経由で再確認する。
        expect(skipped).toHaveBeenCalledTimes(1);
      },
    );

    // 【補足】キャッチアップ（catch-up: 所有者不在の間に過ぎたスロットの補填発火）にゲートが付く場合。
    // lastFiredAt は enableDurable 直後にすぐ保存し（再起動で二重発火させないため）、
    // 実行履歴 runs は結果確定時にだけ記録する（quiet なら 0 件、output なら 1 件）。
    // `as const` は配列をリテラル型の読み取り専用タプルとして推論させる指定。
    it.each([
      ['quiet', quiet, 0],
      ['delivering', output('event: comment\n'), 1],
    ] as const)(
      'stamps a gated catch-up at once and books its run only at settlement (%s)',
      async (_what, result, runs) => {
        const createdAt = at(7, 0).getTime();
        await writeCronTasks(tmpDir, [
          withTaskGate(
            {
              id: 'cu1',
              cron: '0 * * * *',
              prompt: 'overdue',
              recurring: true,
              createdAt,
              lastFiredAt: createdAt,
            },
            './probe.sh',
          ),
        ]);
        await scheduler.enableDurable('session-1');
        scheduler.start((j) => fired.push(j));
        expect(script.calls).toHaveLength(1);
        // The stamp lands before the gate decides, so a restart cannot
        // replay the catch-up; the run does not.
        // 記録時刻（stamp）はゲートの判定より前に保存されるので、再起動してもキャッチアップは再実行されない。
        // 実行履歴（run）のほうはこの時点ではまだ保存されない。
        let task: DurableCronTask | undefined;
        await persisted();
        [task] = await readCronTasks(tmpDir);
        expect(task?.lastFiredAt).toBe(at(10, 29).getTime());
        expect(task?.runs ?? []).toHaveLength(0);
        await script.release(result);
        expect(fired).toHaveLength(runs);
        await persisted();
        [task] = await readCronTasks(tmpDir);
        expect(task?.runs ?? []).toHaveLength(runs);
        if (runs > 0) {
          expect(task?.runs?.[0]).toMatchObject({
            at: at(10, 29).getTime(),
            kind: 'catch-up',
            gate: 'delivered',
            sessionId: 'session-1',
          });
        }
      },
    );

    // 【補足】永続化の全体確認: ゲートは gate と condition（古いバイナリが無条件発火しないための
    // 「ダウングレード用ヒューズ」。cronTasksFile.ts の withTaskGate 参照）の両方に保存される。
    // quiet は runs を増やさず gateStatus だけを次のスロットの保存で書き、output は runs に記録する。
    // 再読み込み後もゲートが変わっていなければプロセス内承認（gateApproved）は維持される。
    it('persists the gate with its downgrade fuse, the status and delivered runs', async () => {
      const job = await scheduler.createDurable(
        '* * * * *',
        'Handle the events below.',
        true,
        './probe.sh',
      );
      job.gateApproved = true;
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));

      let [task] = await readCronTasks(tmpDir);
      expect(task).toMatchObject({
        gate: './probe.sh',
        condition: './probe.sh',
      });
      expect(taskHasLegacyCondition(task!)).toBe(false);

      // A quiet fire books no run; its status rides along with the next slot.
      // quiet な発火は実行履歴を残さない。そのステータスは次のスロットの保存に便乗して書かれる。
      scheduler.tick(at(10, 30, 59));
      await script.release(quiet);
      scheduler.tick(at(10, 31, 59));
      await (scheduler as unknown as { pendingPersist: Promise<unknown> })
        .pendingPersist;
      [task] = await readCronTasks(tmpDir);
      expect(task?.lastFiredAt).toBe(at(10, 31).getTime());
      expect(task?.runs ?? []).toHaveLength(0);
      expect(task?.gateStatus).toMatchObject({
        lastOutcome: 'quiet',
        quietSinceDelivery: 1,
      });

      await script.release(output('event: comment\n'));
      expect(fired).toHaveLength(1);
      await (scheduler as unknown as { pendingPersist: Promise<unknown> })
        .pendingPersist;
      [task] = await readCronTasks(tmpDir);
      expect(task?.runs).toHaveLength(1);
      expect(task?.runs?.[0]).toMatchObject({
        at: at(10, 31).getTime(),
        kind: 'scheduled',
        gate: 'delivered',
        sessionId: 'session-1',
      });
      expect(task?.gateStatus).toMatchObject({
        lastOutcome: 'delivered',
        quietSinceDelivery: 0,
      });
      // The reload keeps the in-process approval for an unchanged gate.
      // 再読み込みしても、ゲートが変わっていなければプロセス内承認は保持される。
      expect(scheduler.list().find((j) => j.id === job.id)?.gateApproved).toBe(
        true,
      );
    });

    // 【補足】approveGate(taskId, gate) で「まだ読み込まれていないタスク」に対する承認を予約できること。
    // 読み込まれたときにゲート文字列が一致すれば gateApproved になり、別コマンドに差し替わっていれば
    // 承認しない（承認したコマンドと違うものを無人実行させないためのセキュリティ上の要件）。
    it('carries a confirmation to a task another component writes, once it loads', async () => {
      // The daemon's current-session creator writes the task file; this
      // scheduler only meets the task on its next reload.
      // デーモン側の「現在のセッション用タスク作成処理」がタスクファイルを書き込み、
      // このスケジューラーは次の再読み込みで初めてそのタスクを知る。
      const task = (id: string, gate: string) =>
        withTaskGate(
          {
            id,
            cron: '* * * * *',
            prompt: 'p',
            recurring: true,
            createdAt: at(10, 29).getTime(),
            // Stamped at creation: no catch-up runs, only the tick below.
            // 作成時に記録済み: キャッチアップは走らず、下の tick だけが発火する。
            lastFiredAt: at(10, 29).getTime(),
          },
          gate,
        );
      scheduler.approveGate('confirmed', './probe.sh');
      scheduler.approveGate('swapped', './probe.sh');
      // A turn cancelled before the reload stops and re-enables the
      // scheduler: the confirmations must survive that.
      // 再読み込み前にキャンセルされたターンはスケジューラーを停止して再度有効化する:
      // 予約された承認はそれを乗り越えなければならない。
      scheduler.stop();
      await writeCronTasks(tmpDir, [
        task('confirmed', './probe.sh'),
        task('swapped', './other.sh'),
      ]);
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));
      const approved = (id: string) =>
        scheduler.list().find((j) => j.id === id)?.gateApproved === true;
      expect(approved('confirmed')).toBe(true);
      // Confirmed for another command than the one on disk.
      // ディスク上のものとは別のコマンドに対して承認されていた。
      expect(approved('swapped')).toBe(false);

      scheduler.tick(at(10, 30, 59));
      expect(script.calls).toHaveLength(2);
      const byGate = Object.fromEntries(
        script.calls.map((c) => [c.gate, c.options.approvedInProcess]),
      );
      // Settle both runs before asserting, so a failure here cannot leave
      // pending runs for the next test's releases.
      // アサーションの前に両方の実行を確定させる。ここで失敗しても、保留中の実行が次のテストの
      // release に残らないようにするため（script はテスト間で共有されている）。
      await script.release(quiet);
      await script.release(quiet);
      expect(byGate).toEqual({ './probe.sh': true, './other.sh': false });

      // A loaded job takes a confirmation at once, but only for its own
      // command: one for a command another client has since swapped out
      // must not approve the new one.
      // 読み込み済みのジョブは承認を即座に受け取るが、自分のコマンドに対するものだけ:
      // 別のクライアントが差し替える前のコマンドへの承認で、新しいコマンドを承認してはならない。
      scheduler.approveGate('swapped', './probe.sh');
      expect(approved('swapped')).toBe(false);
      scheduler.approveGate('swapped', './other.sh');
      expect(approved('swapped')).toBe(true);
    });

    // 【補足】通常 quiet のステータスは次のスロットの保存に便乗するが、失敗の連続を終わらせる quiet は
    // 即座に保存する。そうしないと、その間に再起動したセッションが古い連続失敗を読み込み、
    // 次の失敗を「連続の続き」とみなして通知しなくなってしまう。
    it('stores a quiet fire that ends a failure streak at once, so a restart cannot revive the streak', async () => {
      const job = await scheduler.createDurable(
        '* * * * *',
        'p',
        true,
        './probe.sh',
      );
      job.gateApproved = true;
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));
      scheduler.tick(at(10, 30, 59));
      await script.release(failed);
      scheduler.tick(at(10, 31, 59));
      await script.release(quiet);
      // Before the next slot's tick persist: the file already has the
      // streak ended, so a scheduler that reloads it reports its next
      // failure.
      // 次のスロットの tick による保存より前の時点: ファイルでは既に連続が終わっているので、
      // それを再読み込みしたスケジューラーは次の失敗を報告する。
      await persisted();
      const [task] = await readCronTasks(tmpDir);
      expect(task?.gateStatus).toMatchObject({
        lastOutcome: 'quiet',
        consecutiveFailures: 0,
      });
      expect(task?.runs).toEqual([expect.objectContaining({ gate: 'failed' })]);
    });

    it('books a gated fire at its own slot when the job was stamped again while the gate ran', async () => {
      // A manual run (or the next slot) stamps the job while the gate runs:
      // the run record and the delivered fire keep the slot the gate ran for.
      // ゲート実行中に手動実行（または次のスロット）がジョブの記録時刻を更新した場合でも、
      // 実行履歴と届けた発火は、そのゲートが対象としたスロットの時刻を保つ。
      const job = await scheduler.createDurable(
        '* * * * *',
        'p',
        true,
        './probe.sh',
      );
      job.gateApproved = true;
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));
      scheduler.tick(at(10, 30, 59));
      const live = scheduler.list().find((j) => j.id === job.id)!;
      expect(live.lastFiredAt).toBe(at(10, 30).getTime());
      live.lastFiredAt = at(10, 45).getTime();
      await script.release(output('event: comment\n'));
      expect(fired[0]!.lastFiredAt).toBe(at(10, 30).getTime());
      await persisted();
      const [task] = await readCronTasks(tmpDir);
      expect(task?.runs).toEqual([
        expect.objectContaining({
          at: at(10, 30).getTime(),
          gate: 'delivered',
        }),
      ]);
      expect(task?.gateStatus?.lastAt).toBe(at(10, 30).getTime());
    });

    it('keeps a late result of the replaced command off the new gate', async () => {
      // The old command settles after the PATCH rewrote the file and before
      // the watcher reloads the task: its status must not land on the new
      // gate, or the new command's first failure is counted silently.
      // 古いコマンドの結果が、PATCH がファイルを書き換えた後・ファイル監視がタスクを再読み込みする前に
      // 確定するケース: そのステータスを新しいゲートに載せてはならない。載せると、新しいコマンドの
      // 最初の失敗が「連続の 2 回目」として黙って数えられてしまう。
      const job = await scheduler.createDurable(
        '* * * * *',
        'p',
        true,
        './old.sh',
      );
      job.gateApproved = true;
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));
      scheduler.tick(at(10, 30, 59)); // ./old.sh starts and stays running （./old.sh が起動し、実行中のまま）
      // 【補足】デーモンの PATCH を模して、ファイル上のゲートを ./new.sh に替え gateStatus を落とす。
      // `({ gateStatus: _dropped, ...t })` は分割代入で gateStatus を除いた残りを t に受け取る書き方。
      await updateCronTasks(tmpDir, (tasks) =>
        tasks.map(({ gateStatus: _dropped, ...t }) =>
          withTaskGate(t, './new.sh'),
        ),
      );
      await script.release(failed); // the old command's late failure （古いコマンドの遅れた失敗）
      expect(fired).toHaveLength(1);
      await persisted();
      let [task] = await readCronTasks(tmpDir);
      expect(task?.gate).toBe('./new.sh');
      expect(task?.gateStatus).toBeUndefined();
      // The fire still happened and keeps its run record.
      // 発火自体は起きたので、その実行履歴は残す。
      expect(task?.runs).toEqual([expect.objectContaining({ gate: 'failed' })]);

      await reload();
      scheduler.tick(at(10, 31, 59));
      await script.release(failed); // the new command's first failure （新しいコマンドの最初の失敗）
      expect(fired).toHaveLength(2);
      expect(fired[1]!.prompt).toContain('./new.sh');
      await persisted();
      [task] = await readCronTasks(tmpDir);
      expect(task?.gateStatus?.consecutiveFailures).toBe(1);
    });

    // 【補足】上のテストの tick 版: 古いジョブがまだメモリにある間の tick による保存が、
    // 古いコマンドの連続失敗を新しいゲートの gateStatus として書き戻してしまわないこと。
    it('keeps the tick from writing the old command’s streak onto a replaced gate', async () => {
      // The old command already failed once; the PATCH swaps the command and
      // drops the status; a tick lands before the watcher reloads the task.
      // Its persist must not put the old streak back on the new gate.
      // 古いコマンドは既に 1 回失敗している。PATCH がコマンドを差し替えてステータスを落とし、
      // ファイル監視がタスクを再読み込みする前に tick が来る。その保存で古い連続失敗を
      // 新しいゲートに戻してはならない。
      const job = await scheduler.createDurable(
        '* * * * *',
        'p',
        true,
        './old.sh',
      );
      job.gateApproved = true;
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));
      scheduler.tick(at(10, 30, 59));
      await script.release(failed); // the old command's first failure （古いコマンドの最初の失敗）
      expect(fired).toHaveLength(1);
      await persisted();
      let [task] = await readCronTasks(tmpDir);
      expect(task?.gateStatus?.consecutiveFailures).toBe(1);

      await updateCronTasks(tmpDir, (tasks) =>
        tasks.map(({ gateStatus: _dropped, ...t }) =>
          withTaskGate(t, './new.sh'),
        ),
      );
      scheduler.tick(at(10, 31, 59)); // the old job is still loaded （古いジョブがまだ読み込まれたまま）
      await persisted();
      await reload(); // cancels the old command's run （古いコマンドの実行をキャンセルする）
      await script.release(quiet); // its late answer is superseded （その遅れた応答は無効化される）
      // Read after the old run settled, so a failure here leaves nothing
      // pending for the next test; the reload itself writes nothing.
      // 古い実行が確定した後に読む。ここで失敗しても次のテストに保留が残らないようにするため。
      // 再読み込み自体は何も書き込まない。
      [task] = await readCronTasks(tmpDir);
      expect(task?.gate).toBe('./new.sh');
      expect(task?.gateStatus).toBeUndefined();

      scheduler.tick(at(10, 32, 59));
      await script.release(failed); // the new command's first failure （新しいコマンドの最初の失敗）
      expect(fired).toHaveLength(2);
      expect(fired[1]!.prompt).toContain('./new.sh');
      await persisted();
      [task] = await readCronTasks(tmpDir);
      expect(task?.gateStatus?.consecutiveFailures).toBe(1);
    });

    // 【補足】ファイル上でゲートが差し替えられたら、再読み込み後のメモリ上のジョブも gateStatus を
    // 捨て、新しいコマンドの最初の失敗を通知すること（連続失敗数は 1 から数え直し）。
    it('starts a fresh failure streak when the gate is replaced on disk', async () => {
      // The daemon's PATCH swaps the command and drops the file's status; the
      // running session must not carry the old command's streak over, or the
      // new command's first failure would be counted silently.
      // デーモンの PATCH がコマンドを差し替え、ファイルのステータスを落とす。実行中のセッションは
      // 古いコマンドの連続失敗を引き継いではならない。引き継ぐと新しいコマンドの最初の失敗が黙って数えられる。
      const job = await scheduler.createDurable(
        '* * * * *',
        'p',
        true,
        './probe.sh',
      );
      job.gateApproved = true;
      await scheduler.enableDurable('session-1');
      scheduler.start((j) => fired.push(j));
      scheduler.tick(at(10, 30, 59));
      await script.release(failed); // reported （通知される）
      scheduler.tick(at(10, 31, 59));
      await script.release(failed); // counted only （数えるだけ）
      expect(fired).toHaveLength(1);
      const current = () => scheduler.list().find((j) => j.id === job.id);
      expect(current()?.gateStatus?.consecutiveFailures).toBe(2);
      await persisted();

      await updateCronTasks(tmpDir, (tasks) =>
        tasks.map(({ gateStatus: _dropped, ...t }) =>
          withTaskGate(t, './other.sh'),
        ),
      );
      await reload();
      expect(current()?.gate).toBe('./other.sh');
      expect(current()?.gateStatus).toBeUndefined();
      scheduler.tick(at(10, 32, 59));
      await script.release(failed);
      expect(fired).toHaveLength(2);
      expect(fired[1]!.prompt).toContain('./other.sh');
      expect(current()?.gateStatus?.consecutiveFailures).toBe(1);
    });
  });
});
