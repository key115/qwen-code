/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  parseSdkSkillEvolutionConfig,
  resolveSdkSkillEvolutionEnablement,
  parseSdkEvolutionConfig,
} from './sdkSkillEvolution.js';

// 【補足】このファイルの役割: sdkSkillEvolution.ts の設定検証の単体テスト。
// スキル進化（skill evolution: 会話を振り返ってスキル＝再利用可能な手順書の追加・改善案を出させる機能）の
// SDK 設定が、正しい入力は受け付けて既定値を補い、不正な入力は項目名入りのエラーで拒否することを確認する。
// SDK（プロトコル経由の JSON）は型が保証されないので、境界値（0, 11, 1.5）や型違い（数値の ID）も試している。

describe('sdk skill evolution configuration', () => {
  // 【補足】evolution 設定のルートは { skill: {...} } という名前空間の形で、skill 配下がそのまま解釈されること、
  // ルートがオブジェクトでなければ拒否されることを確認する。native モードでも reviewThreshold は指定できる。
  it('reads skill evolution beneath the evolution namespace', () => {
    expect(parseSdkEvolutionConfig({
      skill: {
        requester: 'sdk',
        mode: 'native',
        generation: { turnComplete: { reviewThreshold: 7 } },
      },
    })).toEqual({
      skill: {
        requester: 'sdk',
        mode: 'native',
        generation: { turnComplete: { reviewThreshold: 7 } },
      },
    });
    expect(() => parseSdkEvolutionConfig('invalid')).toThrow(
      /evolution must be an object/,
    );
  });

  // 【補足】custom モードで maxSuggestions だけ指定した場合、enabled は true で補われ、未指定の prompt / turnComplete は
  // undefined のプロパティとして残る（toEqual は undefined のプロパティと欠落を区別しないので、どちらでも通る）。
  // resolveSdkSkillEvolutionEnablement() では生成もターン完了時の実行も既定で有効になる。
  it('parses custom generation options and defaults generation on', () => {
    const config = parseSdkSkillEvolutionConfig({
      requester: 'sdk',
      mode: 'custom',
      generation: {
        maxSuggestions: 4,
      },
    });
    expect(config).toEqual({
      requester: 'sdk',
      mode: 'custom',
      generation: {
        enabled: true,
        maxSuggestions: 4,
        prompt: undefined,
        turnComplete: undefined,
      },
    });
    expect(resolveSdkSkillEvolutionEnablement(config!)).toEqual({
      generationEnabled: true,
      turnCompleteEnabled: true,
    });
  });

  // 【補足】メモリ設定（sdkMemory.ts）と違い、スキル進化では書き込み先ルートを SDK から受け取らない。
  // ルートは読み込まれたスキルの場所から決まるため、roots の指定はエラーにする。
  it('rejects SDK-provided roots because roots are derived from loaded skills', () => {
    expect(() => parseSdkSkillEvolutionConfig({
      requester: 'sdk',
      mode: 'custom',
      generation: {
        roots: [{ id: 'x', path: '/tmp/x', access: 'read' }],
      },
    })).toThrow(/does not accept roots/);
  });

  // 【補足】ターン完了時のゲート（実行可否の判定）設定の矛盾・不正値を拒否する:
  //   - 生成自体が無効（enabled: false）なのに turnComplete だけ有効 → 矛盾なのでエラー
  //   - timeoutMs が 0 → 待ち時間として不正
  //   - shouldReviewCallbackId が文字列でない → 型違い
  it('rejects invalid gate timeout and disabled generation gate', () => {
    expect(() => parseSdkSkillEvolutionConfig({
      requester: 'sdk', mode: 'custom', generation: {
        enabled: false,
        turnComplete: { enabled: true },
      },
    })).toThrow(/cannot be enabled/);
    expect(() => parseSdkSkillEvolutionConfig({
      requester: 'sdk', mode: 'custom', generation: {
        turnComplete: { timeoutMs: 0 },
      },
    })).toThrow(/timeoutMs/);
    expect(() => parseSdkSkillEvolutionConfig({
      requester: 'sdk', mode: 'custom', generation: {
        turnComplete: { shouldReviewCallbackId: 1 },
      },
    })).toThrow(/shouldReviewCallbackId/);
  });

  // 【補足】reviewThreshold は 1〜10 の整数。下限未満（0）、上限超過（11）、非整数（1.5）をそれぞれ拒否する。
  it.each([0, 11, 1.5])(
    'rejects review threshold %s outside the integer range 1 to 10',
    (reviewThreshold) => {
      expect(() => parseSdkSkillEvolutionConfig({
        requester: 'sdk',
        mode: 'native',
        generation: { turnComplete: { reviewThreshold } },
      })).toThrow(/reviewThreshold.*between 1 and 10/);
    },
  );
});
