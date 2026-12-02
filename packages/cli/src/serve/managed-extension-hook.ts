/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime で、拡張機能が定義したコマンド型フック（hooks の
// type: command）を実行する。通常の CLI では core の HookRunner が子プロセスを直接起動するが、ここでは
// HookRunner からコマンドライン・環境変数の組み立て（commandInvocation）と結果の解釈（commandResult）
// だけを借り、プロセスの起動と停止は ManagedExtensionProcessOwners（managed-extension-process.ts）に任せる。
// これにより、フックのプロセスもセッション単位の所有者管理・プロセスツリーの確実な停止の対象になる。
// 呼び出し元: managed-hook-runtime.ts（コマンドフックかつ拡張機能プロセス管理がある場合）。
import type { HookRunner } from '@qwen-code/qwen-code-core/hooks/hookRunner.js';
import { resolveCommandHookTimeoutMs } from '@qwen-code/qwen-code-core/hooks/hook-timeout.js';
import type {
  CommandHookConfig,
  HookExecutionResult,
  HookInput,
  HookEventName,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';

// 【補足】処理の流れ:
//   1. 中断済みなら即例外。HookRunner でシェル・コマンド・環境変数を組み立て、owners.start() で起動
//   2. stdout / stderr を蓄積（どちらか 1MiB 超で overflow とし、切り詰めてプロセスを停止）
//   3. フック入力（HookInput）を JSON にして stdin に書き込み、閉じる
//   4. 「終了」「中断（AbortSignal）」「タイムアウト」の 3 つの Promise を Promise.race で競わせる
//   5. どの結果でも owners.stop() でプロセス（ツリー）を止め、停止の受領証（receipt）を得る
//   6. 正常終了なら HookRunner.commandResult() で結果を解釈、そうでなければ outcome に
//      'cancelled' / 'timeout' を入れた失敗結果を作る。overflow なら非ブロッキングエラーに上書き
//   7. 受領証を添えて返す。プロセスツリー単位で管理されていれば、ツリーが停止し切ったかも返す
// finally でタイマーとイベントリスナーを必ず解除する（リーク防止）。
// `satisfies HookExecutionResult` は「型に適合するか検査するが、推論された型は保つ」TypeScript の演算子。
export async function executeManagedExtensionCommandHook(
  runner: HookRunner,
  owners: ManagedExtensionProcessOwners,
  sessionId: string,
  configRevision: number,
  config: CommandHookConfig,
  input: HookInput,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
): Promise<HookExecutionResult> {
  const startedAt = Date.now();
  signal.throwIfAborted();
  const { shellConfig, command, env } = runner.commandInvocation(
    config,
    input,
    environment,
  );
  const { child, ownerId } = await owners.start({
    sessionId,
    configRevision,
    executable: shellConfig.executable,
    args: [...shellConfig.argsPrefix, command],
    env,
    cwd: input.cwd,
  });
  let stdout = '';
  let stderr = '';
  let overflow = false;
  const capture = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
    if (stream === 'stdout') stdout += chunk.toString();
    else stderr += chunk.toString();
    if (
      Buffer.byteLength(stdout) > 1024 * 1024 ||
      Buffer.byteLength(stderr) > 1024 * 1024
    ) {
      overflow = true;
      stdout = stdout.slice(0, 1024 * 1024);
      stderr = stderr.slice(0, 1024 * 1024);
      void owners.stop(ownerId);
    }
  };
  child.stdout?.on('data', (chunk: Buffer) => capture(chunk, 'stdout'));
  child.stderr?.on('data', (chunk: Buffer) => capture(chunk, 'stderr'));
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(JSON.stringify(input));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const exit = new Promise<'exited'>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null)
        resolve('exited');
      else child.once('exit', () => resolve('exited'));
    });
    const cancelled = new Promise<'cancelled'>((resolve) => {
      cancel = () => resolve('cancelled');
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(
        () => resolve('timeout'),
        resolveCommandHookTimeoutMs(
          config.timeout,
          config.name ?? config.command,
        ),
      );
    });
    const outcome = await Promise.race([exit, cancelled, timeout]);
    const receipt = await owners.stop(ownerId);
    const result: HookExecutionResult =
      outcome === 'exited'
        ? runner.commandResult(
            config,
            input.hook_event_name as HookEventName,
            stdout,
            stderr,
            child.exitCode,
            Date.now() - startedAt,
          )
        : ({
            hookConfig: config,
            eventName: input.hook_event_name as HookEventName,
            success: false,
            outcome,
            duration: Date.now() - startedAt,
            stdout,
            stderr,
          } satisfies HookExecutionResult);
    if (overflow) {
      result.success = false;
      result.outcome = 'non_blocking_error';
      result.error = new Error('Hook output exceeds its size limit.');
    }
    return {
      ...result,
      processReceipt: receipt,
      ...(receipt.scope === 'process_tree'
        ? { processTreeDrained: receipt.state === 'stopped' }
        : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}
