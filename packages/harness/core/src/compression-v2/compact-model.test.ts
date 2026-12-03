/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ensureCompactModelSelected()（./compact-model.ts）の単体テスト。
// この関数は「会話の要約（圧縮）にどのモデルを使うか」を一度だけ決め、その結果を
// input.modelResolution に書き込んでキャッシュする。PreCompact フック・要約リクエスト・
// リトライのすべてが同じ選択結果を使う（AGENTS.md「ModelProvider selection」参照）。
// 検証する主な性質:
//   - ModelProviderManager.select({ purpose: 'compact', ... }) の最終結果をそのまま使い、
//     既定値や設定を再マージしない（選択結果の config は既にマージ・調整済みのため）
//   - 同時呼び出し・リトライでも選択は 1 回だけ（Promise を共有）
//   - ホスト側アダプター（resolveCompactSelection）がある場合はそちらを使う
//   - 中断（AbortSignal）やセッションの認証主体の変化時は、古い選択を採用せず拒否する
import { describe, expect, it, vi } from 'vitest';
import { ensureCompactModelSelected } from './compact-model.js';
import type { CompressionPipelineInput } from './types.js';
import {
  testProviderModelResolution,
  testModelProviderManager,
} from './provider-test-helpers.js';

// 【補足】親（メインの会話）が使っているモデル 'parent-model' の設定（temperature 0.2、
// thinking 無効、effort high、ウィンドウ 128,000）を持つパイプライン入力を作る。
// getModelRequestIdentity は「どのアカウントでリクエストしているか」を表し、選択中に
// 変わったかどうかの検知に使われる。
function createInput(): CompressionPipelineInput {
  const manager = testModelProviderManager();
  return {
    modelResolution: testProviderModelResolution('parent-model', {
      sampling: { temperature: 0.2 },
      reasoning: {
        thinking: { type: 'disabled' },
        effort: 'high',
        preserve: false,
      },
      context: { contextWindow: 128_000 },
    }),
    modelProviderManager: manager,
    history: [],
    requestPrefixMessages: [],
    promptTokenCount: 0,
    promptId: 'prompt-1',
    force: true,
    trigger: 'manual',
    autoCompactTracking: { consecutiveFailures: 0 },
    config: {
      getModel: () => 'parent-model',
      getModelRequestIdentity: () => 'account-1',
      getSessionId: () => 'root-session-1',
      getModelProviderManager: () => manager,
      getWorkspaceContext: () => ({ getDirectories: () => ['/workspace'] }),
    } as unknown as CompressionPipelineInput['config'],
    target: 'main',
    rootSessionId: 'root-session-1',
    sessionScopeId: 'session-1',
  };
}

describe('ensureCompactModelSelected', () => {
  // 【補足】select() に purpose: 'compact'、親の選択結果、作業ディレクトリが渡され、その戻り値が
  // そのまま採用される（input.modelResolution も置き換わる）こと。一方で親の選択オブジェクト自体
  // （thinking 無効・temperature 0.2）は書き換えられないこと。getModelConfig による再マージもしない。
  it('uses the final same-model selection while preserving disabled thinking in the parent input', async () => {
    const input = createInput();
    const parent = input.modelResolution;
    const selected = testProviderModelResolution('parent-model', {
      sampling: { temperature: 0.8 },
      reasoning: { effort: 'low', thinking: { type: 'disabled' } },
      context: { contextWindow: 64_000 },
    });
    vi.mocked(input.modelProviderManager.select).mockResolvedValue(selected);
    expect(await ensureCompactModelSelected(input)).toBe(selected);
    expect(input.modelResolution).toBe(selected);
    expect(input.modelProviderManager.select).toHaveBeenCalledExactlyOnceWith({
      purpose: 'compact',
      parentSelection: parent,
      workdirs: ['/workspace'],
    });
    expect(parent.config.reasoning?.thinking).toEqual({ type: 'disabled' });
    expect(parent.config.sampling?.temperature).toBe(0.2);
    expect(input.modelProviderManager.getModelConfig).not.toHaveBeenCalled();
  });

  // 【補足】選択結果のモデル定義に defaultModelConfig（temperature 0.8）があっても、
  // それを config に重ねない。select() が返した config オブジェクトがそのまま使われること。
  it('does not merge model defaults or preferences over the manager final selection', async () => {
    const input = createInput();
    const target = testProviderModelResolution('routed-model', {
      reasoning: { effort: 'low' },
      context: { contextWindow: 64_000 },
    });
    const selected = {
      ...target,
      model: {
        ...target.model,
        defaultModelConfig: { sampling: { temperature: 0.8 } },
      },
    };
    vi.mocked(input.modelProviderManager.select).mockResolvedValue(selected);
    vi.mocked(input.modelProviderManager.getModelConfig).mockReturnValue({
      context: { contextWindow: 96_000 },
    });
    expect(await ensureCompactModelSelected(input)).toBe(selected);
    expect(input.modelResolution.config).toBe(target.config);
    expect(input.modelResolution.config.sampling).toBeUndefined();
    expect(input.modelProviderManager.getModelConfig).not.toHaveBeenCalled();
  });

  // 【補足】モデルキーが親と同じでもプロバイダー（source）が違えば別物なので、
  // 親の設定を流用せず選択結果の config を使うこと。
  it('does not reuse a parent snapshot solely because a different provider uses the same model key', async () => {
    const input = createInput();
    const target = testProviderModelResolution('parent-model', {
      context: { contextWindow: 64_000 },
    });
    const selected = {
      ...target,
      model: { ...target.model, source: 'another-provider' },
    };
    vi.mocked(input.modelProviderManager.select).mockResolvedValue(selected);
    expect(await ensureCompactModelSelected(input)).toBe(selected);
    expect(input.modelResolution.config).toBe(target.config);
  });

  // 【補足】1 回目の呼び出しが完了する前に 2 回目を呼ぶと同じ Promise が返り（toBe で同一性を確認）、
  // 完了後に再度呼んでも select() と通知コールバックはそれぞれ 1 回しか呼ばれないこと。
  // 並行処理での二重選択（コスト増・結果の食い違い）を防ぐためのキャッシュの検証。
  it('shares one selection across concurrent callers and retries and observes it once', async () => {
    const input = createInput();
    input.onCompactModelSelected = vi.fn();
    const first = ensureCompactModelSelected(input);
    expect(ensureCompactModelSelected(input)).toBe(first);
    await first;
    await ensureCompactModelSelected(input);
    expect(input.modelProviderManager.select).toHaveBeenCalledTimes(1);
    expect(input.onCompactModelSelected).toHaveBeenCalledTimes(1);
  });

  // 【補足】ホストが resolveCompactSelection アダプター（SDK のポリシー等）を提供していれば、
  // select() は呼ばずにアダプターの結果を使い、ポリシーラベル（課金・追跡用のタグ）と
  // 選択元（source: 'sdk-policy'）も input に反映すること。
  it('uses the policy adapter final selection and preserves its labels and source', async () => {
    const input = createInput();
    const selected = testProviderModelResolution('sdk-model', {
      reasoning: { effort: 'none', thinking: { type: 'disabled' } },
      sampling: { temperature: 0.6 },
    });
    const labels = { taskId: 'sdk-task', subTask: 'sdk-compact' };
    input.resolveCompactSelection = vi.fn(async () => ({
      selection: selected,
      policyLabels: labels,
      source: 'sdk-policy' as const,
    }));
    input.onCompactModelSelected = vi.fn();
    expect(await ensureCompactModelSelected(input)).toBe(selected);
    expect(input.policyLabels).toBe(labels);
    expect(input.compactModelSource).toBe('sdk-policy');
    expect(input.onCompactModelSelected).toHaveBeenCalledExactlyOnceWith(
      selected,
      'sdk-policy',
    );
    expect(input.resolveCompactSelection).toHaveBeenCalledTimes(1);
    expect(input.modelProviderManager.select).not.toHaveBeenCalled();
  });

  // 【補足】アダプターがラベルを返さなければ、親のポリシーラベルをそのまま維持すること。
  it('preserves parent policy labels when the adapter supplies none', async () => {
    const input = createInput();
    const labels = { taskId: 'parent-task' };
    input.policyLabels = labels;
    input.resolveCompactSelection = async () => ({
      selection: input.modelResolution,
    });
    await ensureCompactModelSelected(input);
    expect(input.policyLabels).toBe(labels);
  });

  // 【補足】アダプターが AbortSignal を無視していつまでも解決しない場合でも、
  //   1. abort() した時点で AbortError で拒否される（中断待ちで固まらない）
  //   2. その後アダプターが遅れて結果を返しても input.modelResolution は親のまま
  // であること。`let complete!:` の `!` は「後で必ず代入される」と型チェッカーに伝える
  // 明確な代入アサーション（definite assignment assertion）。
  it('rejects cancellation while an adapter ignores its signal without adopting a late selection', async () => {
    const input = createInput();
    const parent = input.modelResolution;
    const controller = new AbortController();
    input.abortSignal = controller.signal;
    let complete!: (value: { selection: typeof parent }) => void;
    input.resolveCompactSelection = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const pending = ensureCompactModelSelected(input);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    complete({ selection: testProviderModelResolution('late-model') });
    await Promise.resolve();
    expect(input.modelResolution).toBe(parent);
    expect(input.modelProviderManager.select).not.toHaveBeenCalled();
  });

  // 【補足】選択中にアカウント（リクエスト主体）が切り替わった場合、古いアカウント前提の
  // 選択結果を採用せず 'Session model changed' エラーで拒否すること。
  it('rejects a session identity change while selecting instead of adopting an obsolete selection', async () => {
    const input = createInput();
    const parent = input.modelResolution;
    let identity = 'account-1';
    input.config.getModelRequestIdentity = () => identity;
    vi.mocked(input.modelProviderManager.select).mockImplementation(
      async () => {
        identity = 'account-2';
        return testProviderModelResolution('obsolete-model');
      },
    );
    await expect(ensureCompactModelSelected(input)).rejects.toThrow(
      'Session model changed',
    );
    expect(input.modelResolution).toBe(parent);
  });
});
