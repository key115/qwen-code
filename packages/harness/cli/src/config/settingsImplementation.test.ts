/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { Storage, CONFIG_DIR } from '@qwen-code/core';
import {
  SettingsService,
  type SettingsSchemaDefaults,
  type SettingsSchema,
} from '@qwen-code/resource';
import { getSettingsSchema, SETTINGS_DEFAULTS } from './settingsSchema.js';
import {
  getSettingsZodSchema,
  validateSettings,
} from './settings-validation.js';
import { getDefaultsFromSchema, loadFlagSettings } from './settings.js';
import { createCliSettingsService } from './createCliSettingsService.js';
import { createSettingsContentValidator } from './settingsContentValidator.js';

// 【補足】このファイルの役割: 設定サービス（@qwen-code/resource の SettingsService）に「スキーマ定義
// （schema: 各設定項目の型・既定値）と検証器（validation: Zod スキーマ）」がどう結び付けられるかを検証する。
// - ./createCliSettingsService.ts の createCliSettingsService() が CLI 標準のスキーマ・検証器をサービスに設定する。
// - サービスのサブクラスが getSchema() を上書き（override）すると独自項目を追加できる（ここでは RootSettings の rootOnly）。
// - その独自スキーマは「そのサービスインスタンスだけ」に効き、公開の既定スキーマ（getSettingsSchema()）や
//   他のサービスには漏れないこと、を中心に確認する。
// Java で言えば、サブクラスで getSchema() をオーバーライドしたテンプレートメソッドパターンに近い。
afterEach(() => vi.restoreAllMocks());

// 【補足】initialize()（設定ディレクトリの指定）を先に済ませたサービスに、後から createCliSettingsService() を
// 適用しても、サブクラスの getSchema() 上書きがきちんと組み込まれることを確認する。手順:
//   1. 初期化直後はまだ定義（definition）が無く、rootOnly も解決結果に現れない。
//   2. createCliSettingsService() を呼ぶと定義が作られ、schema に rootOnly が入る。
//   3. 2 回目の呼び出しでも定義は作り直されず同じオブジェクト（getSchema は 1 回だけ呼ばれる）。
//   4. 解決結果に既定値 'local' が入り、不正値 'invalid' をフラグ設定で渡すと errors が出る。
// ディレクトリ名に中文と空白を含め、パス処理の不具合も検出できるようにしている。
// Reflect.get(obj, key) は型定義に無いプロパティを読むための書き方（obj['rootOnly'] だと型エラーになるため）。
it('assembles the schema override inside the service even after initialization', async () => {
  const root = mkdtempSync(join(tmpdir(), 'schema-contract-中文 空格-'));
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(root);
  const service = new RootSettings();
  const getSchema = vi.spyOn(service, 'getSchema');
  try {
    service.initialize({
      userConfigDir: root,
      projectConfigDirName: CONFIG_DIR,
    });
    expect(service.getDefinition()).toBeUndefined();
    const options = { projectPath: root, sources: [] as const };
    expect(
      Reflect.get(service.resolve(options).merged, 'rootOnly'),
    ).toBeUndefined();
    createCliSettingsService({ service, environmentPolicy: 'session' });
    const definition = service.getDefinition();
    expect(definition?.schema).toHaveProperty('rootOnly');
    createCliSettingsService({ service, environmentPolicy: 'session' });
    expect(service.getDefinition()).toBe(definition);
    expect(getSchema).toHaveBeenCalledExactlyOnceWith(SETTINGS_DEFAULTS);
    expect(Reflect.get(service.resolve(options).merged, 'rootOnly')).toBe(
      'local',
    );
    expect(
      service.resolve({ ...options, flagSettings: { rootOnly: 'invalid' } })
        .errors.length,
    ).toBeGreaterThan(0);
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// 【補足】テスト用のサブクラス。標準スキーマに独自の enum 項目 rootOnly（既定値 'local'、選択肢は 'local' のみ）を足す。
// クラス宣言は巻き上げ（hoisting）されないが、使用箇所は it のコールバック内（実行時）なので定義前に書いても問題ない。
class RootSettings extends SettingsService {
  override getSchema(defaults: SettingsSchemaDefaults): SettingsSchema {
    return {
      ...super.getSchema(defaults),
      rootOnly: {
        type: 'enum',
        label: 'Root option',
        category: 'Advanced',
        requiresRestart: false,
        default: 'local',
        showInDialog: false,
        options: [{ label: 'Local', value: 'local' }],
      },
    };
  }
}

// 【補足】サブクラスのスキーマから作った既定値・検証器には rootOnly が反映される一方で、
// 公開の getSettingsSchema() / validateSettings() は変化しない（rootOnly を知らないので 'invalid' も通る）ことを確認する。
// グローバルなキャッシュを汚染しないことの確認。
it('keeps an explicit root schema and validation separate from public defaults', () => {
  const base = getSettingsSchema();
  const service = new RootSettings();
  const schema = service.getSchema(SETTINGS_DEFAULTS);
  expect(getDefaultsFromSchema(schema)).toHaveProperty('rootOnly', 'local');
  expect(
    getSettingsZodSchema(schema).safeParse({ rootOnly: 'invalid' }).success,
  ).toBe(false);
  expect(getSettingsSchema()).toBe(base);
  expect(base).not.toHaveProperty('rootOnly');
  expect(validateSettings({ rootOnly: 'invalid' }).success).toBe(true);
});

// 【補足】独自スキーマを持つサービスは、インスタンスごとに別々の schema / validation オブジェクトを持つ
// （キャッシュを共有しない）ことを確認する。
it('isolates schema caches for different root service instances', () => {
  const first = new RootSettings();
  const second = new RootSettings();
  const options = {
    defaults: SETTINGS_DEFAULTS,
    createValidation: getSettingsZodSchema,
  };
  first.configureDefaults(options, {});
  second.configureDefaults(options, {});
  expect(first.getDefinition()?.schema).not.toBe(second.getDefinition()?.schema);
  expect(first.getDefinition()?.validation).not.toBe(second.getDefinition()?.validation);
});

// 【補足】逆に、標準の SettingsService 同士では公開スキーマと検証器のオブジェクトを共有（再利用）する。
// Zod スキーマの構築は重いため、毎回作り直さないための最適化【推測】。toBe は参照の同一性（Java の ==）を比較する。
it('reuses public schemas and validators across default service instances', () => {
  const first = new SettingsService();
  const second = new SettingsService();
  const options = {
    defaults: SETTINGS_DEFAULTS,
    createValidation: getSettingsZodSchema,
  };
  first.configureDefaults(options, {});
  second.configureDefaults(options, {});
  for (const service of [first, second]) {
    expect(service.getDefinition()?.schema).toBe(getSettingsSchema());
    expect(service.getDefinition()?.validation).toBe(getSettingsZodSchema());
  }
});

// 【補足】旧来の形式（schema と validation を直接渡す「明示的な定義」）で一度設定されたら、
// 後から defaults 形式で configureDefaults() されても上書きされないことを確認する（先勝ち）。
it('accepts the legacy explicit definition without replacing it with defaults', async () => {
  const service = new SettingsService();
  const definition = {
    schema: { custom: { default: 'explicit' } },
    validation: z.object({ custom: z.literal('explicit').optional() }),
  };
  try {
    service.configureDefaults(definition, {});
    service.configureDefaults(
      { defaults: SETTINGS_DEFAULTS, createValidation: getSettingsZodSchema },
      {},
    );
    expect(service.getDefinition()).toBe(definition);
  } finally {
    await service.dispose();
  }
});

// 【補足】コンストラクタに明示的な定義を渡したサービスでは、
//   1. createCliSettingsService() が getSchema() を呼ばず、渡した定義をそのまま使う
//   2. 設定のマージ（解決）で、その定義の既定値（'explicit'）が使われる
//   3. フラグ設定ファイルの読み込み（loadFlagSettings）とツールによる書き込み検証
//      （createSettingsContentValidator）にも、同じ検証器が使われて rootOnly の誤りを指摘する
// ことを確認する。読み込み・マージ・書き込み検証で規則が食い違わないことが目的。
it('uses explicitly supplied rules for session merge and file validation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'settings-explicit-rules-'));
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(root);
  const definition = {
    schema: { rootOnly: { default: 'explicit' } },
    validation: z
      .object({ rootOnly: z.literal('explicit').optional() })
      .passthrough(),
  };
  const service = new SettingsService(definition);
  const getSchema = vi.spyOn(service, 'getSchema');
  try {
    createCliSettingsService({ service, environmentPolicy: 'session' });
    expect(getSchema).not.toHaveBeenCalled();
    expect(service.getDefinition()).toBe(definition);
    const options = { projectPath: root, sources: [] as const };
    expect(service.resolve(options).merged).toHaveProperty('rootOnly', 'explicit');
    const flagPath = join(root, 'flags.json');
    const content = JSON.stringify({ rootOnly: 'wrong' });
    writeFileSync(flagPath, content);
    const { validation } = definition;
    expect(loadFlagSettings(flagPath, validation).errors).toEqual([
      expect.objectContaining({ message: expect.stringContaining('rootOnly') }),
    ]);
    const validateWrite = createSettingsContentValidator(validation);
    expect(validateWrite(join(root, CONFIG_DIR, 'settings.json'), content)).toContain(
      'rootOnly',
    );
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// 【補足】独自スキーマのサービス（rootService）と、引数なしで作る標準サービス（commandService。
// サブコマンドなどが設定を読むためのもの）を同時に作り、互いに影響しないことを確認する。
//   - rootService: 既定値 'local' が reload() 後も維持され、不正値はエラー。
//   - commandService: rootOnly を知らないので 'invalid' もエラーにならずそのまま通る。
//   - 公開の getDefaultsFromSchema() にも rootOnly は現れない。
it('binds root defaults and merge rules to that service without changing command readers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'root-settings-中文 空格-'));
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(root);
  const rootService = createCliSettingsService({
    service: new RootSettings(),
    environmentPolicy: 'session',
  });
  const commandService = createCliSettingsService();
  try {
    expect(rootService).toBeInstanceOf(RootSettings);
    expect(commandService.constructor).toBe(SettingsService);
    const options = { projectPath: root, sources: [] as const };
    const loaded = rootService.resolve(options);
    expect(Reflect.get(loaded.merged, 'rootOnly')).toBe('local');
    loaded.reload();
    expect(Reflect.get(loaded.merged, 'rootOnly')).toBe('local');
    const invalid = rootService.resolve({
      ...options,
      flagSettings: { rootOnly: 'invalid' },
    });
    expect(invalid.errors.length).toBeGreaterThan(0);
    const command = commandService.resolve({
      ...options,
      flagSettings: { rootOnly: 'invalid' },
    });
    expect(command.errors).toEqual([]);
    expect(Reflect.get(command.merged, 'rootOnly')).toBe('invalid');
    expect(getDefaultsFromSchema()).not.toHaveProperty('rootOnly');
  } finally {
    await rootService.dispose();
    await commandService.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
