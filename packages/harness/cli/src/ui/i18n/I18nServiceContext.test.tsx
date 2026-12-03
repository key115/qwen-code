/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultI18nCatalog } from '@qwen-code/core';

import { memo, useMemo } from 'react';
import { act } from 'react';
import { Text } from 'ink';
import { expect, it } from 'vitest';
import { DefaultI18nService } from '@qwen-code/core';
import { render } from '../../test-utils/render.js';
import { I18nServiceProvider, useI18nService } from './I18nServiceContext.js';

// 【補足】このファイルの役割: I18nServiceContext.tsx の useI18nService() が、
// サービスのインスタンスは同じまま「中身（言語・翻訳カタログ）」だけ変わった場合でも
// コンポーネントを再描画させられることを検証する。
// render は packages/harness/cli/src/test-utils/render.js のテスト用ヘルパーで、
// Ink（ターミナル用の React レンダラー）の出力を文字列フレーム（lastFrame()）として取り出せる。

// 【補足】検証の要点:
// - Probe は memo() でラップされ、さらに useMemo で翻訳結果をキャッシュしている。
//   つまり「依存値（getUiText）が変わらない限り再計算されない」状態をわざと作っている。
// - その上で 1) 言語を zh-CN に切り替える 2) 新しいカタログを登録する、の 2 段階で
//   表示が更新されることを確認する。
// - expect(i18n).toBe(service) で、フックが返すのは常に同じサービスインスタンス
//   （参照が安定している）ことも確かめている。
// 表示が更新されるのは、DefaultI18nService の get ゲッター
// （packages/harness/core/src/i18n/default-i18n-service.ts）が revision（更新番号）が
// 変わるたびに新しい関数参照を返し、useMemo の依存が変わるため。この契約が崩れると、
// 言語を切り替えても memo 化された画面だけ古い言語のまま残る不具合になる。
it('refreshes memoized text on language and catalog updates with a stable service', async () => {
  const service = new DefaultI18nService();
  service.registerCatalog(
    new DefaultI18nCatalog({
      en: { title: 'English' },
      'zh-CN': { title: '中文' },
    }),
  );
  const Probe = memo(() => {
    const i18n = useI18nService();
    const getUiText = i18n.get;
    const text = useMemo(() => getUiText('title'), [getUiText]);
    expect(i18n).toBe(service);
    return <Text>{text}</Text>;
  });
  Probe.displayName = 'I18nMemoProbe';
  const result = await render(
    <I18nServiceProvider service={service}>
      <Probe />
    </I18nServiceProvider>,
  );
  expect(result.lastFrame()).toContain('English');
  // 【補足】act() は React の状態更新を確定させるためのテスト用ラッパー。
  // React の外（サービス）から更新を起こすので、act で囲まないと警告や描画漏れが起きる。
  act(() =>
    service.configureUi({
      locale: 'zh-CN',
      preference: 'zh-CN',
      dynamicContentEnabled: true,
    }),
  );
  await result.waitUntilReady();
  expect(result.lastFrame()).toContain('中文');
  // 【補足】言語はそのままで、同じロケール zh-CN の訳を上書きするカタログを追加登録する。
  // 後から登録したカタログが優先され、画面にも即座に反映されることを確認する。
  act(() =>
    service.registerCatalog(
      new DefaultI18nCatalog({ 'zh-CN': { title: '产品' } }),
    ),
  );
  await result.waitUntilReady();
  expect(result.lastFrame()).toContain('产品');
  result.unmount();
});
