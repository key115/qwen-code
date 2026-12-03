/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MCP_DISCOVERY_WAIT_MS,
  waitForScriptMcpServers,
} from '../codemode/host.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: codemode/host.ts の waitForScriptMcpServers の単体テスト。
// codemode では LLM が書いたスクリプト（JavaScript）の中から `tools.mcp__<サーバー名>__<ツール名>(...)`
// の形で MCP（Model Context Protocol）サーバーのツールを呼ぶ。MCP サーバーは起動・ツール一覧取得
// （discovery）に時間がかかるため、スクリプト実行前に「必要なサーバーの discovery 完了」を待つ。
// 検証ポイント:
//   1. スクリプトが参照するサーバー名だけを抽出して待つ。MCP を使わないなら待たない。
//      searchTools(...) のようにどのサーバーが要るか分からない場合は全サーバー（undefined）を待つ。
//   2. 待ち時間には上限（MCP_DISCOVERY_WAIT_MS）があり、また中断（AbortSignal）でも待機をやめる。
//      応答しない MCP サーバーがあってもスクリプト実行が永久に止まらないようにするため。
describe('waiting for MCP discovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the servers a script references, or all of them for discovery', async () => {
    const whenDiscovered = vi.fn(async () => {});
    const config = {
      getMcpClientManager: () => ({ whenDiscovered }),
    } as unknown as Config;
    const signal = new AbortController().signal;
    await waitForScriptMcpServers(config, 'text(1);', signal);
    expect(whenDiscovered).not.toHaveBeenCalled();
    await waitForScriptMcpServers(
      config,
      'await tools.mcp__dev_docs__search({}); await tools["mcp__github__get_file"]({});',
      signal,
    );
    expect(whenDiscovered).toHaveBeenLastCalledWith(['dev_docs', 'github']);
    await waitForScriptMcpServers(config, 'await searchTools("x");', signal);
    expect(whenDiscovered).toHaveBeenLastCalledWith(undefined);
  });

  // 【補足】whenDiscovered を「永久に解決しない Promise」にして、応答しないサーバーを再現する。
  // vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTimeAsync で
  // 上限時間ぶん一瞬で時間を進める（実際に待たずにタイムアウト挙動を検証できる）。
  // 後半は AbortController.abort() で中断し、同じく待機が reject されずに終わることを確認する。
  it('stops waiting after the bound or when the script is cancelled', async () => {
    vi.useFakeTimers();
    const config = {
      getMcpClientManager: () => ({
        whenDiscovered: () => new Promise<void>(() => {}),
      }),
    } as unknown as Config;
    const bounded = waitForScriptMcpServers(
      config,
      'ALL_TOOLS',
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(MCP_DISCOVERY_WAIT_MS);
    await expect(bounded).resolves.toBeUndefined();
    const controller = new AbortController();
    const cancelled = waitForScriptMcpServers(config, 'ALL_TOOLS', controller.signal);
    controller.abort();
    await expect(cancelled).resolves.toBeUndefined();
  });
});
