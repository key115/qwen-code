/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 隠しサブコマンド `qwen channel managed-wecom <name>` の定義。
// WeCom（企業微信、中国の業務チャット）用アダプター（@qwen-code/channel-wecom）の生成方法を
// managed-channel-command.ts の createManagedChannelCommand() に渡すだけの薄いファイル。
// commands/channel.ts でサブコマンドとして登録される。
import {
  ManagedWecomAdapter,
  createManagedWecomDeps,
} from '@qwen-code/channel-wecom';
import { createManagedChannelCommand } from './managed-channel-command.js';

// The WeCom intelligent-bot adapter on the managed path. An experimental,
// explicitly selected entry: `qwen channel start` never picks it, and it
// drives no model — it routes inbound bot messages into bound Sessions
// through the control plane and sends the receipted replies back. Both
// directions ride the SDK WebSocket, so there is no egress proxy to resolve
// (the Legacy WeCom channel has none either).
// 管理対象経路の WeCom インテリジェントボット用アダプター。
// 明示的に選ぶ実験的な入口で、qwen channel start から自動で選ばれず、モデルも動かさない。
// 受信したボットメッセージを制御プレーン経由で登録先の Session に送り、受領確認付きの返信を返す。
// 送受信とも SDK の WebSocket を使うので送信用プロキシの解決は不要。
// 従来の WeCom チャネルも同様。

export const managedWecomCommand = createManagedChannelCommand({
  command: 'managed-wecom <name>',
  adapterType: 'wecom',
  label: 'WeCom',
  nameDescribe: 'The configured WeCom channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution; the channel' +
    " config's own cwd (defaulting to this flag) scopes the managed" +
    ' state directory, so one state directory and one lock serialize' +
    ' the managed instances of this configured entry',
  createAdapter: (channel, controlPlane) =>
    new ManagedWecomAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      controlPlane,
      deps: createManagedWecomDeps(),
    }),
});
