/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 隠しサブコマンド `qwen channel managed-email <name>` の定義。
// 共通処理（引数定義・制御プレーン接続・シグナル待ち）は managed-channel-command.ts に任せ、
// ここではメール用アダプター（@qwen-code/channel-email の ManagedEmailAdapter）の生成方法だけを渡す。
// commands/channel.ts でサブコマンドとして登録される。
import {
  ManagedEmailAdapter,
  createManagedEmailDeps,
} from '@qwen-code/channel-email';
import { createManagedChannelCommand } from './managed-channel-command.js';

// H5b/H5c of #12827: the email reference adapter on the managed path. An
// experimental, explicitly selected entry: `qwen channel start` never picks
// it, and it drives no model — it routes inbound mail into bound Sessions
// through the control plane and sends the receipted replies back.
// #12827 の H5b/H5c。
// 管理対象経路で使うメールの参照アダプター。
// 明示的に選ぶ実験的な入口で、qwen channel start が自動で選ぶことはなく、モデルを動かすこともない。
// 受信メールを制御プレーン経由で登録先の Session に送り、受領確認付きの返信を返す。

export const managedEmailCommand = createManagedChannelCommand({
  command: 'managed-email <name>',
  adapterType: 'email',
  label: 'email',
  nameDescribe: 'The configured email channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution; must be the' +
    ' directory the Legacy path (daemon worker) resolves for the' +
    ' same channel, so one state directory and one lock serve the' +
    ' mailbox',
  createAdapter: (channel, controlPlane) =>
    new ManagedEmailAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      controlPlane,
      deps: createManagedEmailDeps(),
    }),
});
