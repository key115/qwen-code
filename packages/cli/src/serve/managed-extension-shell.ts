/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';
import { ToolErrorType } from '@qwen-code/qwen-code-core/tools/tool-error.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type {
  ShellRawCaptureSink,
  ShellExecutionResult,
} from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import type { ToolResult } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';

// 【補足】このファイルの役割: マネージドワーカー（managed-context-worker.ts）上で、拡張機能の
// シェルツール（Shell）呼び出しを 1 回実行し、その結果を LLM に返す ToolResult に変換する。
// 通常 CLI の ShellExecutionService（PTY 等を使う）とは別系統で、プロセス起動・停止は
// ManagedExtensionProcessOwners（managed-extension-process.ts）に委譲し、停止の確実性を確認する。
// 呼び出し元: packages/cli/src/serve/managed-context-worker.ts の runManagedExtensionShell(extensionProcesses, ...)。
// 主な仕様: 出力は 1 MiB まで保持、既定タイムアウト 120 秒、停止や出力クローズが確認できなければ
// ManagedExtensionExecutionUnknownError（実行結果不明）を投げる。

// 【補足】引数 input の各項目:
// - sessionId / configRevision: どのセッション・どの設定版に属するプロセスかを owners に伝える識別子。
// - command / cwd / environment: 実行するコマンド文字列、作業ディレクトリ、環境変数。
// - signal: 中断シグナル（AbortSignal）。ユーザー取り消し等でコマンドを止める。
// - capture: 生の出力を別途記録するシンク（任意）。指定時は書き込み完了まで読み取りを一時停止する（背圧制御）。
// - timeoutMs: 打ち切りまでのミリ秒（省略時 120000）。
// 戻り値: llmContent（LLM 向け本文。切り詰め・タイムアウトの注記付き）と returnDisplay（画面表示用）、
// 失敗時は error を含む ToolResult。
export async function runManagedExtensionShell(
  owners: ManagedExtensionProcessOwners,
  input: {
    sessionId: string;
    configRevision: number;
    command: string;
    cwd: string;
    environment: NodeJS.ProcessEnv;
    signal: AbortSignal;
    capture?: ShellRawCaptureSink;
    timeoutMs?: number;
  },
): Promise<ToolResult> {
  input.signal.throwIfAborted();
  const shell = getShellConfiguration();
  const { child, ownerId, preread, detachPreread } = await owners.start({
    sessionId: input.sessionId,
    configRevision: input.configRevision,
    executable: shell.executable,
    args: [...shell.argsPrefix, input.command],
    cwd: input.cwd,
    env: input.environment,
    prereadOutput: true,
  });
  // 【補足】stdout/stderr が両方閉じたこと（'close' イベント）を表す Promise。既に終了済みで
  // ストリームも破棄済みなら即 resolve する（イベントを取り逃して永久待ちになるのを防ぐ）。
  const streamsClosed = new Promise<void>((resolve) => {
    if (
      (child.exitCode !== null || child.signalCode !== null) &&
      child.stdout?.destroyed === true &&
      child.stderr?.destroyed === true
    )
      resolve();
    else child.once('close', () => resolve());
  });
  if (child.pid) input.capture?.setStarted(child.pid);
  child.stdin?.end();
  const chunks: Buffer[] = [];
  let retained = 0;
  let exceeded = false;
  const captures = { stdout: Promise.resolve(), stderr: Promise.resolve() };
  // 【補足】出力チャンク 1 つを処理する関数。
  // - capture があれば、ストリームを pause → capture.write の完了を Promise チェーンで直列化 → resume。
  //   これで書き込み順序が保たれ、capture が遅くてもメモリが溢れない。
  // - LLM 向けには stdout/stderr を混ぜて合計 1 MiB まで保持し、超えた分は捨てて exceeded を立てる。
  const consume = (id: 'stdout' | 'stderr', chunk: Buffer) => {
    if (input.capture) {
      child[id]?.pause();
      captures[id] = captures[id]
        .then(() => input.capture!.write(id, chunk))
        .finally(() => child[id]?.resume());
    }
    const remaining = Math.max(0, 1024 * 1024 - retained);
    if (chunk.length > remaining) exceeded = true;
    if (remaining) {
      const prefix = chunk.subarray(0, remaining);
      chunks.push(prefix);
      retained += prefix.length;
    }
  };
  // start() buffered output from spawn, so a command that finished during the
  // membership wait still has its bytes. Detach those early listeners, replay
  // the buffered bytes through the same capture, then install the live
  // listeners — all synchronously, so no data event can fall between them and
  // an already-closed child cannot be certified as a successful empty result.
  //
  // 日本語
  // start() は spawn 直後から出力をバッファしているため、メンバーシップ待機中に終了したコマンドでも
  // その出力バイトは残っている。先行して付けたリスナーを外し、バッファ済みバイトを同じ capture 経由で
  // 再生（replay）してから、ライブ用のリスナーを取り付ける。これらを全て同期的に行うので、間に data
  // イベントが割り込むことはなく、既に閉じた子プロセスを「出力なしで成功した」と誤って確定することもない。
  detachPreread?.();
  if (preread) {
    for (const chunk of preread.stdout) consume('stdout', chunk);
    for (const chunk of preread.stderr) consume('stderr', chunk);
    // The preread capped itself at the same 1 MiB budget; bytes beyond it were
    // drained but not retained, so report the truncation truthfully.
    // 先読み（preread）も同じ 1 MiB の上限で打ち切っている。上限を超えたバイトは読み捨てられて
    // 保持されていないので、切り詰めが起きたことを正直に報告する。
    if (preread.overflow) exceeded = true;
  }
  for (const id of ['stdout', 'stderr'] as const)
    child[id]?.on('data', (chunk: Buffer) => consume(id, chunk));
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const stop = () => {
    wake?.();
  };
  // 【補足】ここからの流れ:
  // 1. 「プロセス終了」と「中断（abort またはタイムアウト）」の早い方を Promise.race で待つ。
  // 2. どちらの場合も owners.stop() でプロセスを停止し、'stopped' を確認できなければ実行結果不明として例外。
  // 3. ストリームのクローズを最大 5 秒待つ（出力の取りこぼし防止）。超えたら結果不明として例外。
  // 4. capture への書き込みを全て待ってから、結果オブジェクトを組み立てて返す。
  // finally でタイマーと abort リスナーを必ず解除する（リーク防止）。
  try {
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    const interrupted = new Promise<void>((resolve) => {
      wake = resolve;
      input.signal.addEventListener('abort', stop, { once: true });
      if (input.signal.aborted) resolve();
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, input.timeoutMs ?? 120000);
    });
    await Promise.race([exited, interrupted]);
    const receipt = await owners.stop(ownerId).catch(() => {
      throw new ManagedExtensionExecutionUnknownError(
        'Extension Shell process stop is unknown.',
      );
    });
    if (receipt.state !== 'stopped')
      throw new ManagedExtensionExecutionUnknownError(
        'Extension Shell process stop is unknown.',
      );
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        streamsClosed,
        new Promise<never>((_resolve, reject) => {
          drainTimer = setTimeout(
            () =>
              reject(
                new ManagedExtensionExecutionUnknownError(
                  'Extension Shell output closure is unknown.',
                ),
              ),
            5000,
          );
        }),
      ]);
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
    await Promise.all(Object.values(captures));
    const rawOutput = Buffer.concat(chunks);
    const output = rawOutput.toString('utf8');
    const result: ShellExecutionResult = {
      rawOutput,
      output,
      exitCode: child.exitCode,
      signal: null,
      error: null,
      aborted: input.signal.aborted || timedOut,
      pid: child.pid,
      executionMethod: 'child_process',
      outputCaptureLimitExceeded: exceeded,
    };
    input.capture?.setProcessResult(result);
    await input.capture?.finish('stdout', true);
    await input.capture?.finish('stderr', true);
    // 【補足】終了コードが 0 以外、または中断された場合のみ error を付ける（スプレッド `...` で条件付き追加）。
    return {
      llmContent: `${output}${exceeded ? '\n[Output truncated]' : ''}${timedOut ? '\n[Command timed out]' : ''}`,
      returnDisplay: output,
      ...(child.exitCode !== 0 || result.aborted
        ? {
            error: {
              message: result.aborted
                ? 'Shell command stopped.'
                : `Shell exited with code ${child.exitCode}.`,
              type: ToolErrorType.EXECUTION_FAILED,
            },
          }
        : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    input.signal.removeEventListener('abort', stop);
  }
}
