/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「管理対象（managed）経路」でチャネルを 1 つ起動する隠しサブコマンド
// （qwen channel managed-email / managed-dingtalk / managed-github / managed-wecom）の共通実装。
// - 呼び出し元: managed-email.ts / managed-dingtalk.ts / managed-github.ts / managed-wecom.ts が
//   createManagedChannelCommand() に仕様（spec）を渡してコマンドを生成し、commands/channel.ts が登録する。
// - 管理対象経路ではモデルをこのプロセスで動かさず、外部の「制御プレーン（control plane）」
//   （managed-channel-client.ts の HttpManagedChannelControlPlane）に HTTP で中継する。
// - 処理の流れ: 設定読み込み → チャネル種別チェック → 制御プレーン接続 → adapter.connect()
//   → SIGINT/SIGTERM を待つ → adapter.disconnect()。
import type { CommandModule } from 'yargs';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { HttpManagedChannelControlPlane } from './managed-channel-client.js';
import {
  loadChannelsConfig,
  parseConfiguredChannels,
  type ParsedChannel,
} from './runtime.js';

// #17173 R1-16: the managed email and DingTalk commands were near-verbatim
// copies. This holds the shared argument surface, control-plane wiring and
// connect → wait-for-signal → disconnect lifecycle; each provider supplies only
// its adapter factory and its user-facing strings.
// #17173 R1-16。
// 管理用のメールと DingTalk のコマンドがほぼ同じコードだったため、共通の引数、制御プレーンとの接続、接続してシグナルを待ってから切断する流れをここにまとめる。
// 各プロバイダーはアダプターの生成と利用者に表示する文面だけを渡す。

// 【補足】yargs が解析したコマンドライン引数の型。'control-plane' のようにハイフンを含むキーは
// TypeScript ではクォート付きプロパティ名で表す（Java のフィールド名とは違い任意の文字列キーが使える）。
// 'channel-id'?: の `?` は省略可能（undefined になり得る）を表す。
export interface ManagedChannelArgs {
  name: string;
  'control-plane': string;
  tenant: string;
  actor: string;
  workspace: string;
  'channel-id'?: string;
  'cwd-relative': string;
  cwd: string;
}

/** The lifecycle surface every managed adapter exposes to the command. */
// すべての管理対象アダプターがコマンドに提供するライフサイクル操作。
// 【補足】Java のインターフェースに近いが、TypeScript は構造的型付け（structural typing）なので
// implements を書かなくても同じ形のオブジェクトなら代入できる。generation は制御プレーンが認めた
// アカウント（登録）の世代番号（例: channel-email の managed-email-adapter.ts）で、接続前は undefined。
export interface ManagedChannelRuntime {
  readonly generation: number | undefined;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface ManagedChannelCommandSpec {
  /** The yargs command string, e.g. 'managed-dingtalk <name>'. */
  // yargs に登録するコマンド文字列。
  // 例は managed-dingtalk <name>。
  command: string;
  /** The configured channel type this command serves. */
  // このコマンドが扱う、設定上のチャネルの種類。
  // 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近く、この 4 つ以外の文字列は型エラーになる。
  adapterType: 'email' | 'dingtalk' | 'github' | 'wecom';
  /** Display label used in the type-refusal and running messages. */
  // チャネルの種類が合わない場合や実行中のメッセージに使う表示名。
  label: string;
  nameDescribe: string;
  cwdDescribe: string;
  /**
   * Builds the provider adapter. `cwd` is the raw `--cwd` argument (the proxy
   * resolution reads it), distinct from the resolved `channel.config.cwd`.
   */
  // プロバイダーのアダプターを作る。
  // cwd はプロキシの解決に使う --cwd 引数の生の値で、解決済みの channel.config.cwd とは区別する。
  createAdapter: (
    channel: ParsedChannel,
    controlPlane: HttpManagedChannelControlPlane,
    cwd: string,
  ) => ManagedChannelRuntime;
}

// 【補足】spec からプロバイダー別の yargs コマンド定義（CommandModule）を組み立てるファクトリー関数。
// describe: false にしてヘルプに表示しない（内部・実験用の隠しコマンド）。
export function createManagedChannelCommand(
  spec: ManagedChannelCommandSpec,
): CommandModule<unknown, ManagedChannelArgs> {
  return {
    command: spec.command,
    describe: false,
    builder: (yargs) =>
      yargs
        .positional('name', {
          type: 'string',
          demandOption: true,
          describe: spec.nameDescribe,
        })
        .option('control-plane', {
          type: 'string',
          demandOption: true,
          description:
            'Internal listener base URL of the managed control plane',
        })
        .option('tenant', {
          type: 'string',
          demandOption: true,
          description: 'Tenant the channel belongs to',
        })
        .option('actor', {
          type: 'string',
          demandOption: true,
          description: 'Actor that owns the Sessions the channel creates',
        })
        .option('workspace', {
          type: 'string',
          demandOption: true,
          description: 'Registered Workspace the channel Sessions bind to',
        })
        .option('channel-id', {
          type: 'string',
          description: 'Channel instance id (defaults to the channel name)',
        })
        .option('cwd-relative', {
          type: 'string',
          default: '.',
          description: 'Relative directory inside the Workspace',
        })
        .option('cwd', {
          type: 'string',
          default: process.cwd(),
          description: spec.cwdDescribe,
        }),
    handler: async (argv) => {
      // 【補足】runtime.ts の loadChannelsConfig() で settings.json の channels 設定を読み、
      // parseConfiguredChannels() で指定名のチャネル 1 件だけを解析する。配列の分割代入
      // （const [channel] = ...）で先頭要素を取り出している。
      const [channel] = await parseConfiguredChannels(
        loadChannelsConfig(argv.cwd),
        [argv.name],
        { defaultCwd: argv.cwd },
      );
      // 【補足】未設定のチャネル名なら parseConfiguredChannels() が例外を投げるので通常ここには来ないが、
      // ?.（オプショナルチェーン）により channel が undefined でも不一致として扱われる。英語の冠詞 a/an を表示名の先頭が母音かどうかで切り替えている。
      if (channel?.config['type'] !== spec.adapterType) {
        const article = /^[aeiou]/i.test(spec.label) ? 'an' : 'a';
        throw new Error(
          `Channel "${argv.name}" is not ${article} ${spec.label} channel; the managed path serves ${spec.label} only.`,
        );
      }
      // 【補足】--channel-id 省略時はチャネル名を ID に使う（?? は null/undefined のときだけ右辺を採用）。
      const controlPlane = new HttpManagedChannelControlPlane({
        baseUrl: argv['control-plane'],
        tenantId: argv.tenant,
        channelId: argv['channel-id'] ?? argv.name,
        actorId: argv.actor,
        workspaceId: argv.workspace,
        cwdRelative: argv['cwd-relative'],
      });
      const adapter = spec.createAdapter(channel, controlPlane, argv.cwd);
      await adapter.connect();
      writeStderrLine(
        `Managed ${spec.label} channel "${channel.name}" is running (generation ${adapter.generation}).`,
      );
      // 【補足】SIGINT（Ctrl+C）か SIGTERM を受け取るまで、ここで処理を止めて待つ。
      // 受信後はリスナーを外してから resolve し、その後 adapter.disconnect() で後片付けする。
      // Promise をシグナル待ちに使うのは Java の CountDownLatch.await() に似た使い方。
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          resolve();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
      await adapter.disconnect();
    },
  };
}
