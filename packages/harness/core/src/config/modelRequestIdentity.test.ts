/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/modelRequestIdentity.ts の getModelRequestIdentity() のテスト。
// この関数はアクセスモード（'local' / 'sdk' など）とプロバイダー ID 一覧を JSON 文字列化した
// 「識別子」を返す。識別子が変わったら、モデルリクエスト用の設定/クライアントを作り直す判断に使われる【推測】。

import { describe, expect, it } from 'vitest';
import { getModelRequestIdentity } from './modelRequestIdentity.js';
import type { ModelProvider } from '../provider/modelProvider.js';

describe('provider request identity', () => {
  // 【補足】プロバイダーが空でも動き、同じ入力なら同じ文字列（toBe は文字列の値比較）、
  // アクセスモードが違えば違う文字列になることを確認する。
  it('works without a product or account policy', () => {
    expect(getModelRequestIdentity('local', [])).toBe(
      getModelRequestIdentity('local', []),
    );
    expect(getModelRequestIdentity('sdk', [])).not.toBe(
      getModelRequestIdentity('local', []),
    );
  });

  // 【補足】プロバイダーが 1 つでも増減すれば識別子が変わることを確認する。
  // 選択中のモデルは識別子に含まれないため、モデル切り替えだけでは識別子は変わらない設計。
  it('includes every contributed provider, independent of the selected model', () => {
    const providers = [
      { providerId: 'first' },
      { providerId: 'second' },
    ] as ModelProvider[];
    const initial = getModelRequestIdentity('local', providers);
    expect(getModelRequestIdentity('local', providers.slice(0, 1))).not.toBe(
      initial,
    );
    expect(getModelRequestIdentity('local', providers.slice(1))).not.toBe(
      initial,
    );
  });
});
