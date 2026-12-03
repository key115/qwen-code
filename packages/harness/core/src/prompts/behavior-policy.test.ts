/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parsePromptPolicyValue } from '../config-service/features/promptPolicy.js';
import {
  readPromptBehaviorOverrides,
  type PromptBehaviorOverrides,
} from './behavior-policy.js';
import { resolvePromptPolicy } from './bundle-resolver.js';
import { selectCommunicationVariant } from './sections/communication.js';
import { SystemPromptAssembler } from './system-prompt-assembler.js';
import {
  ALL_PROMPT_SURFACES,
  type PromptAssemblyContext,
  type PromptBundle,
} from './types.js';

// 【補足】このファイルの役割: システムプロンプトの「振る舞い系セクション」の切り替え
// （behavior-policy.ts / bundle-resolver.ts）が、参照実装（ネイティブ版 2.1.270）と
// 同じ判定・同じ文面になるかを確かめる互換性（parity）テスト。
// 振る舞い系セクションとは、モデルへの指示のうち
// - communication: 進捗や最終回答の書き方（turn_updates / outcome_first など）
// - behavior.autonomy: 「自律的に動作している」前提の指示
// - behavior.delivering_work: 成果物の引き渡し方の指示
// - behavior.act_dont_rederive: 「十分な情報があれば再検討せず実行せよ」という指示
// のこと。これらは環境変数（QWEN_*）、リモートのプロンプトポリシー、モデル、バンドル（full/lean）で決まる。
//
// 【補足】fixture（__fixtures__/native-behavior-2.1.270.json）の中身:
// - texts: 期待される文面（キー名 → 本文）
// - cases: 入力（モデル名・バンドル・ポリシー・環境変数上書き）と期待結果の組
// JSON.parse の結果は型が無い（any 相当）ため、`as { ... }` で構造を宣言している。
// new URL('./...', import.meta.url) は ESM で「このテストファイルからの相対パス」を得る定石
// （CommonJS の __dirname の代わり）。
const fixture = JSON.parse(
  readFileSync(
    new URL('./__fixtures__/native-behavior-2.1.270.json', import.meta.url),
    'utf8',
  ),
) as {
  texts: Record<string, string>;
  cases: Array<{
    name: string;
    effectiveModel: string;
    bundle: PromptBundle;
    policy: unknown;
    overrides: PromptBehaviorOverrides;
    expected: {
      communication: string;
      autonomy: boolean;
      deliveringWork: boolean;
    };
  }>;
};

// Original text and gate decisions were captured from the extracted native functions,
// with model metadata and feature lookups supplied by each fixture's inputs.
//
// 日本語
// 元の文面とゲート判定は、抽出したネイティブ版の関数から取得したもの。
// その際のモデルのメタデータや機能フラグの参照結果は、各 fixture の入力値として与えている。
describe('prompt behavior native 2.1.270 parity', () => {
  // 【補足】fixture の各ケースについて次を順に検証する（'$name' はケースの name がテスト名になる）:
  // 1. resolvePromptPolicy() の結果で autonomy / delivering_work ゲートの有効・無効が期待どおり
  // 2. すべての surface（対話 UI・headless 等の実行形態）で communication セクションの文面が期待どおり
  // 3. 組み立てた最終プロンプトに autonomy・delivering_work の文面が含まれる/含まれない
  // 4. 両方有効なら「# Delivering work」が autonomy 文より前に並ぶ（セクション順序の互換性）
  // `policy!` の `!` は非 null 表明（non-null assertion）で、直前の expect で定義済みと確認したため使っている。
  it.each(fixture.cases)('$name', async (sample) => {
    const policy = parsePromptPolicyValue(sample.policy);
    expect(policy).toBeDefined();
    const resolved = resolvePromptPolicy({
      effectiveModel: sample.effectiveModel,
      localMode: sample.bundle,
      policy: policy!,
      behaviorOverrides: sample.overrides,
    });
    expect(resolved.enabledSectionGates.includes('behavior.autonomy')).toBe(
      sample.expected.autonomy,
    );
    expect(
      resolved.enabledSectionGates.includes('behavior.delivering_work'),
    ).toBe(sample.expected.deliveringWork);

    for (const surface of ALL_PROMPT_SURFACES) {
      // 【補足】プロンプト組み立て用のコンテキスト。`...resolved` でポリシー解決結果
      // （bundle・enabledSectionGates・communication）を展開して含める。
      // renderInputs はツール一覧などの描画入力で、ここでは空（ツールなし）にしている。
      const context: PromptAssemblyContext = {
        source: 'default',
        ...resolved,
        surface,
        renderInputs: {
          usingTools: { cacheVariant: 'empty', compute: () => null },
          hostCapabilities: [],
        },
      };
      const communication =
        await selectCommunicationVariant(context).render(context);
      expect(communication?.trim()).toBe(
        fixture.texts[sample.expected.communication],
      );
      const prompt = (
        await new SystemPromptAssembler({
          sessionId: `parity:${sample.name}:${surface}`,
        }).build(context)
      ).join('\n\n');
      // Autonomy wording now supports asynchronous replies; retain native gate parity.
      // 日本語: autonomy の文面は（ネイティブ版と違い）非同期の返信に対応した表現に変わっているが、
      // ゲートの有効・無効の判定はネイティブ版と一致させる。
      // 【補足】そのため文面全体の一致ではなく、冒頭の 'You are operating autonomously.' の有無と、
      // 新旧の言い回し（'follow the interaction guidance' がある / 'cannot answer questions mid-task' が無い）で確認している。
      expect(prompt.includes('You are operating autonomously.')).toBe(
        sample.expected.autonomy,
      );
      if (sample.expected.autonomy) {
        expect(prompt).toContain('follow the interaction guidance');
        expect(prompt).not.toContain('cannot answer questions mid-task');
      }
      expect(prompt.includes(fixture.texts['delivering_work']!)).toBe(
        sample.expected.deliveringWork,
      );
      if (sample.expected.deliveringWork && sample.expected.autonomy) {
        expect(prompt.indexOf('# Delivering work')).toBeLessThan(
          prompt.indexOf('You are operating autonomously'),
        );
      }
    }
  });

  // 【補足】readPromptBehaviorOverrides() の環境変数解釈を検証する。
  // - 未設定 → undefined（「指定なし」。false とは区別し、他の設定に判断を委ねる）
  // - 'false' / '0' → false、'1' / 'true' → true（明示的な false も保持されること）
  // - 'invalid' のような解釈不能な値 → undefined（無視）
  // 最初の期待値に frontendGuidance キーが無いのは、toEqual が undefined のプロパティを無視するため。
  it('preserves absent and explicit false environment overrides', () => {
    expect(readPromptBehaviorOverrides({})).toEqual({
      turnUpdates: undefined,
      outcomeFirst: undefined,
      autonomy: undefined,
      actDontRederive: undefined,
      deliveringWork: undefined,
    });
    expect(
      readPromptBehaviorOverrides({
        QWEN_TURN_UPDATES: 'false',
        QWEN_OUTCOME_FIRST: '1',
        QWEN_AUTONOMY: 'invalid',
        QWEN_ACT_DONT_REDERIVE: 'false',
        QWEN_DELIVERING_WORK: '0',
        QWEN_FRONTEND_GUIDANCE: 'true',
      }),
    ).toEqual({
      turnUpdates: false,
      outcomeFirst: true,
      autonomy: undefined,
      actDontRederive: false,
      deliveringWork: false,
      frontendGuidance: true,
    });
  });

  // 【補足】SystemPromptAssembler はセッション単位でセクションの描画結果をキャッシュする。
  // 同じ assembler（同じ sessionId）で communication の種類が違うケースを交互に組み立てても、
  // 前回のキャッシュ（別の文面）を使い回さず、毎回正しい文面になることを確認する。
  // キャッシュキーに種類（subvariant）が含まれていないと、設定変更後も古い指示がモデルに渡ってしまう。
  it('does not reuse another communication subvariant from the session cache', async () => {
    const assembler = new SystemPromptAssembler({
      sessionId: 'communication-variant-change',
    });
    for (const name of [
      'modern-defaults-full',
      'model-turn-disabled-modern-full',
      'model-turn-disabled-modern-mitigated-full',
      'model-turn-disabled-modern-mitigated-brief-full',
      'modern-defaults-full',
      'mitigations-full',
      'mitigated-brief-full',
      'unconfigured-lean',
      'model-outcome-first-full',
      'mitigations-full',
    ]) {
      const sample = fixture.cases.find((entry) => entry.name === name)!;
      const resolved = resolvePromptPolicy({
        effectiveModel: sample.effectiveModel,
        localMode: sample.bundle,
        policy: parsePromptPolicyValue(sample.policy)!,
        behaviorOverrides: sample.overrides,
      });
      const prompt = (
        await assembler.build({
          source: 'default',
          ...resolved,
          surface: 'headless',
          renderInputs: {
            usingTools: { cacheVariant: 'empty', compute: () => null },
            hostCapabilities: [],
          },
        })
      ).join('\n\n');
      expect(prompt).toContain(fixture.texts[sample.expected.communication]);
      expect(prompt.includes('Everything the user needs from this turn')).toBe(
        sample.expected.communication === 'outcome_first_final',
      );
    }
  });
});

// 【補足】act_dont_rederive セクションの有効化ルールを、full / lean の両バンドルで表駆動検証する。
// 各行は [環境変数 QWEN_ACT_DONT_REDERIVE の値, リモートポリシーのゲート値, 期待（描画されるか）]。
// 読み取れるルール:
// - 環境変数が有効な真偽値（true/1/false/0）なら、ゲートより優先される
// - 環境変数が未設定または不正値なら、ゲートが 'enable' のときだけ描画される（未指定は既定で無効）
// `as const` は配列をリテラル型のタプルとして固定し、env/gate/enabled に正確な型を付けるため。
describe.each(['full', 'lean'] as const)(
  'act_dont_rederive environment override with %s prompts',
  (bundle) => {
    it.each([
      ['true', 'disable', true],
      ['1', 'disable', true],
      ['false', 'enable', false],
      ['0', 'enable', false],
      [undefined, 'enable', true],
      [undefined, 'disable', false],
      [undefined, undefined, false],
      ['invalid', 'enable', true],
      ['invalid', undefined, false],
    ] as const)(
      'renders the section for env=%s and gate=%s: %s',
      async (env, gate, enabled) => {
        const resolved = resolvePromptPolicy({
          effectiveModel: 'custom',
          localMode: bundle,
          policy: {
            bundleByModel: {},
            sectionGates:
              gate === undefined ? {} : { 'behavior.act_dont_rederive': gate },
          },
          behaviorOverrides: readPromptBehaviorOverrides({
            QWEN_ACT_DONT_REDERIVE: env,
          }),
        });
        const prompt = (
          await new SystemPromptAssembler({
            sessionId: `act-dont-rederive:${bundle}:${env}:${gate}`,
          }).build({
            source: 'default',
            ...resolved,
            surface: 'headless',
            renderInputs: {
              usingTools: { cacheVariant: 'empty', compute: () => null },
              hostCapabilities: [],
            },
          })
        ).join('\n\n');
        expect(prompt.includes('When you have enough information to act, act.'))
          .toBe(enabled);
      },
    );
  },
);
