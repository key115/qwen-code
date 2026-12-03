/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-goal-sidecar.ts の単体テスト。
// ゴール（/goal で設定する長期目標。GoalRecord）のうち、セッション一覧で表示する項目だけを
// `<sessionId>.goal.json` サイドカーに「射影（projection）」として保存する仕組みを検証する。
// 主な観点:
//   1. 射影の作成・round-trip・形式検証（壊れたデータは null =「ゴールなし」）
//   2. ENOENT（ファイル無し）だけを「無い」とみなし、それ以外のエラーは握りつぶさず伝播すること
//   3. AbortSignal によるキャンセル
//   4. 同じファイルへの書き込み・削除が直列化（シリアライズ）され、遅い処理が後から古い値で
//      上書きしたり削除を取り消したりしないこと（並行実行時の順序保証）
// 順序保証を確かめるため、vi.mock で fs.unlink と atomicWriteJSON に人工的な遅延・失敗を注入する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// The ordering witness injects per-call delays (and an optional first-call
// failure) into the atomic write; default is a passthrough with no delay.
// 日本語
// 順序の検証用に、アトミック書き込みへ呼び出しごとの遅延（と任意で初回だけの失敗）を注入する。
// 既定では遅延なしでそのまま本物を呼ぶ。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock はファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// 通常の const をファクトリ内で参照すると未初期化エラーになる。
const writeControl = vi.hoisted(() => ({
  delays: [] as number[],
  failFirst: false,
}));
// ESM namespace exports are not spy-able, so mock node:fs/promises with a
// passthrough unlink spy; every other fs method stays real (temp dirs, io).
// unlinkControl injects a genuinely slow unlink (or a one-off ENOENT race),
// so the re-create case can pin the direction that actually loses a clear.
// 日本語
// ESM の名前空間エクスポートは spyOn できないため、node:fs/promises をモックし、
// unlink だけを「本物へ素通しするスパイ」に差し替える。他の fs メソッド（一時ディレクトリ作成や I/O）は本物のまま。
// unlinkControl は本当に遅い unlink（または一度だけの ENOENT 競合）を注入し、
// 再作成のケースで「実際にクリアが失われる方向」の競合を固定できるようにする。
const unlinkControl = vi.hoisted(() => ({
  delays: [] as number[],
  failWith: null as NodeJS.ErrnoException | null,
}));
// 【補足】importOriginal() で本物のモジュールを取得し、スプレッド `...actual` で全エクスポートを
// 引き継いだうえで unlink だけを上書きする（部分モック。Mockito の spy に近い）。
// failWith が設定されていれば一度だけそのエラーを投げ、delays の先頭値だけ待ってから本物を呼ぶ。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    unlink: vi.fn(async (...args: Parameters<typeof actual.unlink>) => {
      if (unlinkControl.failWith) {
        const error = unlinkControl.failWith;
        unlinkControl.failWith = null;
        throw error;
      }
      const delay = unlinkControl.delays.shift() ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      return actual.unlink(...args);
    }),
  };
});
// 【補足】アトミック書き込み（一時ファイルに書いて rename する）をモックし、
// failFirst なら一度だけ失敗させ、delays の先頭値だけ遅延させてから本物を呼ぶ。
vi.mock('../utils/atomicFileWrite.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/atomicFileWrite.js')>();
  return {
    ...actual,
    atomicWriteJSON: vi.fn(
      async (...args: Parameters<typeof actual.atomicWriteJSON>) => {
        if (writeControl.failFirst) {
          writeControl.failFirst = false;
          throw new Error('injected write failure');
        }
        const delay = writeControl.delays.shift() ?? 0;
        if (delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        return actual.atomicWriteJSON(...args);
      },
    ),
  };
});
import {
  deleteSessionGoalSidecar,
  isValidSessionGoalSidecar,
  moveSessionGoalSidecar,
  projectGoalSidecar,
  readSessionGoalSidecar,
  writeSessionGoalSidecar,
  type SessionGoalSidecar,
} from './session-goal-sidecar.js';
import type { GoalRecord } from '../goals/goal-protocol.js';

let dir: string;

// 【補足】テストごとに一時ディレクトリを作り、注入用の遅延・失敗設定を初期化する
// （前のテストの設定が残ると順序テストが不安定になるため）。
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-sidecar-'));
  writeControl.delays = [];
  writeControl.failFirst = false;
  unlinkControl.delays = [];
  unlinkControl.failWith = null;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

// 【補足】サイドカーに保存される射影の例。v はフォーマットのバージョン、updatedAt はエポックミリ秒。
const projection: SessionGoalSidecar = {
  v: 1,
  goalId: 'goal-1',
  status: 'active',
  objective: 'all tests pass',
  updatedAt: 1_700_000_000_000,
};

// 【補足】GoalRecord（ゴールの完全な記録）を作るファクトリ。over で一部のフィールドだけ上書きできる。
// Partial<T> は「T の全プロパティを省略可能にした型」。
const goalRecord = (over: Partial<GoalRecord> = {}): GoalRecord => ({
  goalId: 'goal-1',
  revision: 1,
  objective: 'all tests pass',
  status: 'active',
  evidenceCursor: { recordId: null },
  turnCount: 0,
  activeTimeMs: 0,
  tokensUsed: 0,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...over,
});

describe('session-goal-sidecar', () => {
  // 【補足】GoalRecord から一覧表示に必要な項目（goalId/status/objective/updatedAt）だけを取り出し、
  // revision や tokensUsed などの内部情報はサイドカーに含めないことを確認する。
  it('projects only the list-facing fields from a goal record', () => {
    expect(projectGoalSidecar(goalRecord({ status: 'paused' }))).toEqual({
      v: 1,
      goalId: 'goal-1',
      status: 'paused',
      objective: 'all tests pass',
      updatedAt: 1_700_000_000_000,
    });
  });

  it('round-trips a projection through write and read', async () => {
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    expect(await readSessionGoalSidecar(file)).toEqual(projection);
  });

  // 【補足】サイドカーが無いことは「ゴールが設定されていない」正常状態なので、例外ではなく null を返す。
  it('reads an absent file as null (no goal)', async () => {
    expect(
      await readSessionGoalSidecar(path.join(dir, 'missing.goal.json')),
    ).toBeNull();
  });

  // 【補足】signal を渡す読込経路（中断可能な読込）でも、通常と同じ結果になることを確認する。
  it('round-trips a projection when a live signal is supplied', async () => {
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    const controller = new AbortController();
    expect(
      await readSessionGoalSidecar(file, { signal: controller.signal }),
    ).toEqual(projection);
  });

  it('reads an absent file as null through the signal path too', async () => {
    const controller = new AbortController();
    expect(
      await readSessionGoalSidecar(path.join(dir, 'missing.goal.json'), {
        signal: controller.signal,
      }),
    ).toBeNull();
  });

  // 【補足】既に中断済みのシグナル（AbortSignal.abort()）を渡すと AbortError で reject されること。
  it('rejects with the abort reason when the signal is already aborted', async () => {
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    await expect(
      readSessionGoalSidecar(file, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects an already-aborted signal even when the file is absent', async () => {
    // A cancelled read must reject even when the sidecar is absent: null here
    // would report "no goal" for a catalog read that never completed.
    // 日本語
    // キャンセルされた読込はサイドカーが無い場合でも reject しなければならない。ここで null を返すと、
    // 完了していないカタログ読込に対して「ゴールなし」と報告してしまう。
    await expect(
      readSessionGoalSidecar(path.join(dir, 'missing.goal.json'), {
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  // 【補足】壊れた JSON・必須項目欠落・不正な status は、例外ではなく null（ゴールなし）として扱う。
  it('reads invalid JSON and failed shape checks as null', async () => {
    const file = path.join(dir, 's1.goal.json');
    await fs.writeFile(file, '{not json', 'utf-8');
    expect(await readSessionGoalSidecar(file)).toBeNull();
    await fs.writeFile(file, JSON.stringify({ v: 1 }), 'utf-8');
    expect(await readSessionGoalSidecar(file)).toBeNull();
    await fs.writeFile(
      file,
      JSON.stringify({ ...projection, status: 'bogus' }),
      'utf-8',
    );
    expect(await readSessionGoalSidecar(file)).toBeNull();
  });

  // 【補足】形式検証関数 isValidSessionGoalSidecar() の境界: 非オブジェクト、version 違い、
  // 空の goalId、NaN の updatedAt を拒否し、正しい射影だけを受け入れる。
  it('shape check rejects non-objects, bad version, and empty goalId', () => {
    expect(isValidSessionGoalSidecar(null)).toBe(false);
    expect(isValidSessionGoalSidecar('x')).toBe(false);
    expect(isValidSessionGoalSidecar({ ...projection, v: 2 })).toBe(false);
    expect(isValidSessionGoalSidecar({ ...projection, goalId: '' })).toBe(
      false,
    );
    expect(isValidSessionGoalSidecar({ ...projection, updatedAt: NaN })).toBe(
      false,
    );
    expect(isValidSessionGoalSidecar(projection)).toBe(true);
  });

  it('shape check rejects updatedAt outside the Date range', () => {
    // The catalog renders updatedAt via new Date(...).toISOString(), which
    // throws beyond ±8.64e15 ms; the boundary itself is still representable.
    // 日本語
    // カタログは updatedAt を new Date(...).toISOString() で表示するが、これは ±8.64e15 ms を超えると
    // 例外を投げる。境界値そのものはまだ表現可能。
    // 【補足】8.64e15 ms は JavaScript の Date が表せる最大値（約 ±27 万年）。
    expect(
      isValidSessionGoalSidecar({ ...projection, updatedAt: 8.64e15 }),
    ).toBe(true);
    expect(
      isValidSessionGoalSidecar({ ...projection, updatedAt: 8.64e15 + 1 }),
    ).toBe(false);
    expect(
      isValidSessionGoalSidecar({ ...projection, updatedAt: -8.64e15 - 1 }),
    ).toBe(false);
  });

  // 【補足】範囲外の updatedAt を含むファイルは読込時にも null になる（一覧表示で例外を起こさないため）。
  it('reads an out-of-range updatedAt as null', async () => {
    const file = path.join(dir, 's1.goal.json');
    await fs.writeFile(
      file,
      JSON.stringify({ ...projection, updatedAt: 8.64e15 + 1 }),
      'utf-8',
    );
    expect(await readSessionGoalSidecar(file)).toBeNull();
  });

  // 【補足】削除後は読込が null になり、既に無いファイルの再削除も成功扱い（undefined で resolve）になること。
  it('delete removes the projection and tolerates absence', async () => {
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    await deleteSessionGoalSidecar(file);
    expect(await readSessionGoalSidecar(file)).toBeNull();
    await expect(deleteSessionGoalSidecar(file)).resolves.toBeUndefined();
  });

  it('does not issue an unlink when the sidecar is absent', async () => {
    // A goal-less restore backfill must not spend a redundant unlink (and
    // must not pollute the shared fs spy that unrelated suites assert on).
    // 日本語
    // ゴールの無いセッションの復元時バックフィル（backfill）で、無駄な unlink を発行してはならない
    // （また、無関係なテストスイートが検証している共有の fs スパイを汚してもいけない）。
    const unlink = vi.mocked(fs.unlink);
    unlink.mockClear();
    await deleteSessionGoalSidecar(path.join(dir, 'missing.goal.json'));
    expect(unlink).not.toHaveBeenCalled();
  });

  it('tolerates ENOENT when an existing file vanishes before unlink', async () => {
    // existsSync saw the projection, then a racing archive rename removed
    // it; the unlink's ENOENT must read as already-cleared, not a failure.
    // 日本語
    // existsSync では射影ファイルが見えていたが、その後アーカイブの rename が競合して消した場合。
    // unlink の ENOENT は「既に消えている」と解釈すべきで、失敗にしてはならない。
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    unlinkControl.failWith = Object.assign(new Error('gone'), {
      code: 'ENOENT',
    });
    await expect(deleteSessionGoalSidecar(file)).resolves.toBeUndefined();
  });

  it('propagates non-ENOENT read failures (unreadable is not absent)', async () => {
    const file = path.join(dir, 's1.goal.json');
    // A directory at the sidecar path fails the read with EISDIR, and must
    // not be downgraded to a silent "no goal".
    // 日本語
    // サイドカーのパスにディレクトリがあると読込が EISDIR で失敗する。これを黙って「ゴールなし」に
    // 格下げしてはならない（読めないことと存在しないことは別）。
    await fs.mkdir(file);
    await expect(readSessionGoalSidecar(file)).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  // 【補足】削除時の ENOENT 以外のエラー（ここでは権限エラー EACCES を注入）は呼び出し元へ伝播すること。
  it('propagates non-ENOENT failures from deleteSessionGoalSidecar', async () => {
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    unlinkControl.failWith = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    await expect(deleteSessionGoalSidecar(file)).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('propagates non-ENOENT failures from moveSessionGoalSidecar', async () => {
    const from = path.join(dir, 'active', 's1.goal.json');
    const to = path.join(dir, 'archived');
    await writeSessionGoalSidecar(from, projection);
    // A projection renamed onto an existing DIRECTORY is not ENOENT, and the
    // catch must not swallow it (the exact error code is platform-specific).
    // 日本語
    // 既存のディレクトリの上へ射影を rename しても ENOENT にはならないので、catch で握りつぶしてはならない
    // （具体的なエラーコードはプラットフォームによって異なるため、「ENOENT ではない」ことだけを検証する）。
    await fs.mkdir(to);
    await expect(moveSessionGoalSidecar(from, to)).rejects.toMatchObject({
      code: expect.not.stringMatching('ENOENT'),
    });
  });

  // 【補足】アーカイブ時の移動で内容が保たれ（移動元は null、移動先は同じ内容）、
  // 移動元が無い場合は何もせず成功することを確認する。
  it('move carries the projection and tolerates an absent source', async () => {
    const from = path.join(dir, 'active', 's1.goal.json');
    const to = path.join(dir, 'archived', 's1.goal.json');
    await writeSessionGoalSidecar(from, projection);
    await moveSessionGoalSidecar(from, to);
    expect(await readSessionGoalSidecar(from)).toBeNull();
    expect(await readSessionGoalSidecar(to)).toEqual(projection);
    await expect(
      moveSessionGoalSidecar(path.join(dir, 'gone.json'), to),
    ).resolves.toBeUndefined();
  });

  // 【補足】親ディレクトリが無くても書き込み時に自動作成されることを確認する。
  it('write creates missing parent directories', async () => {
    const file = path.join(dir, 'deep', 'nested', 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    expect(await readSessionGoalSidecar(file)).toEqual(projection);
  });

  it('concurrent transitions land in order even when the first write is slowest', async () => {
    // Without serialization the slowest (oldest) projection would rename
    // last and strand a stale marker. Delays are inverted on purpose.
    // 日本語
    // 直列化しなければ、最も遅い（最も古い）射影が最後に rename され、古いマーカーが残ってしまう。
    // 遅延はわざと逆順（古い書き込みほど遅い）にしている。
    // 【補足】Promise.all で 3 つの書き込みを同時に開始しても、呼び出し順どおりに完了し、
    // 最終的に最新の newest が残ることを確認する。
    const file = path.join(dir, 's1.goal.json');
    writeControl.delays = [40, 10, 0];
    const older = { ...projection, status: 'active' as const, updatedAt: 1 };
    const middle = { ...projection, status: 'paused' as const, updatedAt: 2 };
    const newest = {
      ...projection,
      status: 'usage_limited' as const,
      updatedAt: 3,
    };

    await Promise.all([
      writeSessionGoalSidecar(file, older),
      writeSessionGoalSidecar(file, middle),
      writeSessionGoalSidecar(file, newest),
    ]);

    expect(await readSessionGoalSidecar(file)).toEqual(newest);
  });

  it('a queued delete lands after a slower pending write (clear wins)', async () => {
    // A goal cleared while a slower projection write is still queued must
    // stay cleared: moving the delete off the queue would let the pending
    // write rename its projection back into place after the unlink.
    // 日本語
    // 遅い射影の書き込みがキューに残っている間にゴールがクリアされた場合、クリアされたままで
    // なければならない。削除をキューの外で実行すると、保留中の書き込みが unlink の後で射影を元の場所へ
    // rename して戻してしまう。
    const file = path.join(dir, 's1.goal.json');
    writeControl.delays = [40];
    const write = writeSessionGoalSidecar(file, projection);
    const clear = deleteSessionGoalSidecar(file);

    await Promise.all([write, clear]);

    expect(await readSessionGoalSidecar(file)).toBeNull();
  });

  it('a queued write lands after a pending delete (re-create wins)', async () => {
    // The delay belongs on the UNLINK: a genuinely slow delete racing a
    // re-create is the case that loses the marker. Unqueued, the delete
    // would finish AFTER the new projection was written and unlink it.
    // 日本語
    // 遅延は UNLINK 側に入れる。本当に遅い削除が再作成と競合するケースこそマーカーを失うケースである。
    // キューを通さなければ、削除が新しい射影の書き込み「後」に完了してそれを消してしまう。
    const file = path.join(dir, 's1.goal.json');
    await writeSessionGoalSidecar(file, projection);
    unlinkControl.delays = [40];
    const clear = deleteSessionGoalSidecar(file);
    const write = writeSessionGoalSidecar(file, {
      ...projection,
      status: 'paused',
    });

    await Promise.all([clear, write]);

    expect(await readSessionGoalSidecar(file)).toEqual({
      ...projection,
      status: 'paused',
    });
  });

  // 【補足】キュー内で 1 つの書き込みが失敗しても、後続の書き込みが詰まらず実行されることを確認する
  // （失敗した Promise でキューが止まると、以後ゴール状態が一切更新されなくなる）。
  it('a failed mutation does not block later mutations', async () => {
    const file = path.join(dir, 's1.goal.json');
    writeControl.failFirst = true;
    const failed = writeSessionGoalSidecar(file, projection);
    const succeeded = writeSessionGoalSidecar(file, {
      ...projection,
      status: 'paused',
    });

    await expect(failed).rejects.toThrow('injected write failure');
    await expect(succeeded).resolves.toBeUndefined();
    expect(await readSessionGoalSidecar(file)).toEqual({
      ...projection,
      status: 'paused',
    });
  });
});
