/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { runLogger, type Config } from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import {
  buildMcpAuthNotice,
  shouldEnableMcpAuthHeaderNotice,
  useMcpAuthHeaderNotice,
} from './useMcpAuthHeaderNotice.js';

// 【補足】このファイルの役割: useMcpAuthHeaderNotice.ts の単体テスト。
// このフックは AppContainer.tsx から呼ばれ、「認証が必要な MCP サーバーが N 個ある」
// というヘッダー通知文字列を返す。MCP（Model Context Protocol）サーバーの初期化
// （config.waitForMcpInit()）が終わるまでは通知を出さない、という待ち合わせ挙動が主な検証対象。

// 【補足】外部から resolve/reject できる Promise（いわゆる Deferred）を作るヘルパー。
// MCP 初期化の完了・失敗のタイミングをテストから制御するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】waitForMcpInit だけを持つ最小限の偽 Config を作る。
// `as unknown as Config` は型チェックを回避する二段キャスト（テスト用の手抜きモック）。
function makeConfig(waitPromise: Promise<void>): Config {
  return {
    waitForMcpInit: vi.fn(() => waitPromise),
  } as unknown as Config;
}

// 【補足】act() の中で Promise を解決し、続く then/await の処理（マイクロタスク）を
// 1 回分進めてから React の状態更新を反映させるヘルパー。
async function settleDeferred(resolve: () => void): Promise<void> {
  await act(async () => {
    resolve();
    await Promise.resolve();
  });
}

// 【補足】通知文言の組み立て: 0 件なら null（通知なし）、1 件は単数形、2 件以上は複数形になること。
describe('buildMcpAuthNotice', () => {
  it('formats zero, singular, and plural server counts', () => {
    expect(buildMcpAuthNotice(0)).toBeNull();
    expect(buildMcpAuthNotice(1)).toBe(
      '1 MCP server needs authentication · run /mcp',
    );
    expect(buildMcpAuthNotice(2)).toBe(
      '2 MCP servers need authentication · run /mcp',
    );
  });
});

// 【補足】通知を有効にするかの判定。第 1 引数は通知機能自体の有効/無効、
// 第 2 引数はセッションバインディング（外部のセッション側が通知を担当する状態）の有無と思われる。
// 【推測】バインディングがある場合はローカル側で重複表示しないよう抑止する。
describe('shouldEnableMcpAuthHeaderNotice', () => {
  it('suppresses the local notice when a session binding is present', () => {
    expect(shouldEnableMcpAuthHeaderNotice(true, true)).toBe(false);
    expect(shouldEnableMcpAuthHeaderNotice(true, false)).toBe(true);
    expect(shouldEnableMcpAuthHeaderNotice(false, false)).toBe(false);
  });
});

describe('useMcpAuthHeaderNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】MCP 初期化完了前は null、完了後に通知文字列が返ることを確認する。
  // 初期化途中で件数が揺れて通知がチラつくのを防ぐための待ち合わせ。
  it('waits for the complete initial MCP batch before returning a notice', async () => {
    const deferred = createDeferred();
    const config = makeConfig(deferred.promise);
    const { result, unmount } = await renderHook(() =>
      useMcpAuthHeaderNotice(config, true, 1),
    );

    expect(result.current).toBeNull();

    await settleDeferred(deferred.resolve);

    expect(result.current).toBe(
      '1 MCP server needs authentication · run /mcp',
    );
    act(() => unmount());
  });

  // 【補足】第 2 引数（Config 初期化済みフラグ）が false の間は waitForMcpInit を呼ばず、
  // true になって再描画（rerender）された時点で初めて 1 回だけ呼ぶことを確認する。
  it('does not wait before config initialization', async () => {
    const deferred = createDeferred();
    const config = makeConfig(deferred.promise);
    const { result, rerender, unmount } = await renderHook(
      ({ initialized }: { initialized: boolean }) =>
        useMcpAuthHeaderNotice(config, initialized, 1),
      { initialProps: { initialized: false } },
    );

    expect(config.waitForMcpInit).not.toHaveBeenCalled();
    expect(result.current).toBeNull();

    rerender({ initialized: true });
    expect(config.waitForMcpInit).toHaveBeenCalledOnce();

    await settleDeferred(deferred.resolve);
    expect(result.current).toBe(
      '1 MCP server needs authentication · run /mcp',
    );
    act(() => unmount());
  });

  // 【補足】一度ゲートが開いた後は、件数（count）の変化に即座に追従し、
  // waitForMcpInit を再度呼ばない（1 回きり）ことを確認する。
  it('keeps the notice reactive after the initial gate opens', async () => {
    const deferred = createDeferred();
    const config = makeConfig(deferred.promise);
    const { result, rerender, unmount } = await renderHook(
      ({ count }: { count: number }) =>
        useMcpAuthHeaderNotice(config, true, count),
      { initialProps: { count: 2 } },
    );

    await settleDeferred(deferred.resolve);
    expect(result.current).toBe(
      '2 MCP servers need authentication · run /mcp',
    );

    rerender({ count: 1 });
    expect(result.current).toBe(
      '1 MCP server needs authentication · run /mcp',
    );

    rerender({ count: 0 });
    expect(result.current).toBeNull();
    expect(config.waitForMcpInit).toHaveBeenCalledOnce();
    act(() => unmount());
  });

  // 【補足】アンマウント後に Promise が解決しても状態更新しない（cancelled フラグ）ことを確認する。
  // 明示的な expect は無く、React の「アンマウント後の setState」警告や例外が出ないことが検証内容。
  it('does not update after the component unmounts', async () => {
    const deferred = createDeferred();
    const config = makeConfig(deferred.promise);
    const { unmount } = await renderHook(() =>
      useMcpAuthHeaderNotice(config, true, 1),
    );

    act(() => unmount());
    await settleDeferred(deferred.resolve);
  });

  // 【補足】waitForMcpInit が失敗（reject）した場合、runLogger.warn で警告を記録し、
  // 通知は出さない（null のまま）ことを確認する。vi.spyOn で本物の warn を差し替えて呼び出しを観測している。
  it('logs an unexpected MCP wait failure without showing a notice', async () => {
    const deferred = createDeferred();
    const config = makeConfig(deferred.promise);
    const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const { result, unmount } = await renderHook(() =>
      useMcpAuthHeaderNotice(config, true, 1),
    );

    await act(async () => {
      deferred.reject(new Error('wait failed'));
      await Promise.resolve();
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[MCP] Failed to initialize the authentication notice:',
      'wait failed',
    );
    expect(result.current).toBeNull();
    act(() => unmount());
  });
});
