/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `system/init` 的数据部分（会话能力快照）与 wire 装帧分离：
 * 会话只产快照，宿主编解码器负责信封与字段名。
 * 能力位清单与命令目录继续从 cli 共享，避免出现第二份会漂移的 wire 契约。
 *
 * 日本語
 * `system/init` のデータ部分（セッションの能力スナップショット）を wire のフレーム化から分離する:
 * セッションはスナップショットだけを作り、エンベロープとフィールド名はホストの codec が担当する。
 * 能力（capability）フラグの一覧とコマンドカタログは引き続き cli から共有し、別々に食い違っていく
 * 2 つ目の wire 契約ができるのを避ける。
 */

// 【補足】このファイルの役割:
// - SDK/ホストに最初に送る `system/init` メッセージ（使えるツール、MCP サーバー状態、スラッシュコマンド、
//   スキル、エージェント、プラグイン、モデル等の一覧）の元データを集める。
// - collectSessionInitSnapshot() の呼び出し元: thread-session/threadSession.ts（init メッセージ送出時）。
// - renderStreamJsonInitMessage() の呼び出し元: headless/streamJsonOutput.ts（stream-json 出力での init フレーム化）。

import { randomUUID } from 'node:crypto';
import {
  DEFAULT_OUTPUT_STYLE_NAME,
  getVersion,
  isAbortError,
  MCPServerStatus,
  mcpServerRequiresOAuth,
  runLogger,
  WIRE_PROTOCOL_VERSION,
  type Config,
  type SDKMessage,
} from '@qwen-code/core';
import {
  createBestEffortNonInteractiveCommandService,
  createNonInteractiveCommandService,
} from '../../../nonInteractiveCliCommands.js';
import { WIRE_PROTOCOL_CAPABILITIES } from '../../../utils/nonInteractiveOutput.js';
import { getSdkPermissionMode } from '../../../session/permissionMode.js';

/**
 * 会话能力快照：`system/init` 帧的**数据部分**，不含任何 wire 信封。
 *
 * `hostContext.ts` 的 `ThreadSessionSnapshot` 是它在出站事件上的同构声明（会话产快照、
 * 宿主装帧，两边靠结构兼容对接）。加字段必须两处同改，否则一边多出的字段静默丢失。
 *
 * 日本語
 * セッションの能力スナップショット: `system/init` フレームの**データ部分**で、wire のエンベロープは一切含まない。
 *
 * `hostContext.ts` の `ThreadSessionSnapshot` は、送信イベント上でこれと同じ形を宣言したもの（セッションが
 * スナップショットを作り、ホストがフレーム化する。両者は構造的な互換性でつながる）。フィールドを追加するときは
 * 必ず両方を同時に変更すること。さもないと片方にだけあるフィールドが黙って失われる。
 * 【補足】TS は構造的型付け（structural typing）なので、名前が違う 2 つの型でも形が同じなら代入できる。
 * Java の公称型（nominal typing）と違い、型名ではなくフィールド構成で互換性が決まる。
 */
export interface SessionInitSnapshot {
  readonly sessionId: string;
  readonly cwd: string;
  readonly model: string;
  readonly permissionMode: string;
  readonly tools: readonly string[];
  readonly mcpServers: ReadonlyArray<{ name: string; status: string }>;
  readonly slashCommands: readonly string[];
  readonly skills: readonly string[];
  readonly agents: readonly string[];
  readonly plugins: ReadonlyArray<{ name: string; path: string }>;
  readonly outputStyle: string;
  readonly apiKeySource: string | undefined;
  readonly version: string;
}

// 【補足】コマンドカタログの準備（スキルやカスタムコマンドの読み込み）を起動時に待つ上限 5 秒。
// 超えたら、その時点で使えるコマンドだけでベストエフォートのカタログを作る。
const COMMAND_CATALOG_STARTUP_WAIT_MS = 5000;

// 【補足】呼び出し元のシグナルとタイムアウトシグナルを合成する。AbortSignal.any() はどちらかが abort されたら
// abort される新しいシグナルを返す（Node.js 20.3+ の標準 API）。
function commandCatalogStartupSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(COMMAND_CATALOG_STARTUP_WAIT_MS);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

// 【補足】コマンドサービスの生成。完全な準備を待って失敗した場合:
// - 呼び出し元自身が中断していれば例外をそのまま投げる（中断を握りつぶさない）
// - タイムアウト（AbortError）以外の失敗なら warn ログを出す
// - いずれにしても、現在使えるコマンドだけのベストエフォート版にフォールバックする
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

/** 采集会话能力快照。只产数据，wire 信封归 `renderStreamJsonInitMessage`。 （セッションの能力スナップショットを収集する。データだけを作り、wire のエンベロープは `renderStreamJsonInitMessage` の担当） */
export async function collectSessionInitSnapshot(
  config: Config,
  signal?: AbortSignal,
  options?: { hiddenToolName?: string },
): Promise<SessionInitSnapshot> {
  // 【補足】MCP サーバーごとの状態を集める。OAuth 認証が必要と記録されていて未接続のサーバーは
  // 'needs-auth' と報告し、ホストがユーザーに認証を促せるようにする。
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

  // 【補足】Promise.all で 2 つの非同期処理を並行実行し、両方の完了を待つ。分割代入で結果を受け取る。
  const [commandService, version] = await Promise.all([
    createCommandServiceForProtocolMetadata(config, signal),
    getVersion(),
  ]);
  const slashCommands = commandService
    .getCommands()
    .map((command) => command.name);
  const agentNames = config.getAgentRegistry?.()?.getAllAgentNames() ?? [];

  const plugins = config
    .getEnabledPlugins()
    .map((plugin) => ({ name: plugin.name, path: plugin.path }));

  return {
    sessionId: config.getSessionId(),
    cwd: config.getTargetDir(),
    model: config.getModel() || 'auto',
    permissionMode: getSdkPermissionMode(config),
    // 【補足】hiddenToolName で指定されたツール（ホスト側の都合で一覧から隠したいもの）は除外する。
    tools: config
      .getToolRegistry()
      .getAllToolNames()
      .filter((toolName) => toolName !== options?.hiddenToolName),
    mcpServers,
    slashCommands,
    skills,
    agents: agentNames,
    plugins,
    outputStyle: config.getOutputStyle?.()?.name ?? DEFAULT_OUTPUT_STYLE_NAME,
    apiKeySource: 'none',
    version,
  };
}

/**
 * 把快照渲染成 `system/init` 帧。wire 信封与协议常量（`protocol_version`、
 * `capabilities`、`fast_mode_state`、`uuid`、`session_id`）只在这里出现。
 *
 * `model` 回显会话内部 key；目录展示名是产品数据，由宿主在发帧前投影。
 *
 * 日本語
 * スナップショットを `system/init` フレームに描画する。wire のエンベロープとプロトコル定数（`protocol_version`、
 * `capabilities`、`fast_mode_state`、`uuid`、`session_id`）はここにだけ現れる。
 *
 * `model` はセッション内部のキーをそのまま返す。カタログ上の表示名はプロダクトデータで、ホストがフレーム送信前に写像する。
 * 【補足】配列は `[...x]` でコピーし、スナップショット側の readonly 配列と出力フレームが同じ参照を共有しないようにしている。
 */
export function renderStreamJsonInitMessage(
  snapshot: SessionInitSnapshot,
): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    apiKeySource: snapshot.apiKeySource,
    protocol_version: WIRE_PROTOCOL_VERSION,
    cwd: snapshot.cwd,
    tools: [...snapshot.tools],
    mcp_servers: snapshot.mcpServers.map((server) => ({ ...server })),
    model: snapshot.model,
    permissionMode: snapshot.permissionMode,
    slash_commands: [...snapshot.slashCommands],
    output_style: snapshot.outputStyle,
    agents: [...snapshot.agents],
    skills: [...snapshot.skills],
    plugins: snapshot.plugins.map((plugin) => ({ ...plugin })),
    capabilities: [...WIRE_PROTOCOL_CAPABILITIES],
    fast_mode_state: 'off',
    uuid: randomUUID(),
    session_id: snapshot.sessionId,
  } as SDKMessage;
}
