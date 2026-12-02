/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./responses-dialect.ts のテスト。
// OpenAI Responses API 互換エンドポイントの「方言（dialect）」記述子（OPENAI / DASHSCOPE）の内容と、
// baseUrl から方言を選ぶ resolveResponsesWireDialect() の判定（DashScope 系ホスト、それ以外、
// 環境変数 DASHSCOPE_PROXY_BASE_URL で指定したプロキシ）を検証する。
// 方言は responses-pipeline.ts で選ばれ、responses-converter.ts の変換分岐に使われる。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DASHSCOPE_RESPONSES_DIALECT,
  OPENAI_RESPONSES_DIALECT,
  resolveResponsesWireDialect,
} from './responses-dialect.js';

describe('responses-dialect', () => {
  // 【補足】環境変数はプロセス全体で共有されるため、各テスト前に消し、終了後に元の値へ戻す。
  // 他のテストや開発者のシェル環境に影響されない・影響しないようにするための退避と復元。
  const originalProxyEnv = process.env['DASHSCOPE_PROXY_BASE_URL'];
  beforeEach(() => delete process.env['DASHSCOPE_PROXY_BASE_URL']);
  afterEach(() => {
    if (originalProxyEnv === undefined) {
      delete process.env['DASHSCOPE_PROXY_BASE_URL'];
    } else {
      process.env['DASHSCOPE_PROXY_BASE_URL'] = originalProxyEnv;
    }
  });

  // 【補足】両方言の記述子が凍結（Object.freeze）されていて実行時に書き換えられないこと、および各能力フラグの値。
  // OpenAI は厳格仕様（拡張機能なし、音声は生 base64）、DashScope は拡張（ファイル音声・動画・平文推論の再送など、
  // 音声は data URI）。`as const` で表の各行をタプルのリテラル型に固定している。
  it.each([
    [OPENAI_RESPONSES_DIALECT, 'openai', 'raw_base64', false],
    [DASHSCOPE_RESPONSES_DIALECT, 'dashscope', 'data_uri', true],
  ] as const)(
    'exports frozen %s capability descriptor',
    (dialect, name, encoding, extended) => {
      expect(Object.isFrozen(dialect)).toBe(true);
      expect(dialect).toMatchObject({
        name,
        inlineAudioEncoding: encoding,
        supportsFileAudio: extended,
        supportsInputVideo: extended,
        supportsPlaintextReasoningReplay: extended,
        downgradeRequiredToolChoiceOnReasoning: extended,
        supportsOssResourceResolveHeader: extended,
      });
      expect(dialect.inlineAudioFormats.has('wav')).toBe(true);
      expect(dialect.inlineAudioFormats.has('aac')).toBe(extended);
      expect(dialect.inlineAudioFormats.has('webm')).toBe(false);
    },
  );

  // 【補足】DashScope / Alibaba Cloud 系のホスト（国際・米国リージョン、MaaS、qwencloudapi）は DashScope 方言。
  it.each([
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
    'https://cn-beijing.maas.aliyuncs.com/v1',
    'https://maas.qwencloudapi.com/v1',
  ])('resolves DashScope host %s', (url) => {
    expect(resolveResponsesWireDialect(url)).toBe(DASHSCOPE_RESPONSES_DIALECT);
  });

  // 【補足】未設定・空文字・OpenAI・ローカル・OpenRouter などは、安全側の厳格な OpenAI 方言にする。
  it.each([
    undefined,
    '',
    'https://api.openai.com/v1',
    'http://127.0.0.1:8000/v1',
    'https://openrouter.ai/api/v1',
  ])('resolves %s to strict OpenAI dialect', (url) => {
    expect(resolveResponsesWireDialect(url)).toBe(OPENAI_RESPONSES_DIALECT);
  });

  // 【補足】環境変数で指定したプロキシ URL と（末尾スラッシュの有無に関わらず）一致すれば DashScope 方言。
  // 一方で baseUrl 未設定の場合に、環境変数があるからといって DashScope 扱いにならないことも確認する。
  it('respects DASHSCOPE_PROXY_BASE_URL env (including trailing slash) without breaking unset baseUrl', () => {
    const proxy = 'https://env-proxy.example/v1';
    process.env['DASHSCOPE_PROXY_BASE_URL'] = proxy;
    expect(resolveResponsesWireDialect(proxy)).toBe(
      DASHSCOPE_RESPONSES_DIALECT,
    );
    expect(resolveResponsesWireDialect(`${proxy}/`)).toBe(
      DASHSCOPE_RESPONSES_DIALECT,
    );
    expect(resolveResponsesWireDialect(undefined)).toBe(
      OPENAI_RESPONSES_DIALECT,
    );
    expect(resolveResponsesWireDialect('https://api.openai.com/v1')).toBe(
      OPENAI_RESPONSES_DIALECT,
    );
  });
});
