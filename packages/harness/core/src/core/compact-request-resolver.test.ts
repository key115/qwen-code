/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: compact-request-resolver.ts の createCompactRequestResolver() を検証するテスト。
// このリゾルバーは「会話圧縮（compaction。長い履歴を要約してコンテキストを空ける処理）に使うモデル」を決め、
// 結果を圧縮パイプライン（compression-v2）が使う CompressionRequestModel 形式に変換する。
// 本番では packages/harness/core/src/event-bus/llm/request-preparation.ts から呼ばれる。
// ここでは次の点を確認する:
//   1. ルーター（モデル選択器）の結果が正しく CompressionRequestModel に写像されるか
//   2. 結果がメモ化（1 回だけ選択して使い回し）されるか
//   3. 失敗時に「親モデルへ降格するケース」と「例外をそのまま投げるケース」の区別が正しいか
import { withTestSelection } from '../test-utils/request-model.js';
import {
  fixedSelection,
  policySelection,
} from '../test-utils/request-model.js';
import { testModelResolution } from '../test-utils/model-resolution.js';

import { describe, expect, it, vi } from 'vitest';
import { createCompactRequestResolver } from './compact-request-resolver.js';
import type { CompressionRequestModel } from '../compression-v2/types.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import { generationFromModelConfig } from '../config/generation-config.js';

// 【補足】vi.mock でリポジトリごとのモデル利用可否チェック（inference-guard）を常に成功させるモックに差し替える。
// テストの関心はモデル選択ロジックなので、外部条件で失敗しないようにしている。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、import より後に書いても先に効く。
vi.mock('../qoder/models/inference-guard.js', () => ({
  assertModelAllowedForRepository: vi.fn(async () => {}),
}));
import type { TestModelSelection as ModelRouter } from '../test-utils/request-model.js';
import { FatalRoutingError } from '../routing/errors.js';

// 【補足】parent: 圧縮を呼び出した側（親リクエスト）が使っているモデル。
// ルーティングに失敗したときの降格先（フォールバック）としても使われる。
const parent: CompressionRequestModel = {
  modelResolution: testModelResolution('parent-model', {
    reasoningEffort: 'low',
    contextWindow: 128_000,
  }),
  model: 'parent-model',
  reasoningEffort: 'low',
  contextWindow: 128_000,
};

// 【補足】makeRouter: 任意の resolve 関数を持つ最小限のルーターを作るヘルパー。
// resolve を vi.fn で包むので、呼ばれた回数や引数をあとで検証できる。
// 戻り値型の `A & B` は交差型（intersection type）で、両方の型のメンバーを持つことを表す。
function makeRouter(
  resolve: (input: ModelSelectContext) => Promise<ModelSelection>,
): ModelRouter & { resolve: ReturnType<typeof vi.fn> } {
  return {
    kind: 'fixed',
    resolve: vi.fn(resolve),
  };
}

// 【補足】makeResolver: テスト共通の既定値（sessionId='sid', turnIndex=3 など）でリゾルバーを作るヘルパー。
// overrides で一部の引数だけ上書きできる。`Partial<Parameters<typeof f>[0]>` は
// 「関数 f の第 1 引数の型の全プロパティを省略可能にした型」を表す TypeScript の型演算。
function makeResolver(
  router: ModelRouter,
  overrides: Partial<Parameters<typeof createCompactRequestResolver>[0]> = {},
) {
  return createCompactRequestResolver(
    withTestSelection({
      selectModel: router.resolve,
      parent,
      signal: new AbortController().signal,
      sessionId: 'sid',
      turnIndex: 3,
      logLabel: 'test compact resolve',
      ...overrides,
    }),
  );
}

describe('createCompactRequestResolver', () => {
  // 【補足】SDK のポリシーが「モデルは変えずにパラメータ（reasoningEffort）だけ変える」場合、
  // 親と同じモデルを使いつつ、新しいパラメータが request 直下と modelResolution.config の両方に
  // 矛盾なく反映されることを確認する（片方だけ更新されるとプロバイダーに渡る値がずれるため）。
  it('keeps the parent selection for a parameter-only SDK policy and projects the new parameters consistently', async () => {
    const router = policySelection({
      baseRouter: fixedSelection(parent.modelResolution),
      getModelPolicy: async () => ({ parameters: { reasoningEffort: 'high' } }),
    });
    const request = await makeResolver(router)();
    expect(request.model).toBe(parent.model);
    expect(request.reasoningEffort).toBe('high');
    expect(request.modelResolution.config.reasoning?.effort).toBe(
      request.reasoningEffort,
    );
    expect(request.contextWindow).toBe(parent.contextWindow);
    expect(request.modelResolution.config.context?.contextWindow).toBe(
      request.contextWindow,
    );
  });

  // 【補足】ルーターが別モデルを返したとき、その選択結果が CompressionRequestModel の各フィールドへ
  // 正しく写像されること、およびルーターに purpose='compact' と親の選択結果が渡されることを確認する。
  it('maps the routed resolution', async () => {
    const router = makeRouter(async () =>
      testModelResolution('routed-model', {
        reasoningEffort: 'high',
        contextWindow: 256_000,
      }),
    );

    const request = await makeResolver(router)();

    expect(request).toEqual({
      modelResolution: testModelResolution('routed-model', {
        reasoningEffort: 'high',
        contextWindow: 256_000,
      }),
      model: 'routed-model',
      source: 'fixed',
      reasoningEffort: 'high',
      contextWindow: 256_000,
      generation: generationFromModelConfig(request.modelResolution.config),
      policyLabels: undefined,
    });
    expect(router.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'compact',
        parentSelection: parent.modelResolution,
        overrideSelection: undefined,
      }),
    );
  });

  // 【補足】サブエージェントから圧縮する場合、agentId / agentType がモデルポリシー取得関数
  // （getModelPolicy）まで伝わることを確認する。ポリシーがエージェント種別ごとにモデルを変えられるようにするため。
  it('forwards subagent identity to compact model policy resolution', async () => {
    const getModelPolicy = vi.fn(async () => undefined);
    const router = policySelection({
      baseRouter: fixedSelection(parent.modelResolution),
      getModelPolicy,
    });
    const signal = new AbortController().signal;

    await makeResolver(router, {
      signal,
      isSubagent: true,
      agentId: 'agent-run-1',
      agentType: 'bash-agent',
    })();

    expect(getModelPolicy).toHaveBeenCalledWith(
      'compact',
      'sid',
      3,
      'agent-run-1',
      signal,
      { resolvedModel: 'parent-model', agentType: 'bash-agent' },
    );
  });

  // 【補足】メモ化の検証: 同時に 2 回＋後から 1 回呼んでも、ルーターの resolve は 1 回しか呼ばれず、
  // 同一オブジェクトが返る（toBe は参照の同一性を比較。Java の == に相当）。
  // 圧縮処理の途中で何度モデルを問い合わせても判断がぶれないようにするため。
  it('memoizes: repeated calls share one routing decision', async () => {
    const router = makeRouter(async () => testModelResolution('routed-model'));
    const resolve = makeResolver(router);

    const [a, b] = await Promise.all([resolve(), resolve()]);
    await resolve();

    expect(a).toBe(b);
    expect(router.resolve).toHaveBeenCalledTimes(1);
  });

  // 【補足】キャンセル以外の一般的なエラーでは、圧縮を止めずに親リクエストのモデルへ降格（degrade）する。
  it('degrades to the parent request on non-cancellation failure', async () => {
    const failure = new Error('policy unavailable');
    const router = makeRouter(async () => {
      throw failure;
    });

    await expect(makeResolver(router, { isSubagent: true })()).resolves.toBe(
      parent,
    );
  });

  // 【補足】ただし親モデルが 'auto'（実モデルではなく自動選択の指定）で SDK ポリシーが失敗した場合は、
  // 親へ降格しても実行できないため、エラーをそのまま投げることを確認する（2 回目の呼び出しでも同じ）。
  it('does not use the parent model when SDK compact policy fails', async () => {
    const failure = new Error('DIRECT_EXECUTION_UNSUPPORTED');
    const router = policySelection({
      baseRouter: fixedSelection('auto'),
      getModelPolicy: vi.fn().mockRejectedValue(failure),
    });
    const resolve = makeResolver(router, {
      parent: {
        modelResolution: testModelResolution('auto'),
        model: 'auto',
      },
    });

    await expect(resolve()).rejects.toBe(failure);
    await expect(resolve()).rejects.toBe(failure);
  });

  // 【補足】FatalRoutingError（ローカルのルーティング設定が致命的に壊れている等）は降格せず、
  // cause（元の原因エラー）を保ったまま再スローされることを確認する。
  it('preserves fatal local routing failures instead of reverting to the parent', async () => {
    const cause = new Error('Custom Provider is unavailable');
    const fatal = new FatalRoutingError(cause.message, { cause });
    const router = makeRouter(async () => {
      throw fatal;
    });
    await expect(makeResolver(router)()).rejects.toBe(fatal);
    expect(fatal.cause).toBe(cause);
  });

  // 【補足】中断（AbortError）は「ユーザーが止めた」ことを意味するので降格せず再スローする。
  // 降格してしまうと、キャンセル後も圧縮が続行されてしまう。
  it('rethrows cancellation instead of degrading', async () => {
    const controller = new AbortController();
    const cancellation = new Error('Operation cancelled');
    cancellation.name = 'AbortError';
    const router = makeRouter(async () => {
      controller.abort(cancellation);
      throw cancellation;
    });

    await expect(
      makeResolver(router, { signal: controller.signal })(),
    ).rejects.toBe(cancellation);
  });
});
