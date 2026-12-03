/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadCliRuntimeHelpers } from '@qwen-code/cli';
import {
  SettingsService,
  type SettingsSchema,
  type SettingsSchemaDefaults,
  type SettingsSchemaType,
} from '@qwen-code/resource';

// 【補足】このファイルの役割: 共通の設定サービス（@qwen-code/resource の SettingsService）を継承し、
// Qwen 版 CLI 固有の既定値を上書きする。具体的には「利用統計の送信（usageStatisticsEnabled）」の既定値を false にする。
// main.ts の prepareSettings から prepareQwenSettings() が呼ばれ、CLI 全体で使う設定サービスがこのクラスに差し替わる。

// Shared per defaults object so every service reuses one compiled validator.
// defaults オブジェクトごとにスキーマを共有し、どのサービスも同じコンパイル済みバリデーターを再利用できるようにする。
// 【補足】WeakMap はキーのオブジェクトが不要になれば自動的にエントリも回収される Map（Java の WeakHashMap に相当）。
// 同じ defaults に対して毎回新しいスキーマを作ると、検証器の再コンパイルが走って無駄になるためキャッシュしている。
const schemas = new WeakMap<SettingsSchemaDefaults, SettingsSchema>();

/** Usage statistics are opt-in: the open-source build sends nothing by default. （利用統計はオプトイン方式。オープンソース版は既定では何も送信しない） */
// 【補足】getSchema() を override し、基底のスキーマをスプレッド構文でコピーしたうえで
// privacy.properties.usageStatisticsEnabled.default だけを false に置き換えた新しいスキーマを返す
// （元のオブジェクトは変更しない）。
export class QwenSettingsService extends SettingsService {
  override getSchema(defaults: SettingsSchemaDefaults): SettingsSchema {
    let schema = schemas.get(defaults);
    if (!schema) {
      const base = super.getSchema(defaults) as SettingsSchemaType;
      const { privacy } = base;
      schema = {
        ...base,
        privacy: {
          ...privacy,
          properties: {
            ...privacy.properties,
            usageStatisticsEnabled: {
              ...privacy.properties.usageStatisticsEnabled,
              default: false,
            },
          },
        },
      };
      schemas.set(defaults, schema);
    }
    return schema;
  }
}

// 【補足】AppFramework に「設定サービスを作るファクトリー」を登録する。戻り値は登録を元に戻す関数
// （テストで後片付けに使える）。loadCliRuntimeHelpers() は CLI 実行時ヘルパーを遅延読み込みする。
export async function prepareQwenSettings(): Promise<() => void> {
  const { AppFramework } = await loadCliRuntimeHelpers();
  return AppFramework.setSettingsServiceFactory(
    () => new QwenSettingsService(),
  );
}
