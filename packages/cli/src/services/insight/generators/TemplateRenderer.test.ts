/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { InsightData } from '../types/StaticInsightTypes.js';

// 【補足】このファイルの役割: TemplateRenderer（./TemplateRenderer.ts）の単体テスト。TemplateRenderer は
// insight レポートの集計データ（InsightData）を HTML 内の <script> に `window.INSIGHT_DATA = {...};` として
// 埋め込み、単一の HTML ファイルを生成する（StaticInsightGenerator.ts から呼ばれる）。
// ここではセキュリティ上重要な「埋め込み時のエスケープ」を検証する。セッション由来の文字列に
// `</script>` が含まれていると、そこでスクリプトが終わって任意の HTML が注入される（XSS）おそれがあるため。

// Stub the web-templates bundle so the renderer can be imported in isolation.
// web-templates のバンドルをスタブに差し替え、レンダラーを単独で import できるようにする。
// 【補足】vi.mock は import より先に巻き上げ（hoist）られる。その後の動的 import（await import(...)）で
// TemplateRenderer を読み込むと、モック済みの INSIGHT_JS / INSIGHT_CSS（空文字列）が使われる。
vi.mock('@qwen-code/web-templates', () => ({
  INSIGHT_JS: '',
  INSIGHT_CSS: '',
}));

const { TemplateRenderer } = await import('./TemplateRenderer.js');

// 【補足】テスト用の最小限の InsightData を作るヘルパー。overrides で一部のフィールドだけ差し替える。
// Partial<T> は「T の全プロパティを省略可能にした型」（TypeScript の組み込みユーティリティ型）。
function makeInsights(overrides: Partial<InsightData> = {}): InsightData {
  return {
    heatmap: {},
    currentStreak: 0,
    longestStreak: 0,
    longestWorkDate: null,
    longestWorkDuration: 0,
    activeHours: {},
    latestActiveTime: null,
    ...overrides,
  } as InsightData;
}

describe('TemplateRenderer', () => {
  it('escapes `<` in report data so it cannot break out of the inline script', async () => {
    const renderer = new TemplateRenderer();
    const payload = '</script><img src=x onerror=alert(1)>';
    const html = await renderer.renderInsightHTML(
      makeInsights({ latestActiveTime: payload }),
    );

    // The raw closing tag / injected element must not appear verbatim.
    // 生の閉じタグや注入された要素が、そのままの形で出力に現れてはならない。
    // 【補足】`<` は `\u003c` に置換され、JSON としては同じ文字のまま HTML パーサーにはタグに見えなくなる。
    expect(html).not.toContain('</script><img');
    expect(html).toContain('\\u003c/script\\u003e');
  });

  it('escapes U+2028/U+2029 so pre-ES2019 engines can still parse the script', async () => {
    const renderer = new TemplateRenderer();
    // U+2028 (line separator) and U+2029 (paragraph separator) are passed
    // through raw by JSON.stringify but are line terminators to older engines.
    // U+2028（行区切り）と U+2029（段落区切り）は JSON.stringify ではそのまま出力されるが、
    // 古い JavaScript エンジン（ES2019 より前）では文字列リテラル中の改行とみなされ構文エラーになる。
    const payload = 'line1\u2028line2\u2029line3';
    const html = await renderer.renderInsightHTML(
      makeInsights({ latestActiveTime: payload }),
    );

    // The raw separators must not survive into the inline script; the escaped
    // forms must appear instead.
    // 生の区切り文字はインラインスクリプトに残ってはならず、代わりにエスケープ形式が現れなければならない。
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('\u2029');
    expect(html).toContain('\\u2028');
    expect(html).toContain('\\u2029');

    // And the escape must round-trip back to the original characters.
    // さらに、エスケープしたものを JSON.parse すると元の文字に戻る（往復で情報が失われない）こと。
    // 【補足】`match![1]` の `!` は非 null アサーション（null でないとコンパイラに伝える TypeScript の構文）。
    const match = html.match(/window\.INSIGHT_DATA = (.*);/);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1]) as InsightData;
    expect(parsed.latestActiveTime).toBe(payload);
  });

  // 【補足】エスケープはあくまで HTML 埋め込み用であり、ブラウザ側で読み取るデータ自体は変わらないことを確認する。
  it('preserves the original data after JSON.parse (escape round-trips)', async () => {
    const renderer = new TemplateRenderer();
    const payload = '</script><b>hi</b>';
    const html = await renderer.renderInsightHTML(
      makeInsights({ latestActiveTime: payload }),
    );

    const match = html.match(/window\.INSIGHT_DATA = (.*);/);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1]) as InsightData;
    expect(parsed.latestActiveTime).toBe(payload);
  });
});
