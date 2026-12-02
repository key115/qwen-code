/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp reconnect <server-name>` / `qwen mcp reconnect --all` の実装。
// - 短命な専用プロセス内で最小構成の Config を作り、指定サーバー（または全サーバー）に接続し直して
//   実際に CONNECTED になったかを検証する。実行中の対話セッションの接続は更新できない（SESSION_SCOPE_NOTE）。
// - 許可/除外リスト、承認待ち、ワークスペースの信頼状態など、通常セッションと同じ判定を一時 Config にも
//   反映させ、通常セッションが行わない接続を試さないようにしている（#9944 / #12844 / #16006）。
// - 接続前に意図的に除外されたサーバーは SkippedConnectionError で「失敗」と区別し、終了コードに影響させない。
// - packages/cli/src/commands/mcp.ts で reconnectCommand として登録される。
import type { CommandModule } from 'yargs';
import { loadSettings } from '../../config/settings.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  Config,
  FileDiscoveryService,
  ExtensionManager,
  getMCPServerLastError,
  getMCPServerStatus,
  MCPServerStatus,
  parseBooleanEnvFlag,
} from '@qwen-code/qwen-code-core';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import { getPendingGatedMcpServers } from '../../config/mcpApprovals.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import { getCurrentLanguage } from '../../i18n/index.js';

// 【補足】settings + .mcp.json + 有効な拡張機能から MCP サーバー設定を組み立てる（list.ts の同名関数とほぼ同じ）。
// extensionManager を渡された場合はキャッシュ更新済みとみなして refreshCache() を省略する
// （reconnectAllMcpServers が先に作った ExtensionManager を再利用するため）。
// 引数の `?`（オプショナル引数）は Java のオーバーロードの代わりに使われる TypeScript の書き方。
async function getMcpServersFromConfig(
  extensionManager?: ExtensionManager,
): Promise<Record<string, MCPServerConfig>> {
  const settings = loadSettings();
  const extManager =
    extensionManager ??
    new ExtensionManager({
      isWorkspaceTrusted: isWorkspaceTrusted(settings.merged).isTrusted ?? true,
      telemetrySettings: settings.merged.telemetry,
      locale: getCurrentLanguage(),
    });

  if (!extensionManager) {
    await extManager.refreshCache();
  }
  const extensions = extManager.getLoadedExtensions();
  const mcpServers: Record<string, MCPServerConfig> = assembleMcpServers(
    settings.merged.mcpServers,
    process.cwd(),
  );
  for (const extension of extensions) {
    if (extension.isActive) {
      Object.entries(extension.config.mcpServers || {}).forEach(
        ([key, server]) => {
          if (mcpServers[key]) {
            return;
          }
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

// 【補足】再接続のためだけに使う使い捨ての Config（core の中心的な設定・サービス保持クラス）を作る。
// 通常は packages/cli/src/config/config.ts の loadCliConfig() が Config を作るが、このコマンドでは
// 必要最小限の項目だけを渡し、LLM 初期化・ファイル監視・MCP の一括検出は initialize() でスキップする。
// 各プロパティのコメントにあるとおり、loadCliConfig と挙動をそろえないと「通常セッションならしない通信」が起きる。
async function createMinimalConfig(): Promise<Config> {
  const settings = loadSettings();
  const cwd = process.cwd();
  const fileFiltering = settings.merged.context?.fileFiltering;
  const fileService = new FileDiscoveryService(
    cwd,
    fileFiltering?.customIgnoreFiles,
  );
  const mcpServers = await getMcpServersFromConfig();

  // Mirror the real session's allow/exclude gates (see loadCliConfig in
  // config.ts, which reads the same settings.mcp source): without them this
  // throwaway Config still reaches servers the user excluded in settings
  // (`mcp.excluded`) or kept off the `mcp.allowed` list — connections a
  // normal session would never attempt.
  // config.ts の loadCliConfig と同じ settings.mcp から許可と除外の条件を読み取る。
  // 一時 Config に渡さないと、mcp.excluded で除外したサーバーや mcp.allowed の対象外にも、通常のセッションでは行わない接続を試してしまう。
  const allowedMcpServers = settings.merged.mcp?.allowed
    ? new Set(settings.merged.mcp.allowed.filter(Boolean))
    : undefined;
  const excludedMcpServers = settings.merged.mcp?.excluded
    ? new Set(settings.merged.mcp.excluded.filter(Boolean))
    : undefined;

  const config = new Config({
    sessionId: 'mcp-reconnect',
    targetDir: cwd,
    cwd,
    debugMode: false,
    chatRecording: false,
    mcpServers,
    // 【補足】未承認の gated サーバー（.mcp.json など）の一覧。Config はこれを見て接続を見送る。
    pendingMcpServers: getPendingGatedMcpServers(mcpServers, cwd),
    fileDiscoveryService: fileService,
    mcpServerCommand: settings.merged.mcp?.serverCommand,
    allowedMcpServers: allowedMcpServers
      ? Array.from(allowedMcpServers)
      : undefined,
    excludedMcpServers: excludedMcpServers
      ? Array.from(excludedMcpServers)
      : undefined,
    // Mirror a real session's trust gate: discovery skips MCP servers in an
    // untrusted workspace, so the throwaway Config must carry the same trust
    // state. Without it `isTrustedFolder()` defaults to true here, the
    // untrusted-skip reporting below becomes unreachable, and this command
    // would attempt connections a normal session would not (issue #9944).
    // 通常のセッションと同じ信頼判定に従う。
    // 信頼していないワークスペースでは MCP サーバーを検出しないので、一時 Config にも実際の信頼状態が必要。
    // 省略するとここでは isTrustedFolder() が true になり、後のスキップ理由を表示できず、通常のセッションでは行わない接続を試してしまう（#9944）。
    trustedFolder: isWorkspaceTrusted(settings.merged).isTrusted ?? true,
    // Mirror loadCliConfig's usage-statistics resolution (env ?? settings ??
    // true): without it this throwaway Config defaults
    // `usageStatisticsEnabled` to true, so `initialize()` flushes a
    // session_start event even for users who opted out (issue #12844).
    // 利用統計は loadCliConfig と同じく、環境変数、設定、true の順に決める。
    // 一時 Config で usageStatisticsEnabled を既定の true にすると、無効にした人についても initialize() が session_start を送ってしまう（#12844）。
    usageStatisticsEnabled:
      parseBooleanEnvFlag(process.env['QWEN_USAGE_STATISTICS_ENABLED']) ??
      settings.merged.privacy?.usageStatisticsEnabled ??
      true,
    // Mirror loadCliConfig's catalog-refresh resolution: without it this
    // throwaway Config leaves `modelCatalogRefreshEnabled` undefined, so the
    // model-catalog refresh gate defaults to on and this command contacts
    // `https://models.dev/api.json` even when the user disabled it (issue
    // #16006). The env var has no catalog equivalent, so only the settings
    // value is mirrored.
    // カタログ更新の判定を loadCliConfig とそろえる。
    // 一時 Config の modelCatalogRefreshEnabled を未定義にすると更新は既定で有効になり、無効にした人についても https://models.dev/api.json に接続してしまう（#16006）。
    // カタログ用の環境変数はないので、ここでは設定値だけを反映する。
    modelCatalogRefreshEnabled:
      typeof settings.merged.model?.catalogRefresh === 'boolean'
        ? settings.merged.model.catalogRefresh
        : undefined,
    // Mirror loadCliConfig's proxy resolution (minus the --proxy flag this
    // command does not take): without it the session_start flush above
    // bypasses the proxy the user configured (issue #12844).
    // loadCliConfig と同じ優先順位でプロキシを選ぶ。
    // ただしこのコマンドが受け付けない --proxy フラグは除く。
    // ここで反映しないと、前述の session_start を指定のプロキシを経由せずに送ってしまう（#12844）。
    proxy:
      settings.merged.proxy ||
      process.env['HTTPS_PROXY'] ||
      process.env['https_proxy'] ||
      process.env['HTTP_PROXY'] ||
      process.env['http_proxy'],
    // 【補足】条件付きスプレッド。fileFiltering が定義されているときだけプロパティを追加する
    // （undefined を明示的に渡すと既定値が上書きされうるのを避ける書き方）。
    ...(fileFiltering !== undefined ? { fileFiltering } : {}),
  });

  // This command runs its own targeted per-server discovery below
  // (`discoverToolsForServer`); it does not need the background incremental
  // pass `initialize()` would otherwise start. Skipping it removes the race
  // where that background pass re-arms health-check timers after
  // `config.shutdown()` and leaves the process hanging (issue #9944).
  // このコマンドは後で discoverToolsForServer を使い、指定したサーバーを個別に検出する。
  // そのため initialize() が通常起動するバックグラウンドの増分検出は不要。
  // それを省略することで、バックグラウンド検出が config.shutdown() の後にヘルスチェックのタイマーを再設定し、
  // プロセスが終了しないまま残るという競合をなくしている（#9944）。
  await config.initialize({
    skipMcpDiscovery: true,
    skipFileWatching: true,
    skipLlmInitialization: true,
  });

  return config;
}

// 【補足】Error に終了コードを持たせた型。handler の catch で exitCode を読み、process.exit() に渡す。
interface ReconnectError extends Error {
  exitCode: number;
}

/**
 * Thrown when discovery deliberately skips a server BEFORE any connection
 * attempt (disabled, `.mcp.json` pending approval, untrusted workspace).
 * Typed so result-aggregating callers can tell a skip from a failed
 * connection attempt: `--all` must not count skips toward its failure total,
 * or one intentionally-skipped server would force exit code 1 forever.
 */
// 無効、.mcp.json の承認待ち、ワークスペースが未信頼などの理由で、接続を試す前に検出を取りやめたことを示す。
// 結果を集計する側が例外の型でスキップと接続失敗を区別できるようにする。
// スキップを --all の失敗件数に含めると、意図的に対象外にした1台のために毎回終了コード1になってしまう。
class SkippedConnectionError extends Error {
  readonly skipReason: string;

  constructor(skipReason: string) {
    super(`no connection attempt was made: ${skipReason}`);
    this.name = 'SkippedConnectionError';
    this.skipReason = skipReason;
  }
}

/**
 * The reconnect command runs in its own short-lived process: it can verify
 * (and refresh) its own connection, but it has no channel into a running
 * Qwen Code session. Say so plainly in the success output so it is not read
 * as "your running session's MCP tools are back" (issue #9944).
 */
// 再接続コマンドは専用の短命なプロセスで動き、そのプロセスの接続を確認・更新する。
// 実行中の Qwen Code セッションとは通信しない。
// 成功表示にはこの範囲を明記し、セッション内の MCP ツールが復旧したと誤解されないようにする（#9944）。
const SESSION_SCOPE_NOTE =
  'Note: this command reconnects in a separate process; it cannot refresh the MCP tools of an already-running Qwen Code session. Restart that session if its tools remain unavailable.';

// 【補足】ReconnectError を生成するヘルパー。`as ReconnectError` は型アサーション（実行時の変換はしない）で、
// 直後に exitCode プロパティを代入して実体を型に合わせている。
function createReconnectError(
  message: string,
  exitCode: number = 1,
): ReconnectError {
  const error = new Error(message) as ReconnectError;
  error.exitCode = exitCode;
  return error;
}

/**
 * Discovery skips some servers deliberately BEFORE any connection attempt —
 * servers off the `mcp.allowed` allow-list, servers in `mcp.excluded`,
 * disabled servers, `.mcp.json` servers pending approval, untrusted
 * workspaces — and `getMCPServerStatus` defaults never-seen servers to
 * DISCONNECTED. Without this check every skip would be reported as a failed
 * connection attempt, sending whoever is debugging to chase networking for a
 * server the client never tried to contact. The skip reasons are cheap and
 * knowable, so report them instead. The allow/exclude gates reuse the same
 * classifier as the tool-not-found path (`getMcpServerUnavailableReason`):
 * an allow-list-blocked server otherwise falls through every branch below
 * and is misreported as a failed connection on every run, and an
 * `mcp.excluded` server is misattributed to the per-server disabled flag
 * (issue #9944). (Budget-refused slots are decided inside the client
 * manager and stay on the generic failure message.)
 */
// 検出が接続前に意図的に除外するものには、mcp.allowed の対象外、mcp.excluded に含まれるもの、無効なサーバー、.mcp.json の承認待ち、未信頼のワークスペースがある。
// getMCPServerStatus の既定値は未確認でも DISCONNECTED なので、理由を確かめないと、そもそも接続を試していないサーバーのネットワーク障害を調べることになる。
// スキップ理由は低コストで分かるため、こちらを報告する。
// 許可・除外の判定はツールが見つからない場合と同じ getMcpServerUnavailableReason を使う。
// これがないと許可リストの対象外は毎回接続失敗と報告され、mcp.excluded の指定はサーバー単位の無効化と取り違えられる（#9944）。
// 接続枠の上限による拒否はクライアントマネージャー内で決まるので、一般の失敗メッセージの対象となる。
function describeSkippedConnectionReason(
  config: Config,
  serverName: string,
): string | undefined {
  const unavailableReason = config.getMcpServerUnavailableReason(serverName);
  if (unavailableReason === 'excluded') {
    return 'server is excluded in settings (mcp.excluded)';
  }
  if (unavailableReason === 'not_allowed') {
    return 'server is not in the mcp.allowed list';
  }
  if (config.isMcpServerDisabled(serverName)) {
    return 'server is disabled in settings';
  }
  if (config.isMcpServerPendingApproval(serverName)) {
    return 'server is pending approval (.mcp.json)';
  }
  if (config.isTrustedFolder() === false) {
    return 'workspace folder is not trusted';
  }
  return undefined;
}

/**
 * Runs discovery for one server and verifies that it actually produced a
 * live connection. `discoverToolsForServer` is best-effort and swallows
 * connect errors, so without the status check this command would print
 * "Reconnected successfully" for a server it never reached — e.g. a
 * single-session HTTP server whose only session is held by a running Qwen
 * Code session, or a server that is simply down (issue #9944).
 *
 * When verification fails, the underlying connect cause (ECONNREFUSED, an
 * OAuth 401, a spawn error...) is retrievable via `getMCPServerLastError`:
 * the client records it into the status registry before discovery's
 * best-effort catch swallows it. Append it so the failure output tells the
 * user WHY instead of a bare status enum.
 */
// サーバー1台の検出を実行し、実際に接続できたかを確かめる。
// discoverToolsForServer はベストエフォートで接続エラーを握りつぶすため、状態を確かめないと、一度も到達できなかったサーバーについても「Reconnected successfully」と表示してしまう。
// 例: 唯一のセッションを実行中の Qwen Code セッションが占有している単一セッション型の HTTP サーバーや、単に停止しているサーバー（#9944）。
// 検出処理の catch がエラーを握りつぶす前にクライアントが原因を状態レジストリに記録するので、検証失敗時は getMCPServerLastError から ECONNREFUSED、OAuth の 401、起動エラーなどを取り出せる。
// 状態の値だけでなく原因も失敗出力に添える。
async function discoverAndVerifyConnection(
  config: Config,
  serverName: string,
): Promise<void> {
  const toolRegistry = config.getToolRegistry();
  await toolRegistry.discoverToolsForServer(serverName);
  const status = getMCPServerStatus(serverName);
  if (status !== MCPServerStatus.CONNECTED) {
    const skippedReason = describeSkippedConnectionReason(config, serverName);
    if (skippedReason) {
      throw new SkippedConnectionError(skippedReason);
    }
    const lastError = getMCPServerLastError(serverName);
    throw new Error(
      `connection attempt finished without a live connection (status: ${status})` +
        (lastError ? `: ${lastError}` : ''),
    );
  }
}

// 【補足】単一サーバーの再接続。設定に無い名前ならエラー（終了コード 1）。
// 成功・失敗どちらでも finally で config.shutdown() を呼び、起動した MCP 子プロセスを確実に後片付けする。
async function reconnectMcpServer(serverName: string): Promise<void> {
  const mcpServers = await getMcpServersFromConfig();

  if (!mcpServers[serverName]) {
    throw createReconnectError(
      `Error: Server "${serverName}" not found in configuration.`,
    );
  }

  writeStdoutLine(`Reconnecting to server "${serverName}"...`);

  // Shutdown must run on the failure path too: `discoverAndVerifyConnection`
  // throws on a non-CONNECTED status, the handler then `process.exit(1)`s,
  // and `process.exit` does not terminate stdio MCP servers the failed
  // attempt spawned — each retry would orphan another process. Mirror the
  // `--all` try/finally structure (issue #9944).
  // 接続状態が CONNECTED でなければ discoverAndVerifyConnection は例外を出し、ハンドラーは process.exit(1) を呼ぶ。
  // しかし途中で起動した標準入出力 MCP サーバーはこれでは終了せず、再試行ごとにプロセスが残ってしまう。
  // --all と同じ try/finally を使って、失敗時もシャットダウンする（#9944）。
  let config: Config | undefined;
  try {
    config = await createMinimalConfig();
    await discoverAndVerifyConnection(config, serverName);
    writeStdoutLine(`Successfully reconnected to server "${serverName}".`);
    writeStdoutLine(SESSION_SCOPE_NOTE);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The scope note applies to failure exactly as to success — a failed
    // reconnect is precisely when the user's running session still has
    // broken tools and the "separate process" caveat matters. `--all`
    // prints it on failure too; the two paths must stay consistent.
    // このコマンドが別プロセスで動くことは成功時も失敗時も同じ。
    // 特に再接続の失敗時は実行中のセッションでツールが使えないので、この説明が重要になる。
    // 失敗時にも表示する --all と動作をそろえる。
    writeStdoutLine(SESSION_SCOPE_NOTE);
    throw createReconnectError(
      `Failed to reconnect to server "${serverName}": ${message}`,
    );
  } finally {
    if (config) {
      await config.shutdown();
    }
  }
}

// 【補足】全サーバーの再接続（--all）。1 つの Config を使い回し、サーバーごとに順番に検出・検証する。
// 1 台の失敗で中断せず最後まで続け、失敗件数（スキップは除く）が 1 以上なら最後にまとめて例外を投げる。
async function reconnectAllMcpServers(): Promise<void> {
  const settings = loadSettings();
  const extensionManager = new ExtensionManager({
    isWorkspaceTrusted: isWorkspaceTrusted(settings.merged).isTrusted ?? true,
    telemetrySettings: settings.merged.telemetry,
    locale: getCurrentLanguage(),
  });
  await extensionManager.refreshCache();

  const mcpServers = await getMcpServersFromConfig(extensionManager);
  const serverNames = Object.keys(mcpServers);

  if (serverNames.length === 0) {
    writeStdoutLine('No MCP servers configured.');
    return;
  }

  writeStdoutLine('Reconnecting to all MCP servers...\n');

  let config: Config | undefined;
  let failedCount = 0;
  try {
    config = await createMinimalConfig();

    for (const serverName of serverNames) {
      try {
        await discoverAndVerifyConnection(config, serverName);
        writeStdoutLine(`✓ ${serverName}: Reconnected successfully`);
      } catch (error) {
        if (error instanceof SkippedConnectionError) {
          // An intentional skip is not a failure — the client never tried to
          // connect. Report it informationally and keep it out of failedCount:
          // counting it would force exit code 1 on every run (alerting
          // `qwen mcp reconnect --all || alert` wrappers forever) even though
          // nothing actually failed.
          // 意図的なスキップではクライアントは接続を試していないため、情報として報告して failedCount から除く。
          // 失敗扱いにすると実際の失敗がなくても毎回終了コード1になり、qwen mcp reconnect --all || alert を使うスクリプトが警報を出し続ける。
          writeStdoutLine(`- ${serverName}: Skipped - ${error.skipReason}`);
          continue;
        }
        failedCount++;
        const message = error instanceof Error ? error.message : String(error);
        writeStdoutLine(`✗ ${serverName}: Failed - ${message}`);
      }
    }
    writeStdoutLine('');
    writeStdoutLine(SESSION_SCOPE_NOTE);
  } finally {
    if (config) {
      await config.shutdown();
    }
  }

  // Per-server errors are caught and reported above; without this throw the
  // handler's `process.exit(exitCode)` never runs and `--all` exits 0 even
  // when some (or all) servers failed verification — the single-server path
  // exits 1 for the identical failure. Wrapper scripts running
  // `qwen mcp reconnect --all || alert` would never alert.
  // サーバー別のエラーはここに来る前に捕捉・報告する。
  // ここで例外を出さないとハンドラーの process.exit(exitCode) が呼ばれず、--all では一部またはすべての検証が失敗しても0で終了してしまう。
  // 単一サーバー指定の経路は同じ失敗で終了コード1になる。
  // 0で終了すると、qwen mcp reconnect --all || alert を実行するラッパースクリプトは決して警告を出さない。
  if (failedCount > 0) {
    throw createReconnectError(
      `Failed to reconnect ${failedCount} of ${serverNames.length} configured server(s).`,
    );
  }
}

export const reconnectCommand: CommandModule = {
  command: 'reconnect [server-name]',
  describe: 'Reconnect MCP server(s)',
  builder: (yargs) =>
    yargs
      .usage('Usage: qwen mcp reconnect [options] [server-name]')
      .positional('server-name', {
        describe: 'Name of the server to reconnect',
        type: 'string',
      })
      .option('all', {
        alias: 'a',
        describe: 'Reconnect all configured servers',
        type: 'boolean',
        default: false,
      })
      // 【補足】conflicts で「サーバー名と --all の同時指定」を禁止し、check で「どちらも無い」場合を拒否する。
      // yargs の check は検証失敗時に例外を投げると、そのメッセージを使用法とともに表示する。
      .conflicts('server-name', 'all')
      .check((argv) => {
        const serverName = argv['server-name'];
        const all = argv['all'];
        if (!serverName && !all) {
          throw new Error(
            'Please specify a server name or use --all to reconnect all servers.',
          );
        }
        return true;
      }),
  handler: async (argv) => {
    const serverName = argv['server-name'] as string | undefined;
    const all = argv['all'] as boolean;

    try {
      if (all) {
        await reconnectAllMcpServers();
      } else if (serverName) {
        await reconnectMcpServer(serverName);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 【補足】ReconnectError 以外（予期しない例外）では exitCode が undefined なので `?? 1` で 1 にする。
      const exitCode = (error as ReconnectError)?.exitCode ?? 1;
      writeStderrLine(message);
      process.exit(exitCode);
    }
  },
};
