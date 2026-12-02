// 【補足】このファイルの役割: `qwen channel status` コマンド。チャネルサービスの稼働状況を表示する。2 つのモードがある:
// 1. --daemon-url 指定時: `qwen serve` デーモンに SDK（DaemonClient.getChannelWorkerControl()）で問い合わせ、
//    有効/無効、選択中のチャネル、ワークスペースごとのワーカー状態と起動失敗を表示する。
// 2. 指定なし: ローカルの PID ファイル（pidfile.ts の readServiceInfo()）を読み、PID・稼働時間と、
//    セッション経路ファイルから数えたチャネルごとのセッション数を表で表示する。
// commands/channel.ts でサブコマンドとして登録される。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core';
import type { CommandModule } from 'yargs';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { readServiceInfo, type ServiceInfo } from './pidfile.js';
import type { SessionTarget } from '@qwen-code/channel-base';
import {
  QWEN_DAEMON_TOKEN_ENV,
  QWEN_SERVER_TOKEN_ENV,
} from '../../serve/channel-worker-env.js';
import {
  formatChannelStartupFailures,
  safeChannelCommandErrorMessage,
} from './startup-failure-format.js';

interface StatusArgs {
  'daemon-url'?: string;
  token?: string;
  timeout?: number;
}

// 【補足】sessions.json / routes.json の 1 エントリ（キーは会話を表す文字列、値がこの形）。
// target.channelName でどのチャネルのセッションかが分かる。
interface PersistedEntry {
  sessionId: string;
  target: SessionTarget;
  cwd: string;
}

// 【補足】起動時刻からの経過時間を「1d 2h 3m」「5m 10s」のような短い表記にする。
function formatUptime(startedAt: string): string {
  const ms = Date.now() - new Date(startedAt).getTime();
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d ${hours % 24}h ${minutes % 60}m`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * Standalone `qwen channel start` persists one shared sessions.json, while a
 * `qwen serve` worker persists routes per workspace under channels/daemon/.
 * A single-workspace serve pidfile carries no workspaceCwd, so enumerate that
 * directory instead of resolving a workspace.
 */
// 単独の qwen channel start は共通の sessions.json を1つだけ保存するが、qwen serve のワーカーは channels/daemon/ 配下にワークスペースごとの経路を保存する。
// 単一ワークスペースの serve の PID ファイルには workspaceCwd がないので、ワークスペースを解決せずこのディレクトリを列挙する。
function sessionRouteFiles(owner: ServiceInfo['owner']): string[] {
  const channelsDir = path.join(Storage.getGlobalQwenDir(), 'channels');
  if (owner !== 'serve') return [path.join(channelsDir, 'sessions.json')];
  const daemonDir = path.join(channelsDir, 'daemon');
  try {
    return readdirSync(daemonDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(daemonDir, entry.name, 'routes.json'));
  } catch {
    return [];
  }
}

export const statusCommand: CommandModule<unknown, StatusArgs> = {
  command: 'status',
  describe: 'Show channel service status',
  builder: (yargs) =>
    yargs
      .option('daemon-url', {
        type: 'string',
        description: 'Read channel state from the daemon at this URL',
      })
      .option('token', { type: 'string', description: 'Daemon bearer token' })
      .option('timeout', {
        type: 'number',
        description: 'Request timeout in milliseconds',
      }),
  handler: async (argv) => {
    // 【補足】デーモン問い合わせモード。SDK の戻り値型はこのファイル内にインラインで構造的に宣言している
    // （SDK への静的な型依存を避ける reload.ts と同じ方針）。
    if (argv['daemon-url']) {
      const token =
        argv.token ??
        process.env[QWEN_SERVER_TOKEN_ENV] ??
        process.env[QWEN_DAEMON_TOKEN_ENV];
      try {
        const sdk = (await import('@qwen-code/sdk/daemon')) as unknown as {
          DaemonClient: new (opts: { baseUrl: string; token?: string }) => {
            getChannelWorkerControl(opts?: { timeoutMs?: number }): Promise<{
              enabled: boolean;
              transition: string;
              selection: { mode: string; names?: string[] } | null;
              workers: Array<{
                workspaceCwd: string;
                state: string;
                channels: string[];
                pid?: number;
                startupFailures?: unknown;
                startupFailuresTruncated?: unknown;
              }>;
            }>;
          };
        };
        const client = new sdk.DaemonClient({
          baseUrl: argv['daemon-url'],
          ...(token ? { token } : {}),
        });
        const state = await client.getChannelWorkerControl(
          argv.timeout !== undefined ? { timeoutMs: argv.timeout } : undefined,
        );
        writeStdoutLine(
          `Daemon channels: ${state.enabled ? 'enabled' : 'disabled'} (${state.transition})`,
        );
        if (state.selection) {
          writeStdoutLine(
            `Selection:       ${
              state.selection.mode === 'all'
                ? 'all'
                : (state.selection.names ?? []).join(', ')
            }`,
          );
        }
        for (const worker of state.workers) {
          writeStdoutLine(
            `${worker.workspaceCwd}: ${worker.state}; channels=${worker.channels.join(', ') || 'none'}${
              worker.pid !== undefined ? `; pid=${worker.pid}` : ''
            }`,
          );
          for (const line of formatChannelStartupFailures(
            worker,
            worker.workspaceCwd,
          )) {
            writeStdoutLine(line);
          }
        }
        process.exit(0);
      } catch (error) {
        writeStderrLine(
          `Failed to read daemon channel status: ${safeChannelCommandErrorMessage(error)}`,
        );
        process.exit(1);
      }
      return;
    }
    // 【補足】ローカルモード。readServiceInfo() は生存確認済みの記録しか返さない（死んだ記録は null）。
    // 稼働時間は PID ファイルの startedAt から計算する。
    const info = readServiceInfo();

    if (!info) {
      writeStdoutLine('No channel service is running.');
      process.exit(0);
    }

    if (info.owner === 'serve') {
      writeStdoutLine(
        `Channel service: managed by qwen serve (PID ${info.pid})`,
      );
      if (info.workerPid !== undefined) {
        writeStdoutLine(`Worker PID:      ${info.workerPid}`);
      }
    } else {
      writeStdoutLine(`Channel service: running (PID ${info.pid})`);
    }
    writeStdoutLine(`Uptime:          ${formatUptime(info.startedAt)}`);
    writeStdoutLine('');

    // Read session data for per-channel counts
    // チャネルごとの件数を求めるためにセッションデータを読む。
    const sessionCounts = new Map<string, number>();
    for (const routeFile of sessionRouteFiles(info.owner)) {
      if (!existsSync(routeFile)) continue;
      try {
        // 【補足】JSON.parse の結果を型注釈で PersistedEntry として扱っているだけで、実行時の検証はしていない。
        // 形が違えば例外になり、下の catch で無視される。
        const entries: Record<string, PersistedEntry> = JSON.parse(
          readFileSync(routeFile, 'utf-8'),
        );
        for (const entry of Object.values(entries)) {
          const name = entry.target.channelName;
          sessionCounts.set(name, (sessionCounts.get(name) || 0) + 1);
        }
      } catch {
        // best-effort
        // 可能な範囲で処理する。
      }
    }

    // Table header
    // 表の見出し行。
    const nameWidth = Math.max(15, ...info.channels.map((c) => c.length + 2));
    writeStdoutLine(`${'Channel'.padEnd(nameWidth)}Sessions`);
    writeStdoutLine(`${'-'.repeat(nameWidth)}--------`);

    for (const name of info.channels) {
      const count = sessionCounts.get(name) || 0;
      writeStdoutLine(`${name.padEnd(nameWidth)}${count}`);
    }

    process.exit(0);
  },
};
