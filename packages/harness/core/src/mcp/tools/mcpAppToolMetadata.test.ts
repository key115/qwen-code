/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isMcpAppToolVisible } from './mcpAppToolMetadata.js';

// 【補足】このファイルの役割: mcpAppToolMetadata.ts の isMcpAppToolVisible() の単体テスト。
// MCP Apps 拡張ではツールの `_meta.ui.visibility` に 'model'（LLM が呼べる）/ 'app'（UI アプリだけが呼べる）
// を宣言する。この判定を誤ると、アプリ専用ツールを LLM が勝手に呼べてしまう（またはその逆）ため、
// 宣言なし・正しい宣言・不正な宣言の 3 パターンを検証している。

describe('isMcpAppToolVisible', () => {
  // 【補足】visibility の宣言がない通常の MCP ツールは、モデルとアプリの両方に公開される（後方互換）。
  it('offers a tool without visibility metadata to both audiences', () => {
    expect(isMcpAppToolVisible({}, 'model')).toBe(true);
    expect(isMcpAppToolVisible({ _meta: {} }, 'app')).toBe(true);
  });

  // 【補足】配列で正しく宣言されていれば、その内容どおりに公開先が決まることを全組み合わせで確認。
  it('reads the declared visibility', () => {
    const appOnly = { _meta: { ui: { visibility: ['app'] } } };
    const modelOnly = { _meta: { ui: { visibility: ['model'] } } };
    const both = { _meta: { ui: { visibility: ['model', 'app'] } } };

    expect(isMcpAppToolVisible(appOnly, 'model')).toBe(false);
    expect(isMcpAppToolVisible(appOnly, 'app')).toBe(true);
    expect(isMcpAppToolVisible(modelOnly, 'model')).toBe(true);
    expect(isMcpAppToolVisible(modelOnly, 'app')).toBe(false);
    expect(isMcpAppToolVisible(both, 'model')).toBe(true);
    expect(isMcpAppToolVisible(both, 'app')).toBe(true);
  });

  // 【補足】配列でなく文字列で書かれた不正な宣言は、安全側に倒して拒否（fail closed）される。
  // 'app' という文字列は「アプリ専用」の意図と読めるので、モデルに公開してはいけない。
  it('fails closed for the model when the declaration is malformed', () => {
    expect(
      isMcpAppToolVisible({ _meta: { ui: { visibility: 'app' } } }, 'model'),
    ).toBe(false);
    expect(
      isMcpAppToolVisible({ _meta: { ui: { visibility: 'model' } } }, 'app'),
    ).toBe(false);
  });
});
