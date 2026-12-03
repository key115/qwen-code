/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  __resetWorkerScriptResolutionForTests,
  __setWorkerThresholdForTests,
  FzfWorkerHandle,
  installInProcessFzfTransport,
} from './fzfWorkerHandle.js';
import { expectWithinLatencyBudget } from '../../test-utils/latency-budget.js';

// 【補足】このファイルの役割: fzfWorkerHandle.ts の FzfWorkerHandle の単体テスト。
// FzfWorkerHandle は fileSearch.ts（@ 補完のファジー検索）が使う、fzf（ファジーマッチライブラリ AsyncFzf）の
// ラッパーで、ファイル数がしきい値（既定 5,000）以上なら worker_threads（Java のスレッドに近いが、
// メモリを共有せずメッセージで通信する Node.js の仕組み）上で AsyncFzf を構築し、メインスレッドの
// フリーズを避ける。しきい値未満ならメインスレッド内で直接 AsyncFzf を使う。テストは 3 グループ:
// 1. in-process fallback: 小さな入力でのスレッド内経路（結果順位・dispose・limit）
// 2. installInProcessFzfTransport(): テスト用にスレッド内経路を強制する仕組みが効く／元に戻せること
// 3. worker transport: esbuild でワーカースクリプトを実際にビルドし、本物のワーカーでの
//    起動 → 初期化 → 検索 → 破棄、異常終了時のエラー伝播、並行リクエストを検証する

describe('FzfWorkerHandle', () => {
  // 【補足】__setWorkerThresholdForTests() や installInProcessFzfTransport() は「元に戻す関数」を返す。
  // テスト中に積んでおき、afterEach で逆順に呼んでモジュール内のグローバル状態を復元する
  // （復元しないと後続テストにしきい値上書きが漏れる）。
  const restorers: Array<() => void> = [];

  afterEach(async () => {
    while (restorers.length > 0) {
      restorers.pop()!();
    }
  });

  // 【補足】既定しきい値（5,000 件）未満なので、どのテストもワーカーを起動せずスレッド内で AsyncFzf を使う。
  describe('in-process fallback (small inputs)', () => {
    // 【補足】結果がスコア順に並び、'handle' に最もよく一致する fzfWorkerHandle.ts が先頭に来ることを確認する。
    // try/finally で、検証が失敗しても dispose() で後始末する。
    it('returns ranked find() results matching AsyncFzf semantics', async () => {
      const files = [
        'src/utils/filesearch/fileSearch.ts',
        'src/utils/filesearch/fzfWorker.ts',
        'src/utils/filesearch/fzfWorkerHandle.ts',
        'src/utils/paths.ts',
      ];
      const handle = await FzfWorkerHandle.create(files, { fuzzy: 'v2' });
      try {
        const results = await handle.find('handle');
        expect(results.length).toBeGreaterThan(0);
        expect(results[0].item).toBe('src/utils/filesearch/fzfWorkerHandle.ts');
      } finally {
        await handle.dispose();
      }
    });

    // 【補足】冪等（idempotent）= 何度呼んでも結果が同じ。fileSearch.ts 側で再初期化などにより
    // dispose() が重複して呼ばれても例外にならないことを確認する。
    it('dispose() is idempotent', async () => {
      const handle = await FzfWorkerHandle.create(['a.ts', 'b.ts'], {
        fuzzy: 'v2',
      });
      await handle.dispose();
      await expect(handle.dispose()).resolves.toBeUndefined();
    });

    it('returns empty array when no candidates match', async () => {
      const handle = await FzfWorkerHandle.create(['a.ts', 'b.ts', 'c.ts'], {
        fuzzy: 'v2',
      });
      const results = await handle.find('xxxxxxxx-no-match');
      expect(results).toEqual([]);
      await handle.dispose();
    });

    // 【補足】find() の第 2 引数 limit で返す件数の上限を指定できる（@ 補完の候補数を絞るため）。
    it('respects the limit parameter', async () => {
      const files = Array.from({ length: 100 }, (_, i) => `file${i}.ts`);
      const handle = await FzfWorkerHandle.create(files, { fuzzy: 'v2' });
      const results = await handle.find('file', 5);
      expect(results.length).toBeLessThanOrEqual(5);
      await handle.dispose();
    });
  });

  describe('installInProcessFzfTransport()', () => {
    it('forces the in-thread path even when file count exceeds the worker threshold', async () => {
      // Lower threshold so a small input would normally trip the worker path.
      // しきい値を 1 に下げ、小さな入力でも通常ならワーカー経路に入る状態にする。
      restorers.push(__setWorkerThresholdForTests(1));
      restorers.push(installInProcessFzfTransport());

      // If the override leaked we'd be spawning a real worker_threads worker
      // here. Confirm the call returns synchronously enough to be a no-op
      // wrapper around AsyncFzf — no spawn, no postMessage round-trip.
      //
      // 日本語
      // 上書きが効いていなければ、ここで本物の worker_threads ワーカーが起動してしまう。
      // 呼び出しがほぼ同期的に返る＝ AsyncFzf を包むだけの薄いラッパーである
      // （ワーカー起動も postMessage の往復も無い）ことを、所要時間で確認する。
      const before = Date.now();
      const handle = await FzfWorkerHandle.create(['x.ts', 'y.ts'], {
        fuzzy: 'v2',
      });
      const setupMs = Date.now() - before;
      // Worker spawn is at least ~10 ms even on a fast machine. The in-thread
      // path is tens of microseconds. Generous bound to avoid CI flake.
      //
      // 日本語
      // ワーカー起動は速いマシンでも最低 10ms 程度かかる。スレッド内経路は数十マイクロ秒。
      // CI での不安定な失敗（flake）を避けるため、上限は余裕をもって 50ms にしている。
      expectWithinLatencyBudget(setupMs, 50);

      const results = await handle.find('y');
      expect(results.map((r) => r.item)).toContain('y.ts');
      await handle.dispose();
    });

    it('restorer reverts the override', async () => {
      const restore = installInProcessFzfTransport();
      restore();
      // After restoring, threshold-based selection is back. With a tiny
      // input we still expect the in-thread path (below default threshold),
      // so this just verifies create() still works without a leaked override.
      //
      // 日本語
      // 復元後は、しきい値による経路選択に戻る。入力が極小なので（既定しきい値未満）
      // 依然としてスレッド内経路になるはずで、ここでは上書きが残っていない状態でも
      // create() が正常に動くことだけを確認している。
      const handle = await FzfWorkerHandle.create(['z.ts'], { fuzzy: 'v2' });
      const results = await handle.find('z');
      expect(results.map((r) => r.item)).toContain('z.ts');
      await handle.dispose();
    });
  });

  // 【補足】本物のワーカー経路のテスト。ワーカーは TS のままでは起動できないので、beforeAll で
  // fzfWorker.ts を esbuild でバンドルし、ソースと同じディレクトリに fzfWorker.js を生成する。
  // ビルドに失敗して workerExists=false のときは各テストが即 return（実質スキップ）する。
  // 各テストは __setWorkerThresholdForTests(1) で 1 件以上ならワーカーを使うようにし、
  // __resetWorkerScriptResolutionForTests() でワーカーパスの探索キャッシュを消してから始める。
  describe('worker transport (real worker_threads)', () => {
    let workerExists = false;
    const outfile = path.resolve(import.meta.dirname, 'fzfWorker.js');

    beforeAll(async () => {
      // Build the worker script on-the-fly so the test exercises the real
      // worker_threads code path. Uses esbuild to produce a self-contained
      // .js next to the source file (matching getWorkerScriptPath() resolution).
      //
      // 日本語
      // 本物の worker_threads のコード経路を通すため、ワーカースクリプトをその場でビルドする。
      // esbuild で依存を含んだ単体の .js をソースファイルの隣に生成する
      // （getWorkerScriptPath() が探す場所と一致させるため）。
      // 【補足】banner は、ESM 出力の中でバンドルされた CommonJS 依存が require() を使えるよう、
      // createRequire で require 関数を用意するおまじない（ESM には require が無いため）。
      const { build } = await import('esbuild');
      const workerSrc = path.resolve(import.meta.dirname, 'fzfWorker.ts');

      if (!fs.existsSync(outfile)) {
        await build({
          entryPoints: [workerSrc],
          outfile,
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node20',
          banner: {
            js: "import{createRequire}from'module';const require=createRequire(import.meta.url);",
          },
        });
      }
      workerExists = fs.existsSync(outfile);
    });

    afterAll(() => {
      // Clean up the built worker to avoid polluting the source tree.
      // ソースツリーを汚さないよう、ビルドしたワーカーを削除する。
      try {
        fs.unlinkSync(outfile);
      } catch {
        /* already gone （既に無い） */
      }
    });

    afterEach(() => {
      __resetWorkerScriptResolutionForTests();
    });

    // 【補足】ワーカーの一連のライフサイクル（起動 → init メッセージで AsyncFzf 構築 → find → 終了）が
    // スレッド内経路と同じ結果を返すことを確認する。
    it('spawn → init → find → dispose lifecycle', async () => {
      if (!workerExists) return;
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      const files = [
        'src/main.ts',
        'src/utils/helper.ts',
        'src/utils/worker.ts',
        'README.md',
      ];
      const handle = await FzfWorkerHandle.create(files, { fuzzy: 'v2' });
      const results = await handle.find('worker');
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].item).toBe('src/utils/worker.ts');
      await handle.dispose();
    });

    // 【補足】破棄済みのワーカーに検索を投げたら、応答待ちで永久にハングせず即エラーになること。
    it('find() rejects after dispose()', async () => {
      if (!workerExists) return;
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      const handle = await FzfWorkerHandle.create(['a.ts', 'b.ts'], {
        fuzzy: 'v2',
      });
      await handle.dispose();
      await expect(handle.find('a')).rejects.toThrow();
    });

    // 【補足】IPC（プロセス／スレッド間通信）= ここではメインスレッドとワーカー間の postMessage。
    // limit がメッセージ経由でもワーカー側に正しく渡ることを確認する。
    it('respects the limit parameter across IPC', async () => {
      if (!workerExists) return;
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      const files = Array.from({ length: 200 }, (_, i) => `module${i}.ts`);
      const handle = await FzfWorkerHandle.create(files, { fuzzy: 'v2' });
      const results = await handle.find('module', 10);
      expect(results.length).toBeLessThanOrEqual(10);
      expect(results.length).toBeGreaterThan(0);
      await handle.dispose();
    });

    it('create() rejects and disposes on init failure', async () => {
      if (!workerExists) return;
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      // Pass invalid options to trigger an init error in the worker.
      // AsyncFzf constructor throws on non-array input.
      //
      // 日本語
      // 不正な入力を渡して、ワーカー内で初期化エラーを起こさせる。
      // AsyncFzf のコンストラクタは配列以外を渡すと例外を投げる。
      // 【補足】`null as unknown as string[]` は型チェックをすり抜けるための二段キャスト。
      // ワーカー内のエラーが create() の Promise の reject としてメインスレッドへ伝わることを検証する。
      await expect(
        FzfWorkerHandle.create(null as unknown as string[], {
          fuzzy: 'v2',
        }),
      ).rejects.toThrow();
    });

    it('rejects pending find() when worker crashes unexpectedly', async () => {
      if (!workerExists) return;

      // Overwrite fzfWorker.js with a script that crashes on 'find'.
      // fzfWorker.js を、'find' を受け取ると異常終了するスクリプトで上書きする。
      // 【補足】init には 'ready' を返して初期化は成功させ、find のときだけ process.exit(1) でワーカーを落とす。
      // ワーカーが応答せず死んでも、待っている find() が永久にハングせず
      // "exited unexpectedly" で reject されること（fzfWorkerHandle.ts の exit ハンドラ）を確認する。
      const goodWorker = fs.readFileSync(outfile, 'utf8');
      fs.writeFileSync(
        outfile,
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', (msg) => {
           if (msg.type === 'init') { parentPort.postMessage({ type: 'ready' }); return; }
           if (msg.type === 'find') { process.exit(1); }
         });`,
      );
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      try {
        const handle = await FzfWorkerHandle.create(['a.ts'], { fuzzy: 'v2' });
        await expect(handle.find('a')).rejects.toThrow(/exited unexpectedly/);
      } finally {
        // Restore the real worker for subsequent tests.
        // 後続テストのために本物のワーカーへ戻す。
        fs.writeFileSync(outfile, goodWorker);
        __resetWorkerScriptResolutionForTests();
      }
    });

    // 【補足】一度クラッシュしたら状態が 'failed' になり、以降の find() はワーカーに送らず即座に拒否されること。
    it('rejects subsequent find() calls after worker crash', async () => {
      if (!workerExists) return;

      const goodWorker = fs.readFileSync(outfile, 'utf8');
      fs.writeFileSync(
        outfile,
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', (msg) => {
           if (msg.type === 'init') { parentPort.postMessage({ type: 'ready' }); return; }
           if (msg.type === 'find') { process.exit(1); }
         });`,
      );
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      try {
        const handle = await FzfWorkerHandle.create(['a.ts'], { fuzzy: 'v2' });
        // First find triggers the crash
        // 最初の find でクラッシュが起きる
        await expect(handle.find('a')).rejects.toThrow(/exited unexpectedly/);
        // Subsequent find should reject immediately with 'failed' state
        // 以降の find は 'failed' 状態として即座に拒否されるべき
        await expect(handle.find('b')).rejects.toThrow(/not available.*failed/);
      } finally {
        fs.writeFileSync(outfile, goodWorker);
        __resetWorkerScriptResolutionForTests();
      }
    });

    // 【補足】複数の find() を同時に投げても、応答がリクエスト ID（reqId）で正しく対応付けられ、
    // 結果が取り違えられないことを確認する（Promise.all で並行実行）。
    it('handles concurrent find() calls', async () => {
      if (!workerExists) return;
      __resetWorkerScriptResolutionForTests();
      restorers.push(__setWorkerThresholdForTests(1));

      const files = [
        'alpha.ts',
        'beta.ts',
        'gamma.ts',
        'delta.ts',
        'epsilon.ts',
      ];
      const handle = await FzfWorkerHandle.create(files, { fuzzy: 'v2' });
      const [r1, r2, r3] = await Promise.all([
        handle.find('alpha'),
        handle.find('beta'),
        handle.find('gamma'),
      ]);
      expect(r1[0].item).toBe('alpha.ts');
      expect(r2[0].item).toBe('beta.ts');
      expect(r3[0].item).toBe('gamma.ts');
      await handle.dispose();
    });
  });
});
