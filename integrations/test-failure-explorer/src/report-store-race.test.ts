/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ReportStore.importReport()（report-store.ts）の「読み取り中のファイル変更検出」を検証する競合（race）テスト。
// レポートの取り込みは、ファイルを開く → メタデータ（サイズ・更新時刻）を確認 → 中身を読む、という順で行う。
// その途中でテストランナーなどが同じファイルに書き込むと、書きかけのレポートを取り込んでしまう危険がある。
// ここでは node:fs/promises の open() をモックして、最初の stat() の直後に「本物の書き込み」を差し込み、
// 変更を検出して INVALID_REPORT で拒否し、スナップショットを一切保存しない（公開しない）ことを確認する。
// 他のテストに影響しないよう、モックを使うこのテストだけを別ファイルに分けている【推測】。
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ReportStore } from './report-store.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み。vi.mock() のファクトリーは
// import より前（ファイル読み込み時）に実行されるため、通常の変数は参照できない。
// mutation.path は「書き換え対象のファイル」、append は true なら末尾に追記（サイズ増加）、false なら同じサイズで内容を変更。
const mutation = vi.hoisted(() => ({ path: '', append: false }));
// 【補足】node:fs/promises をモックし、open() だけを差し替える（他の関数は本物のまま）。
// 対象ファイルを開いたときだけ、そのファイルハンドルの stat() を 1 回だけ（mockImplementationOnce）横取りし、
//   1. 本物の stat() で書き換え前のメタデータを取得
//   2. 実際にファイルを書き換える（追記、または先頭バイトを空白 0x20 に変更）
//   3. 書き換え前のメタデータを返す
// という順で動かす。こうすると ReportStore は「開いた時点の情報」と「読んだ中身」が食い違う状況に置かれる。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (args[0] === mutation.path) {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
          const before = await stat();
          // Schedule a real writer after the descriptor's initial metadata read.
          // （訳）ファイルディスクリプターの最初のメタデータ読み取りの後に、本物の書き込みを行うよう仕組む。
          if (mutation.append) await actual.appendFile(mutation.path, ' ');
          else {
            const bytes = await actual.readFile(mutation.path);
            bytes[0] = 0x20;
            await actual.writeFile(mutation.path, bytes);
          }
          return before;
        });
      }
      return handle;
    },
  };
});

// 【補足】growth=true（ファイルが伸びる）と growth=false（サイズは同じで内容だけ変わる）の両方で、
// 取り込みが INVALID_REPORT で失敗し、ワークスペースに report.json 以外（キャッシュディレクトリ等）が作られないことを確認する。
// growth=true では、書き込みが実際に起きたこと（末尾が空白）も確かめ、テスト自体が空振りしていないことを保証する。
// finally ではモック対象のリセット、スパイの復元、一時ディレクトリの削除を必ず行う。
it.each([true, false])(
  'refuses source changes during reading (growth=%s) without publishing',
  async (growth) => {
    const root = await mkdtemp(join(tmpdir(), 'qwen-report-race-'));
    try {
      const path = join(root, 'report.json');
      await writeFile(
        path,
        await readFile(new URL('../test-fixtures/mixed.json', import.meta.url)),
      );
      mutation.path = await realpath(path);
      mutation.append = growth;
      const store = await ReportStore.create(root);
      await expect(store.importReport('report.json')).rejects.toMatchObject({
        code: 'INVALID_REPORT',
      });
      expect(await readdir(root)).toEqual(['report.json']);
      if (growth) expect((await readFile(path)).at(-1)).toBe(0x20);
    } finally {
      mutation.path = '';
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  },
);
