/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileWriteTargetChangedError,
  pinFileWriteTarget,
  resolveFileWritePath,
  withFileWriteLock,
} from './fileWriteTarget.js';
import { writeFileAtomic } from './fileWriteUtils.js';

// 【補足】このファイルの役割: fileWriteTarget.ts の単体テスト。
// - withFileWriteLock: 同一プロセス内で、同じパスへの書き込みをキュー（Promise の連鎖）で直列化する
// - resolveFileWritePath / pinFileWriteTarget: 書き込み先の実パスと inode を事前に固定（pin）し、
//   書き込み直前に recheckBeforeWrite でシンボリックリンクの付け替えや新規作成などの
//   「対象のすり替え」を検出する（TOCTOU: 確認と使用の間の競合への対策）
// Edit/Write ツールが意図しないファイルを上書きしないための安全装置を検証している。

// 【補足】作成した一時ディレクトリを記録し、各テスト後にまとめて削除する。
// dirs.splice(0) は配列の全要素を取り出して空にする。

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'write-target-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
describe('file write coordination', () => {
  // 【補足】手順:
  // 1. first がロックを取り、release() が呼ばれるまで待機する
  // 2. second（AbortSignal 付き）と third が同じパスで順番待ちに入る
  // 3. second を中断（abort）してから first を解放する
  // 期待: second は書き込みを実行せず reject され（99 は記録されない）、順番待ちの枠も解放されて
  // third が実行される。結果の順序は [1, 2, 3]。中断した待機がキューを詰まらせないことが重要。
  // `let release!: () => void` の `!` は「代入前に使わない」とコンパイラに伝える明確な代入アサーション。
  it('serializes independent callers and releases a cancelled wait', async () => {
    const file = join(temp(), 'file');
    const order: number[] = [];
    let release!: () => void;
    const first = withFileWriteLock(file, undefined, async () => {
      order.push(1);
      await new Promise<void>((done) => (release = done));
      order.push(2);
    });
    await Promise.resolve();
    const abort = new AbortController();
    const second = withFileWriteLock(file, abort.signal, async () => {
      order.push(99);
    });
    const third = withFileWriteLock(file, undefined, async () => {
      order.push(3);
    });
    abort.abort();
    release();
    await expect(second).rejects.toThrow();
    await Promise.all([first, third]);
    expect(order).toEqual([1, 2, 3]);
  });
  // 【補足】link → a を pin した後、link を b へ付け替える。recheckBeforeWrite は実パスの変化を検出して
  // FileWriteTargetChangedError を投げ、a・b どちらの内容も変更されないことを確認する。
  it('detects a retargeted symlink without modifying either file', () => {
    const dir = temp();
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    const link = join(dir, 'link');
    writeFileSync(a, 'a');
    writeFileSync(b, 'b');
    symlinkSync(a, link);
    const target = pinFileWriteTarget(link, resolveFileWritePath(link));
    unlinkSync(link);
    symlinkSync(b, link);
    expect(target.recheckBeforeWrite).toThrow(FileWriteTargetChangedError);
    expect(readFileSync(a, 'utf8')).toBe('a');
    expect(readFileSync(b, 'utf8')).toBe('b');
  });
  // 【補足】writeFileAtomic の beforeWrite フック（書き込み直前の検証）が失敗した場合、
  // 「アトミック書き込みが失敗したので直接書き込む」といったフォールバックをせず、元の内容を保つことを確認する。
  it('does not fall back to direct writing after target validation fails', async () => {
    const file = join(temp(), 'protected');
    writeFileSync(file, 'original');
    await expect(
      writeFileAtomic(file, 'replacement', {
        encoding: 'utf8',
        beforeWrite: () => {
          throw new FileWriteTargetChangedError();
        },
      }),
    ).rejects.toThrow(FileWriteTargetChangedError);
    expect(readFileSync(file, 'utf8')).toBe('original');
  });
  // 【補足】存在しないファイルを pin した後で外部プロセスが同じパスに作成した場合も「すり替え」として検出する
  // （pin 時の inode は undefined、再確認時は実在するので不一致）。
  it('detects creation of a new target before committing', () => {
    const file = join(temp(), 'new');
    const target = pinFileWriteTarget(file, resolveFileWritePath(file));
    writeFileSync(file, 'external');
    expect(target.recheckBeforeWrite).toThrow(FileWriteTargetChangedError);
  });
});

// 【補足】(1) 書き込みが例外で失敗してもロックは解放され、次の待機者（second）が実行される。
// (2) '/workspace/./a' は resolve() で '/workspace/a' と同じキーに正規化されるので同じキューに並ぶ。
// (3) 別パス '/workspace/b' は待たされずに独立して実行される。
// ファイルには実際には書き込まないので、存在しないパスでもよい。
it('releases a failed operation and allows unrelated paths to proceed', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = withFileWriteLock('/workspace/a', undefined, async () => {
    await blocked;
    throw new Error('write failed');
  });
  const failed = first.catch((error: unknown) => error);
  const second = withFileWriteLock(
    '/workspace/./a',
    undefined,
    async () => 'next',
  );
  expect(
    await withFileWriteLock(
      '/workspace/b',
      undefined,
      async () => 'independent',
    ),
  ).toBe('independent');
  release();
  expect(await failed).toEqual(new Error('write failed'));
  expect(await second).toBe('next');
});
