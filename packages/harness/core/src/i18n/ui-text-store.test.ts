/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultI18nCatalog } from './default-i18n-catalog.js';

import { describe, expect, it, vi } from 'vitest';
import { DefaultI18nService } from './default-i18n-service.js';

// 【補足】このファイルの役割: DefaultI18nService のインスタンス単位の UI 文言検索
// （get() によるキー → 文言の解決、カタログ登録、プレースホルダー補間、購読通知、
// 数値・日付の書式化）を検証する。グローバル登録（i18n/index.ts）を介さず、
// new したインスタンスを直接使う点が default-i18n-service.test.ts との違い。

describe('instance UI text lookup', () => {
  // 【補足】カタログ（I18nCatalog）は getTemplate(key, locale) さえ実装していれば何でもよい、
  // というインターフェース契約の確認。オブジェクトリテラルで即席のカタログを渡している。
  // 見つからないキーはキー文字列そのものを返す（画面にキーが出るので翻訳漏れに気づける）。
  it('accepts independent catalog providers without knowing their storage or role', () => {
    const service = new DefaultI18nService();
    service.registerCatalog({
      getTemplate: (key, locale) =>
        key === 'title' && locale === 'en' ? 'Custom title' : undefined,
    });
    expect(service.get('title')).toBe('Custom title');
    expect(service.get('missing')).toBe('missing');
  });
  // 【補足】複数の振る舞いをまとめて検証している:
  //   1. '{brand}:{n}:{missing}' の補間で、値 0 も正しく埋まり、渡していない {missing} はそのまま残る
  //   2. 同じカタログを再登録してもスナップショットは変わらず、通知も増えない（変化時のみ通知）
  //   3. 別カタログを登録すると後勝ちで 'Updated' になる
  //   4. stop()（購読解除）後は configureUi で zh-CN にしても listener は呼ばれない
  //   5. formatNumber/formatDate は現在ロケール（zh-CN）の Intl API と同じ結果になる
  it('interpolates static params, preserves missing params and publishes only changes', () => {
    const service = new DefaultI18nService();
    const listener = vi.fn();
    const stop = service.subscribe(listener);
    const entries = { title: '{brand}:{n}:{missing}' };
    const catalog = new DefaultI18nCatalog({ en: entries });
    service.registerCatalog(catalog);
    expect(service.get('title', { brand: 'Qwen', n: 0 })).toBe(
      'Qwen:0:{missing}',
    );
    const snapshot = service.getSnapshot();
    service.registerCatalog(catalog);
    expect(service.getSnapshot()).toBe(snapshot);
    expect(listener).toHaveBeenCalledTimes(1);
    service.registerCatalog(
      new DefaultI18nCatalog({ en: { title: 'Updated' } }),
    );
    expect(service.get('title')).toBe('Updated');
    stop();
    service.configureUi({
      locale: 'zh-CN',
      preference: 'auto',
      dynamicContentEnabled: false,
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(service.formatNumber(1234.5)).toBe(
      new Intl.NumberFormat('zh-CN').format(1234.5),
    );
    expect(service.formatDate(0, { timeZone: 'UTC' })).toBe(
      new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC' }).format(0),
    );
  });

  // 【補足】キーの種類ごとの「見つからないとき」の扱いの違いを確認する。
  // - モデル説明（modelSelector.item.*.markdownDescription）の未知キー → 空文字（説明欄を出さない）
  // - エラーコード（error.code.*）の未知キー → params.message の生メッセージをそのまま返す
  // - 既知のモデル（auto）の説明は組み込み文言が返る
  it('keeps dynamic missing values empty and error fallbacks unchanged', () => {
    const service = new DefaultI18nService();
    expect(service.get('modelSelector.item.unknown.markdownDescription')).toBe(
      '',
    );
    expect(service.get('error.code.unknown', { message: 'raw' })).toBe('raw');
    expect(
      service.get('modelSelector.item.auto.markdownDescription'),
    ).toContain('Smartly');
  });
});
