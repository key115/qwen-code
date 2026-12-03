/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildProviderTemplate,
  codingPlanProvider,
  computeModelListVersion,
  getDefaultModelIds,
  tokenPlanProvider,
} from '@qwen-code/qwen-code-core';

import {
  CodingPlanRegion,
  getSubscriptionPlanConfig,
} from './subscriptionPlanDefinitions.js';

// 【補足】このファイルの役割: subscriptionPlanDefinitions.ts のユニットテスト。
// VS Code 拡張から Alibaba Cloud ModelStudio のサブスクリプションプラン
// （Token Plan / Coding Plan）でサインインする際、拡張は settings.json に書き込む
// モデル一覧（template）・baseUrl・バージョン値を getSubscriptionPlanConfig() から得る。
// これらが CLI 側（@qwen-code/qwen-code-core のプロバイダープリセット）とずれると、
// CLI 起動時に「プロバイダー更新があります」という誤ったプロンプトが出たり、
// 古いモデル ID が IDE 側に残ったりする。そこで core の値を「正」として突き合わせる。

describe('subscription plan definitions', () => {
  // 【補足】Token Plan と Coding Plan がそれぞれ core のプリセット由来のモデル一覧を持ち、
  // 互いに別の一覧であること（Coding Plan に Token Plan 専用モデルが混入していないこと）を確認する。
  it('keeps Token Plan on its dedicated model list, sourced from the core preset', () => {
    const tokenPlan = getSubscriptionPlanConfig('token');
    const codingPlan = getSubscriptionPlanConfig('coding');

    // Pinning ids here would let this copy drift from the preset the CLI reads
    // — which is how a renamed built-in stayed in the IDE's list. Assert the
    // shared source instead.
    //
    // 日本語
    // ここでモデル ID を直書きで固定すると、このテスト内のコピーが CLI の読むプリセットと
    // ずれていく恐れがある（実際、名前が変わった組み込みモデルが IDE の一覧に残ったのは
    // それが原因だった）。だから直書きではなく、共通の情報源（core のプリセット）と比較する。
    expect(tokenPlan.template.map((model) => model.id)).toEqual(
      getDefaultModelIds(tokenPlanProvider),
    );
    expect(codingPlan.template.map((model) => model.id)).toEqual(
      getDefaultModelIds(codingPlanProvider),
    );
    expect(tokenPlan.template.map((model) => model.id)).not.toEqual(
      codingPlan.template.map((model) => model.id),
    );
    expect(codingPlan.template.map((model) => model.id)).not.toContain(
      'qwen3.7-max',
    );
  });

  it('records a version the CLI can reproduce from the same preset', () => {
    // The CLI recomputes this on every launch to detect a pending provider
    // update; a version it cannot reproduce shows the update prompt right
    // after signing in from the IDE.
    //
    // 日本語
    // CLI は起動のたびにこのバージョン値を計算し直し、プロバイダー設定の更新が
    // 保留中かどうかを判定する。CLI が同じ値を再現できないと、IDE からサインインした
    // 直後に更新プロンプトが出てしまう。
    // 【補足】2 プラン × 2 リージョン（中国 / グローバル）の全組み合わせで、
    // core の buildProviderTemplate() → computeModelListVersion() と一致するか確認する。
    // `as const` はタプルの要素型をリテラル型に固定する TypeScript の構文で、
    // planId が string ではなく 'token' | 'coding' として推論されるようにしている。
    for (const [planId, provider] of [
      ['token', tokenPlanProvider],
      ['coding', codingPlanProvider],
    ] as const) {
      for (const region of [CodingPlanRegion.CHINA, CodingPlanRegion.GLOBAL]) {
        const plan = getSubscriptionPlanConfig(planId, region);
        const template = buildProviderTemplate(provider, plan.baseUrl);
        expect(plan.version).toBe(computeModelListVersion(template));
        expect(plan.template).toEqual(template);
      }
    }
  });

  // 【補足】リージョン省略時の既定値が中国（cn-beijing）であること、GLOBAL 指定で
  // シンガポール（ap-southeast-1）のエンドポイントになること、モデル表示名の接頭辞が
  // リージョンに応じて変わることを確認する。`!`（non-null assertion）は「undefined ではない」と
  // コンパイラに伝える TypeScript の記法で、実行時のチェックは行わない。
  it('defaults Token Plan to China and supports the Singapore region', () => {
    const china = getSubscriptionPlanConfig('token');
    const global = getSubscriptionPlanConfig('token', CodingPlanRegion.GLOBAL);

    expect(china.region).toBe(CodingPlanRegion.CHINA);
    expect(china.baseUrl).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    const firstChinaModel = china.template[0]!;
    expect(firstChinaModel).toMatchObject({
      name: `[ModelStudio Token Plan] ${firstChinaModel.id}`,
      baseUrl:
        'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    });

    expect(global.region).toBe(CodingPlanRegion.GLOBAL);
    expect(global.baseUrl).toBe(
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    );
    const firstGlobalModel = global.template[0]!;
    expect(firstGlobalModel).toMatchObject({
      name: `[ModelStudio Token Plan for Global/Intl] ${firstGlobalModel.id}`,
      baseUrl:
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    });
  });
});
