/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginResumeRead,
  ResumeReadError,
  type ResumeReadAttempt,
  type ResumeReadLimits,
} from './resume-read-budget.js';

// 【補足】このファイルの役割: resume-read-budget.ts の単体テスト。
// beginResumeRead() はトランスクリプト（会話履歴）を再開（resume）用に読み込む 1 回の試行
// （ResumeReadAttempt）を開始する。この試行は次の 2 つを管理する:
//   1. 予算（budget）: 読んだバイト数・メモリに保持したエントリ数・ネスト要素数などの上限。
//      既定値はすべて無制限（Infinity）で、上限は呼び出し側が明示的に指定したときだけ有効。
//   2. プロセス全体での入場制御（admission）: 同時に読み込めるのは 1 件だけで、残りは最大 8 件まで
//      FIFO（先入れ先出し）で待機する「リース（lease）」方式。巨大な履歴の同時読み込みで
//      メモリを使い果たさないための仕組み。
// 失敗理由は ResumeReadError.reason（'budget' / 'cancelled' / 'timeout' / 'busy' / 'snapshot' など）で区別される。
// 本番の呼び出し元: repository.ts, store.ts, ../transcriptSessionService.ts, ../worktree-discovery.ts。
//
// 【補足】リースはモジュール内のグローバル状態（activeAttempt / waitingAttempts）なので、
// テストで finish() し忘れると次のテストが永遠に待たされる。そのため作成した試行と
// AbortController を配列に記録し、afterEach で必ず中断・終了させている。

const attempts: ResumeReadAttempt[] = [];
const controllers: AbortController[] = [];

// 【補足】テスト用の AbortController を作り、後片付け用の配列に登録して返す。
function controller(): AbortController {
  const value = new AbortController();
  controllers.push(value);
  return value;
}

// 【補足】beginResumeRead() を呼んで試行を開始し、後片付け用に記録するヘルパー。
// signal の既定値は毎回新しいコントローラーのシグナル（デフォルト引数は呼び出しごとに評価される）。
async function start(
  limits?: Partial<ResumeReadLimits>,
  signal = controller().signal,
): Promise<ResumeReadAttempt> {
  const attempt = await beginResumeRead({ limits, signal });
  attempts.push(attempt);
  return attempt;
}

// 【補足】外から resolve できる Promise を作るヘルパー（「遅延オブジェクト（deferred）」パターン）。
// 「読み込み処理がまだ終わっていない」状態をテストで任意の時間だけ作るのに使う。
// `let resolve!:` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

// 【補足】中断 → finish の順に後片付けし、偽タイマー（fake timers）も実時間に戻す。
// splice(0) は配列を空にしつつ中身を取り出す書き方。
afterEach(() => {
  for (const value of controllers.splice(0)) value.abort();
  for (const attempt of attempts.splice(0)) attempt.finish();
  vi.useRealTimers();
});

describe('resume read budgets', () => {
  // 【補足】以前は既定値として存在したバイト数・エントリ数・ネスト数の上限を、今の既定（無制限）では
  // 超えても拒否しないことを確認する。過去に読めていた長い履歴が再開できなくなる回帰を防ぐ。
  it('does not reject default reads at the former byte, entry or nested-item ceilings', async () => {
    const attempt = await start();
    attempt.checkLineBytes(8 * 1024 ** 2 + 1);
    attempt.addReadBytes(8 * 1024 ** 3 + 1);
    attempt.addStructure(32 * 1024 ** 2 + 1, 200_001);
    attempt.retain(64 * 1024 ** 2 + 1, 200_001, true);
    for (let index = 0; index < 50_000; index++) attempt.retain(0);
    // 默认无嵌套预算时跳过全树遍历：不拒绝，也不计数。
    // （訳）既定のネスト予算が無い場合は木全体の走査を省略する。拒否もせず、数えもしない（戻り値 0）。
    expect(attempt.validateValue(Array(50_001).fill(null))).toBe(0);
    expect(attempt.stats).toMatchObject({
      bytesRead: 8 * 1024 ** 3 + 1,
      retainedEntries: 50_001,
      nestedItems: 200_001,
      structureEntries: 200_001,
    });
    expect(attempt.signal.aborted).toBe(false);
  });

  // 【補足】既定では時間制限も無い（以前の 60 秒タイムアウトは廃止）ことを確認する。
  // 偽タイマーで 120 秒進めても、実行中の試行は中断されず、待機中の試行も先に入場しない。
  // タイマーが 1 つも登録されていない（getTimerCount() が 0）ことも確認する。
  // 外部の AbortSignal で中断したときだけ 'cancelled' で止まり、待機中の試行に順番が回る。
  it('keeps default reads and queued requests alive beyond 60 seconds until cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const abort = controller();
    const active = await start(undefined, abort.signal);
    let admitted = false;
    const pending = start().then((attempt) => {
      admitted = true;
      return attempt;
    });
    // Observe rejection even when the old deadline makes an earlier assertion fail.
    // （訳）古い期限が原因で前の assertion が失敗した場合でも、拒否（rejection）を観測しておく。
    // 【補足】catch を付けておかないと、未処理の Promise 拒否（unhandled rejection）として
    // テスト全体が別のエラーで落ち、本当の失敗原因が分かりにくくなるため。
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(active.signal.aborted).toBe(false);
    expect(admitted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(await active.run(async () => 'continued')).toBe('continued');
    abort.abort();
    expect(() => active.check()).toThrow(
      expect.objectContaining({ reason: 'cancelled' }),
    );
    const next = await pending;
    expect(admitted).toBe(true);
    next.check();
  });

  // 【補足】resetRetained() / resetStructure() は「メモリに保持中の量」と「構造情報の量」を
  // 段階（phase）の切り替え時に 0 に戻すが、累計の読み込みバイト数（bytesRead）は戻さないことを確認。
  // retain(bytes, nestedItems, metadata=true) はメタデータとしても計上される点にも注目。
  it('releases phase residency and structure without resetting cumulative I/O', async () => {
    const attempt = await start();
    attempt.addReadBytes(10);
    attempt.retain(20, 4, true);
    attempt.retain(30, 2);
    attempt.addStructure(40, 3);
    expect(attempt.stats).toMatchObject({
      bytesRead: 10,
      retainedBytes: 50,
      retainedEntries: 2,
      nestedItems: 6,
      metadataBytes: 20,
      metadataEntries: 1,
      structureBytes: 40,
      structureEntries: 3,
    });
    attempt.resetRetained();
    attempt.resetStructure();
    expect(attempt.stats).toMatchObject({
      bytesRead: 10,
      retainedBytes: 0,
      retainedEntries: 0,
      nestedItems: 0,
      metadataBytes: 0,
      metadataEntries: 0,
      structureBytes: 0,
      structureEntries: 0,
    });
    attempt.addReadBytes(5);
    expect(attempt.stats.bytesRead).toBe(15);
  });

  // 【補足】it.each は同じテスト本体を表形式のパラメーターで繰り返す vitest の機能（JUnit の
  // @ParameterizedTest に相当）。各行は [名前, 上限設定, ちょうど上限まで使う操作, 上限を超える操作]。
  // 確認内容:
  //   1. ちょうど上限値までは受け入れる（境界値）
  //   2. 超える操作は ResumeReadError で拒否され、拒否された分は統計に加算されない
  //   3. 試行は中断状態になり、以後の check() は reason 'budget' で失敗する
  //   4. リースは解放され、次の試行がすぐ開始できる
  it.each([
    [
      'line bytes',
      { maxLineBytes: 2 },
      (a: ResumeReadAttempt) => a.checkLineBytes(2),
      (a: ResumeReadAttempt) => a.checkLineBytes(3),
    ],
    [
      'read bytes',
      { maxReadBytes: 2 },
      (a: ResumeReadAttempt) => a.addReadBytes(2),
      (a: ResumeReadAttempt) => a.addReadBytes(1),
    ],
    [
      'resident bytes',
      { maxRetainedBytes: 2 },
      (a: ResumeReadAttempt) => a.retain(2),
      (a: ResumeReadAttempt) => a.retain(1),
    ],
    [
      'resident entries',
      { maxRetainedEntries: 1 },
      (a: ResumeReadAttempt) => a.retain(1),
      (a: ResumeReadAttempt) => a.retain(0),
    ],
    [
      'metadata bytes',
      { maxMetadataBytes: 2 },
      (a: ResumeReadAttempt) => a.retain(2, 0, true),
      (a: ResumeReadAttempt) => a.retain(1, 0, true),
    ],
    [
      'structure bytes',
      { maxStructureBytes: 2 },
      (a: ResumeReadAttempt) => a.addStructure(2, 0),
      (a: ResumeReadAttempt) => a.addStructure(1, 0),
    ],
    [
      'structure entries',
      { maxStructureEntries: 1 },
      (a: ResumeReadAttempt) => a.addStructure(0),
      (a: ResumeReadAttempt) => a.addStructure(0),
    ],
    [
      'resident nested items',
      { maxNestedItems: 2 },
      (a: ResumeReadAttempt) => a.retain(1, 2),
      (a: ResumeReadAttempt) => a.retain(1, 1),
    ],
    [
      'per-entry nested items',
      { maxNestedItemsPerEntry: 2 },
      (a: ResumeReadAttempt) => a.validateValue([1, 2]),
      (a: ResumeReadAttempt) => a.validateValue([1, 2, 3]),
    ],
  ] as const)(
    'accepts the exact %s boundary and rejects growth before accounting it',
    async (_name, limits, accept, exceed) => {
      const attempt = await start(limits);
      accept(attempt);
      const before = { ...attempt.stats };
      expect(() => exceed(attempt)).toThrow(ResumeReadError);
      expect(attempt.stats).toEqual(before);
      expect(attempt.signal.aborted).toBe(true);
      expect(() => attempt.check()).toThrow(
        expect.objectContaining({ reason: 'budget' }),
      );
      const next = await start();
      next.check();
    },
  );

  // 【補足】メタデータとして保持する分は、メタデータ専用の予算だけでなく全体のエントリ数予算も消費することを確認。
  it('metadata consumes the total record and byte budget as well as its sub-budget', async () => {
    const attempt = await start({
      maxRetainedEntries: 1,
      maxMetadataBytes: 100,
    });
    attempt.retain(1);
    expect(() => attempt.retain(1, 0, true)).toThrow(
      expect.objectContaining({ reason: 'budget' }),
    );
  });

  // 【補足】validateValue() はオブジェクトのプロパティ数と配列要素数を数える（例: blocks, [..], {text}, extra
  // で 4）。1 エントリごとの上限と深さ上限は検査するが、検査しただけで保持していない（解放済みの）
  // 履歴レコードは全体のネスト数（nestedItems）に加算しないことを確認する。
  it('counts properties and array elements without charging released historical records', async () => {
    const attempt = await start({
      maxNestedItemsPerEntry: 4,
      maxNestedItems: 4,
      maxDepth: 3,
    });
    for (let index = 0; index < 100; index++) {
      expect(
        attempt.validateValue({ blocks: [{ text: 'x' }], extra: null }),
      ).toBe(4);
    }
    expect(attempt.stats.nestedItems).toBe(0);
    expect(() => attempt.validateValue({ blocks: [[[]]] })).toThrow(
      expect.objectContaining({ reason: 'budget' }),
    );
  });

  // 【補足】1 万段のネストを持つ値でも、再帰ではなく反復（ループ）で数えるためスタックオーバーフロー
  // しないことを確認する。既定（無制限）では走査自体を省略して 0 を返す。
  it('counts deeply nested historical values iteratively without imposing a default depth ceiling', async () => {
    let value: unknown = null;
    for (let depth = 0; depth < 10_000; depth++) value = { child: value };
    // 默认无嵌套预算：跳过遍历，深嵌套不拒绝也不计数。
    // （訳）既定ではネスト予算が無い: 走査を省略し、深いネストでも拒否せず数えもしない。
    const unlimited = await start();
    expect(unlimited.validateValue(value)).toBe(0);
    unlimited.finish();
    // 显式有限预算仍走迭代遍历：无深度上限、按节点计数，深嵌套不爆栈。
    // （訳）有限の予算を明示した場合は反復的に走査する: 深さの上限は無く、ノードごとに数え、深いネストでもスタックが溢れない。
    const counted = await start({ maxNestedItems: 1_000_000 });
    expect(counted.validateValue(value)).toBe(10_000);
  });

  // 【補足】「スナップショット再試行」とは、読み込み中にファイルが書き換えられたことを検知したときの
  // 読み直しのこと。読み込み段階と Writer（書き込み準備）段階を通して 1 回だけ許され、2 回目は
  // reason 'snapshot' で失敗することを確認する。再試行しても累計 bytesRead はリセットされない。
  it('shares one snapshot retry across read and Writer stages without resetting cumulative work', async () => {
    const attempt = await start();
    attempt.addReadBytes(64);
    attempt.retrySnapshot();
    attempt.resetRetained();
    attempt.resetStructure();
    expect(attempt.stats.bytesRead).toBe(64);
    expect(attempt.stats.snapshotRetries).toBe(1);
    expect(() => attempt.retrySnapshot()).toThrow(expect.objectContaining({ reason: 'snapshot' }));
    (await start()).check();
  });

});

// 【補足】ここからはプロセス全体で 1 つのリースを共有する入場制御（admission）と、
// そのリースを誰が持ち・いつ解放するか（ownership）のテスト。
describe('process-wide resume admission and ownership', () => {
  // 【補足】1 つ目の試行は run() を何度呼んでも（構造読み込み→本文読み込みのように段階が進んでも）
  // finish() するまでリースを持ち続け、待機中の 2・3 番目は到着順（FIFO）に入場することを確認。
  // finish() を 2 回呼んでも安全（冪等）であること、終了後の check() は 'cancelled' になることも確認。
  it('holds a single FIFO lease across successful read stages and initialization until finish', async () => {
    const first = await start();
    const admitted: number[] = [];
    const second = start().then((attempt) => {
      admitted.push(2);
      return attempt;
    });
    const third = start().then((attempt) => {
      admitted.push(3);
      return attempt;
    });
    expect(await first.run(async () => 'structure')).toBe('structure');
    expect(await first.run(async () => 'body')).toBe('body');
    expect(admitted).toEqual([]);
    first.finish();
    first.finish();
    const secondAttempt = await second;
    expect(admitted).toEqual([2]);
    secondAttempt.finish();
    await third;
    expect(admitted).toEqual([2, 3]);
    expect(() => first.check()).toThrow(
      expect.objectContaining({ reason: 'cancelled' }),
    );
  });

  // 【補足】待機できるのは最大 8 件で、9 件目は即座に reason 'busy' で拒否される。
  // 待機中の 1 件を中断すると 'cancelled' で抜け、その空き枠に新しい試行が入れること、
  // 他の待機者の順番は崩れないことを確認する。中断理由の Error（'private-content'）は外に漏らさない。
  it('bounds pending attempts to eight and removes a cancelled waiter without disturbing FIFO', async () => {
    const active = await start();
    const signals = Array.from({ length: 8 }, () => controller());
    const pending = signals.map((value) =>
      start(undefined, value.signal).then(
        (attempt) => ({ attempt }),
        (error: unknown) => ({ error }),
      ),
    );
    await expect(start()).rejects.toMatchObject({ reason: 'busy' });
    signals[3].abort(new Error('private-content'));
    expect(await pending[3]).toMatchObject({ error: { reason: 'cancelled' } });
    const replacement = start();
    active.finish();
    for (let index = 0; index < pending.length; index++) {
      if (index === 3) continue;
      const result = await pending[index];
      expect(result).toHaveProperty('attempt');
      if ('attempt' in result) result.attempt.finish();
    }
    (await replacement).check();
  });

  // 【補足】開始前から中断済みのシグナルを渡した場合はリースを取得せずに失敗すること、
  // エラーメッセージに中断理由の生の文字列（パスや内容などの機密情報になりうる）を含めないことを確認。
  it('does not acquire a lease for a pre-aborted request or retain its raw abort reason', async () => {
    const abort = controller();
    abort.abort(new Error('/private/path and content'));
    await expect(start(undefined, abort.signal)).rejects.toMatchObject({
      reason: 'cancelled',
      message: 'Transcript resume failed: cancelled.',
    });
    (await start()).check();
  });

  // 【補足】run() で読み込み処理が実行中のときに中断・finish() しても、その処理が実際に止まるまでは
  // リースを解放しない（次の試行を入場させない）ことを確認する。早く解放すると 2 つの読み込みが
  // 同時に走り、同時実行数 1 の保証が崩れるため。Promise.resolve() を await してマイクロタスクを進めている。
  it('defers finish and cancellation release until an ongoing read run has actually stopped', async () => {
    const abort = controller();
    const attempt = await start(undefined, abort.signal);
    const reading = deferred<void>();
    const result = attempt
      .run(() => reading.promise)
      .catch((error: unknown) => error);
    let admitted = false;
    const next = start().then((value) => {
      admitted = true;
      return value;
    });
    abort.abort();
    attempt.finish();
    await Promise.resolve();
    expect(admitted).toBe(false);
    reading.resolve();
    expect(await result).toMatchObject({ reason: 'cancelled' });
    (await next).check();
  });

  // 【補足】予算や中断と無関係な通常の I/O エラーは、そのまま（同じオブジェクトで）呼び出し元へ伝わり、
  // 試行を中断状態にしないことを確認。リースの解放は持ち主が finish() したときだけ行われる。
  it('preserves non-budget I/O errors and releases only when the owner finishes', async () => {
    const attempt = await start();
    const ioError = new Error('I/O operation failed');
    await expect(
      attempt.run(async () => {
        throw ioError;
      }),
    ).rejects.toBe(ioError);
    // 非恢复错误不改写终态，也不能替持有方释放共享名额。
    // （訳）再開処理由来でないエラーは試行の終了状態を書き換えず、持ち主に代わって共有の枠（リース）を解放してもいけない。
    expect(attempt.signal.aborted).toBe(false);
    const next = start();
    let admitted = false;
    void next.then(() => {
      admitted = true;
    });
    await Promise.resolve();
    expect(admitted).toBe(false);
    attempt.finish();
    (await next).check();
  });

  // 【補足】run() の中でスナップショットエラーを捕まえて読み直した場合、新しいリースを取り直さずに
  // 同じリースと累計予算（bytesRead は 10+20=30）を使い続けることを確認する。
  it('reuses admission and cumulative budgets when snapshot retry is handled within the run', async () => {
    const attempt = await start();
    let admitted = false;
    const next = start().then((value) => {
      admitted = true;
      return value;
    });
    await attempt.run(async () => {
      try {
        attempt.addReadBytes(10);
        throw new ResumeReadError('snapshot');
      } catch (error) {
        expect(error).toMatchObject({ reason: 'snapshot' });
        attempt.resetRetained();
        attempt.resetStructure();
        attempt.check();
        attempt.addReadBytes(20);
      }
    });
    expect(attempt.stats.bytesRead).toBe(30);
    expect(admitted).toBe(false);
    attempt.finish();
    (await next).check();
  });

  // 【補足】timeoutMs を指定した場合、タイマーのコールバックが実行される前でも、run() 内の処理が
  // 失敗した時点で経過時間を確認し、期限切れなら元のエラーではなく reason 'timeout' を返すことを確認。
  // performance（performance.now()）だけを偽物にしてタイマーは動かない状況を作っている。
  it('checks elapsed deadlines on failure even before a timer callback can execute', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const attempt = await start({ timeoutMs: 100 });
    await expect(
      attempt.run(async () => {
        vi.advanceTimersByTime(100);
        throw new Error('late I/O error');
      }),
    ).rejects.toMatchObject({ reason: 'timeout' });
    (await start()).check();
  });

  // 【補足】読み込み完了後（初期化段階）に持ち主が finish() し忘れても、期限が来ればリースが自動で
  // 解放されて次の試行が進めること、期限後の check()（コミット前の確認）は 'timeout' で失敗することを確認。
  it('automatically frees an initialization lease on deadline and rejects late commit checks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const attempt = await start({ timeoutMs: 100 });
    await attempt.run(async () => undefined);
    const next = start();
    await vi.advanceTimersByTimeAsync(100);
    expect(attempt.signal.aborted).toBe(true);
    expect(() => attempt.check()).toThrow(
      expect.objectContaining({ reason: 'timeout' }),
    );
    (await next).check();
    attempt.finish();
  });

  // 【補足】タイムアウトは入場待ち（FIFO 待機）の時間も含めて計測されることを確認する。
  // 待っている間に期限が切れれば、入場する前に 'timeout' で失敗する。
  it('includes FIFO waiting time in the same deadline across all stages', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const active = await start();
    const pending = start({ timeoutMs: 100 });
    const outcome = pending.then(() => undefined, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toMatchObject({ reason: 'timeout' });
    active.finish();
    (await start()).check();
  });

  // 【補足】タイムアウトで中断シグナルが立っても、実行中の処理が実際に終わる（drain する）までは
  // リースを返さないことを確認する（上の「中断」版テストのタイムアウト版）。
  it('does not return the lease while a timed-out run is still draining', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const attempt = await start({ timeoutMs: 100 });
    const reading = deferred<void>();
    const result = attempt
      .run(() => reading.promise)
      .catch((error: unknown) => error);
    let admitted = false;
    const next = start().then((value) => {
      admitted = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(attempt.signal.aborted).toBe(true);
    expect(admitted).toBe(false);
    reading.resolve();
    expect(await result).toMatchObject({ reason: 'timeout' });
    (await next).check();
  });

  // 【補足】Writer を作らない用途（読み取りだけの持ち主）が finish() したら、タイムアウト用タイマーも
  // 含めてすべて解放され、タイマーが残らない（リークしない）ことを確認する。
  it('releases timeout and admission when a no-Writer owner finishes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const abort = controller();
    const attempt = await start(undefined, abort.signal);
    await attempt.run(async () => undefined);
    attempt.finish();
    expect(vi.getTimerCount()).toBe(0);
    (await start()).check();
  });
});
