/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelProjectionOptions.ts の buildModelProjectionOptions() の単体テスト。
// この関数は「どのモデル/どのカスタムプロバイダー（custom provider）向けにメッセージ履歴を整形するか」を
// 表すオプション（targetModel / targetCustomProviderId）を作る。結果は
// event-bus/llm/request-preparation.ts や agents/run-agent.ts から、LLM へ送る前のメッセージ正規化
// （normalizeMessagesForAPI）に渡される。ここが誤ると、別プロバイダー向けの端末側クリーンアップが
// 誤って適用され、送信メッセージが壊れる可能性がある。
import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import { buildModelProjectionOptions } from './modelProjectionOptions.js';

// 模拟名称相同的本地配置，验证已选定的模型不会误用它。
// （訳）同名のローカル設定（カスタムプロバイダー登録）を模擬し、すでに選定済みのモデルがそれを誤用しないことを確かめる。
// 【補足】`as unknown as Config` は、必要なメソッドだけを持つ偽オブジェクトを Config 型として扱うための
// 二段キャスト。Java のように interface を全部実装しなくてもテストできる（型チェックを意図的に回避している）。
const config = {
  getCustomProviderRegistry: () => ({
    getProviderForModel: () => ({ providerId: 'local-provider' }),
  }),
} as unknown as Config;

describe('buildModelProjectionOptions', () => {
  // 【補足】resolvedBy(source) は「モデル選択（ModelSelection）がどのプロバイダー経由で解決されたか」を
  // source に入れた最小限の偽オブジェクトを返すヘルパー。
  const resolvedBy = (source: string) =>
    ({
      model: { key: 'target', source },
      config: {},
      source: 'fixed',
    }) as unknown as ModelSelection;

  // 【補足】Qoder（サーバー側でルーティングされるプロバイダー）経由の選択では、端末側のクリーンアップ用の
  // targetCustomProviderId を付けないこと（＝サーバー側の処理に任せる）を検証する。
  it('keeps provider-served selections out of local cleanup', () => {
    expect(
      buildModelProjectionOptions(config, 'target', resolvedBy('qoder')),
    ).toEqual({ targetModel: 'target' });
  });

  // 【補足】選択結果（resolution）があれば、レジストリ（config 側の 'local-provider'）ではなく
  // 選択されたプロバイダー ID を優先することを検証する。同名モデルが複数プロバイダーにある場合の取り違え防止。
  it('uses the selected provider instead of the registry fallback', () => {
    expect(
      buildModelProjectionOptions(
        config,
        'target',
        resolvedBy('resolved-provider'),
      ),
    ).toEqual({
      targetModel: 'target',
      targetCustomProviderId: 'resolved-provider',
    });
  });

  // 【補足】resolution を持たない呼び出し元（autoMemoryExtractionService など）では、config のレジストリから
  // プロバイダーを引くこと、config 自体が無い場合は targetModel だけを返すことを検証する。
  it('resolves direct targets for callers without a resolved route', () => {
    expect(buildModelProjectionOptions(config, 'target')).toEqual({
      targetModel: 'target',
      targetCustomProviderId: 'local-provider',
    });
    expect(buildModelProjectionOptions(undefined, 'target')).toEqual({
      targetModel: 'target',
    });
  });
});
