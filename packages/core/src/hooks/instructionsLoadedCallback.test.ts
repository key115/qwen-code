/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createInstructionsLoadedCallback } from './instructionsLoadedCallback.js';
import type { HookSystem } from './hookSystem.js';

// 【補足】このファイルの役割: createInstructionsLoadedCallback（instructionsLoadedCallback.ts）の単体テスト。
// このコールバックは packages/core/src/config/config.ts でメモリ探索（QWEN.md / AGENTS.md 等の指示ファイル読み込み）
// の onInstructionsLoaded として渡され、ファイルが読み込まれるたびに InstructionsLoaded フックイベントを発火する。
// HookSystem は本物を使わず、必要な 2 メソッド（hasHooksForEvent / fireInstructionsLoadedEvent）だけを持つ
// オブジェクトを `as unknown as HookSystem` で型変換したスタブを渡している
// （TypeScript は構造的型付けなので、Java のようにインターフェース実装クラスを作る必要がない）。

describe('createInstructionsLoadedCallback', () => {
  // 【補足】通知の各項目（ファイルパス、メモリ種別、読み込み理由、起点/親ファイル）と中断シグナルが
  // そのまま fireInstructionsLoadedEvent の引数へ渡されることを検証。
  it('forwards instruction load metadata to the hook system', async () => {
    const fireInstructionsLoadedEvent = vi.fn().mockResolvedValue(undefined);
    const signal = new AbortController().signal;
    const callback = createInstructionsLoadedCallback(
      () =>
        ({
          hasHooksForEvent: vi.fn().mockReturnValue(true),
          fireInstructionsLoadedEvent,
        }) as unknown as HookSystem,
      signal,
    );

    await callback({
      filePath: '/repo/QWEN.md',
      memoryType: 'project',
      loadReason: 'include',
      triggerFilePath: '/repo/src/app.ts',
      parentFilePath: '/repo/AGENTS.md',
    });

    expect(fireInstructionsLoadedEvent).toHaveBeenCalledWith(
      '/repo/QWEN.md',
      'project',
      'include',
      {
        triggerFilePath: '/repo/src/app.ts',
        parentFilePath: '/repo/AGENTS.md',
      },
      signal,
    );
  });

  // 【補足】InstructionsLoaded のフックが未設定（hasHooksForEvent が false）なら発火しない高速経路を検証。
  it('skips firing when InstructionsLoaded hooks are not configured', async () => {
    const fireInstructionsLoadedEvent = vi.fn();
    const callback = createInstructionsLoadedCallback(
      () =>
        ({
          hasHooksForEvent: vi.fn().mockReturnValue(false),
          fireInstructionsLoadedEvent,
        }) as unknown as HookSystem,
    );

    await callback({
      filePath: '/repo/QWEN.md',
      memoryType: 'project',
      loadReason: 'session_start',
    });

    expect(fireInstructionsLoadedEvent).not.toHaveBeenCalled();
  });

  // 【補足】HookSystem がまだ無い（getter が undefined を返す）場合でも例外を出さず何もしないことを検証。
  it('does nothing when no hook system is available', async () => {
    const callback = createInstructionsLoadedCallback(() => undefined);

    await expect(
      callback({
        filePath: '/repo/QWEN.md',
        memoryType: 'project',
        loadReason: 'session_start',
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】フック実行のエラーはここでは握りつぶさず呼び出し元（メモリローダー側のラッパー）へ伝播することを検証。
  // エラーの扱い（無視するかどうか）は呼び出し元の責務という設計。
  it('propagates hook system errors to the memory loader wrapper', async () => {
    const error = new Error('hook failed');
    const callback = createInstructionsLoadedCallback(
      () =>
        ({
          hasHooksForEvent: vi.fn().mockReturnValue(true),
          fireInstructionsLoadedEvent: vi.fn().mockRejectedValue(error),
        }) as unknown as HookSystem,
    );

    await expect(
      callback({
        filePath: '/repo/QWEN.md',
        memoryType: 'project',
        loadReason: 'session_start',
      }),
    ).rejects.toThrow('hook failed');
  });
});
