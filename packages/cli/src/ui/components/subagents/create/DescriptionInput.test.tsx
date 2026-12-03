/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { subagentGenerator } from '@qwen-code/qwen-code-core';
import { renderWithProviders } from '../../../../test-utils/render.js';
import { DescriptionInput } from './DescriptionInput.js';
import type { CreationWizardState, WizardAction } from '../types.js';
import type { TextInputProps } from '../../shared/TextInput.js';

// 【補足】このファイルの役割: サブエージェント作成ウィザードのステップ 3（DescriptionInput.tsx）のテスト。
// ユーザーの説明文から LLM でサブエージェントを生成する処理について、
// 「アンマウント（画面から外される）時に進行中の生成を中断（abort）する」「アンマウント後に生成結果が
// 届いても状態を更新しない」「マウント中なら結果を保存して次ステップへ進む」ことを検証する。
// これがないと、ウィザードを閉じた後も LLM 呼び出しが走り続けたり、消えた画面に dispatch してしまう。
//
// 【補足】TextInput をモックし、渡された props（特に onSubmit）を捕まえておく。
// こうするとキー入力を模擬せずに、テストから直接 onSubmit('説明文') を呼んで「Enter で送信」を再現できる。
// vi.hoisted() は vi.mock() より先に評価される変数を作るための仕組み（vi.mock はファイル先頭に巻き上げられるため）。
const textInputMock = vi.hoisted(() => ({
  props: null as TextInputProps | null,
}));

vi.mock('../../shared/TextInput.js', () => ({
  TextInput: (props: TextInputProps) => {
    textInputMock.props = props;
    return null;
  },
}));

// 【補足】core パッケージの実物はそのまま使い、LLM を呼ぶ subagentGenerator だけをモック関数に差し替える。
// importActual で本物のモジュールを読み込み、スプレッド構文（...actual）で全エクスポートを引き継いでいる。
vi.mock('@qwen-code/qwen-code-core', async (importActual) => {
  const actual =
    await importActual<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    subagentGenerator: vi.fn(),
  };
});

// 【補足】ウィザードの状態の初期値。currentStep: 3 は説明入力ステップ、generationMethod: 'qwen' は LLM 生成モード。
const baseState: CreationWizardState = {
  currentStep: 3,
  location: 'project',
  generationMethod: 'qwen',
  userDescription: 'Review code changes',
  generatedSystemPrompt: '',
  generatedDescription: '',
  generatedName: '',
  selectedTools: [],
  color: 'blue',
  isGenerating: false,
  validationErrors: [],
  canProceed: true,
};

describe('DescriptionInput', () => {
  // 【補足】生成を始めていない状態でアンマウントしても例外が出ず、生成も dispatch も起きないこと。
  it('unmounts cleanly when no generation is in flight', () => {
    vi.clearAllMocks();
    const dispatch = vi.fn<(action: WizardAction) => void>();
    const onNext = vi.fn();
    let app!: ReturnType<typeof renderWithProviders>;

    act(() => {
      app = renderWithProviders(
        <DescriptionInput
          state={baseState}
          dispatch={dispatch}
          onNext={onNext}
          onPrevious={vi.fn()}
          onCancel={vi.fn()}
          config={{} as Config}
        />,
      );
    });

    expect(() => act(() => app.unmount())).not.toThrow();
    expect(subagentGenerator).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('aborts in-flight generation when unmounted', async () => {
    // 【補足】生成中にアンマウントすると、subagentGenerator() に渡した AbortSignal が aborted になること。
    // モックは決して解決しない Promise を返し、「生成が終わらないまま画面が閉じられた」状況を作る。
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(subagentGenerator).mockImplementation(
      async (_description, _config, signal) => {
        capturedSignal = signal;
        return new Promise(() => undefined);
      },
    );

    let app!: ReturnType<typeof renderWithProviders>;
    act(() => {
      app = renderWithProviders(
        <DescriptionInput
          state={baseState}
          dispatch={vi.fn<(action: WizardAction) => void>()}
          onNext={vi.fn()}
          onPrevious={vi.fn()}
          onCancel={vi.fn()}
          config={{} as Config}
        />,
      );
    });

    expect(textInputMock.props?.onSubmit).toBeDefined();

    await act(async () => {
      textInputMock.props?.onSubmit?.('Review code changes');
    });

    expect(capturedSignal?.aborted).toBe(false);

    act(() => {
      app.unmount();
    });

    expect(capturedSignal?.aborted).toBe(true);
  });

  it('does not advance when generation resolves after unmount', async () => {
    // 【補足】アンマウント後に生成が完了しても、SET_GENERATED_CONTENT の dispatch や onNext（次ステップへ）が
    // 呼ばれないこと。resolveGeneration に Promise の resolve を取り出しておき、好きなタイミングで完了させる。
    // `let x!: 型` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション（definite assignment）。
    let resolveGeneration!: (
      value: Awaited<ReturnType<typeof subagentGenerator>>,
    ) => void;
    vi.mocked(subagentGenerator).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGeneration = resolve;
        }),
    );
    const dispatch = vi.fn<(action: WizardAction) => void>();
    const onNext = vi.fn();

    let app!: ReturnType<typeof renderWithProviders>;
    act(() => {
      app = renderWithProviders(
        <DescriptionInput
          state={baseState}
          dispatch={dispatch}
          onNext={onNext}
          onPrevious={vi.fn()}
          onCancel={vi.fn()}
          config={{} as Config}
        />,
      );
    });

    act(() => {
      void textInputMock.props?.onSubmit?.('Review code changes');
    });
    act(() => {
      app.unmount();
    });
    await act(async () => {
      resolveGeneration({
        name: 'reviewer',
        description: 'Reviews code changes',
        systemPrompt: 'Review the code.',
      });
    });

    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SET_GENERATED_CONTENT' }),
    );
    expect(onNext).not.toHaveBeenCalled();
  });

  it('stores generated content and advances when generation resolves while mounted', async () => {
    // 【補足】正常系: マウント中に生成が完了すれば、生成結果を dispatch で保存し、onNext で次へ進むこと。
    let resolveGeneration!: (
      value: Awaited<ReturnType<typeof subagentGenerator>>,
    ) => void;
    vi.mocked(subagentGenerator).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGeneration = resolve;
        }),
    );
    const dispatch = vi.fn<(action: WizardAction) => void>();
    const onNext = vi.fn();

    act(() => {
      renderWithProviders(
        <DescriptionInput
          state={baseState}
          dispatch={dispatch}
          onNext={onNext}
          onPrevious={vi.fn()}
          onCancel={vi.fn()}
          config={{} as Config}
        />,
      );
    });

    act(() => {
      void textInputMock.props?.onSubmit?.('Review code changes');
    });
    await act(async () => {
      resolveGeneration({
        name: 'reviewer',
        description: 'Reviews code changes',
        systemPrompt: 'Review the code.',
      });
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: 'SET_GENERATED_CONTENT',
      name: 'reviewer',
      description: 'Reviews code changes',
      systemPrompt: 'Review the code.',
    });
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});
