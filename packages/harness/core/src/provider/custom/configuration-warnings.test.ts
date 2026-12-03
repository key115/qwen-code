/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatCustomProviderConfigurationWarnings } from './configuration-warnings.js';
import type { CustomProvidersState } from './types.js';

// 【補足】このファイルの役割: configuration-warnings.ts の formatCustomProviderConfigurationWarnings() のテスト。
// この関数は、カスタムプロバイダー設定の検証結果（CustomProvidersState.issues）を
// ユーザー向けの警告文（文字列配列）に整形する。config/config.ts から呼ばれ、起動時などに表示される。
// providerId が '*' の issue は特定プロバイダーではなく設定全体の問題を表す。

describe('formatCustomProviderConfigurationWarnings', () => {
  // 【補足】廃止された providers[...].image 設定を使っている場合、代替（tools.imageGen）を案内する文になること。
  // 「"alibaba" は無視された: フィールド名: メッセージ.」の形式で、末尾にピリオドが付く。
  it('explains how to replace the removed provider image setting', () => {
    const state: CustomProvidersState = {
      status: 'invalid_configuration',
      issues: [
        {
          providerId: 'alibaba',
          field: 'image',
          message:
            'providers[provider].image has been removed; use tools.imageGen',
        },
      ],
    };

    expect(formatCustomProviderConfigurationWarnings(state)).toEqual([
      'Custom provider "alibaba" was ignored: image: providers[provider].image has been removed; use tools.imageGen.',
    ]);
  });

  // 【補足】providerId '*'（設定全体の問題）は「Custom provider settings were ignored」という別の書き出しになる。
  it('formats global issues as ignored settings', () => {
    const state: CustomProvidersState = {
      status: 'invalid_configuration',
      issues: [
        {
          providerId: '*',
          field: 'providers',
          message: 'must be an object',
        },
      ],
    };

    expect(formatCustomProviderConfigurationWarnings(state)).toEqual([
      'Custom provider settings were ignored: providers: must be an object.',
    ]);
  });

  // 【補足】同じプロバイダーの複数 issue は 1 行にまとめ、'; ' で連結されること（警告が乱立しないように）。
  it('groups multiple issues by provider', () => {
    const state: CustomProvidersState = {
      status: 'invalid_configuration',
      issues: [
        {
          providerId: 'gateway',
          field: 'apiKey',
          message: 'is required',
        },
        {
          providerId: 'gateway',
          field: 'baseUrl',
          message: 'must be an http(s) URL',
        },
      ],
    };

    expect(formatCustomProviderConfigurationWarnings(state)).toEqual([
      'Custom provider "gateway" was ignored: apiKey: is required; baseUrl: must be an http(s) URL.',
    ]);
  });

  // 【補足】issue が無い正常状態（status: 'active'）では警告は空配列。
  it('returns no warnings for an empty issue list', () => {
    const state: CustomProvidersState = {
      status: 'active',
      providerCount: 1,
      modelCount: 1,
      issues: [],
    };

    expect(formatCustomProviderConfigurationWarnings(state)).toEqual([]);
  });
});
