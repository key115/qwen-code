/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DefaultI18nCatalog,
  type I18nCatalog,
  type I18nService,
} from '@qwen-code/core';
import { enCatalog } from './locales/en/index.js';
import { zhCNCatalog } from './locales/zh-CN/index.js';

// 【補足】このファイルの役割: CLI UI 用の翻訳辞書（英語・簡体字中国語）を 1 つのカタログに束ね、
// I18nService に登録する。
// DefaultI18nCatalog（packages/harness/core/src/i18n/default-i18n-catalog.ts）は、要求ロケールに
// キーが無ければ英語にフォールバックする。そのため zh-CN 辞書に未翻訳のキーがあっても英語で表示される。

// 【補足】CLI 全体で共有する不変のカタログ（モジュール読み込み時に 1 回だけ生成）。
export const cliUiCatalog: I18nCatalog = new DefaultI18nCatalog({
  en: enCatalog,
  'zh-CN': zhCNCatalog,
});

// 【補足】サービスにカタログを登録する。packages/harness/cli/src/framework/tuiAppFramework.ts から
// 呼ばれる。登録しないと getTemplate() がキー文字列そのもの（例: 'shortcut.close'）を返してしまう。
export function registerCliUiMessages(service: I18nService): void {
  service.registerCatalog(cliUiCatalog);
}
