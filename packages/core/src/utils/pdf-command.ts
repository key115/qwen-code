/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ExecFileOptions } from 'node:child_process';
import type { FileHandle } from 'node:fs/promises';

// 【補足】このファイルの役割: pdftotext / pdfinfo などの外部 PDF コマンドを、PDF ファイルのパスではなく
// 「既に開いたファイルハンドル（ファイル記述子 fd=3）」を渡して実行するためのヘルパー。
// パスを渡すと、検証後に別ファイルへ差し替えられる TOCTOU（検査時と使用時のずれ）攻撃の余地が残るため、
// 開いたハンドルを子プロセスの fd 3 に継承させ、コマンド側には /proc/self/fd/3 等のパスを渡す。
// 主な呼び出し元: packages/core/src/utils/pdf.ts（PDF のテキスト抽出・情報取得）。

// 【補足】子プロセスから見た「fd 3」を指す特殊パスを返す。Linux は /proc/self/fd、macOS は /dev/fd。
// Windows 等では未対応なので例外を投げる。なお utils/fileUtils.ts はファイルハンドルが無い場合は
// パス文字列を渡す（`descriptor?.fileHandle ?? contentPath`）ので、その経路ではこの関数は呼ばれない。
export function pdfDescriptorPath(): string {
  if (process.platform === 'linux') return '/proc/self/fd/3';
  if (process.platform === 'darwin') return '/dev/fd/3';
  throw new Error('PDF descriptor input is unsupported on this platform.');
}

// 【補足】command を spawn し、fileHandle を fd 3 として渡して実行する。child_process.execFile に似た
// 結果（stdout/stderr/終了コード）を返すが、次の点が独自:
// - 実行開始後は reject せず、失敗・中断・タイムアウト・出力超過はすべて code=1 として resolve する
//   （ただし未対応プラットフォームや開始前から中断済みの場合は、冒頭で例外を投げて reject になる）。
// - maxBuffer（既定 1MiB）を超えた出力は切り捨て、maxBufferExceeded=true にしてプロセスを停止する。
// - 停止は SIGTERM → 100ms 後に SIGKILL の 2 段階。
export async function execPDFCommandFromHandle(
  command: string,
  args: string[],
  fileHandle: FileHandle,
  options: ExecFileOptions,
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
  maxBufferExceeded: boolean;
  timedOut: boolean;
}> {
  // 【補足】戻り値は使わず、未対応プラットフォームなら早期に例外を投げるためだけに呼んでいる。
  pdfDescriptorPath();
  options.signal?.throwIfAborted();
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  return new Promise((resolve) => {
    // 【補足】stdio 配列の添字が子プロセスの fd 番号に対応する: 0=stdin(無視), 1=stdout, 2=stderr,
    // 3=PDF のファイルハンドル。これにより子プロセスは fd 3 から PDF を読める。
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe', fileHandle.fd],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failure: Error | undefined;
    let maxBufferExceeded = false;
    let timedOut = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (exited || child.pid === undefined) return;
      try {
        child.kill(signal);
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
    };
    // 【補足】停止処理は一度だけ: まず SIGTERM で穏当な終了を促し、100ms 以内に終わらなければ SIGKILL。
    const stop = () => {
      if (killTimer !== undefined) return;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 100);
    };
    const fail = (error: Error) => {
      failure = error;
      stop();
    };
    // 【補足】受信したチャンクを上限内に収まる分だけ保持する。上限を超えたら残りを捨ててプロセスを止める
    // （巨大 PDF の抽出結果でメモリを食い潰さないため）。
    const capture = (bytes: Buffer, isStdout: boolean) => {
      const length = isStdout ? stdoutBytes : stderrBytes;
      const kept = bytes.subarray(0, Math.max(0, maxBuffer - length));
      if (kept.length > 0) (isStdout ? stdout : stderr).push(kept);
      if (isStdout) stdoutBytes += kept.length;
      else stderrBytes += kept.length;
      if (length + bytes.length > maxBuffer) {
        maxBufferExceeded = true;
        stop();
      }
    };
    child.stdout?.on('data', (bytes: Buffer) => capture(bytes, true));
    child.stderr?.on('data', (bytes: Buffer) => capture(bytes, false));
    child.stdout?.on('error', fail);
    child.stderr?.on('error', fail);
    child.on('error', fail);
    child.on('exit', () => {
      exited = true;
    });
    const abort = () => stop();
    options.signal?.addEventListener('abort', abort, { once: true });
    const timer = options.timeout
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, options.timeout)
      : undefined;
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', abort);
      // A blocked loop can set the timer before the child's own exit is
      // delivered. Only a close with no exit code and a signal means the
      // stop actually landed.
      // イベントループが詰まっていると、子プロセス自身の exit が届く前にタイマーが発火することがある。
      // 終了コードが無く（null）シグナルがある close の場合のみ、停止が実際に効いた（＝本当にタイムアウトした）とみなす。
      const reportedTimedOut = timedOut && code === null && signal !== null;
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr:
          Buffer.concat(stderr).toString('utf8') || failure?.message || '',
        code:
          failure ||
          options.signal?.aborted ||
          reportedTimedOut ||
          maxBufferExceeded
            ? 1
            : (code ?? 1),
        maxBufferExceeded,
        timedOut: reportedTimedOut,
      });
    });
    // 【補足】リスナー登録前に既に中断されていた場合の取りこぼし防止。
    if (options.signal?.aborted) abort();
  });
}
