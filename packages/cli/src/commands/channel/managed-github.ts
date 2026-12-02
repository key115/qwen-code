/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedGithubAdapter,
  createManagedGithubDeps,
} from '@qwen-code/channel-github';
import { loadSettings } from '../../config/settings.js';
import { resolveProxyUrl } from './proxy.js';
import { createManagedChannelCommand } from './managed-channel-command.js';

// H5f of #12827: the GitHub adapter on the managed path. An experimental,
// explicitly selected entry: `qwen channel start` never picks it, and it
// drives no model — it routes @mention comments into bound Sessions through
// the control plane and posts the receipted replies back to the thread.
// #12827 の H5f。
// 管理対象経路で使う GitHub アダプター。
// 明示的に選ぶ実験的な入口で、qwen channel start が自動で選ぶことはなく、モデルを動かすこともない。
// 自分宛ての @mention コメントを制御プレーン経由で登録先の Session に送り、受領確認付きの返信を元のスレッドへ投稿する。

export const managedGithubCommand = createManagedChannelCommand({
  command: 'managed-github <name>',
  adapterType: 'github',
  label: 'GitHub',
  nameDescribe: 'The configured GitHub channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution; it also scopes' +
    ' the managed state directory, so one state directory and one' +
    ' lock serialize the managed instances of this channel endpoint',
  createAdapter: (channel, controlPlane, cwd) => {
    // Resolve the egress proxy the same way the Legacy daemon worker does, so
    // a proxy-only deployment delivers replies instead of silently losing them
    // while inbound keeps working.
    // 従来のデーモンワーカーと同じ方法で送信用プロキシを解決する。
    // プロキシ必須の環境で受信だけが動き、返信を黙って失うことを防ぐ。
    const settings = loadSettings(cwd);
    const proxy = resolveProxyUrl(
      undefined,
      settings.merged.proxy as string | undefined,
    );
    return new ManagedGithubAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      // The pre-parse entry: parseChannelConfig injects policy defaults, so the
      // adapter judges an explicit groupPolicy / managed-policy choice on the
      // raw entry, not the fully-defaulted parse result.
      // 解析前のチャネル項目。
      // parseChannelConfig はポリシーの既定値を補うので、groupPolicy や管理用ポリシーが明示指定されたかは、既定値を補った後でなく生の項目で判断する。
      rawConfig: channel.rawConfig,
      controlPlane,
      deps: {
        ...createManagedGithubDeps(proxy),
        // PR-watch rides the same trusted channel surface; the client's
        // list/inject methods drive the bound-session proactive delivery.
        // PR 監視にも信頼済みチャネルの同じ経路を使う。
        // クライアントの一覧取得・送信メソッドが、登録先セッションへの能動的な配信を担う。
        prWatchControlPlane: controlPlane,
      },
    });
  },
});
