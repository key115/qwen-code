/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model-policy.ts を検証するテスト。
// model-policy は、SDK のホスト（CLI を組み込むアプリ）が「このリクエストにはどのモデル・パラメータを使うか」を
// コールバック（GetModelPolicyCallback）で指定できる仕組み。ここではホストの返答が、
// モデル選択器（selector）向けの「上書き指示（key / config / labels）」に正しく変換されるかを確認する。
// テスト名は中国語のため、各テストの直前に日本語で意味を補足する。
import { describe, it, expect, vi } from 'vitest';
import {
  createModelSelectionPolicy,
  queryModelSelectContext,
} from './model-policy.js';
import type {
  GetModelPolicyCallback,
  ModelPolicyInput,
} from './model-policy.js';
import { testModelResolution } from '../test-utils/model-resolution.js';

// 【補足】resolve: 既定の選択結果 'base-model' を前提に、メイン用途（purpose: 'main'）でポリシーを解決するヘルパー。
const request: ModelPolicyInput = { sessionId: 'session-1', turnIndex: 0 };
function resolve(host: GetModelPolicyCallback) {
  return createModelSelectionPolicy(host)(
    { purpose: 'main', request },
    testModelResolution('base-model'),
  );
}

describe('SDK request model policy', () => {
  // 【補足】テスト名の訳: 「ホストのモデル名・設定・帰属ラベルを変換するだけで、モデル選択自体は selector に任せる」。
  // reasoningEffort / contextWindow が config の入れ子構造に、labels（課金・集計用のタグ）はそのまま渡ることを確認する。
  it('只转换宿主模型名、配置与归因，把选模留给 selector', async () => {
    const host = vi.fn(async () => ({
      model: 'policy-model',
      parameters: { reasoningEffort: 'high' as const, contextWindow: 256_000 },
      labels: { taskId: 'sdk_scene', subTask: 'billing_tag' },
    }));
    expect(await resolve(host)).toEqual({
      key: 'policy-model',
      config: {
        reasoning: { effort: 'high' },
        context: { contextWindow: 256_000 },
      },
      labels: { taskId: 'sdk_scene', subTask: 'billing_tag' },
    });
    expect(host).toHaveBeenCalledOnce();
  });

  // 【補足】テスト名の訳: 「設定だけを上書きする場合はモデルを指定せず、既定の設定を補わない」。
  it('仅配置覆盖不指定模型、不补默认配置', async () => {
    expect(
      await resolve(async () => ({
        parameters: { reasoningEffort: 'none', contextWindow: 128_000 },
      })),
    ).toEqual({
      key: undefined,
      config: {
        reasoning: { effort: 'none' },
        context: { contextWindow: 128_000 },
      },
      labels: undefined,
    });
  });

  // 【補足】テスト名の訳: 「ホストが明示的に上書きしない（undefined を返す）ときはパッチを作らない」。
  it('宿主明确不覆盖时不生成补丁', async () => {
    expect(await resolve(async () => undefined)).toBeUndefined();
  });

  // 【補足】テスト名の訳: 「空の応答 %s では既定値を補わない」。空オブジェクトや空文字のモデル名は「指定なし」扱い。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。
  it.each([{}, { model: '' }])('空响应 %s 不补默认值', async (result) => {
    expect(await resolve(async () => result)).toEqual({
      key: undefined,
      config: undefined,
      labels: undefined,
    });
  });

  // 【補足】テスト名の訳: 「モデルだけを上書きする場合、設定や帰属ラベルを補わない」。
  it('只有模型覆盖时不补配置或归因', async () => {
    expect(await resolve(async () => ({ model: 'base-model' }))).toEqual({
      key: 'base-model',
      config: undefined,
      labels: undefined,
    });
  });

  // 【補足】テスト名の訳: 「帰属ラベル %s は単独で保持し、モデルを捏造しない」。
  it.each([{}, { taskId: 'sdk_scene' }])(
    '独立保留归因 %s，不伪造模型',
    async (labels) => {
      expect(await resolve(async () => ({ labels }))).toEqual({
        key: undefined,
        config: undefined,
        labels,
      });
    },
  );

  // 【補足】テスト名の訳: 「選択済みモデル・サブタスクの識別情報・使用量・リトライ情報・中断シグナルをホストへ渡す」。
  // purpose 'task' がホスト向けには 'subagent' に変換され、累計入力トークンが estimatedInputTokens として渡ることも確認する。
  it('向宿主传递已选模型、子任务身份、使用量、重试与取消信号', async () => {
    const signal = new AbortController().signal;
    const retry = { attempt: 2, lastError: 'retry', lastModelId: 'previous' };
    const host = vi.fn(async () => undefined);
    await createModelSelectionPolicy(host)(
      {
        purpose: 'task',
        signal,
        request: {
          ...request,
          agentId: 'agent-run-1',
          agentType: 'bash-agent',
          cumulativeUsage: { input_tokens: 100, output_tokens: 20 },
          retry,
        },
      },
      testModelResolution('subagent-model'),
    );
    expect(host).toHaveBeenCalledWith(
      'subagent',
      'session-1',
      0,
      'agent-run-1',
      signal,
      {
        resolvedModel: 'subagent-model',
        agentType: 'bash-agent',
        estimatedInputTokens: 100,
        retry,
      },
    );
  });

  // 【補足】テスト名の訳: 「基本のモデル選択が失敗しても resolvedModel を捏造せず、チャネル固有のフィールド
  // （outerProvider）は汎用のモデル選択パッチに含めない」。baseSelection が undefined のケース。
  it('基础选模失败不伪造 resolvedModel，渠道字段不进入通用选模补丁', async () => {
    const host = vi.fn(async () => ({
      model: 'external/model',
      parameters: { outerProvider: 'external' },
    }));
    expect(
      await createModelSelectionPolicy(host)(
        { purpose: 'main', request },
        undefined,
      ),
    ).toEqual({ key: 'external/model', config: undefined, labels: undefined });
    expect(host).toHaveBeenCalledWith(
      'main',
      'session-1',
      0,
      undefined,
      undefined,
      {},
    );
  });

  // 【補足】テスト名の訳: 「ポリシーの失敗はそのまま伝播させる」。既定モデルに勝手に切り替えると
  // 意図しない課金が起きうるため、握りつぶさずに呼び出し側へ例外を返す。
  it('策略失败原样透传', async () => {
    const failure = new Error('boom');
    await expect(
      resolve(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});

// 【補足】queryModelSelectContext: クエリ側の用途（purpose / isSubagent）を、SDK プロトコル上の用途
// （policyPurpose）に変換する対応表の検証。例: side_question → utility、fork はサブエージェントなら task。
describe('query purpose protocol mapping', () => {
  it.each([
    { input: {}, purpose: 'main', policyPurpose: 'main' },
    { input: { isSubagent: true }, purpose: 'task', policyPurpose: 'task' },
    {
      input: { purpose: 'side_question' as const },
      purpose: 'side_question',
      policyPurpose: 'utility',
    },
    {
      input: { purpose: 'fork' as const },
      purpose: 'fork',
      policyPurpose: 'main',
    },
    {
      input: { purpose: 'fork' as const, isSubagent: true },
      purpose: 'fork',
      policyPurpose: 'task',
    },
    {
      input: { purpose: 'hook_prompt' as const, isSubagent: true },
      purpose: 'hook_prompt',
      policyPurpose: 'hook_prompt',
    },
    {
      input: {},
      purpose: 'main',
      policyPurpose: 'main',
    },
  ])(
    'maps $input to the original SDK purpose',
    ({ input, purpose, policyPurpose }) => {
      expect(queryModelSelectContext(input)).toEqual({
        purpose,
        policyPurpose,
      });
    },
  );
});
