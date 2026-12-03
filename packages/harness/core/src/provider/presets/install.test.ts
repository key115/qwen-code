/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: install.ts のプロバイダー登録処理を検証するユニットテスト。
// buildProviderSettingsEntry() は、認証ウィザード（harness/cli/src/ui/auth/AuthDialog.tsx など）でユーザーが選んだ
// 「プリセット（QwenCloud 等の既知プロバイダーの定義）＋ URL ＋ API キー ＋ 利用モデル」を、
// 設定ファイルの settings.providers.<id> に書き込む 1 エントリへ変換する。
// providerIdForPreset() はそのエントリの ID（キー名）を決める。
// 検証の観点:
// 1. プリセットのモデル情報（コンテキスト窓、vision、thinking の effort 段階）が設定値へ正しく写されること。
// 2. 不正な API キー・URL は保存前に ProviderPresetError で拒否されること（壊れた設定が永続化されるのを防ぐ）。
// 3. カスタムプロバイダーの ID が URL から安定して導出され、再登録で重複しないこと。
import { describe, expect, it } from 'vitest';

import {
  buildProviderSettingsEntry,
  providerIdForPreset,
  ProviderPresetError,
} from './install.js';
import {
  customProviderPreset,
  qwencloudStandardPreset,
} from './presets.js';

describe('buildProviderSettingsEntry', () => {
  // 【補足】QwenCloud 標準プリセットを設定エントリへ変換した結果を確認する。
  // プリセットに定義済みのモデル（qwen3.8-max）にはコンテキスト窓・vision・thinking 能力が付与され、
  // プリセットに無いモデル（custom-model）は model 名だけのエントリになる。
  it('maps a preset into a settings.providers entry', () => {
    const entry = buildProviderSettingsEntry({
      preset: qwencloudStandardPreset,
      baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1',
      apiKey: 'sk-test',
      modelIds: ['qwen3.8-max', 'custom-model'],
    });

    expect(entry.providerId).toBe('qwencloud-standard');
    expect(entry.value).toMatchObject({
      protocol: 'openai',
      baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1',
      apiKey: 'sk-test',
      displayName: 'QwenCloud Standard',
    });
    expect(entry.value['models']).toEqual([
      {
        model: 'qwen3.8-max',
        contextWindow: 1_000_000,
        capabilities: {
          vision: true,
          thinking: {
            modes: ['enabled'],
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'xhigh'],
          },
        },
      },
      { model: 'custom-model' },
    ]);
  });

  // 【補足】プリセットが受け付けない形式の API キー（ここでは別プラン用の 'sk-sp-' 形式キー【推測】）を
  // validateApiKey で検出し、例外にすることを確認。誤ったキーで接続失敗を繰り返すのを防ぐ。
  it('rejects a key the preset does not accept', () => {
    expect(() =>
      buildProviderSettingsEntry({
        preset: qwencloudStandardPreset,
        apiKey: 'sk-sp-token-plan',
        modelIds: ['qwen3.8-max'],
      }),
    ).toThrow(ProviderPresetError);
  });

  // 【補足】カスタムプロバイダーの ID は「プロトコル＋正規化した URL」の SHA-256 ハッシュ先頭 10 桁から作られる。
  // 末尾スラッシュの有無では同じ ID、ポートが違えば別 ID になることを確認（同じ接続先を二重登録しないため）。
  it('gives custom providers a stable id derived from protocol and URL', () => {
    const first = providerIdForPreset(customProviderPreset, 'http://localhost:8000/v1');
    const second = providerIdForPreset(customProviderPreset, 'http://localhost:8000/v1/');
    const third = providerIdForPreset(customProviderPreset, 'http://localhost:9000/v1');
    expect(first).toBe(second);
    expect(first).not.toBe(third);
    expect(first).toMatch(/^custom-[0-9a-f]{10}$/);
  });

  // 【補足】カスタムプロバイダーは既定エンドポイントを持たないので、baseUrl 未指定はエラーになることを確認。
  it('requires a base URL for the custom provider', () => {
    expect(() =>
      buildProviderSettingsEntry({
        preset: customProviderPreset,
        apiKey: 'key',
        modelIds: ['m'],
      }),
    ).toThrow(ProviderPresetError);
  });

  // 【補足】スキーム不正・スキーム無し・URL 内の認証情報（user:pass@）・クエリ・フラグメント付きの URL を拒否することを確認。
  // 認証情報やトークンが URL に埋め込まれたまま設定ファイルに保存されるのを防ぐ、セキュリティ上の検証でもある。
  it.each([
    'htt://example.test/v1',
    'example.test/v1',
    'https://user:pass@example.test/v1',
    'https://example.test/v1?token=1',
    'https://example.test/v1#fragment',
  ])('rejects an invalid custom provider URL: %s', (baseUrl) => {
    expect(() =>
      buildProviderSettingsEntry({
        preset: customProviderPreset,
        baseUrl,
        apiKey: 'key',
        modelIds: ['m'],
      }),
    ).toThrow('baseUrl must be an http(s) URL');
  });

  // 【補足】前後の空白と末尾スラッシュを取り除いた正規化済み URL が保存されることを確認。
  it('normalizes a valid custom provider URL before persisting it', () => {
    const entry = buildProviderSettingsEntry({
      preset: customProviderPreset,
      baseUrl: ' https://example.test/v1/ ',
      apiKey: 'key',
      modelIds: ['m'],
    });
    expect(entry.value['baseUrl']).toBe('https://example.test/v1');
  });
});
