/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelWireUtils.ts の ModelWireUtils.modelId() のテスト。
// 内部のモデル key は「<source>/<モデル ID>」形式（例: 'my-provider/gpt-4o'）で、どのプロバイダー設定に属するかを区別している。
// しかし API（ワイヤー上）へ送る model パラメーターには、プロバイダー側が知っている本来のモデル ID だけを送る必要がある。
// modelId() はその変換を行い、各トランスポートのリクエストファクトリーから使われる。
// describe/it 名は中国語の文字列リテラル（変更不可）なので、直前に日本語訳を付けている。
import { describe, expect, it } from 'vitest';
import type { Model } from '../model/model.js';
import { ModelWireUtils } from './modelWireUtils.js';

// 【補足】source と key を指定してテスト用モデルを作るヘルパー。
function model(source: string, key: string): Model {
  return {
    source,
    key,
    displayName: key,
    capabilities: {
      tools: true,
      vision: false,
      reasoning: { supported: false, supportedEfforts: [] },
      contextWindows: [],
    },
    limits: { maxContextTokens: 200_000 },
  };
}

describe('ModelWireUtils', () => {
  // 【補足】訳: 「key が <source>/ 接頭辞を持つときは接頭辞を取り除き、modelId 自身に含まれる / は残す」。
  // OpenRouter のようなルーター経由では 'openai/gpt-4o' 自体がモデル ID なので、先頭の source 部分だけを外すことを確認。
  it('key 带 <source>/ 前缀时剥掉前缀，modelId 自身的 / 保留', () => {
    expect(ModelWireUtils.modelId(model('my-provider', 'my-provider/gpt-4o'))).toBe(
      'gpt-4o',
    );
    expect(
      ModelWireUtils.modelId(model('router', 'router/openai/gpt-4o')),
    ).toBe('openai/gpt-4o');
  });

  // 【補足】訳: 「key が所属の接頭辞（source）を持たないときはそのまま返す」。source と異なる 'other/' は接頭辞とみなさない。
  it('key 不带归属前缀时原样返回', () => {
    expect(ModelWireUtils.modelId(model('local', 'example'))).toBe('example');
    expect(ModelWireUtils.modelId(model('local', 'other/example'))).toBe(
      'other/example',
    );
  });
});
