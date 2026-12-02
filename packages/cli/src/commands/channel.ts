// 【補足】このファイルの役割: `qwen channel` コマンド（Telegram/DingTalk/WeCom/メール等の
// メッセージングチャネルと Qwen Code を接続する機能）の親コマンド定義。
// 実処理は packages/cli/src/commands/channel/ 配下の各サブコマンドにあり、ここでは
// yargs に登録するだけ。register-top-level-commands.ts から動的 import（遅延読み込み）される。
// 主なサブコマンド: start [name] / stop / status / reload / set <names..> /
// pairing list|approve / configure-weixin / daemon-worker（qwen serve が起動する内部用ワーカー）/
// managed-*（管理対象チャネルの内部用エントリ）。
import { commandMetadata } from './command-metadata.js';
import type { CommandModule, Argv } from 'yargs';
import { startCommand } from './channel/start.js';
import { stopCommand } from './channel/stop.js';
import { statusCommand } from './channel/status.js';
import { reloadCommand } from './channel/reload.js';
import { setCommand } from './channel/set.js';
import { daemonWorkerCommand } from './channel/daemon-worker.js';
import { managedEmailCommand } from './channel/managed-email.js';
import { managedDingtalkCommand } from './channel/managed-dingtalk.js';
import { managedGithubCommand } from './channel/managed-github.js';
import { managedWecomCommand } from './channel/managed-wecom.js';
import {
  pairingListCommand,
  pairingApproveCommand,
} from './channel/pairing.js';
import { configureWeixinCommand } from './channel/configure.js';

// 【補足】`qwen channel pairing ...` の中間コマンド。DM やグループからの接続要求（ペアリング）を
// 一覧表示・承認する。handler が空なのは、サブコマンド必須（demandCommand(1)）で
// 自身が直接実行されることはないため。
const pairingCommand: CommandModule = {
  command: 'pairing',
  describe: 'Manage DM and group pairing requests',
  builder: (yargs: Argv) =>
    yargs
      .command(pairingListCommand)
      .command(pairingApproveCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};

// 【補足】`...commandMetadata.channel` はスプレッド構文で command 名と describe を流し込む
// （Java でいえばフィールドのコピー）。メタデータを command-metadata.ts に集約しているのは、
// register-top-level-commands.ts が引数に "channel" を含まない起動ではこのモジュールを
// import せず、メタデータだけでヘルプ用のスタブコマンドを登録するため（起動の高速化）。
// .version(false) でサブコマンド階層に --version を出さないようにしている。
export const channelCommand: CommandModule = {
  ...commandMetadata.channel,
  builder: (yargs: Argv) =>
    yargs
      .command(startCommand)
      .command(daemonWorkerCommand)
      .command(managedEmailCommand)
      .command(managedDingtalkCommand)
      .command(managedGithubCommand)
      .command(managedWecomCommand)
      .command(stopCommand)
      .command(statusCommand)
      .command(reloadCommand)
      .command(setCommand)
      .command(pairingCommand)
      .command(configureWeixinCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};
