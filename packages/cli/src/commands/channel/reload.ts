// 【補足】このファイルの役割: `qwen channel reload` コマンド。稼働中の `qwen serve` デーモンに
// HTTP で依頼し、デーモンが管理するチャネルワーカーを再起動させて settings.json を読み直させる。
// - SDK（@qwen-code/sdk/daemon の DaemonClient.reloadChannelWorker()）経由で
//   POST /workspace/channel/reload（serve/routes/workspace-channel-control.ts）を呼ぶ。
// - commands/channel.ts でサブコマンドとして登録される。
// - 結果（ワーカーの状態・チャネル一覧・起動失敗）を表示し、終了コード 0/1 でプロセスを終える。
import type { CommandModule } from 'yargs';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  QWEN_DAEMON_TOKEN_ENV,
  QWEN_DAEMON_URL_ENV,
  QWEN_SERVER_TOKEN_ENV,
} from '../../serve/channel-worker-env.js';
import {
  channelStartupFailureBody,
  formatChannelStartupFailures,
  safeChannelCommandErrorMessage,
  sanitizeChannelCommandValue,
} from './startup-failure-format.js';

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:4170';

// Structural subset of the SDK's DaemonChannelReloadResult. Kept local (like
// daemon-worker.ts's DaemonSdkLike) so this command doesn't take a static
// type dependency on the SDK subpath.
// SDK の DaemonChannelReloadResult から必要な構造だけを抜き出した型。
// daemon-worker.ts の DaemonSdkLike と同じく手元に定義し、このコマンドが SDK のサブパスの型に静的に依存しないようにする。
interface ChannelReloadResultLike {
  reloaded: boolean;
  worker: {
    state: string;
    channels: string[];
    pid?: number;
    restartCount?: number;
    error?: string;
    startupFailures?: unknown;
    startupFailuresTruncated?: unknown;
  };
}

interface DaemonClientLike {
  reloadChannelWorker(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<ChannelReloadResultLike>;
}

// 【補足】`new (opts) => DaemonClientLike` は「new で呼べるコンストラクター」の型。
// 動的 import したモジュールの DaemonClient クラスをこの形で受け取る。
interface DaemonSdkLike {
  DaemonClient: new (opts: {
    baseUrl: string;
    token?: string;
  }) => DaemonClientLike;
}

interface ReloadArgs {
  'daemon-url'?: string;
  token?: string;
  timeout?: number;
}

function resolveDaemonUrl(flag: string | undefined): string {
  // `||` (not `??`) so an empty flag or empty env var falls through to the
  // default rather than producing an unusable empty base URL.
  // 空のフラグや環境変数から無効な空のベース URL を作らず既定値を使うため、?? ではなく || を使う。
  return flag || process.env[QWEN_DAEMON_URL_ENV] || DEFAULT_DAEMON_URL;
}

// 【補足】認証トークンの優先順: --token → 環境変数 QWEN_SERVER_TOKEN（qwen serve のサーバートークン）→
// QWEN_DAEMON_TOKEN（serve がチャネルワーカーに渡すトークン。serve/channel-worker-env.ts で定義）。
// こちらは ?? なので、空文字列の指定も「明示的な値」として採用される。
function resolveToken(flag: string | undefined): string | undefined {
  return (
    flag ??
    process.env[QWEN_SERVER_TOKEN_ENV] ??
    process.env[QWEN_DAEMON_TOKEN_ENV]
  );
}

export const reloadCommand: CommandModule<unknown, ReloadArgs> = {
  command: 'reload',
  describe:
    'Reload the daemon-managed channel worker so it re-reads settings.json',
  builder: (yargs) =>
    yargs
      .option('daemon-url', {
        type: 'string',
        description: `Daemon base URL (default: $${QWEN_DAEMON_URL_ENV} or ${DEFAULT_DAEMON_URL})`,
      })
      .option('token', {
        type: 'string',
        description: `Bearer token (default: $${QWEN_SERVER_TOKEN_ENV} or $${QWEN_DAEMON_TOKEN_ENV})`,
      })
      .option('timeout', {
        type: 'number',
        description: 'Request timeout in milliseconds',
      }),
  handler: async (argv) => {
    const baseUrl = resolveDaemonUrl(argv['daemon-url']);
    const token = resolveToken(argv.token);

    // 【補足】SDK は動的 import（await import()）で必要になった時だけ読み込む。CLI 起動を軽くするため【推測】。
    // as unknown as は型チェックを迂回する二段キャスト。読み込み失敗時は exit(1)。
    let sdk: DaemonSdkLike;
    try {
      sdk = (await import('@qwen-code/sdk/daemon')) as unknown as DaemonSdkLike;
    } catch (err) {
      writeStderrLine(
        `[Channel] Failed to load daemon SDK: ${safeChannelCommandErrorMessage(err)}`,
      );
      process.exit(1);
    }

    const client = new sdk.DaemonClient({
      baseUrl,
      ...(token ? { token } : {}),
    });

    // 【補足】成功時は「state=..., channels=..., pid=...」形式の 1 行と、各チャネルの起動失敗行を標準出力へ。
    // 失敗時は接続先 URL（無害化済み）とエラー、エラー本文に含まれる起動失敗情報を標準エラーへ出す。
    try {
      const result = await client.reloadChannelWorker(
        argv.timeout !== undefined ? { timeoutMs: argv.timeout } : undefined,
      );
      const worker = result.worker;
      const parts = [
        `state=${worker.state}`,
        `channels=${worker.channels.join(', ') || 'none'}`,
        ...(worker.pid !== undefined ? [`pid=${worker.pid}`] : []),
        ...(worker.restartCount !== undefined
          ? [`restarts=${worker.restartCount}`]
          : []),
        ...(worker.error ? [`error=${worker.error}`] : []),
      ];
      writeStdoutLine(`[Channel] Reloaded (${parts.join(', ')}).`);
      for (const line of formatChannelStartupFailures(worker)) {
        writeStdoutLine(line);
      }
      process.exit(0);
    } catch (err) {
      const safeBaseUrl = sanitizeChannelCommandValue(baseUrl, 2048);
      writeStderrLine(
        `[Channel] Reload failed (${safeBaseUrl}): ${safeChannelCommandErrorMessage(err)}`,
      );
      for (const line of formatChannelStartupFailures(
        channelStartupFailureBody(err),
      )) {
        writeStderrLine(line);
      }
      process.exit(1);
    }
  },
};
