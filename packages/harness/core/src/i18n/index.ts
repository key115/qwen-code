/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { I18nService } from './i18n-service.js';
import { DefaultI18nService } from './default-i18n-service.js';

// 【補足】このファイルの役割: i18n モジュールの公開窓口（バレル）兼、プロセス全体で 1 つの
// I18nService を保持するグローバル登録所（サービスロケーター）。
// 起動の流れ: harness/cli/src/framework/*AppFramework.ts（tui / headless / daemon 等）が
//   1. installI18nService(製品版サービス) で登録
//   2. initializeI18nService() で initSync()
// し、その後 UI やコアのコードが getI18nService() で取得する。

export type {
  I18nService,
  DynamicTextSnapshot,
  I18nSnapshot,
  I18nUiState,
  MessageParams,
  UiLanguagePreference,
  I18nCatalog,
} from './i18n-service.js';
export {
  formatMessage,
  tokenizeMessage,
  getPlaceholderNames,
} from './message-format.js';
export { DefaultI18nService } from './default-i18n-service.js';
export { parseMarkdownDescription } from './markdown.js';

// 【補足】globalService: Framework が登録した本番用サービス（未登録なら undefined）。
// staticService: 組み込み文言だけを返す常に使えるサービス（登録前でも安全に使いたい箇所向け）。
let globalService: I18nService | undefined;
const staticService = new DefaultI18nService();

// 【補足】同じインスタンスの再登録は無視、別インスタンスの二重登録は例外にする
// （初期化順序のバグで二つのサービスが混在するのを防ぐ）。
/** Install the instance owned by the entry Framework. （エントリーポイントの Framework が所有するインスタンスを登録する） */
export function installI18nService(service: I18nService): void {
  if (globalService === service) return;
  if (globalService !== undefined) {
    throw new Error('I18n service has already been installed or created');
  }
  globalService = service;
}

// 【補足】未登録なら既定サービスを作って登録し、同期初期化する。`??=` は「左辺が
// null/undefined のときだけ代入」する演算子。
export function initializeI18nService(): void {
  globalService ??= new DefaultI18nService();
  globalService.initSync();
}

// 【補足】末尾の `!`（非 null アサーション）で undefined を型上は無視している。登録前に呼ぶと
// 実行時には undefined が返り、メソッド呼び出しで TypeError になる点に注意。
/** Framework initialization must install the service before consumers run. （利用側が動く前に、Framework の初期化でサービスを登録しておく必要がある） */
export function getI18nService(): I18nService {
  return globalService!;
}

export function getStaticI18nService(): I18nService {
  return staticService;
}

// 【補足】登録済みサービスを破棄して未登録状態に戻す（主にテストや再初期化用）。
// dispose() が例外を投げても finally で必ず undefined に戻す。
export function resetI18nService(): void {
  try {
    globalService?.dispose();
  } finally {
    globalService = undefined;
  }
}
export {
  isUiLanguagePreference,
  normalizeUiLanguagePreference,
  resolveUiLocale,
} from './ui-locale.js';
export type { MessageToken } from './message-format.js';

export { DefaultI18nCatalog } from './default-i18n-catalog.js';
