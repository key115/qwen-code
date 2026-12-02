/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンでチャネル（channel。Slack/GitHub/メール等の外部連携）を
// ホストする「ワークスペース所有者（workspace owner）」の数に上限を設け、超えたら専用エラーを投げる。
// 上限値 MAX_CHANNEL_CONTROL_WORKSPACES（25）は packages/acp-bridge/src/channel-control-timeouts.ts で定義。
// 主な呼び出し元: ./channel-worker-group.ts、./channel-worker-manager.ts、./run-qwen-serve.ts（起動時チェック）。

import { MAX_CHANNEL_CONTROL_WORKSPACES } from '@qwen-code/acp-bridge/channelControlTimeouts';

// 【補足】上限超過を表すエラー。`code` プロパティで機械判別でき、./routes/workspace-channel-management.ts
// では HTTP 409（Conflict）に対応付けられる。channel-worker-manager.ts では instanceof で他のエラーと区別する。
export class ChannelControlWorkspaceLimitError extends Error {
  readonly code = 'channel_control_workspace_limit_reached';

  constructor() {
    // Some call sites bound only the requested owner set, and the boot check
    // runs before any worker exists — so this message must not assert that
    // retained owners were counted, nor that stopping a worker can help.
    // 呼び出し元の中には要求された所有者集合だけを数えるものがあり、起動時チェックはワーカーが
    // 存在する前に走る — そのためこのメッセージは「保持中の所有者も数えた」とも
    // 「ワーカーを止めれば解決する」とも断言してはならない。
    super(
      `Channel control supports at most ${MAX_CHANNEL_CONTROL_WORKSPACES} workspace owners; ` +
        'a transition also counts owners retained for recovery. Narrow the channel ' +
        'selection or reduce the number of channel-owning workspaces; for a runtime ' +
        'transition at capacity, successfully stop the channels on an existing owner ' +
        'before enabling a new one.',
    );
    this.name = 'ChannelControlWorkspaceLimitError';
  }
}

// 【補足】渡されたワークスペースのパス（cwd）を Set で重複排除し、件数が上限を超えたら例外を投げる。
// Iterable<string> を受け取るので、配列でも Set でも Map のキーでも渡せる。
export function assertChannelControlWorkspaceCapacity(
  workspaceCwds: Iterable<string>,
): void {
  if (new Set(workspaceCwds).size > MAX_CHANNEL_CONTROL_WORKSPACES) {
    throw new ChannelControlWorkspaceLimitError();
  }
}
