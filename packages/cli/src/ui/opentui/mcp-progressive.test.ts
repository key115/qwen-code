/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-progressive.ts の startMcpProgressiveDiscovery() のテスト。
// MCP サーバーのツール探索が終わるたびに発行される `mcp-client-update` イベントを、
// MCP_BATCH_FLUSH_MS（16ms）単位でまとめて GeminiClient.setTools()（モデルへ渡すツール定義の再構築）を
// 1 回だけ呼ぶ、というバッチ処理（デバウンス）の挙動を検証する。
// 時間に依存する処理なので vi.useFakeTimers() で仮想時計を使い、待たずに確定的に検証している。

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { appEvents } from '../../utils/events.js';
import {
  startMcpProgressiveDiscovery,
  MCP_BATCH_FLUSH_MS,
} from './mcp-progressive.js';

// 【補足】本物の Config は巨大なので、テスト対象が使う getGeminiClient().setTools だけを持つ
// 最小オブジェクトを作り、`as unknown as Config` で型を合わせる（TypeScript の二段キャスト。
// Java のダウンキャストと違い実行時チェックは一切ない）。
function makeConfig(setTools: () => Promise<void>): Config {
  return {
    getGeminiClient: () => ({ setTools }),
  } as unknown as Config;
}

describe('startMcpProgressiveDiscovery', () => {
  // 【補足】appEvents はプロセス共有のイベントエミッターなので、前後のテストのリスナーが
  // 残っていると呼び出し回数が狂う。各テストの前後で全リスナーを外して独立性を保つ。
  beforeEach(() => {
    vi.useFakeTimers();
    appEvents.removeAllListeners('mcp-client-update');
  });

  afterEach(() => {
    vi.useRealTimers();
    appEvents.removeAllListeners('mcp-client-update');
  });

  // 【補足】短時間に 3 回イベントが来ても setTools は 1 回だけ（モデルへのツール更新をまとめる）。
  it('coalesces rapid updates into one setTools call', async () => {
    const setTools = vi.fn().mockResolvedValue(undefined);
    const dispose = startMcpProgressiveDiscovery(makeConfig(setTools));

    appEvents.emit('mcp-client-update', new Map());
    appEvents.emit('mcp-client-update', new Map());
    appEvents.emit('mcp-client-update', new Map());

    // Before the flush window nothing has run.
    // フラッシュ時間幅が経過する前は何も実行されていない。
    expect(setTools).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MCP_BATCH_FLUSH_MS);
    // 【補足】setTools は非同期（Promise）で呼ばれるため、マイクロタスクを 1 つ進めてから検証する。
    await Promise.resolve();
    expect(setTools).toHaveBeenCalledTimes(1);

    dispose();
  });

  // 【補足】1 回フラッシュした後も購読は続き、次のバッチでも再度 setTools が呼ばれることの確認
  // （1 回目で打ち止めになると、後から接続した MCP サーバーのツールがモデルに届かない）。
  it('flushes again for a later batch', async () => {
    const setTools = vi.fn().mockResolvedValue(undefined);
    const dispose = startMcpProgressiveDiscovery(makeConfig(setTools));

    appEvents.emit('mcp-client-update', new Map());
    vi.advanceTimersByTime(MCP_BATCH_FLUSH_MS);
    await Promise.resolve();
    expect(setTools).toHaveBeenCalledTimes(1);

    appEvents.emit('mcp-client-update', new Map());
    vi.advanceTimersByTime(MCP_BATCH_FLUSH_MS);
    await Promise.resolve();
    expect(setTools).toHaveBeenCalledTimes(2);

    dispose();
  });

  // 【補足】dispose()（後始末関数）を呼んだ後はイベントが来ても何もしない＝リスナー解除の確認。
  // 画面終了後に古い Config へ setTools が飛ぶのを防ぐため。
  it('stops emitting after dispose', async () => {
    const setTools = vi.fn().mockResolvedValue(undefined);
    const dispose = startMcpProgressiveDiscovery(makeConfig(setTools));
    dispose();

    appEvents.emit('mcp-client-update', new Map());
    vi.advanceTimersByTime(MCP_BATCH_FLUSH_MS * 3);
    await Promise.resolve();
    expect(setTools).not.toHaveBeenCalled();
  });

  // 【補足】setTools が reject（例外）しても未処理の Promise 拒否にせず、onError コールバックに渡す。
  // reject 後の catch ハンドラまで進めるため Promise.resolve() を 2 回 await している。
  it('routes setTools failures to the error sink', async () => {
    const onError = vi.fn();
    const setTools = vi.fn().mockRejectedValue(new Error('nope'));
    const dispose = startMcpProgressiveDiscovery(makeConfig(setTools), {
      onError,
    });

    appEvents.emit('mcp-client-update', new Map());
    vi.advanceTimersByTime(MCP_BATCH_FLUSH_MS);
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalled();

    dispose();
  });

  // 【補足】Config 未設定（undefined）でも落ちず、何もしない後始末関数を返すことの確認。
  it('returns a no-op disposer without a config', () => {
    const dispose = startMcpProgressiveDiscovery(undefined);
    expect(() => dispose()).not.toThrow();
  });
});
