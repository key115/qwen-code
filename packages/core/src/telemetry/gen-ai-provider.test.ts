/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolveGenAiOperationName,
  resolveGenAiOutputType,
  resolveGenAiProviderName,
} from './gen-ai-provider.js';
import { QWENCLOUD_MAAS_HOSTS } from '../core/dashscope-source-config.js';

// 【補足】このファイルの役割: gen-ai-provider.ts の単体テスト。OTel GenAI 規約の属性
// gen_ai.provider.name（どの LLM 提供元か）、gen_ai.operation.name（chat / generate_content）、
// gen_ai.output.type（text / json / image / speech）を決める関数群を検証する。
// - 提供元の判定順: 1) Qwen OAuth なら常に dashscope → 2) baseUrl のホスト名が既知の提供元と一致
//   → 3) API キーの環境変数名（例: DEEPSEEK_API_KEY）をヒントにする → 4) 認証方式（プロトコル）で決める。
// - ホスト名は「完全一致」または「既知ドメインのサブドメイン」だけを認め、
//   'api.deepseek.com.attacker.example' のような偽装サフィックスに騙されないことが重要。
// - 結果はトレースやメトリクスの属性になり、提供元ごとの集計に使われる。
describe('GenAI provider resolution', () => {
  // 【補足】Qwen OAuth 認証ならエンドポイントや環境変数に関わらず DashScope（Alibaba Cloud の LLM サービス）とみなす。
  it('always identifies Qwen OAuth as DashScope', () => {
    expect(
      resolveGenAiProviderName({
        authType: 'qwen-oauth',
        baseUrl: 'https://proxy.example.com/v1',
        apiKeyEnvKey: 'OPENAI_API_KEY',
      }),
    ).toBe('dashscope');
  });

  // 【補足】既知のエンドポイント URL → 提供元名の対応表。ホスト名の大文字小文字や URL 内の認証情報（user:secret@）、
  // サブドメイン（cn-hongkong. など）があっても正しく判定できることを確認する。
  it.each([
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'dashscope'],
    ['https://DASHSCOPE-INTL.ALIYUNCS.COM/v1/', 'dashscope'],
    ['https://user:secret@cn-hongkong.dashscope.aliyuncs.com/v1', 'dashscope'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'dashscope'],
    [
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      'dashscope',
    ],
    ['https://idealab.alibaba-inc.com/api/openai/v1', 'dashscope'],
    ['https://gateway.alibaba-inc.com/dashscope/v1', 'dashscope'],
    ['https://model-gateway.aliyun-inc.com/dashscope/v1', 'dashscope'],
    ['https://maas.qianwenaiapi.com/compatible-mode/v1', 'dashscope'],
    ['https://maas.qwencloudapi.com/compatible-mode/v1', 'dashscope'],
    [
      'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      'dashscope',
    ],
    [
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      'dashscope',
    ],
    ['https://example.openai.azure.com/openai/v1', 'azure.ai.openai'],
    ['https://example.services.ai.azure.com/models/v1', 'azure.ai.openai'],
    ['https://api.deepseek.com/v1', 'deepseek'],
    ['https://api.x.ai/v1', 'x_ai'],
    ['https://api.mistral.ai/v1', 'mistral_ai'],
    ['https://api.moonshot.ai/v1', 'moonshot'],
    ['https://api.moonshot.cn/v1', 'moonshot'],
    ['https://api.minimax.io/v1', 'minimax'],
    ['https://api.minimaxi.com/v1', 'minimax'],
    ['https://api.z.ai/api/paas/v4', 'z_ai'],
    ['https://open.bigmodel.cn/api/paas/v4', 'z_ai'],
    ['https://api-inference.modelscope.cn/v1', 'modelscope'],
    ['https://api.xiaomimimo.com/v1', 'mimo'],
    ['https://openrouter.ai/api/v1', 'openrouter'],
    ['https://router.requesty.ai/v1', 'requesty'],
    ['https://api.openai.com/v1', 'openai'],
    ['https://api.anthropic.com/v1', 'anthropic'],
  ])('recognizes %s as %s', (baseUrl, expected) => {
    expect(resolveGenAiProviderName({ authType: 'openai', baseUrl })).toBe(
      expected,
    );
  });

  // The QwenCloud host list is owned by the attribution leaf (#15107). Deriving
  // the cases from that constant rather than restating them means adding a host
  // there cannot leave this classifier behind on a stale copy of the literals.
  //
  // 日本語
  // QwenCloud のホスト一覧は、帰属判定（attribution）側のモジュール（#15107）が管理している。
  // ここでホスト名を書き写さず、その定数からテストケースを生成することで、向こうにホストを追加したときに
  // この判定処理だけが古いリテラルのコピーのまま取り残されることがなくなる。
  // 【補足】各ホストについて「本体・token-plan.・任意のサブドメイン」は dashscope、
  // 「ホスト名の後ろに別ドメインを付けた偽装」は dashscope と判定されないことを確認する。
  it.each(
    QWENCLOUD_MAAS_HOSTS.flatMap((host) => [
      host,
      `token-plan.${host}`,
      `site.${host}`,
    ]),
  )('classifies QwenCloud host %s as DashScope', (host) => {
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: `https://${host}/compatible-mode/v1`,
      }),
    ).toBe('dashscope');
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: `https://${host}.attacker.example/v1`,
      }),
    ).toBe('openai');
  });

  // 【補足】既知ホスト名の後ろに攻撃者のドメインを付けた URL は既知の提供元と判定せず、認証方式（openai）で決める。
  it('rejects forged hostname suffixes and falls back to the protocol', () => {
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com.attacker.example/v1',
      }),
    ).toBe('openai');
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com.attacker.example/v1',
      }),
    ).toBe('openai');
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://maas.qianwenaiapi.com.attacker.example/v1',
      }),
    ).toBe('openai');
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://maas.qwencloudapi.com.attacker.example/v1',
      }),
    ).toBe('openai');
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://gateway.alibaba-inc.com.attacker.example/v1',
      }),
    ).toBe('openai');
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://example.openai.azure.com.attacker.example/v1',
      }),
    ).toBe('openai');
  });

  // 【補足】第 2 引数は、ユーザーが設定した DashScope 用プロキシの URL。末尾スラッシュ等を正規化したうえで
  // 完全一致すれば dashscope と判定する。プロキシのホスト名自体はテレメトリに出さない（社内ホスト名の漏洩防止）。
  it('uses a normalized exact DashScope proxy match without exposing its host', () => {
    expect(
      resolveGenAiProviderName(
        {
          authType: 'openai',
          baseUrl: 'https://private-proxy.example/v1/',
        },
        'https://private-proxy.example/v1',
      ),
    ).toBe('dashscope');
    expect(
      resolveGenAiProviderName(
        {
          authType: 'openai',
          baseUrl: 'https://other-proxy.example/v1',
        },
        'https://private-proxy.example/v1',
      ),
    ).toBe('openai');
  });

  // 【補足】ホスト名で判定できるなら、環境変数名のヒントより優先する（ホスト名の方が確実なため）。
  it('prefers a recognized host over a conflicting environment hint', () => {
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKeyEnvKey: 'OPENROUTER_API_KEY',
      }),
    ).toBe('deepseek');
  });

  // 【補足】未知のエンドポイント（独自プロキシなど）の場合は、API キーを読む環境変数名から提供元を推定する。
  it.each([
    ['ANTHROPIC_API_KEY', 'anthropic'],
    ['BAILIAN_CODING_PLAN_API_KEY', 'dashscope'],
    ['BAILIAN_TOKEN_PLAN_API_KEY', 'dashscope'],
    ['DASHSCOPE_API_KEY', 'dashscope'],
    ['DEEPSEEK_API_KEY', 'deepseek'],
    ['IDEALAB_API_KEY', 'dashscope'],
    ['XAI_API_KEY', 'x_ai'],
    ['MISTRAL_API_KEY', 'mistral_ai'],
    ['MINIMAX_API_KEY', 'minimax'],
    ['MIMO_API_KEY', 'mimo'],
    ['ZAI_API_KEY', 'z_ai'],
    ['MODELSCOPE_API_KEY', 'modelscope'],
    ['MOONSHOT_API_KEY', 'moonshot'],
    ['OPENAI_API_KEY', 'openai'],
    ['XIAOMI_MIMO_API_KEY', 'mimo'],
    ['OPENROUTER_API_KEY', 'openrouter'],
    ['QWENCLOUD_API_KEY', 'dashscope'],
    ['QWENCLOUD_TOKEN_PLAN_API_KEY', 'dashscope'],
    ['REQUESTY_API_KEY', 'requesty'],
  ])('uses %s as a provider hint for an unknown endpoint', (key, expected) => {
    expect(
      resolveGenAiProviderName({
        authType: 'openai',
        baseUrl: 'https://proxy.example/v1',
        apiKeyEnvKey: key,
      }),
    ).toBe(expected);
  });

  // 【補足】URL が不正で解析できない場合は、認証方式（プロトコル）から既定の提供元名を決める。
  it.each([
    ['openai', 'openai'],
    ['anthropic', 'anthropic'],
    ['gemini', 'gcp.gemini'],
    ['vertex-ai', 'gcp.vertex_ai'],
  ] as const)(
    'falls back from invalid URLs by protocol: %s',
    (authType, name) => {
      expect(resolveGenAiProviderName({ authType, baseUrl: 'not a URL' })).toBe(
        name,
      );
    },
  );
});

// 【補足】gen_ai.operation.name（OpenAI/Anthropic 系は 'chat'、Gemini/Vertex 系は 'generate_content'）と、
// gen_ai.output.type（Gemini の responseMimeType / responseModalities から決める）の判定テスト。
// 出力形式が一意に決まらない場合（複数モダリティ、動画、未指定、Google 系以外）は属性を付けない。
describe('GenAI operation and output type resolution', () => {
  it.each([
    ['openai', 'chat'],
    ['anthropic', 'chat'],
    ['qwen-oauth', 'chat'],
    ['gemini', 'generate_content'],
    ['vertex-ai', 'generate_content'],
  ] as const)('maps %s to %s', (authType, operation) => {
    expect(resolveGenAiOperationName(authType)).toBe(operation);
  });

  it.each([
    ['application/json', 'json'],
    ['application/problem+json; charset=utf-8', 'json'],
    ['text/plain', 'text'],
    ['image/png', 'image'],
    ['audio/wav', 'speech'],
  ] as const)('maps explicit MIME %s to %s', (responseMimeType, outputType) => {
    expect(resolveGenAiOutputType('gemini', { responseMimeType })).toBe(
      outputType,
    );
  });

  it.each([
    ['TEXT', 'text'],
    ['IMAGE', 'image'],
    ['AUDIO', 'speech'],
  ] as const)('maps one response modality %s to %s', (modality, outputType) => {
    expect(
      resolveGenAiOutputType('vertex-ai', {
        responseMimeType: 'application/octet-stream',
        responseModalities: [modality],
      }),
    ).toBe(outputType);
  });

  it('omits ambiguous, video, unknown, and non-Google output types', () => {
    expect(
      resolveGenAiOutputType('gemini', {
        responseModalities: ['TEXT', 'IMAGE'],
      }),
    ).toBeUndefined();
    expect(
      resolveGenAiOutputType('gemini', { responseModalities: ['VIDEO'] }),
    ).toBeUndefined();
    expect(resolveGenAiOutputType('gemini', undefined)).toBeUndefined();
    expect(
      resolveGenAiOutputType('openai', {
        responseMimeType: 'application/json',
      }),
    ).toBeUndefined();
  });
});
