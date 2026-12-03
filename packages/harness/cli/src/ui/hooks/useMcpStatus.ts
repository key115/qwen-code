/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import {
  type Config,
  coreEvents,
  MCPDiscoveryState,
  CoreEvent,
} from '@qwen-code/core';

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバー群の検出（discovery）状況を
// React の state として UI に公開するフック（hook）。
// - packages/harness/cli/src/ui/AppContainer.tsx から呼ばれ、isMcpReady は「MCP ツールを使えるか」
//   「キュー済み入力をセッションへ流してよいか」の判定に、needsAuthServerCount は
//   認証待ちサーバーの通知（useMcpAuthHeaderNotice）に使われる。
// - 値の更新はコア側の coreEvents（Node の EventEmitter 相当）が発火する McpClientUpdate イベント経由。
//   Java でいえば Observer パターンで、コンポーネントのアンマウント時にリスナーを外す。

// 【補足】useState に関数を渡す（lazy initializer）と初回レンダー時だけ実行される。
// getMcpClientManager() は MCP 未設定時に undefined を返しうるので、`?.`（オプショナルチェーン）と
// `??`（null/undefined のときの既定値）で安全に初期値を決めている。
export function useMcpStatus(config: Config) {
  const [discoveryState, setDiscoveryState] = useState<MCPDiscoveryState>(
    () =>
      config.getMcpClientManager()?.getDiscoveryState() ??
      MCPDiscoveryState.NOT_STARTED,
  );

  const [mcpServerCount, setMcpServerCount] = useState<number>(
    () => config.getMcpClientManager()?.getMcpServerCount() ?? 0,
  );

  const [needsAuthServerCount, setNeedsAuthServerCount] = useState<number>(
    () => config.getMcpClientManager()?.getNeedsAuthServerCount() ?? 0,
  );

  // 【補足】useEffect は描画後に副作用を実行し、戻り値の関数がクリーンアップ（購読解除）になる。
  // config が変わったら古いリスナーを外して新しく登録し直す。
  useEffect(() => {
    const onChange = () => {
      const manager = config.getMcpClientManager();
      if (manager) {
        setDiscoveryState(manager.getDiscoveryState());
        setMcpServerCount(manager.getMcpServerCount());
        setNeedsAuthServerCount(manager.getNeedsAuthServerCount());
      }
    };

    coreEvents.on(CoreEvent.McpClientUpdate, onChange);
    return () => {
      coreEvents.off(CoreEvent.McpClientUpdate, onChange);
    };
  }, [config]);

  // We are ready if discovery has completed, OR if it hasn't even started and there are no servers.
  // 検出が終わった場合、または検出がまだ始まっておらずサーバーもない場合は準備完了。
  const isMcpReady =
    discoveryState === MCPDiscoveryState.COMPLETED ||
    (discoveryState === MCPDiscoveryState.NOT_STARTED && mcpServerCount === 0);

  return {
    discoveryState,
    mcpServerCount,
    needsAuthServerCount,
    isMcpReady,
  };
}
