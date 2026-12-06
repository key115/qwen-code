/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect } from 'vitest';
import { execStreaming } from './shell-utils.js';

// 【補足】このファイルの役割: shell-utils.ts の execStreaming() の結合テスト（モックなしで実プロセスを起動）。
// execStreaming() は子プロセスを起動し、標準出力を 1 行ずつ返す非同期ジェネレーター（async generator）。
// 呼び出し側は `for await (const line of ...)` で、プロセス終了を待たずに逐次処理できる
// （Java でいう Iterator を非同期にしたもの）。非ゼロ終了コードは例外、AbortSignal で中断可能。
// 実行コマンドには process.execPath（現在の Node.js 実行ファイル）を使い、OS 差を避けている。

// Integration tests using real child processes
// （訳）本物の子プロセスを使った結合テスト
describe('execStreaming (Integration)', () => {
  it('should yield lines from stdout', async () => {
    // Use node to echo for cross-platform support
    // （訳）OS をまたいで動くよう、echo の代わりに node で出力する
    const generator = execStreaming(process.execPath, [
      '-e',
      'console.log("line 1\\nline 2")',
    ]);
    const lines = [];
    for await (const line of generator) {
      lines.push(line);
    }
    expect(lines).toEqual(['line 1', 'line 2']);
  });

  it('should throw error on non-zero exit code', async () => {
    // exit 2 via node
    // （訳）node で終了コード 2 を返す
    const generator = execStreaming(process.execPath, [
      '-e',
      'process.exit(2)',
    ]);

    // 【補足】ジェネレーターは最後まで読み進めたときに終了コードを確認して例外を投げるため、ループで消費する。
    await expect(async () => {
      for await (const _ of generator) {
        // consume
        // （訳）出力を読み捨てる
      }
    }).rejects.toThrow();
  });

  it('should abort cleanly when signal is aborted', async () => {
    const controller = new AbortController();
    // sleep for 2s via node
    // （訳）node で 2 秒待機するだけのプロセス
    const generator = execStreaming(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 2000)'],
      { signal: controller.signal },
    );

    // Start reading
    // （訳）読み取りを開始する（即時実行の async 関数で、完了を待たずに Promise だけ保持）
    const readPromise = (async () => {
      const lines = [];
      try {
        for await (const line of generator) {
          lines.push(line);
        }
      } catch {
        // ignore
        // （訳）中断による例外は無視する
      }
      return lines;
    })();

    // 【補足】100ms 後に中断。2 秒待たずに読み取りが終わり、出力が空であることを確認する
    // （中断でプロセスが止められ、テストが 2 秒ブロックされないこと）。
    setTimeout(() => {
      controller.abort();
    }, 100);

    const lines = await readPromise;
    expect(lines).toEqual([]);
  });
});
