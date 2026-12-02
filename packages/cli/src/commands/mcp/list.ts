/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'qwen mcp list' command
// qwen mcp list コマンドの定義。
//
// 【補足】このファイルの役割: 設定済みの MCP サーバーを列挙し、各サーバーに実際に接続を試して
// 状態（Connected / Disconnected / Pending approval / Rejected）を色付きで表示する。
// - サーバー一覧は settings + プロジェクトの .mcp.json（assembleMcpServers）+ 有効な拡張機能から組み立てる。
// - 承認が必要な（gated）サーバーで未承認のものは接続せずに表示だけする（#4615 のセキュリティ要件）。
// - packages/cli/src/commands/mcp.ts で listCommand として `qwen mcp list` に登録される。
// - 接続処理は core の createMcpClient / createTransport を流用し、対話セッションと同じ経路で検査する。
import type { CommandModule } from 'yargs';
import { loadSettings } from '../../config/settings.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import {
  MCPServerStatus,
  createMcpClient,
  createTransport,
  ExtensionManager,
  isGatedMcpScope,
  runWithTimeout,
} from '@qwen-code/qwen-code-core';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import { loadMcpApprovals } from '../../config/mcpApprovals.js';
import { getCurrentLanguage } from '../../i18n/index.js';

// 【補足】ANSI エスケープシーケンスによる端末の文字色指定（32=緑, 33=黄, 31=赤, 0=リセット）。
const COLOR_GREEN = '\u001b[32m';
const COLOR_YELLOW = '\u001b[33m';
const COLOR_RED = '\u001b[31m';
const RESET_COLOR = '\u001b[0m';
// Stdio `createMcpClient` spends up to 5s on `server/discover` before
// falling back to `initialize`. The list probe must keep leftover
// budget for that handshake, or silent legacy servers time out as
// Disconnected after R13-1 started sharing the session factory.
// 標準入出力の createMcpClient は server/discover の応答を最大5秒待ってから initialize に切り替える。
// R13-1 でセッション用の生成処理（factory）を共有するようになったため、一覧の接続確認にはその接続手続きのための残り時間を確保しておく必要がある。
// そうしないと、server/discover に応答しない旧式のサーバーが時間切れで Disconnected と表示されてしまう。
const MCP_CONNECT_TIMEOUT_MS = 10_000;

// 【補足】接続テストの結果。timedOut は「Disconnected の原因がタイムアウトか」を表示で区別するためのフラグ。
interface McpConnectionResult {
  status: MCPServerStatus;
  timedOut: boolean;
}

// 【補足】表示対象の MCP サーバー設定を組み立てる。
// ExtensionManager は拡張機能（extensions）の読み込みを担う core のクラス。refreshCache() で
// ディスク上の拡張機能を読み直してから getLoadedExtensions() で取得する（非同期 I/O のため await が必要）。
// isWorkspaceTrusted(...).isTrusted は undefined になりうるので `?? true`（null 合体演算子）で既定値 true にする。
async function getMcpServersFromConfig(): Promise<
  Record<string, MCPServerConfig>
> {
  const settings = loadSettings();
  const extensionManager = new ExtensionManager({
    isWorkspaceTrusted: isWorkspaceTrusted(settings.merged).isTrusted ?? true,
    telemetrySettings: settings.merged.telemetry,
    locale: getCurrentLanguage(),
  });
  await extensionManager.refreshCache();
  const extensions = extensionManager.getLoadedExtensions();
  // Assemble settings + project `.mcp.json` in precedence order (#4615);
  // loading is a pure read — never connects. Extensions fill remaining gaps
  // below, matching `Config.getMcpServers` (extension servers never shadow a
  // configured one).
  // 設定とプロジェクトの .mcp.json を優先順位に従ってまとめる（#4615）。
  // 読み込みはデータの参照だけで、接続は行わない。
  // この後 Config.getMcpServers と同じように拡張機能で不足分を補い、明示設定のサーバーを上書きしない。
  const mcpServers: Record<string, MCPServerConfig> = assembleMcpServers(
    settings.merged.mcpServers,
    process.cwd(),
  );
  for (const extension of extensions) {
    if (extension.isActive) {
      Object.entries(extension.config.mcpServers || {}).forEach(
        ([key, server]) => {
          // 【補足】forEach のコールバック内の return は Java の continue に相当（このエントリだけ飛ばす）。
          if (mcpServers[key]) {
            return;
          }
          // 【補足】スプレッド構文 `...server` で設定をコピーし、どの拡張機能由来かを extensionName に記録する。
          mcpServers[key] = {
            ...server,
            extensionName: extension.config.name,
          };
        },
      );
    }
  }
  return mcpServers;
}

// 【補足】1 つのサーバーに実際に接続して稼働確認する。
// 手順: 1) MCP クライアント生成 → 2) 通信手段（stdio / SSE / Streamable HTTP）生成 →
//       3) タイムアウト付きで connect（initialize ハンドシェイク）→ 4) 成功なら close して CONNECTED。
// 例外は呼び出し元へ投げず、すべて DISCONNECTED として結果オブジェクトで返す。
// stdio の場合は実際にサーバープロセスを起動するため、未承認の gated サーバーには呼ばないこと（listMcpServers で除外）。
async function testMCPConnection(
  serverName: string,
  config: MCPServerConfig,
): Promise<McpConnectionResult> {
  const client = createMcpClient('mcp-test-client', config);

  // 【補足】型注釈なしの let は最初の代入から型推論される（ここでは createTransport の戻り値型）。
  let transport;
  try {
    // Use the same transport creation logic as core
    // core と同じロジックで通信手段を作成する。
    transport = await createTransport(serverName, config, false);
  } catch (_error) {
    await client.close();
    return { status: MCPServerStatus.DISCONNECTED, timedOut: false };
  }

  try {
    // The SDK timeout only covers initialization after transport.start().
    // Guard the transport startup too so a silent SSE server cannot hang this command.
    // SDK のタイムアウトが対象にするのは transport.start() 後の初期化だけ。
    // 応答しない SSE サーバーでコマンドが停止したままにならないよう、通信の起動にも時間制限を設ける。
    await runWithTimeout(
      client.connect(transport, { timeout: MCP_CONNECT_TIMEOUT_MS }),
      MCP_CONNECT_TIMEOUT_MS,
      `MCP connection for ${serverName}`,
    );

    // Connect + version negotiation is the liveness proof. `ping` is
    // absent from the 2026 request registry, so an unconditional ping
    // marks working modern servers Disconnected.
    // 接続とバージョン交渉の成功で稼働を確認する。
    // 2026年版のリクエスト一覧には ping がないので、一律に ping を送ると動作中の新しいサーバーまで Disconnected になってしまう。
    await client.close();
    return { status: MCPServerStatus.CONNECTED, timedOut: false };
  } catch (error) {
    // 【補足】接続失敗時はクライアントではなく transport を閉じて、起動した子プロセスや接続を確実に解放する。
    // runWithTimeout（packages/core/src/tools/mcp-discovery-timeout.ts）のエラーメッセージは
    // 'Timed out after ' で始まるので、その接頭辞でタイムアウトかどうかを判定している。
    await transport.close();
    return {
      status: MCPServerStatus.DISCONNECTED,
      timedOut:
        error instanceof Error && error.message.startsWith('Timed out after '),
    };
  }
}

async function getServerStatus(
  serverName: string,
  server: MCPServerConfig,
): Promise<McpConnectionResult> {
  // Test all server types by attempting actual connection
  // どの種類のサーバーも実際に接続して調べる。
  return await testMCPConnection(serverName, server);
}

// 【補足】`qwen mcp list` の本体。サーバーを 1 つずつ順番に（直列で）接続確認し、1 行ずつ出力する。
// for...of 内で await しているため並列化はされず、各サーバーが最大 MCP_CONNECT_TIMEOUT_MS かかりうる。
export async function listMcpServers(): Promise<void> {
  const mcpServers = await getMcpServersFromConfig();
  const serverNames = Object.keys(mcpServers);

  if (serverNames.length === 0) {
    writeStdoutLine('No MCP servers configured.');
    return;
  }

  writeStdoutLine('Configured MCP servers:\n');

  const cwd = process.cwd();
  // Lazily loaded only when a gated (project/workspace) server is present, so
  // the common no-gated-server case never touches the approvals store.
  // プロジェクトまたはワークスペースに承認対象のサーバーがある場合だけ読み込む。
  // 通常の承認対象がない場合は承認記録にアクセスしない。
  // 【補足】ReturnType<typeof f> は関数 f の戻り値の型を取り出す TypeScript のユーティリティ型。
  let approvals: ReturnType<typeof loadMcpApprovals> | undefined;

  for (const serverName of serverNames) {
    const server = mcpServers[serverName];

    // 【補足】設定のどのフィールドがあるかで通信方式を判定して表示する（httpUrl > url > command の優先順）。
    let serverInfo = `${serverName}: `;
    if (server.httpUrl) {
      serverInfo += `${server.httpUrl} (http)`;
    } else if (server.url) {
      serverInfo += `${server.url} (sse)`;
    } else if (server.command) {
      serverInfo += `${server.command} ${server.args?.join(' ') || ''} (stdio)`;
    }

    // Gated (project `.mcp.json` / workspace `.qwen/settings.json`) servers that
    // are not approved are listed WITHOUT connecting — inspecting an untrusted
    // config must stay side-effect-free (#4615). Only approved / non-gated
    // servers get a live connection test.
    // プロジェクトの .mcp.json やワークスペースの .qwen/settings.json にある承認前のサーバーは、接続せずに一覧へ載せる。
    // 信頼していない設定の確認で副作用を起こさないためで、実際に接続を試すのは承認済みか承認不要のものだけ（#4615）。
    if (isGatedMcpScope(server.scope)) {
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する（遅延初期化）。
      approvals ??= loadMcpApprovals();
      const state = approvals.getState(cwd, serverName, server);
      if (state !== 'approved') {
        const statusText =
          state === 'rejected' ? 'Rejected' : 'Pending approval';
        writeStdoutLine(
          `${COLOR_YELLOW}●${RESET_COLOR} ${serverInfo} - ${statusText}`,
        );
        continue;
      }
    }

    const { status, timedOut } = await getServerStatus(serverName, server);

    let statusIndicator = '';
    let statusText = '';
    switch (status) {
      case MCPServerStatus.CONNECTED:
        statusIndicator = COLOR_GREEN + '✓' + RESET_COLOR;
        statusText = 'Connected';
        break;
      case MCPServerStatus.CONNECTING:
        statusIndicator = COLOR_YELLOW + '…' + RESET_COLOR;
        statusText = 'Connecting';
        break;
      case MCPServerStatus.DISCONNECTED:
      default:
        statusIndicator = COLOR_RED + '✗' + RESET_COLOR;
        statusText = timedOut
          ? `Disconnected (timed out after ${MCP_CONNECT_TIMEOUT_MS}ms)`
          : 'Disconnected';
        break;
    }

    writeStdoutLine(`${statusIndicator} ${serverInfo} - ${statusText}`);
  }
}

export const listCommand: CommandModule = {
  command: 'list',
  describe: 'List all configured MCP servers',
  handler: async () => {
    await listMcpServers();
  },
};
