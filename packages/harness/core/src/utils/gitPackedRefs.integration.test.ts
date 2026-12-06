/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: gitUtils.ts の readGitHead()（git コマンドを起動せずに .git/HEAD・loose refs・
// packed-refs ファイルを直接読んで現在のブランチ名とコミットを得る関数。agents/run-agent.ts や
// services/worktreeService.ts から使われる）の、ファイルディスクリプタ（fd）管理の結合テスト。
// packed-refs はストリームで読み、目的の ref が見つかった時点で読み取りを打ち切る。このとき
//   - 途中で打ち切っても、中断（AbortSignal）されても、タイムアウトしても fd が必ず 1 回だけ閉じられること
//   - 二重 close による Node.js の警告や、ネイティブ層のクラッシュが起きないこと
// を 6 つのモードで確認する:
//   early-match（先頭で一致）/ end-match（末尾で一致）/ missing-ref（見つからない）/
//   abort（読み取り中に中断）/ preabort（ストリーム開始前に中断）/ timeout（ストリーム開始前にタイムアウト）
// 仕組み:
//   1. beforeAll で、readGitHead を呼ぶ Worker スクリプトを esbuild でバンドルし一時ディレクトリに出力する。
//      下の文字列（stdin.contents）がその Worker のソースで、ReadStream.emit や FileHandle.stat を差し替えて
//      中断・タイムアウトを「正確なタイミング」で起こす（タイマー任せの競合を避けるため）
//   2. 各テストで別の Node プロセスを起動し、その中の Worker スレッドで実行する（二重 close がプロセスを
//      落としてもテストランナーを巻き込まないよう隔離するため）
//   3. Worker から結果（heads、警告、開いたままのハンドル数など）を JSON で受け取り、期待値と比較する
// ※ 文字列内の英語コメントは実行されるコードの一部（テンプレートリテラル）なので、ここでは訳を付けない。
// 主な英文の意味: 「最初のチャンク到着時に中断（ディスク I/O とタイマーを競わせない）」
// 「この fixture で 1 チャンクを超えるのは packed-refs だけなので HEAD の読み取りには影響させない」
// 「タイムアウト検出後に stat を完了させる（固定のディスク遅延を仮定しない）」
// 「probe のタイマーは unref 済みなので、差し替えた stat が保留中も Worker を生かしておく」

const execFileAsync = promisify(execFile);

describe('packed-refs descriptor lifecycle in a Node Worker', () => {
  let root: string;
  let entry: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'test-packed-refs-'));
    entry = path.join(root, 'worker.cjs');
    await build({
      stdin: {
        contents: `
          import { parentPort, workerData } from 'node:worker_threads';
          import { ReadStream } from 'node:fs';
          import { open } from 'node:fs/promises';
          import path from 'node:path';
          import { readGitHead } from ${JSON.stringify(fileURLToPath(new URL('./gitUtils.ts', import.meta.url)))};
          process.on('warning', warning => parentPort.postMessage({ warning: warning.message }));
          const controller = new AbortController();
          let abortedDuringRead = false;
          if (workerData.mode === 'abort') {
            // Abort when the real stream delivers its first chunk, without racing a timer against disk I/O.
            const emit = ReadStream.prototype.emit;
            ReadStream.prototype.emit = function(event, ...args) {
              if (event === 'data') {
                abortedDuringRead = true;
                controller.abort(new Error('packed-refs cancelled'));
              }
              return Reflect.apply(emit, this, [event, ...args]);
            };
          }
          async function run() {
            const beforeStream = ['preabort', 'timeout'].includes(workerData.mode);
            const handles = [];
            const closed = [];
            let interruptedBeforeStream = false;
            let releaseStat;
            const probeFinished = new Promise(resolve => { releaseStat = resolve; });
            if (beforeStream) {
              const sample = await open(path.join(workerData.gitDir, 'HEAD'));
              const prototype = Object.getPrototypeOf(sample);
              await sample.close();
              const stat = prototype.stat;
              prototype.stat = async function(...args) {
                const result = await Reflect.apply(stat, this, args);
                // Only packed-refs exceeds one chunk in this fixture; leave HEAD reads unaffected.
                if (result.size > 1024) {
                  handles.push(this);
                  closed.push(new Promise(resolve => this.once('close', resolve)));
                  interruptedBeforeStream = true;
                  if (workerData.mode === 'preabort') {
                    controller.abort(new Error('packed-refs cancelled'));
                  } else {
                    // Complete stat after the probe actually times out, without assuming a fixed disk delay.
                    await probeFinished;
                  }
                }
                return result;
              };
            }
            const read = () => readGitHead(workerData, {
              signal: controller.signal,
              timeoutMs: workerData.mode === 'timeout' ? 1000 : 2000,
              throwOnTimeout: true,
            }).catch(error => ({ error: error.message })).finally(releaseStat);
            // The probe timer is unref'ed; keep the Worker alive while the injected stat is pending.
            const keepAlive = setInterval(() => {}, 1000);
            try {
              const heads = await Promise.all(beforeStream ? [read()] : [read(), read()]);
              await Promise.all(closed);
              parentPort.postMessage({
                heads, abortedDuringRead, interruptedBeforeStream,
                openHandles: handles.filter(handle => handle.fd !== -1).length,
              });
            } finally {
              clearInterval(keepAlive);
            }
          }
          run().catch(error => { throw error; });
        `,
        resolveDir: root,
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: entry,
    });
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.each([
    'early-match',
    'end-match',
    'missing-ref',
    'abort',
    'preabort',
    'timeout',
  ])(
    'closes packed-refs without descriptor warnings after %s',
    async (mode) => {
      const worktreeRoot = path.join(root, mode);
      const gitDir = path.join(worktreeRoot, '.git');
      // 【補足】テスト用の .git を手作りする。HEAD は refs/heads/main を指し、packed-refs には無関係な ref を
      // 100 行（1 チャンク＝1024 バイト超になる量）並べ、モードに応じて main の行を先頭／末尾に置くか、置かない。
      const commit = 'b'.repeat(40);
      const otherRefs = Array.from(
        { length: 100 },
        (_, index) => `${'a'.repeat(40)} refs/heads/other-${index}\n`,
      ).join('');
      await mkdir(gitDir, { recursive: true });
      await writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(
        path.join(gitDir, 'packed-refs'),
        mode === 'early-match'
          ? `${commit} refs/heads/main\n${otherRefs}`
          : `${otherRefs}${mode === 'end-match' ? `${commit} refs/heads/main` : ''}`,
      );

      // A native double close can terminate the process; isolate it from the test runner.
      // ネイティブ層での二重 close はプロセスごと落とすことがあるので、テストランナーから隔離して実行する。
      // 【補足】`node -e <スクリプト> <worker.cjs> <workerData の JSON>` で子プロセスを起動し、
      // その中で Worker を作って結果を標準出力に JSON で書き出させる。
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [
          '-e',
          `
            const { Worker } = require('node:worker_threads');
            const warnings = [];
            let heads;
            let abortedDuringRead;
            let interruptedBeforeStream;
            let openHandles;
            const worker = new Worker(process.argv[1], {
              workerData: JSON.parse(process.argv[2]),
              execArgv: [],
            });
            worker.on('message', message => {
              if (message.warning) warnings.push(message.warning);
              if (message.heads) {
                heads = message.heads;
                abortedDuringRead = message.abortedDuringRead;
                interruptedBeforeStream = message.interruptedBeforeStream;
                openHandles = message.openHandles;
              }
            });
            worker.on('error', error => { console.error(error); process.exitCode = 1; });
            worker.on('exit', code => {
              process.stdout.write(JSON.stringify({ code, heads, warnings, abortedDuringRead, interruptedBeforeStream, openHandles }));
              process.exitCode = code;
            });
          `,
          entry,
          JSON.stringify({
            worktreeRoot,
            gitDir,
            commonDir: gitDir,
            isWorktree: false,
            mode,
          }),
        ],
        { timeout: 10_000 },
      );
      // 【補足】期待値: timeout / 中断系はエラーメッセージ、それ以外は ref とブランチ名（missing-ref ならコミットなし）。
      // 通常モードでは readGitHead を 2 回並行に呼んで同じ結果になること、preabort / timeout は 1 回だけ呼ぶ。
      // どのモードでも 警告 0 件・開いたままのハンドル 0 件・終了コード 0 で、stderr に二重 close の
      // エラー（'closed but not opened in unmanaged mode'）が出ないことを確認する。
      const head =
        mode === 'timeout'
          ? { error: 'Git metadata probe exceeded 1000ms' }
          : mode === 'abort' || mode === 'preabort'
            ? { error: 'packed-refs cancelled' }
            : {
                ref: 'refs/heads/main',
                branch: 'main',
                ...(mode === 'missing-ref' ? {} : { commit }),
              };
      expect(JSON.parse(stdout)).toEqual({
        code: 0,
        heads: ['preabort', 'timeout'].includes(mode) ? [head] : [head, head],
        warnings: [],
        abortedDuringRead: mode === 'abort',
        interruptedBeforeStream: ['preabort', 'timeout'].includes(mode),
        openHandles: 0,
      });
      expect(stderr).not.toContain('closed but not opened in unmanaged mode');
    },
  );
});
