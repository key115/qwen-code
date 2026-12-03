/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SettingsService,
  type SettingsSchemaDefaults,
  type SettingsSchemaType,
} from '@qwen-code/resource';

// 【補足】このファイルの役割: settings-preparation.ts のテスト。QwenSettingsService が利用統計の送信を
// 既定で無効（opt-in）にし、それ以外のスキーマは基底の SettingsService と同じであること、
// prepareQwenSettings() が CLI 全体の設定サービス生成関数（ファクトリー）を差し替えることを確認する。

// 【補足】@qwen-code/cli をモックし、AppFramework.setSettingsServiceFactory の呼び出しを factory.set で捕まえる。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、その中で使う変数は
// vi.hoisted() で同じく先に作っておく必要がある。
const factory = vi.hoisted(() => ({
  set: vi.fn((_create: () => unknown) => () => {}),
}));
vi.mock('@qwen-code/cli', () => ({
  loadCliRuntimeHelpers: async () => ({
    AppFramework: { setSettingsServiceFactory: factory.set },
  }),
}));

import {
  QwenSettingsService,
  prepareQwenSettings,
} from './settings-preparation.js';

// 【補足】スキーマ生成に必要な既定値の最小セット。本物の型は項目が多いため、
// as unknown as で型を合わせている（テスト用の割り切り）。
const defaults = {
  DEFAULT_MAX_TURNS: 100,
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS: 3,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 1000,
  DEFAULT_CONTEXT_FILENAME: 'QWEN.md',
  SHELL_TOOL_NAME: 'Shell',
  getCliName: () => 'Qwen Code',
  BRAND_IGNORE_FILE: '.qwenignore',
  DEFAULT_MIN_RETENTION: '1d',
} as unknown as SettingsSchemaDefaults;

describe('QwenSettingsService', () => {
  // 【補足】基底スキーマでは usageStatisticsEnabled の既定値が true だが、Qwen 版では false になり、
  // その他の属性（説明文など）は保たれること。トップレベルのキー構成も同じで、無関係な model 部分は
  // 同一オブジェクトを共有（コピーしていない）ことを確認する。
  it('turns usage statistics off by default and keeps the rest of the schema', () => {
    const base = SettingsService.getDefaultSchema(defaults);
    const schema = new QwenSettingsService().getSchema(
      defaults,
    ) as SettingsSchemaType;

    expect(base.privacy.properties.usageStatisticsEnabled.default).toBe(true);
    expect(schema.privacy.properties.usageStatisticsEnabled).toEqual({
      ...base.privacy.properties.usageStatisticsEnabled,
      default: false,
    });
    expect(Object.keys(schema)).toEqual(Object.keys(base));
    expect(schema.model).toBe(base.model);
  });

  // 【補足】同じ defaults なら別インスタンスでも同じスキーマオブジェクトを返す（WeakMap キャッシュ）。
  it('shares one schema per defaults object across services', () => {
    expect(new QwenSettingsService().getSchema(defaults)).toBe(
      new QwenSettingsService().getSchema(defaults),
    );
  });
});

describe('prepareQwenSettings', () => {
  // 【補足】prepareQwenSettings() は setSettingsServiceFactory に「QwenSettingsService を作る関数」を登録し、
  // その戻り値（元に戻すための restore 関数）をそのまま返すこと。
  it('installs a factory that creates Qwen settings services', async () => {
    const restore = vi.fn();
    factory.set.mockReturnValueOnce(restore);

    expect(await prepareQwenSettings()).toBe(restore);
    const create = factory.set.mock.calls[0]![0];
    expect(create()).toBeInstanceOf(QwenSettingsService);
  });
});
