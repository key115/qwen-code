/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { removeScratchDir } from './scratch-dir.js';

// 【補足】このファイルの役割: scratch-dir.ts の removeScratchDir の単体テスト。
// 「削除に失敗してもテストを落とさない（警告だけ出す）」ことと、
// 「書き込みが続いているディレクトリでもリトライで消し切れる」ことを検証する。
// 各テストは OS の一時ディレクトリ配下に専用ディレクトリ（tmpRoot）を作り、終了時に消す。

describe('removeScratchDir', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'qwen-scratch-dir-test-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('warns and resolves when the dir cannot be removed', async () => {
    // A cleanup that cannot finish must not turn an all-green run red
    // (#10325). ENOTDIR is outside rm's retryable codes, so the rejection
    // reaches the catch deterministically instead of racing a retry window.
    //
    // 日本語
    // 終わらない後片付けのせいで全テスト成功の実行を失敗にしてはならない（#10325）。
    // ENOTDIR は rm がリトライするエラーコードに含まれないので、リトライ待ちの
    // タイミングに左右されず、確実に catch まで到達する。
    // 【補足】手順: 通常ファイル not-a-dir を作り、その「子」パス（not-a-dir/child）を
    // 削除させることで ENOTDIR を起こす。console.error はスパイ（vi.spyOn）で
    // 出力を抑えつつ、警告メッセージが出たことを検証する。
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const file = join(tmpRoot, 'not-a-dir');
    await writeFile(file, 'x');
    const stuck = join(file, 'child');

    await expect(removeScratchDir(stuck)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      `Warning: could not remove ${stuck}:`,
      expect.anything(),
    );
  });

  it('removes a dir a straggler writer keeps refilling', async () => {
    // rm(recursive) only retries on EBUSY/EMFILE/ENFILE/ENOTEMPTY, so the
    // retry budget is exactly what absorbs a CLI child still writing under its
    // scratch dir. This refill writer outlives a single removal attempt but
    // stops well inside the shipped 5x200ms budget, which makes that budget
    // load-bearing: drop maxRetries to 0 and the first ENOTEMPTY reaches the
    // catch, the tree survives, and this case goes red. The ENOTDIR case above
    // cannot do this -- it is outside the retryable set, so it is equally red
    // or green whatever the budget is. The prefix is deliberately not
    // qwen-e2e-home-*, so globalSetup's sweeper cannot race this tree.
    //
    // 日本語
    // rm(recursive) がリトライするのは EBUSY/EMFILE/ENFILE/ENOTEMPTY のときだけなので、
    // scratch dir に書き込み続ける CLI 子プロセスを吸収しているのは、まさにこのリトライ回数。
    // このテストの補充役（refill writer）は 1 回の削除試行より長く生きるが、
    // 本番設定の 5 回×200ms の範囲内に十分収まって止まる。だからこの設定値が
    // テスト結果を左右する: maxRetries を 0 にすると最初の ENOTEMPTY が catch に届き、
    // ツリーが残ってこのケースは失敗する。上の ENOTDIR のケースではこれは検証できない
    // （リトライ対象外なので、リトライ設定に関係なく結果が同じ）。プレフィックスは
    // 意図的に qwen-e2e-home-* にしていないので、globalSetup の掃除処理と競合しない。
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = join(tmpRoot, 'straggler-root');
    const target = join(root, 'artifacts');
    await mkdir(target, { recursive: true });

    // ENOTEMPTY only lands when a file appears between readdir and rmdir, so
    // seed enough entries that the removal walk spans several refill ticks.
    // ENOTEMPTY は readdir と rmdir の間にファイルが現れたときにだけ起きるので、
    // 削除処理が補充タイマーの数回分にわたるよう、十分な数のファイルを事前に置く。
    const seedFiles = 1500;
    await Promise.all(
      Array.from({ length: seedFiles }, (_, i) =>
        writeFile(join(target, `seed-${i}.txt`), 'x'),
      ),
    );

    // Both caps are real: the file ceiling normally fires first (~450ms), the
    // wall-clock cutoff backstops it. Either way the writer is quiet long
    // before the shipped budget runs out, so no straggler can outlive the case
    // or outrun the retries.
    //
    // 日本語
    // 2 つの上限はどちらも実際に効く: 通常はファイル数の上限（約 450ms）が先に発動し、
    // 経過時間の打ち切りはその保険。いずれにせよ本番のリトライ予算が尽きるずっと前に
    // 書き込みは止まるので、補充役がテストより長生きしたりリトライを追い越したりはしない。
    // 【補足】仕組み: setInterval で 5ms ごとに 1 ファイル書き込む（最大 90 個）。
    // setTimeout で 600ms 後に強制停止。停止時に Promise を resolve し、
    // テスト本体は refillStopped を await して書き込み停止を確認してから検証する。
    const REFILL_TICK_MS = 5;
    const REFILL_CEILING = 90;
    const REFILL_BUDGET_MS = 600;
    let written = 0;
    let stopRefill = () => {};
    const refillStopped = new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        written += 1;
        if (written > REFILL_CEILING) {
          stopRefill();
          return;
        }
        // Once the tree is gone these reject with ENOENT; a successful removal
        // must not be turned into an unhandled rejection.
        // ツリーが消えた後はこの書き込みが ENOENT で reject される。削除成功を
        // 未処理の reject（unhandled rejection）によるテスト失敗にしないよう握りつぶす。
        writeFile(join(target, `refill-${written}.txt`), 'x').catch(() => {});
      }, REFILL_TICK_MS);
      const cutoff = setTimeout(() => stopRefill(), REFILL_BUDGET_MS);
      // The executor is synchronous, so both timers exist before either
      // callback can fire and stopRefill is the real stop by then.
      // Promise のコンストラクタに渡す関数（executor）は同期実行されるので、どちらの
      // コールバックが動くより前に 2 つのタイマーが作られ、その時点で stopRefill は
      // 本物の停止関数に差し替わっている。
      stopRefill = () => {
        clearInterval(timer);
        clearTimeout(cutoff);
        resolve();
      };
    });

    try {
      await removeScratchDir(root);
      await refillStopped;
      // The load-bearing assertion: removeScratchDir swallows every rejection,
      // so a resolved promise alone is equally green at maxRetries: 0.
      // 決め手となる検証: removeScratchDir はあらゆる reject を握りつぶすので、
      // Promise が resolve したことだけでは maxRetries: 0 でも成功してしまう。
      // 実際にディレクトリが消えたこと・警告が出ていないことまで確認する。
      expect(existsSync(root)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      stopRefill();
      await rm(root, { recursive: true, force: true });
    }
  });
});
