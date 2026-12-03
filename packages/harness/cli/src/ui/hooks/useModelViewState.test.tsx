/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import {
  coreEvents,
  type Config,
  type Model,
  type ModelConfig,
  type ReasoningEffortLevel,
} from '@qwen-code/core';
import { useModelViewState } from './useModelViewState.js';

import { testListedModel } from '../../../../core/src/test-utils/listed-model.js';

// 【補足】このファイルの役割: useModelViewState.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// このフックは画面表示用の「現在のモデル名・推論強度（reasoning effort）・コンテキストウィンドウ長」を
// Config から読み取り、coreEvents の 'model-changed' / 'reasoning-effort-changed' /
// 'model-info-changed' イベントで更新する。/model コマンドでのモデル切替がフッター等に反映される仕組みの検証。

// 【補足】vi.hoisted() は vi.mock() より先に評価される変数を作るための仕組み。
// vi.mock のファクトリはファイル先頭に巻き上げ（hoist）られて実行されるため、
// 通常の const を参照すると未初期化エラーになる。useModel フック（ConfigContext）をこのモックに置き換える。

const { useModelMock } = vi.hoisted(() => ({
  useModelMock: vi.fn<() => Model | undefined>(),
}));
vi.mock('../contexts/ConfigContext.js', () => ({ useModel: useModelMock }));

// 【補足】@qwen-code/core の coreEvents（アプリ全体で共有するイベントバス）だけを差し替えるモック。
// on() で登録されたハンドラーを Map に保存し、テスト専用の _trigger(event, payload) で
// 任意のイベントを同期的に発火できるようにしている。本物の EventEmitter を使わないことで、
// 他のテストとの干渉を避けつつ「イベントが来たらフックの状態が変わるか」を確認できる。
// _trigger は Config 型に存在しないため、呼び出し側は @ts-expect-error で型エラーを抑止している。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal();
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    ...(actual as Record<string, unknown>),
    coreEvents: {
      ...((actual as Record<string, unknown>)['coreEvents'] as Record<
        string,
        unknown
      >),
      on: vi.fn((event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
      }),
      off: vi.fn((event: string) => {
        handlers.delete(event);
      }),
      _trigger: (event: string, payload: unknown) => {
        handlers.get(event)?.(payload);
      },
    },
  };
});

// 【補足】偽 Config の各値を上書きするためのオプション。省略時はモデル 'opus-4-7' で他は undefined。
// remaining/limit/resetTime はクォータ（利用上限）関連の値。
interface MakeConfigOpts {
  model?: string;
  reasoningEffort?: ReasoningEffortLevel;
  contextWindow?: number;
  remaining?: number;
  limit?: number;
  resetTime?: string;
}

// 【補足】偽 Config を作り、同時に useModel モックが対応するモデル情報を返すよう設定する。
// getModelProviderManager().getModelConfig() は推論強度とコンテキスト長を返す。
function makeConfig(opts: MakeConfigOpts = {}): Config {
  const listed = testListedModel(opts.model ?? 'opus-4-7');
  useModelMock.mockReturnValue(listed);
  const manager = {
    getModelConfig: vi.fn(
      (): ModelConfig => ({
        reasoning: { effort: opts.reasoningEffort },
        context: { contextWindow: opts.contextWindow },
      }),
    ),
  };
  return {
    getModel: vi.fn(() => opts.model ?? 'opus-4-7'),
    getSessionId: () => 'session-1',
    getModelProviderManager: () => manager,
    getQuotaRemaining: () => opts.remaining,
    getQuotaLimit: () => opts.limit,
    getQuotaResetTime: () => opts.resetTime,
  } as unknown as Config;
}

describe('useModelViewState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('initializes currentModel from config', async () => {
    const config = makeConfig({ model: 'opus-4-7' });
    const { result } = await renderHook(() => useModelViewState(config));
    expect(result.current.currentModel).toBe('opus-4-7');
  });

  it('initializes currentReasoningEffort from config', async () => {
    const config = makeConfig({ reasoningEffort: 'high' });
    const { result } = await renderHook(() => useModelViewState(config));
    expect(result.current.currentReasoningEffort).toBe('high');
  });

  // 【補足】'model-changed' イベント時は、イベントの payload ではなく config.getModel() を読み直すこと。
  // そのため先に getModel の戻り値を差し替えてからイベントを発火している。
  it('refreshes currentModel from config on ModelChanged', async () => {
    const config = makeConfig({ model: 'opus-4-7' });
    const { result } = await renderHook(() => useModelViewState(config));
    expect(result.current.currentModel).toBe('opus-4-7');

    (config.getModel as ReturnType<typeof vi.fn>).mockReturnValue('sonnet-4-6');
    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('model-changed', {
        model: 'sonnet-4-6',
        sessionId: 'session-1',
      });
    });

    expect(result.current.currentModel).toBe('sonnet-4-6');
  });

  // 【補足】'reasoning-effort-changed' イベントの値（'none'）がそのまま反映されること。
  it('updates currentReasoningEffort on ReasoningEffortChanged', async () => {
    const config = makeConfig();
    const { result } = await renderHook(() => useModelViewState(config));
    expect(result.current.currentReasoningEffort).toBeUndefined();

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('reasoning-effort-changed', {
        model: 'opus-4-7',
        reasoningEffort: 'none',
      });
    });

    expect(result.current.currentReasoningEffort).toBe('none');
  });

  // 【補足】'model-info-changed'（プロバイダー側のモデル設定更新）で getModelConfig を再取得し、
  // 推論強度とコンテキストウィンドウ長が新しい値になること。また、渡すモデルオブジェクトは
  // useModel が返したものと同一であること（mock.results で戻り値を追跡して比較）を確認する。
  it('refreshes provider preferences after model info changes', async () => {
    const config = makeConfig({
      model: 'performance',
      reasoningEffort: 'high',
      contextWindow: 272_000,
    });
    const { result } = await renderHook(() => useModelViewState(config));

    expect(result.current.currentReasoningEffort).toBe('high');
    expect(result.current.currentContextWindow).toBe(272_000);
    const model = useModelMock.mock.results[0]?.value;
    expect(
      config.getModelProviderManager().getModelConfig,
    ).toHaveBeenCalledWith(model);
    vi.mocked(config.getModelProviderManager().getModelConfig).mockReturnValue({
      reasoning: { effort: 'low' },
      context: { contextWindow: 128_000 },
    });

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('model-info-changed');
    });

    expect(result.current.currentReasoningEffort).toBe('low');
    expect(result.current.currentContextWindow).toBe(128_000);
    expect(useModelMock.mock.results.at(-1)?.value).toBe(model);
  });

  // 【補足】リモートセッションでは別プロセスのモデル名を画面に映す必要があるため、
  // 外部から直接モデル名を設定できる setCurrentModel が公開されていることを確認する。
  it('exposes setCurrentModel for external mirroring (remote session)', async () => {
    const config = makeConfig({ model: 'opus-4-7' });
    const { result } = await renderHook(() => useModelViewState(config));
    act(() => {
      result.current.setCurrentModel('haiku-4-5');
    });
    expect(result.current.currentModel).toBe('haiku-4-5');
  });
});
