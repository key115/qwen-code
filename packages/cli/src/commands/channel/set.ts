/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen channel set <names..>` コマンド。稼働中の `qwen serve` デーモンに対し、
// どのチャネルを動かすか（チャネル名の一覧、または "all"）を設定する。
// - SDK の DaemonClient.setChannelWorkerSelection() 経由で PUT /workspace/channel を呼ぶ。
// - 構成は reload.ts とほぼ同じ（URL/トークンの解決、SDK の動的 import、結果表示、exit コード）。
// - commands/channel.ts でサブコマンドとして登録される。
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

// 【補足】SDK の戻り値型のうち、このコマンドが使う部分だけを構造的に定義した型（reload.ts と同じ方針）。
// changed: 何か変わったか、replaced: 既存の選択を置き換えたか、partial: 要求したチャネルの一部しか接続できていないか
// （serve/channel-worker-manager.ts の ChannelWorkerSetResult 参照）。
interface ChannelSetResultLike {
  changed: boolean;
  replaced: boolean;
  partial: boolean;
  state: {
    transition: string;
    workers: Array<{
      workspaceCwd: string;
      state: string;
      channels: string[];
      pid?: number;
      startupFailures?: unknown;
      startupFailuresTruncated?: unknown;
    }>;
  };
}

interface DaemonClientLike {
  // 【補足】selection は判別可能なユニオン型（discriminated union）。mode の値でどちらの形かを区別する。
  setChannelWorkerSelection(
    selection: { mode: 'all' } | { mode: 'names'; names: string[] },
    opts?: { timeoutMs?: number },
  ): Promise<ChannelSetResultLike>;
}

interface DaemonSdkLike {
  DaemonClient: new (opts: {
    baseUrl: string;
    token?: string;
  }) => DaemonClientLike;
}

interface SetArgs {
  names?: string[];
  'daemon-url'?: string;
  token?: string;
  timeout?: number;
}

export const setCommand: CommandModule<unknown, SetArgs> = {
  command: 'set <names..>',
  describe: 'Set the channel selection for a running qwen serve daemon',
  builder: (yargs) =>
    yargs
      .positional('names', {
        type: 'string',
        array: true,
        demandOption: true,
        describe: 'Channel names, or the single value "all"',
      })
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
    // 【補足】名前の前後空白を除き、Set で重複排除して配列に戻し、空文字を除外する。
    // "all" は単独指定のときだけ有効（"all" と他の名前の混在はエラー）。
    // process.exit() の後の return は、テストで exit をモックした場合に処理を続けないためのもの【推測】。
    const names = [
      ...new Set((argv.names ?? []).map((name) => name.trim())),
    ].filter(Boolean);
    if (names.length === 0 || (names.includes('all') && names.length !== 1)) {
      writeStderrLine(
        '[Channel] Pass one or more channel names, or "all" by itself.',
      );
      process.exit(1);
      return;
    }
    const baseUrl =
      argv['daemon-url'] ||
      process.env[QWEN_DAEMON_URL_ENV] ||
      DEFAULT_DAEMON_URL;
    const token =
      argv.token ??
      process.env[QWEN_SERVER_TOKEN_ENV] ??
      process.env[QWEN_DAEMON_TOKEN_ENV];
    const selection =
      names[0] === 'all'
        ? ({ mode: 'all' } as const)
        : ({ mode: 'names', names } as const);
    let sdk: DaemonSdkLike;
    try {
      sdk = (await import('@qwen-code/sdk/daemon')) as unknown as DaemonSdkLike;
    } catch (error) {
      writeStderrLine(
        `[Channel] Failed to load daemon SDK: ${safeChannelCommandErrorMessage(error)}`,
      );
      process.exit(1);
      return;
    }
    try {
      const client = new sdk.DaemonClient({
        baseUrl,
        ...(token ? { token } : {}),
      });
      const result = await client.setChannelWorkerSelection(
        selection,
        argv.timeout !== undefined ? { timeoutMs: argv.timeout } : undefined,
      );
      // 【補足】結果を「ワークスペースのパス:チャネル,…」を ; で連結した 1 行にまとめ、
      // 続けてワーカーごとのチャネル起動失敗を出力する。
      const workers = result.state.workers
        .map(
          (worker) =>
            `${worker.workspaceCwd}:${worker.channels.join(',') || 'none'}`,
        )
        .join('; ');
      writeStdoutLine(
        `[Channel] Selection ${result.changed ? 'applied' : 'unchanged'} ` +
          `(replaced=${result.replaced}, partial=${result.partial}, workers=${workers || 'none'}).`,
      );
      for (const worker of result.state.workers) {
        for (const line of formatChannelStartupFailures(
          worker,
          worker.workspaceCwd,
        )) {
          writeStdoutLine(line);
        }
      }
      process.exit(0);
    } catch (error) {
      const safeBaseUrl = sanitizeChannelCommandValue(baseUrl, 2048);
      writeStderrLine(
        `[Channel] Set failed (${safeBaseUrl}): ${safeChannelCommandErrorMessage(error)}`,
      );
      for (const line of formatChannelStartupFailures(
        channelStartupFailureBody(error),
      )) {
        writeStderrLine(line);
      }
      process.exit(1);
    }
  },
};
