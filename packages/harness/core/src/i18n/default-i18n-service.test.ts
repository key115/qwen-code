/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DefaultI18nService } from './default-i18n-service.js';
import {
  getI18nService,
  getStaticI18nService,
  initializeI18nService,
  installI18nService,
  resetI18nService,
} from './index.js';

// 【補足】このファイルの役割: i18n/index.ts が持つ「プロセス全体で 1 つの I18nService」を
// 登録・取得・破棄する関数群（installI18nService / initializeI18nService / getI18nService /
// resetI18nService）と、登録前でも使える静的サービス getStaticI18nService() の振る舞いを検証する。
// 本番では harness/cli の各 *AppFramework.ts が起動時に install → initialize の順で呼ぶため、
// その順序の約束（二重登録の禁止、reset での dispose など）が壊れていないかをここで守る。

// 【補足】グローバル変数を共有するテスト同士が干渉しないよう、毎回登録を解除し、
// vi.spyOn で差し替えたメソッド（fetch など）も元に戻す。Java の @AfterEach に相当。

afterEach(() => {
  resetI18nService();
  vi.restoreAllMocks();
});

describe('static I18nService and installation', () => {
  // 【補足】getI18nService() は「取得するだけ」で勝手にサービスを生成しない（遅延生成しない）こと、
  // initializeI18nService() を呼んで初めて既定実装 DefaultI18nService が登録されることを確認する。
  it('initializes the Core default without creating a service on access', () => {
    expect(getI18nService()).toBeUndefined();
    initializeI18nService();
    expect(getI18nService()).toBeInstanceOf(DefaultI18nService);
  });

  // 【補足】登録ライフサイクルの検証:
  //   1. 同じインスタンスを 2 回 install しても例外にならず、そのまま保持される（冪等）
  //   2. initializeI18nService() は登録済みインスタンスの initSync() を 1 回だけ呼ぶ
  //   3. 別インスタンスの二重登録は例外（初期化順序のバグを早期に検出するため）
  //   4. resetI18nService() で dispose() が呼ばれ、未登録状態（undefined）に戻る
  // vi.spyOn は実メソッドを呼びつつ呼び出し回数を記録する「スパイ」（Mockito の spy に近い）。
  it('retains the installed instance and releases it on reset', () => {
    const service = new DefaultI18nService();
    const init = vi.spyOn(service, 'initSync');
    const dispose = vi.spyOn(service, 'dispose');
    installI18nService(service);
    installI18nService(service);
    expect(getI18nService()).toBe(service);
    initializeI18nService();
    expect(init).toHaveBeenCalledOnce();
    expect(() => installI18nService(new DefaultI18nService())).toThrow();
    resetI18nService();
    expect(dispose).toHaveBeenCalledOnce();
    expect(getI18nService()).toBeUndefined();
  });

  // 【補足】静的サービスは組み込みの英語文言だけを返す「読み取り専用」実装であることを検証する。
  // - init()/ensureLocale('zh-CN') を呼んでもネットワーク取得（fetch）をしない
  // - ロケールに zh-CN を指定しても英語の既定文言が返る
  // - 未知のキーは空文字、未知のエラーコード（116）は呼び出し側が渡した fallback を返す
  // - スナップショットが変わらず、購読者（listener）にも通知されない
  // 登録前の早い段階（起動直後のエラー表示など）でも安全に使えることを保証するため。
  it('serves existing defaults and missing-key fallbacks without fetching', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const service = getStaticI18nService();
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    const snapshot = service.getSnapshot();
    service.initSync();
    await service.init();
    await service.ensureLocale('zh-CN');
    expect(service.getModelDescription('auto', 'zh-CN')).toBe(
      'Smartly select the optimal model, balancing performance and cost',
    );
    expect(service.get('quota.package.unknown.title')).toBe('');
    expect(service.hasModelDescription('unknown')).toBe(false);
    expect(service.getErrorCodeMessage(122, 'fallback')).toBe(
      'Your Billing Group has reached its Credits limit for this billing cycle. Please contact admin to continue.',
    );
    expect(service.getErrorCodeMessage(116, 'fallback')).toBe('fallback');
    expect(service.getSnapshot()).toBe(snapshot);
    expect(listener).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    unsubscribe();
  });
});
