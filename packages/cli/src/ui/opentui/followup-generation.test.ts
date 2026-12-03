// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook-level tests for useFollowupSuggestionGeneration (U-7): the
 * streaming→idle edge trigger, ink's gate set, clear-on-turn-boundary, and
 * the suppressed-analytics / abort paths.
 *
 * 日本語
 * useFollowupSuggestionGeneration（U-7）のフック単位のテスト: ストリーミング中→待機（idle）への切り替わり（エッジ）での起動、
 * Ink 版と同じ生成条件（ゲート）の組み合わせ、ターンの区切りでの消去、抑制時の分析ログ（analytics）と中断（abort）の経路。
 */

// 【補足】このファイルの役割: followup-generation.ts の useFollowupSuggestionGeneration フックを検証する。
// このフックは、モデルの応答が終わった瞬間（streaming が true → false に変わったとき）に、
// 次にユーザーが送りそうなプロンプトの候補（フォローアップ提案。入力欄に薄く表示される「ゴースト」）を
// core の generatePromptSuggestion で LLM に生成させる。呼び出し元は start-opentui-ui.tsx。
// LLM 呼び出しは vi.mock でモック（generate）に差し替え、呼ばれたか・どの引数か・結果が公開されたかを確認する。
// 生成しない条件（エラー直後・ツール承認待ち・plan モード・非対話・SDK モード・設定で無効）や、
// 中断シグナル（AbortSignal）による生成のキャンセルもテストする。
import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import type { Config } from '@qwen-code/qwen-code-core';

// 【補足】generate = generatePromptSuggestion（提案生成）、log = logPromptSuggestion（分析ログ）、
// getHistoryTail = 会話履歴の末尾を取得する関数、それぞれのモック。
const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
  log: vi.fn(),
  getHistoryTail: vi.fn((): unknown[] => []),
}));

// 【補足】core パッケージのうち 2 関数だけをモックに差し替え、ApprovalMode などその他は本物を使う。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    generatePromptSuggestion: mocks.generate,
    logPromptSuggestion: mocks.log,
  };
});

import type { LoadedSettings } from '../../config/settings.js';
import type { LiveHistoryItem } from './live-session-model.js';
import {
  useFollowupSuggestionGeneration,
  type FollowupGenerationParams,
} from './followup-generation.js';
import type { WaitingCallInfo } from './live-session.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';

// 【補足】フックが参照する Config のメソッドだけを持つ偽物を作る。overrides で個別のメソッドを差し替えて条件を変える。
function buildConfig(overrides: Record<string, unknown> = {}): Config {
  return {
    isInteractive: () => true,
    getSdkMode: () => false,
    getApprovalMode: () => ApprovalMode.DEFAULT,
    getLlmClient: () => ({ getHistoryTail: mocks.getHistoryTail }),
    ...overrides,
  } as unknown as Config;
}

// 【補足】設定のバリエーション: 既定（空）・フォローアップ提案を無効化・キャッシュ共有を無効化。
const SETTINGS = { merged: {} } as unknown as LoadedSettings;
const DISABLED = {
  merged: { ui: { enableFollowupSuggestions: false } },
} as unknown as LoadedSettings;
const NO_CACHE_SHARING = {
  merged: { ui: { enableCacheSharing: false } },
} as unknown as LoadedSettings;

// 【補足】最後の履歴がエラーの状態、ツールの承認待ち（parked）呼び出しがある状態を表すテストデータ。
const ERROR_ITEMS = [
  { kind: 'error', id: '1', text: 'boom' },
] as unknown as readonly LiveHistoryItem[];

const PARKED_CALL = {
  callId: 'c1',
  name: 'test_tool',
  confirmationDetails: {},
} as unknown as WaitingCallInfo;

// 【補足】フックの引数の既定値（streaming: true ＝応答中）を作るヘルパー。rerender で streaming: false にするとエッジが起きる。
function props(overrides: Partial<FollowupGenerationParams> = {}) {
  return {
    config: buildConfig(),
    settings: SETTINGS,
    streaming: true,
    items: [],
    waitingCalls: [],
    ...overrides,
  } as FollowupGenerationParams;
}

function renderGeneration(initial: FollowupGenerationParams) {
  return renderHook(
    (next: FollowupGenerationParams) => useFollowupSuggestionGeneration(next),
    { initialProps: initial },
  );
}

describe('useFollowupSuggestionGeneration', () => {
  beforeEach(() => {
    mocks.generate.mockReset();
    mocks.log.mockReset();
    mocks.getHistoryTail.mockClear();
  });

  // 【補足】Mod（拡張モジュール）の起動完了（ready Promise）を待ってから生成すること。起動失敗・中断時は生成しない。
  // it.each は同じテストを引数違いで繰り返す vitest の機能（JUnit の @ParameterizedTest に相当）。
  it.each(['failed', 'ready', 'aborted'])(
    'respects Mod startup before generating a follow-up: %s',
    async (state) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const ready = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      void ready.catch(() => {});
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({ ready } as interactiveMods.InteractiveModSession);
      mocks.generate.mockResolvedValue({ suggestion: 'Run the tests' });
      const config = buildConfig();
      const { result, rerender, unmount } = renderGeneration(props({ config }));
      try {
        await act(async () => {
          rerender(props({ config, streaming: false }));
        });
        expect(mocks.generate).not.toHaveBeenCalled();
        await act(async () => {
          if (state === 'aborted') result.current.abortPromptSuggestion();
          if (state === 'failed') reject(new Error('Mod startup failed'));
          else resolve();
        });
        expect(mocks.generate).toHaveBeenCalledTimes(state === 'ready' ? 1 : 0);
        expect(result.current.promptSuggestion).toBe(
          state === 'ready' ? 'Run the tests' : null,
        );
      } finally {
        unmount();
        resolve();
        owner.mockRestore();
      }
    },
  );

  // 【補足】Mod の起動待ち中に中断・提案の破棄・アンマウントが起きたら、AbortSignal に付けたリスナーを外して待機を片付けること。
  // 片付けないと、後で ready が解決したときに不要な生成が走ったりリスナーがリーク（メモリ・処理の残留）したりする。
  it.each(['abort', 'dismiss', 'unmount'])(
    'cleans up the readiness wait on %s while Mods are still pending',
    async (action) => {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({ ready } as interactiveMods.InteractiveModSession);
      const addListener = vi.spyOn(AbortSignal.prototype, 'addEventListener');
      const removeListener = vi.spyOn(
        AbortSignal.prototype,
        'removeEventListener',
      );
      const config = buildConfig();
      const view = renderGeneration(props({ config }));
      try {
        await act(async () => {
          view.rerender(props({ config, streaming: false }));
        });
        await act(async () => {
          if (action === 'abort') view.result.current.abortPromptSuggestion();
          else if (action === 'dismiss')
            view.result.current.dismissPromptSuggestion();
          else view.unmount();
        });

        expect(removeListener).toHaveBeenCalledWith(
          'abort',
          expect.any(Function),
        );
        const [event, listener] = removeListener.mock.calls[0];
        expect(addListener).toHaveBeenCalledWith(event, listener, {
          once: true,
        });
        expect(mocks.generate).not.toHaveBeenCalled();
        expect(mocks.getHistoryTail).not.toHaveBeenCalled();
        await act(async () => {
          release();
        });
        expect(mocks.generate).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        release();
        owner.mockRestore();
        addListener.mockRestore();
        removeListener.mockRestore();
      }
    },
  );

  // 【補足】基本動作: 応答終了のエッジで 1 回生成し、提案を公開する。履歴末尾 40 件を取得し、キャッシュ共有は既定で有効。
  it('generates on the streaming→idle edge and publishes the suggestion', async () => {
    mocks.generate.mockResolvedValue({ suggestion: 'Run the tests' });
    const config = buildConfig();
    const { result, rerender } = renderGeneration(props({ config }));

    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(mocks.generate.mock.calls[0][3]).toEqual({
      enableCacheSharing: true,
    });
    expect(mocks.getHistoryTail).toHaveBeenCalledWith(40, true);
    expect(result.current.promptSuggestion).toBe('Run the tests');
  });

  // 【補足】設定 enableCacheSharing=false がそのまま生成関数に渡ること（プロンプトキャッシュを本体の会話と共有しない）。
  it('passes an explicit enableCacheSharing=false through', async () => {
    mocks.generate.mockResolvedValue({ suggestion: null });
    const config = buildConfig();
    const { rerender } = renderGeneration(
      props({ config, settings: NO_CACHE_SHARING }),
    );
    await act(async () => {
      rerender(props({ config, settings: NO_CACHE_SHARING, streaming: false }));
    });
    expect(mocks.generate.mock.calls[0][3]).toEqual({
      enableCacheSharing: false,
    });
  });

  // 【補足】最初から待機状態でマウントしただけ（エッジなし）では生成しない。
  it('does not generate on mount without an edge', async () => {
    renderGeneration(props({ streaming: false }));
    await act(async () => {});
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  // 【補足】Ink 版と同じ「生成しない条件」を列挙して 1 つずつ確認する。
  it.each([
    ['an error as the last item', { items: ERROR_ITEMS }],
    ['parked confirmations', { waitingCalls: [PARKED_CALL] }],
    [
      'plan mode',
      { config: buildConfig({ getApprovalMode: () => ApprovalMode.PLAN }) },
    ],
    [
      'non-interactive mode',
      { config: buildConfig({ isInteractive: () => false }) },
    ],
    ['sdk mode', { config: buildConfig({ getSdkMode: () => 'sdk' }) }],
  ] as ReadonlyArray<[string, Partial<FollowupGenerationParams>]>)(
    'skips generation with %s',
    async (_label, overrides) => {
      const { rerender } = renderGeneration(props(overrides));
      await act(async () => {
        rerender(props({ ...overrides, streaming: false }));
      });
      expect(mocks.generate).not.toHaveBeenCalled();
    },
  );

  // 【補足】設定で無効化されていれば生成せず、提案も null のまま。
  it('disabled by settings never generates and clears on edges', async () => {
    const config = buildConfig();
    const { result, rerender } = renderGeneration(
      props({ config, settings: DISABLED }),
    );
    await act(async () => {
      rerender(props({ config, settings: DISABLED, streaming: false }));
    });
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(result.current.promptSuggestion).toBeNull();
  });

  it('clears the suggestion when the setting is flipped off in place (R1-15)', async () => {
    mocks.generate.mockResolvedValue({ suggestion: 'Run the tests' });
    const config = buildConfig();
    // LoadedSettings.setValue mutates `merged` in place — the same object
    // identity, so the effect must be keyed on the flattened value, not the
    // settings object. Keep every other dep identity-stable across the
    // rerender or the test passes for the wrong reason.
    // 日本語
    // LoadedSettings.setValue は `merged` をその場で書き換える（オブジェクトの同一性は変わらない）。そのため
    // エフェクトの依存は設定オブジェクトではなく、取り出した値にしておく必要がある。他の依存値も再レンダー間で
    // 同一に保たないと、このテストが間違った理由で通ってしまう。
    const settings = { merged: {} } as unknown as LoadedSettings;
    const items: readonly LiveHistoryItem[] = [];
    const waitingCalls: readonly WaitingCallInfo[] = [];
    const { result, rerender } = renderGeneration(
      props({ config, settings, items, waitingCalls }),
    );
    await act(async () => {
      rerender(
        props({ config, settings, streaming: false, items, waitingCalls }),
      );
    });
    expect(result.current.promptSuggestion).toBe('Run the tests');

    (settings as { merged: { ui?: object } }).merged.ui = {
      enableFollowupSuggestions: false,
    };
    await act(async () => {
      rerender(
        props({ config, settings, streaming: false, items, waitingCalls }),
      );
    });
    expect(result.current.promptSuggestion).toBeNull();
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  // 【補足】新しいターン（streaming が再び true）が始まったら、前回の提案を消す。
  it('clears the suggestion when a new turn starts', async () => {
    mocks.generate.mockResolvedValue({ suggestion: 'Run the tests' });
    const config = buildConfig();
    const { result, rerender } = renderGeneration(props({ config }));

    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    expect(result.current.promptSuggestion).toBe('Run the tests');

    await act(async () => {
      rerender(props({ config, streaming: true }));
    });
    expect(result.current.promptSuggestion).toBeNull();
  });

  // 【補足】提案がフィルターで抑制された場合（会話が始まったばかり等）、その理由付きで「suppressed」として分析ログを記録する。
  it('logs suppressed analytics with the filter reason', async () => {
    mocks.generate.mockResolvedValue({
      suggestion: null,
      filterReason: 'early_conversation',
    });
    const config = buildConfig();
    const { rerender } = renderGeneration(props({ config }));
    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    await act(async () => {});
    expect(mocks.log).toHaveBeenCalledTimes(1);
    const event = mocks.log.mock.calls[0][1];
    expect(event.outcome).toBe('suppressed');
    expect(event.reason).toBe('early_conversation');
  });

  // 【補足】生成中にアンマウントされたら、生成関数に渡した AbortSignal が中断状態になること（不要な LLM 呼び出しを止める）。
  // new Promise(() => {}) は永遠に解決しない Promise で、「生成中のまま」を再現している。
  it('aborts in-flight generation on unmount', async () => {
    let captured: AbortSignal | undefined;
    mocks.generate.mockImplementation(
      (_config: unknown, _history: unknown, signal: AbortSignal) => {
        captured = signal;
        return new Promise(() => {});
      },
    );
    const config = buildConfig();
    const view = renderGeneration(props({ config }));
    await act(async () => {
      view.rerender(props({ config, streaming: false }));
    });
    view.unmount();
    expect(captured?.aborted).toBe(true);
  });

  // R2-2: typing over the ghost must abort (ink AppContainer parity), not
  // clear — abort leaves the suggestion restorable after type-then-delete.
  // 日本語
  // R2-2: ゴースト表示の上から文字を打ったら、消去ではなく中断にしなければならない（Ink 版 AppContainer と同じ）。
  // 中断なら、文字を打ってから消したときに提案を再び表示できる。
  it('abortPromptSuggestion leaves the published suggestion set', async () => {
    mocks.generate.mockResolvedValue({ suggestion: 'Run the tests' });
    const config = buildConfig();
    const { result, rerender } = renderGeneration(props({ config }));
    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    expect(result.current.promptSuggestion).toBe('Run the tests');
    act(() => result.current.abortPromptSuggestion());
    expect(result.current.promptSuggestion).toBe('Run the tests');
  });

  it('abortPromptSuggestion aborts the in-flight generation', async () => {
    let captured: AbortSignal | undefined;
    mocks.generate.mockImplementation(
      (_config: unknown, _history: unknown, signal: AbortSignal) => {
        captured = signal;
        return new Promise(() => {});
      },
    );
    const config = buildConfig();
    const { result, rerender } = renderGeneration(props({ config }));
    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    act(() => result.current.abortPromptSuggestion());
    expect(captured?.aborted).toBe(true);
  });

  // 【補足】dismiss（破棄）は公開済みの提案を消し、生成中なら中断もする。abort との違いは提案を残すかどうか。
  it('dismissPromptSuggestion clears the published suggestion', async () => {
    mocks.generate.mockResolvedValue({ suggestion: 'Run the tests' });
    const config = buildConfig();
    const { result, rerender } = renderGeneration(props({ config }));
    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    expect(result.current.promptSuggestion).toBe('Run the tests');
    act(() => result.current.dismissPromptSuggestion());
    expect(result.current.promptSuggestion).toBeNull();
  });

  it('dismissPromptSuggestion aborts the in-flight generation', async () => {
    let captured: AbortSignal | undefined;
    mocks.generate.mockImplementation(
      (_config: unknown, _history: unknown, signal: AbortSignal) => {
        captured = signal;
        return new Promise(() => {});
      },
    );
    const config = buildConfig();
    const { result, rerender } = renderGeneration(props({ config }));
    await act(async () => {
      rerender(props({ config, streaming: false }));
    });
    act(() => result.current.dismissPromptSuggestion());
    expect(captured?.aborted).toBe(true);
  });
});
