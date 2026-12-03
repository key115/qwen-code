/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultI18nCatalog } from '@qwen-code/core';

import { afterEach, expect, it, vi } from 'vitest';
import { createTestI18nService } from '../../test-utils/i18n.js';
import {
  bindUiLocale,
  getUiLocale,
  onUiLocaleChange,
  resetUiLocaleForTest,
} from './uiLocaleState.js';
// 【補足】このファイルの役割: uiLocaleState.ts（React の外からも現在の UI ロケールを参照・購読できる
// モジュールレベルのグローバル状態）を検証する。
// グローバル状態はテスト間で残るため、afterEach で resetUiLocaleForTest を呼んで毎回初期化する。
afterEach(resetUiLocaleForTest);
// 【補足】検証の流れ:
//   1. bind 前は getUiLocale() が undefined
//   2. bind した瞬間に現在値 'en' がリスナーへ通知される
//   3. カタログ登録（言語は変わらない）では通知されず、configureUi で zh-CN にしたときだけ通知される
//      → listener の呼び出し履歴が [['en'], ['zh-CN']] の 2 回だけになる
//   4. stop() 後は getUiLocale() が undefined に戻り、以降の言語変更は通知されない
it('follows only language changes of the bound instance and unsubscribes', () => {
  expect(getUiLocale()).toBeUndefined();
  const service = createTestI18nService();
  const listener = vi.fn();
  onUiLocaleChange(listener);
  const stop = bindUiLocale(service);
  service.registerCatalog(new DefaultI18nCatalog({ en: { key: 'value' } }));
  service.configureUi({
    locale: 'zh-CN',
    preference: 'zh-CN',
    dynamicContentEnabled: false,
  });
  expect(getUiLocale()).toBe('zh-CN');
  expect(listener.mock.calls).toEqual([['en'], ['zh-CN']]);
  stop();
  expect(getUiLocale()).toBeUndefined();
  service.configureUi({
    locale: 'en',
    preference: 'en',
    dynamicContentEnabled: false,
  });
  expect(listener).toHaveBeenCalledTimes(2);
});
