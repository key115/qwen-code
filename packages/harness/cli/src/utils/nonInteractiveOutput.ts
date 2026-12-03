/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type SDKMessage,
  CUSTOM_MODEL_PROVIDER_CONFIG_WIRE,
  DEFAULT_OUTPUT_STYLE_NAME,
  WIRE_PROTOCOL_VERSION,
  cloneUsage,
  getResultErrorCode,
  isAbortError,
  MCPServerStatus,
  mcpServerRequiresOAuth,
  runLogger,
  SYNTHETIC_MODEL,
} from '@qwen-code/core';
import { randomUUID } from 'node:crypto';
import {
  createBestEffortNonInteractiveCommandService,
  createNonInteractiveCommandService,
} from '../nonInteractiveCliCommands.js';
import { getSdkPermissionMode } from '../session/permissionMode.js';

import { formatAuthenticationErrorMessage } from './errors.js';

// 【補足】このファイルの役割: 非対話モード（`qwen -p "..."` や SDK 経由の stream-json モード）の出力まわりの共通処理。
// - stream-json の最初に送る system/init メッセージ（利用可能なツール・MCP サーバー・スラッシュコマンド・
//   スキル・対応機能一覧など）の組み立て（buildStreamJsonInitMessage）。
// - 結果メッセージ（type: 'result'）からの終了コード決定とテキスト出力。
// - 認証失敗など、モデルを呼ばずに返す「合成（synthetic）」の応答メッセージの生成。
// 主な呼び出し元: headless/headlessSession.ts、session-startup.ts（パッケージ直下）。

// 【補足】init メッセージ用にスラッシュコマンド一覧の準備を待つ上限時間（5 秒）。超えたら現時点の一覧で妥協する。
const COMMAND_CATALOG_STARTUP_WAIT_MS = 5000;

// 【補足】この CLI が対応しているプロトコル拡張機能の一覧。init メッセージの capabilities として SDK に通知し、
// SDK 側はこれを見て「この CLI では割り込み受領通知や goal 機能が使えるか」などを判断する（機能ネゴシエーション）。
// `as const` により配列が読み取り専用のリテラル型のタプルになる。
export const WIRE_PROTOCOL_CAPABILITIES = [
  'interrupt_receipt_v1',
  'interrupt_cancel_queued_v1',
  'msg_lifecycle_v1',
  'session_rewind_v1',
  'background_tasks_v1',
  'side_question_v1',
  'custom_context_v1',
  'goal_v1',
  'goal_max_turns_v1',
  'goal_max_turns_unlimited_v1',
  'goal_resume_v1',
  'skill_evolution_v1',
  'plan_mode_v1',
  'session_store_fork_barrier_v1',
  'host_action',
  CUSTOM_MODEL_PROVIDER_CONFIG_WIRE.capability.management,
  'commands_changed_v1',
  'reload_skills_v1',
  'selected_skills_v1',
  'async_user_interaction_v1',
] as const;

// 【補足】result メッセージの errors 配列を "; " 区切りの 1 つの文字列にする。errors が無ければ 'Unknown error'。
export function extractResultErrors(msg: SDKMessage): string {
  const errors =
    'errors' in msg && Array.isArray(msg.errors)
      ? msg.errors
      : ['Unknown error'];
  return errors.join('; ');
}

// 【補足】result メッセージなら is_error に応じて 1/0 を、それ以外のメッセージなら undefined を返す。
export function getHeadlessResultExitCode(msg: SDKMessage): number | undefined {
  if (msg.type !== 'result') {
    return undefined;
  }
  return msg.is_error ? 1 : 0;
}

/**
 * Sets `process.exitCode` based on a stream-json result message.
 * Centralises the exit-code derivation used in every stream-json consumer.
 */
// stream-json の結果メッセージに基づいて `process.exitCode` を設定する。
// stream-json の各利用側で共通となる終了コードの決定処理をまとめる。
// 【補足】process.exitCode を設定するだけで即終了はしない（Node は処理が終わった時点でこのコードで終了する）。
// 中断（'Operation aborted'）を 130 にしているのは、Ctrl-C（SIGINT）による終了コード 128+2 の慣例に合わせるため。
// 【注意: 実装との差異】getHeadlessResultExitCode() は result メッセージなら必ず数値を返すため、
// else if 側（result かつ success 以外）には実際には到達しない【推測】。
export function setStreamJsonResultExitCode(msg: SDKMessage): void {
  const exitCode = getHeadlessResultExitCode(msg);
  if (typeof exitCode === 'number') {
    process.exitCode = exitCode;
  } else if (msg.type === 'result' && msg.subtype !== 'success') {
    const errorMsg = extractResultErrors(msg);
    process.exitCode = errorMsg.includes('Operation aborted') ? 130 : 1;
  }
}

// 【補足】`-p` のテキスト出力モードで、最終結果を stdout に書く。成功なら結果テキスト（末尾に改行を補う）、
// 実行中エラー・最大ターン数到達ならエラー文を書き、終了コードを 1 にする。
export function writeHeadlessTextResult(
  msg: Extract<SDKMessage, { type: 'result' }>,
  stdout: NodeJS.WriteStream,
): void {
  switch (msg.subtype) {
    case 'success': {
      const resultText =
        'result' in msg && typeof msg.result === 'string' ? msg.result : '';
      stdout.write(resultText.endsWith('\n') ? resultText : resultText + '\n');
      if (msg.is_error) {
        process.exitCode = 1;
      }
      return;
    }
    case 'error_during_execution':
    case 'error_max_turns':
      stdout.write(extractResultErrors(msg));
      process.exitCode = 1;
      return;
    default:
      return;
  }
}

// 【補足】呼び出し元の中断シグナルと 5 秒のタイムアウトのどちらかが発火したら中断される AbortSignal を作る。
// AbortSignal.any() は複数のシグナルを OR で合成する（Java の CompletableFuture.anyOf に近い発想）。
function commandCatalogStartupSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(COMMAND_CATALOG_STARTUP_WAIT_MS);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

// 【補足】init メッセージに載せるスラッシュコマンド一覧のためのサービスを作る。
// 準備完了を待つ版を試し、タイムアウトや失敗時は「今ある分だけ」のベストエフォート版に切り替える。
// ただし呼び出し元自身が中断した場合は、そのまま例外を投げ直して処理を止める。
async function createCommandServiceForProtocolMetadata(
  config: Config,
  signal?: AbortSignal,
) {
  try {
    return await createNonInteractiveCommandService(
      config,
      commandCatalogStartupSignal(signal),
    );
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    if (!isAbortError(error)) {
      runLogger.warn(
        '[stream-json] Command catalog startup readiness failed; using currently available commands:',
        error,
      );
    }
    return createBestEffortNonInteractiveCommandService(
      config,
      signal ?? new AbortController().signal,
    );
  }
}

// 【補足】stream-json セッション開始時に SDK へ送る system/init メッセージを組み立てる。
// MCP サーバーは接続状態を載せ、OAuth 認証が必要で未接続のものは 'needs-auth' とする。
// hiddenToolName は SDK に見せたくない内部用ツールを一覧から除くための指定。
export async function buildStreamJsonInitMessage(
  config: Config,
  signal?: AbortSignal,
  options?: { hiddenToolName?: string },
): Promise<SDKMessage> {
  const mcpServers: Array<{ name: string; status: string }> = [];
  const mcpManager = config.getMcpClientManager?.();
  if (mcpManager) {
    const serverConfigs = mcpManager.getMcpServers();
    for (const name of Object.keys(serverConfigs)) {
      const client = mcpManager.getClientByName(name);
      const rawStatus = client?.getStatus?.() ?? 'disconnected';
      const status =
        mcpServerRequiresOAuth.has(name) &&
        rawStatus !== MCPServerStatus.CONNECTED
          ? 'needs-auth'
          : rawStatus;
      mcpServers.push({
        name,
        status,
      });
    }
  }

  const skills = config
    .getSkillManager()
    .getSkills()
    .map((skill) => skill.name);

  const commandService = await createCommandServiceForProtocolMetadata(config, signal);
  const slashCommands = commandService
    .getCommands()
    .map((command) => command.name);
  const agentNames = config.getAgentRegistry?.()?.getAllAgentNames() ?? [];

  const plugins = config
    .getEnabledPlugins()
    .map((plugin) => ({ name: plugin.name, path: plugin.path }));

  return {
    type: 'system',
    subtype: 'init',
    apiKeySource: 'none',
    protocol_version: WIRE_PROTOCOL_VERSION,
    cwd: config.getTargetDir(),
    tools: config
      .getToolRegistry()
      .getAllToolNames()
      .filter((toolName) => toolName !== options?.hiddenToolName),
    mcp_servers: mcpServers,
    model: config.getModel() || 'auto',
    permissionMode: getSdkPermissionMode(config),
    slash_commands: slashCommands,
    output_style: config.getOutputStyle?.()?.name ?? DEFAULT_OUTPUT_STYLE_NAME,
    agents: agentNames,
    skills,
    plugins,
    capabilities: [...WIRE_PROTOCOL_CAPABILITIES],
    fast_mode_state: 'off',
    uuid: randomUUID(),
    session_id: config.getSessionId(),
  } as SDKMessage;
}

// 【補足】モデルを実際には呼ばずに、エラー文を「アシスタントの発言」の形にした合成メッセージを作る。
// 認証失敗時などに、SDK クライアントが通常の応答と同じ形で受け取れるようにするため。
// usage 等は Anthropic 互換の SDK メッセージ形式に合わせた 0/null のダミー値。
export function buildSyntheticAssistantErrorMessage(
  config: Config,
  message: string,
): SDKMessage {
  return {
    type: 'assistant',
    message: {
      id: randomUUID(),
      container: null,
      model: SYNTHETIC_MODEL,
      role: 'assistant',
      stop_reason: 'stop_sequence',
      stop_sequence: '',
      type: 'message',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: {
          web_search_requests: 0,
          web_fetch_requests: 0,
        },
        service_tier: null,
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: null,
        iterations: null,
        speed: null,
      },
      content: [{ type: 'text', text: message, citations: null }],
      context_management: null,
    },
    parent_tool_use_id: null,
    session_id: config.getSessionId(),
    uuid: randomUUID(),
    error: 'authentication_failed',
  } as SDKMessage;
}

// 【補足】エラーを表す合成の result メッセージを作る。subtype は 'success' だが is_error: true で失敗を表す
// （SDK 側の互換性のための形）。error_code / terminal_reason は値があるときだけ付ける。
export function buildSyntheticErrorResultMessage(
  config: Config,
  error: unknown,
  options?: { terminalReason?: string },
): SDKMessage {
  const errorCode = getResultErrorCode(error);
  const message = formatAuthenticationErrorMessage(error);
  return {
    type: 'result',
    subtype: 'success',
    is_error: true,
    duration_ms: 0,
    duration_api_ms: 0,
    num_turns: 1,
    result: message,
    stop_reason: 'stop_sequence',
    session_id: config.getSessionId(),
    total_cost_usd: 0,
    total_credits: 0,
    usage: cloneUsage(),
    modelUsage: {},
    permission_denials: [],
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(options?.terminalReason
      ? { terminal_reason: options.terminalReason }
      : {}),
    uuid: randomUUID(),
  } as SDKMessage;
}
