/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isAbortError,
  runLogger,
  type Config,
  type ConfigStartupGate,
  type SessionStartupGate,
  type StartupGateResult,
  type StartupRuntime,
} from '@qwen-code/core';
import type { SlashCommand } from '../ui/commands/types.js';

// 【補足】このファイルの役割: 起動の「準備完了ゲート（startup gate）」を待つ関数群。
// ゲートは packages/harness/core/src/startup/startupRuntime.ts で定義された段階名（'commands'＝コマンド一覧、'memory'＝メモリ/指示
// ファイル、'mcp-budget'＝MCP 初期化（時間予算付き）、'session-start'＝セッション開始など）で、
// 用途ごとに待つべきゲートの組み合わせを決めている。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（waitForTuiFirstTurnReady）、
// packages/harness/cli/src/nonInteractiveCliCommands.ts、ui/hooks/slashCommandProcessor.ts
// （waitForSlashCommandReady）、thread-manager/thread-session/threadSession.ts
// （waitForNonInteractiveRequestReady）。
interface StartupPolicyWaitOptions {
  signal?: AbortSignal;
}

interface StartupReadinessPolicy {
  configGates?: ConfigStartupGate[];
  sessionGates?: SessionStartupGate[];
}

async function waitForConfigGate(
  config: Config,
  gate: ConfigStartupGate,
  options: StartupPolicyWaitOptions = {},
): Promise<StartupGateResult> {
  return config.waitForStartupGate(gate, options);
}

// 【補足】Config 側ゲートとセッション側ゲートを Promise.all で並行に待つ。
// セッションゲートがあるのにセッションランタイムが無い、またはその逆は呼び出し側の
// 誤用なので即座に例外にする。
export async function waitForReadiness(
  config: Config,
  sessionRuntime: StartupRuntime<SessionStartupGate> | undefined,
  readinessPolicy: StartupReadinessPolicy,
  options: StartupPolicyWaitOptions = {},
): Promise<void> {
  const configGates = readinessPolicy.configGates ?? [];
  const sessionGates = readinessPolicy.sessionGates ?? [];
  if (sessionGates.length > 0 && !sessionRuntime) {
    const gateList = sessionGates.map((gate) => `"${gate}"`).join(', ');
    throw new Error(
      `Session startup ${sessionGates.length === 1 ? 'gate' : 'gates'} ${gateList} ${
        sessionGates.length === 1 ? 'requires' : 'require'
      } a session runtime.`,
    );
  }
  if (sessionRuntime && sessionGates.length === 0) {
    throw new Error(
      'Session runtime was provided without session startup gates.',
    );
  }

  const sessionGateWaits =
    sessionRuntime === undefined
      ? []
      : sessionGates.map((gate) => sessionRuntime.when(gate, options));

  await Promise.all([
    ...configGates.map((gate) => waitForConfigGate(config, gate, options)),
    ...sessionGateWaits,
  ]);
}

// 【補足】「ベストエフォート」待機: 中断（AbortSignal）による失敗だけは再送出し、
// それ以外の失敗は警告ログに残して機能が一部欠けた状態（degraded）で起動を続ける。
async function waitForReadinessBestEffort(
  label: string,
  readinessWait: Promise<void>,
  options: StartupPolicyWaitOptions,
): Promise<void> {
  try {
    await readinessWait;
  } catch (error) {
    if (options.signal?.aborted || isAbortError(error)) {
      throw error;
    }
    runLogger.warn(
      `[startup] ${label} readiness failed; continuing with degraded startup:`,
      error,
    );
  }
}

// 【補足】TUI で最初のユーザー入力を送る前に、コマンド・メモリ・セッション開始を待つ。
// こちらは失敗を握りつぶさない（呼び出し側で扱う）。
export async function waitForTuiFirstTurnReady(
  config: Config,
  sessionRuntime: StartupRuntime<SessionStartupGate>,
  options: StartupPolicyWaitOptions = {},
): Promise<void> {
  await waitForReadiness(
    config,
    sessionRuntime,
    {
      configGates: ['commands', 'memory'],
      sessionGates: ['session-start'],
    },
    options,
  );
}

/**
 * Milliseconds since the current CLI process time origin. Keep cumulative
 * startup milestones on this monotonic clock so wall-clock corrections cannot
 * invert a settled readiness gate and its parent Runtime-ready milestone.
 */
// 現在の CLI プロセスの時刻原点からの経過ミリ秒。
// 起動の節目の累積時間をこの単調時計で計測し、実時間の補正で準備完了の
// 判定と親ランタイムの準備完了時点の前後が逆転するのを防ぐ。
export function getMonotonicStartupElapsedMs(): number {
  return Math.max(0, Math.round(performance.now()));
}

// 【補足】非対話リクエスト用。コマンドとメモリをベストエフォートで待つ。
export async function waitForNonInteractiveRequestReady(
  config: Config,
  options: StartupPolicyWaitOptions = {},
): Promise<void> {
  await waitForReadinessBestEffort(
    'non-interactive request',
    waitForReadiness(
      config,
      undefined,
      {
        configGates: ['commands', 'memory'],
      },
      options,
    ),
    options,
  );
}

// 【補足】コマンド一覧を作る前に、コマンドと MCP（時間予算付き）を待つ。
// MCP サーバー由来のプロンプトもコマンドとして並ぶため【推測】。
export async function waitForCommandCatalogReady(
  config: Config,
  options: StartupPolicyWaitOptions = {},
): Promise<void> {
  await waitForReadiness(
    config,
    undefined,
    {
      configGates: ['commands', 'mcp-budget'],
    },
    options,
  );
}

// 【補足】ACP の最初のターン用。TUI 版に MCP 予算待ちを加え、ベストエフォートで待つ。
export async function waitForAcpFirstTurnReady(
  config: Config,
  sessionRuntime: StartupRuntime<SessionStartupGate>,
  options: StartupPolicyWaitOptions = {},
): Promise<void> {
  await waitForReadinessBestEffort(
    'ACP first-turn',
    waitForReadiness(
      config,
      sessionRuntime,
      {
        configGates: ['commands', 'mcp-budget'],
        sessionGates: ['session-start'],
      },
      options,
    ),
    options,
  );
}

// 【補足】スラッシュコマンドごとに宣言された requiredStartupGates だけを待つ。
// 宣言が無いコマンドは何も待たずに実行できる。
export async function waitForSlashCommandReady(
  config: Config,
  command: SlashCommand,
  options: StartupPolicyWaitOptions = {},
): Promise<void> {
  await waitForReadiness(
    config,
    undefined,
    {
      configGates: command.requiredStartupGates ?? [],
    },
    options,
  );
}
