/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: stdio 型 MCP サーバー用のコネクター。設定された command/args で
// 子プロセスを起動し、その標準入出力（stdin/stdout）越しに JSON-RPC で通信するトランスポートを作る。
// - 生成元: ./defaultConnectorMap.ts（'stdio' と、xcode 用ラッパーの内側）。
// - 起動前に (1) 信頼済みフォルダーかの確認、(2) 環境変数のサニタイズ（秘密情報の除去）、
//   (3) 設定中の ${VAR} 展開、(4) シェルプレフィックスの付与 を行う。
// - 作ったトランスポートは ./transport/requestContext.ts でラップされ、リクエストに
//   コンテキスト用の _meta が付与される。
import { StdioClientTransport  } from '@modelcontextprotocol/client/stdio';
import type { Transport  } from '@modelcontextprotocol/client';
import {
  CLI_IDENTIFICATION_ENV_VAR,
  CLI_IDENTIFICATION_ENV_VAR_VALUE,
} from '../../services/shellExecutionService.js';
import { sanitizeEnvironment } from '../../services/environmentSanitization.js';
import { expandMcpEnvVars } from '../mcpEnvExpansion.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  applyStdioShellPrefix,
  resolveShellPrefix,
} from '../../utils/shell/shellPrefix.js';
import { getPluginEnvironment } from './transport/support.js';
import { withRequestContextMetaTransport } from './transport/requestContext.js';
import type {
  McpConnectOutcome,
  McpConnectRequest,
  McpConnector,
  McpConnectorContext,
} from './types.js';

/**
 * stdio connector: spawns the server process. Owns the trust-folder check, the
 * environment sanitization that keeps host secrets out of the child, and the
 * shell prefix.
 *
 * 日本語
 * stdio コネクター: サーバープロセスを起動する。信頼済みフォルダー（trust folder）の確認、
 * ホストの秘密情報を子プロセスに渡さないための環境変数サニタイズ、シェルプレフィックスの
 * 付与を担当する。
 */
export class StdioMcpConnector implements McpConnector {
  async connect(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome> {
    return {
      transport: await buildStdioTransport(request, ctx),
    };
  }
}

async function buildStdioTransport(  request: McpConnectRequest,
  ctx: McpConnectorContext,
): Promise<Transport> {
  {
    const { serverName, config } = request;
    const cliConfig = ctx.cliConfig;
    // 【補足】任意コマンドを実行できてしまうため、信頼されていないフォルダーの設定からは起動しない。
    // ただし scope が 'dynamic'（実行時にプログラムから登録されたサーバー）は対象外。
    if (!cliConfig.isTrustedFolder() && config.scope !== 'dynamic') {
      throw new Error(
        `MCP server '${serverName}' uses stdio transport but current folder is not trusted. Trust this folder to enable it.`,
      );
    }
    const pluginEnv = getPluginEnvironment(config.plugin);
    // 【補足】${VAR} 展開に使う環境 = 現プロセスの環境変数 + プラグイン固有の環境変数（後勝ち）。
    // `{ ...a, ...b }` はスプレッド構文によるオブジェクトのマージ（Java の Map.putAll を順に行うイメージ）。
    const expansionEnv = { ...process.env, ...pluginEnv };

    // Sanitize the base process environment so system-wide secrets do not leak
    // into a server the user merely configured.
    // 日本語: ユーザーが設定しただけのサーバーにシステム全体の秘密情報が漏れないよう、
    // ベースとなるプロセス環境変数をサニタイズ（除去・伏せ字化）する。
    const sanitizedEnv = sanitizeEnvironment(expansionEnv, {
      ...cliConfig.sanitizationConfig,
      enableEnvironmentVariableRedaction: true,
    });

    // 【補足】子プロセスに渡す最終的な環境変数を組み立てる。優先順位（後勝ち）:
    //   1. CLI 識別用の変数（Qwen Code から起動されたことを子に知らせる）
    //   2. プラグイン環境変数
    //   3. サニタイズ済みのプロセス環境変数
    //   4. サーバー設定の `env`（${VAR} を展開してから設定。最優先）
    const finalEnv: Record<string, string> = {
      [CLI_IDENTIFICATION_ENV_VAR]: CLI_IDENTIFICATION_ENV_VAR_VALUE,
      ...pluginEnv,
    };
    for (const [key, value] of Object.entries(sanitizedEnv)) {
      if (value !== undefined) {
        finalEnv[key] = value;
      }
    }

    if (config.env) {
      for (const [key, value] of Object.entries(config.env)) {
        finalEnv[key] = expandMcpEnvVars(value, expansionEnv);
      }
    }

    // The host may pass its bundled runtime as an environment variable
    // (`${QODER_NODE_RUNTIME}`), which must reach the executable path too.
    // 日本語: ホストが同梱ランタイムの場所を環境変数（`${QODER_NODE_RUNTIME}` など）で渡すことが
    // あるため、実行ファイルのパス（command）にも展開を適用する。
    // 【補足】`config.command!` の `!` は非 null アサーション（stdio 型なら command は必ずある前提）。
    const command = expandMcpEnvVars(config.command!, expansionEnv);
    const originalArgs = config.args ?? [];
    const prefix = resolveShellPrefix();
    const launchConfig = prefix
      ? applyStdioShellPrefix(command, originalArgs, prefix)
      : { command, args: originalArgs };

    // 【補足】stderr: 'pipe' にすると子プロセスの標準エラーを親が読み取れる
    // （デバッグ時は下の attachStderrLogging() でログへ流す）。
    const transport = withRequestContextMetaTransport(
      new StdioClientTransport({
        command: launchConfig.command,
        args: launchConfig.args,
        env: finalEnv,
        cwd: config.cwd,
        stderr: 'pipe',
      }),
    );

    runLogger.log(
      `[mcp] stdio spawn prepared server=${serverName} command=${launchConfig.command} args=${launchConfig.args.length} cwd=${config.cwd ? 'configured' : 'inherit'} envKeys=${Object.keys(finalEnv).length} shellPrefix=${prefix ? 'yes' : 'no'}`,
    );

    if (ctx.debugMode) {
      attachStderrLogging(serverName, transport);
    }
    return transport;
  }
}

// 【補足】デバッグモード時のみ、MCP サーバーの標準エラー出力をデバッグログへ流す。
// サーバー側の起動失敗などを調べるため。withRequestContextMetaTransport() は同じオブジェクトの
// send を差し替えるだけなので、ラップ後も `instanceof StdioClientTransport` は成立する。
function attachStderrLogging(serverName: string, transport: Transport): void {
  if (transport instanceof StdioClientTransport && transport.stderr) {
    transport.stderr.on('data', (data) => {
      runLogger.debug(
        `[DEBUG] [MCP STDERR (${serverName})]: `,
        data.toString().trim(),
      );
    });
  }
}
