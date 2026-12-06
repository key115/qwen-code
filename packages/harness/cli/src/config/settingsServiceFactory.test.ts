/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/core';
import {
  SettingsService,
  type SettingsSchemaDefaults,
  type SettingsSchema,
} from '@qwen-code/resource';
import { AppFramework } from '../framework/appFramework.js';
import { createCliSettingsService } from './createCliSettingsService.js';
import { getSettingsSchema } from './settingsSchema.js';

// 【補足】このファイルの役割: 設定サービスのファクトリ差し替え機構
// （../framework/appFramework.ts の AppFramework.setSettingsServiceFactory()）と、
// ./createCliSettingsService.ts の createCliSettingsService() がどのサービスを返すかを検証するテスト。
// Qwen Code を土台にした「製品」（派生アプリ）は、独自の設定項目を持つ SettingsService のサブクラスを
// グローバルなファクトリとして登録できる。登録すると、以降に作られる設定サービスはそのサブクラスになる。
// setSettingsServiceFactory() は「登録を元に戻す関数（restore）」を返す設計で、テストやエントリ終了時に解除できる。
// 【補足】ProductSettings は製品独自の項目 productOnly（既定値 'local'）を標準スキーマに追加するテスト用サブクラス。
class ProductSettings extends SettingsService {
  override getSchema(defaults: SettingsSchemaDefaults): SettingsSchema {
    return {
      ...super.getSchema(defaults),
      productOnly: {
        type: 'enum',
        label: 'Product option',
        category: 'Advanced',
        requiresRestart: false,
        showInDialog: false,
        default: 'local',
        options: [{ label: 'Local', value: 'local' }],
      },
    };
  }
}
let root: string;
// 【補足】作成したサービスと登録したファクトリの解除関数を記録し、afterEach でまとめて片付ける。
// ファクトリはグローバル状態なので、解除し忘れると後続テストに漏れてしまう。
const services: SettingsService[] = [];
const restores: Array<() => void> = [];
function create(options?: Parameters<typeof createCliSettingsService>[0]) {
  const service = createCliSettingsService(options);
  services.push(service);
  return service;
}
function install(factory: () => SettingsService) {
  const restore = AppFramework.setSettingsServiceFactory(factory);
  restores.push(restore);
  return restore;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settings-factory-中文 空格-'));
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(root);
});
afterEach(async () => {
  await Promise.allSettled(
    services.splice(0).map((service) => service.dispose()),
  );
  // 【補足】登録の逆順で解除する（スタックのように後から積んだものから戻す）。
  for (const restore of restores.splice(0).reverse()) restore();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

// 【補足】ファクトリ未登録なら標準の SettingsService がそのまま使われる。
it('uses the public default without a product registration', () => {
  expect(create().constructor).toBe(SettingsService);
});

// 【補足】既に公開スキーマを参照したり標準サービスを作ったりした後でも、ファクトリを登録できることを確認する。
//   - 登録しても公開スキーマ（getSettingsSchema()）は変わらない。
//   - ファクトリは登録時ではなく、次にサービスを作るときに初めて呼ばれる（遅延評価）。
//   - 登録前に作ったサービスは標準のまま。restore() 後は再び標準に戻る。
it('allows overriding after a schema query or an earlier default service', () => {
  const schema = getSettingsSchema();
  const previous = create();
  const factory = vi.fn(() => new ProductSettings());
  const restore = install(factory);
  expect(getSettingsSchema()).toBe(schema);
  expect(factory).not.toHaveBeenCalled();
  expect(create()).toBeInstanceOf(ProductSettings);
  expect(factory).toHaveBeenCalledOnce();
  expect(previous.constructor).toBe(SettingsService);
  restore();
  expect(create().constructor).toBe(SettingsService);
});

// 【補足】環境変数ポリシー（command: サブコマンド用 / session: セッション用）のどちらで作っても、
// 製品サブクラスのスキーマに基づく既定値（productOnly = 'local'）と検証（不正値でエラー）が適用されることを確認する。
it.each(['command', 'session'] as const)(
  '%s readers bind defaults and validation from the selected product instance',
  (environmentPolicy) => {
    install(() => new ProductSettings());
    const service = create({ environmentPolicy });
    const options = { projectPath: root, sources: [] };
    expect(service.resolve(options).merged).toHaveProperty(
      'productOnly',
      'local',
    );
    expect(
      service.resolve({
        ...options,
        flagSettings: { productOnly: 'invalid' },
      }).errors.length,
    ).toBeGreaterThan(0);
  },
);

// 【補足】service オプションで明示的にインスタンスを渡した場合は、グローバルなファクトリより優先してそれを使う。
// ファクトリは呼ばれず、渡したサービスには製品独自の項目も追加されない。
it('preserves explicit service injection ahead of the global factory', () => {
  const factory = vi.fn(() => new ProductSettings());
  install(factory);
  const explicit = new SettingsService();
  expect(create({ service: explicit })).toBe(explicit);
  expect(factory).not.toHaveBeenCalled();
  expect(explicit.getDefinition()?.schema).not.toHaveProperty('productOnly');
});

// 【補足】ファクトリを入れ子で登録し、登録とは逆でない順序（外側を先）で解除しても破綻しないことを確認する:
//   1. 外側（ProductSettings）→ 内側（OtherSettings）の順に登録。
//   2. 外側を先に解除 → 有効なのは内側のまま。
//   3. 内側を解除 → 標準に戻る（解除済みの外側が復活しない）。
//   4. 解除関数を二重に呼んでも状態は壊れない（冪等）。
it('does not revive an already removed factory during out-of-order cleanup', () => {
  class OtherSettings extends ProductSettings {}
  const restoreOuter = install(() => new ProductSettings());
  const restoreInner = install(() => new OtherSettings());
  restoreOuter();
  expect(create()).toBeInstanceOf(OtherSettings);
  restoreInner();
  expect(create().constructor).toBe(SettingsService);
  restoreInner();
  restoreOuter();
  expect(create().constructor).toBe(SettingsService);
});
