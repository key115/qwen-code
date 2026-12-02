/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Config } from '../config/config.js';
import {
  REASONING_EFFORT_TIERS,
  applyReasoningEffort,
  setGeneratorReasoningEffort,
  reasoningEffortsForCapability,
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  normalizeReasoningEffort,
  parseModelReasoningCapabilities,
  type ReasoningEffort,
} from './reasoning-effort.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';

// 【補足】このファイルの役割: ./reasoning-effort.ts のユニットテスト。推論強度（reasoning effort: 思考の深さ）の
// 共通段階（low / medium / high / xhigh / max）について、GPT 系モデル名からの対応段階表の引き当て、
// ユーザー入力の正規化、モデルが対応しない段階への丸め込み（clamp）、Config / ContentGeneratorConfig への
// 書き込み、settings.json の capabilities.reasoning の検証を確認する。
// `/effort` コマンド（packages/cli/src/ui/commands/effort-command.ts）や各プロバイダーの送信処理が
// これらの関数に依存しているため、表の誤りはそのまま API エラーや意図しない思考量につながる。

// 【補足】getGptReasoningCapabilities(model): GPT 系モデル名から
// { efforts: 対応段階, defaultEffort: 既定段階, defaultEnabled: 既定で思考オンか, thinkingMandatory: 思考を切れないか }
// を返す。プロバイダー接頭辞（openai/・bailian/ 等）、`:batch` などの接尾辞、日付スナップショット、
// パッチ番号、大文字小文字・前後空白を正規化してから照合することをテーブル駆動で確認する。
describe('getGptReasoningCapabilities', () => {
  const UP_TO_HIGH = ['low', 'medium', 'high'] as const;
  const UP_TO_XHIGH = [...UP_TO_HIGH, 'xhigh'] as const;
  const UP_TO_MAX = [...UP_TO_XHIGH, 'max'] as const;
  const PRO_TIERS = ['medium', 'high', 'xhigh'] as const;

  it.each([
    ['gpt-5', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5-mini', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5-nano', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5.4-mini', UP_TO_XHIGH, 'medium', false, false],
    ['gpt-5.4-nano', UP_TO_XHIGH, 'medium', false, false],
    ['gpt-5.1', UP_TO_HIGH, 'medium', false, false],
    ['gpt-5.1-codex', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5.1-codex-max', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-5.2', UP_TO_XHIGH, 'medium', false, false],
    ['gpt-5.3-codex', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-5.4-2026-03-05', UP_TO_XHIGH, 'medium', false, false],
    ['openai/gpt-5.4', UP_TO_XHIGH, 'medium', false, false],
    ['GPT-5.5', UP_TO_XHIGH, 'medium', true, false],
    ['gpt-5.6', UP_TO_MAX, 'medium', true, false],
    ['gpt-5.6-sol', UP_TO_MAX, 'medium', true, false],
    ['gpt-5-pro', ['high'], 'high', true, true],
    ['gpt-5.2-pro', PRO_TIERS, 'medium', true, true],
    ['gpt-5.5-pro', PRO_TIERS, 'high', true, true],
    ['gpt-5.6.1', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['bailian/gpt-5.6-sol', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['azure/gpt-5.6-terra', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['gpt-5.6-luna', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['litellm/gpt-6-astra', REASONING_EFFORT_TIERS, 'medium', true, true],
    [' gpt-5.4 ', UP_TO_XHIGH, 'medium', false, false],
    ['openai:gpt-5.4', UP_TO_XHIGH, 'medium', false, false],
    ['gateway|gpt-5.4', UP_TO_XHIGH, 'medium', false, false],
    ['openai/gpt-5:free', UP_TO_HIGH, 'medium', true, true],
    ['openai/gpt-5.5-pro:batch', PRO_TIERS, 'high', true, true],
    ['  OPENAI/GPT-5.5-PRO:BATCH  ', PRO_TIERS, 'high', true, true],
    ['openai/gpt-6-astra:floor', REASONING_EFFORT_TIERS, 'medium', true, true],
    ['openai/gpt-5.6.1:batch', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['gpt-6-astra', REASONING_EFFORT_TIERS, 'medium', true, true],
    ['GPT-6-ASTRA', REASONING_EFFORT_TIERS, 'medium', true, true],
    [
      'openai/gpt-6-astra-2026-09-03',
      REASONING_EFFORT_TIERS,
      'medium',
      true,
      true,
    ],
  ] as const)(
    'describes %s',
    (model, efforts, defaultEffort, defaultEnabled, thinkingMandatory) => {
      expect(getGptReasoningCapabilities(model)).toEqual({
        efforts,
        defaultEffort,
        defaultEnabled,
        thinkingMandatory,
      });
    },
  );

  // 【補足】未知・類似名のモデルには GPT の推論制御を割り当てない（undefined）ことを確認する。
  // 'my-gpt-5.4' や 'gpt-5.4custom' のような部分一致、'gpt-5.10' のような存在しない版、
  // チャット専用の '-chat-latest' 系などを誤って GPT-5 系とみなすと、未対応のパラメーターを送ってしまうため。
  it.each([
    undefined,
    '',
    'gpt-4.1',
    'gpt-50',
    'my-gpt-5.4',
    'gpt-5.4custom',
    'gpt-5-chatgpt',
    'gpt-5-turbo',
    'gpt-5-air',
    'gpt-5-lite',
    'gpt-5-instruct',
    'gpt-5.0',
    'gpt-5.10',
    'gpt-5.99',
    'gpt-5.4-realtime',
    'gpt-5.4-pro-custom',
    'gpt-5.6-sol-custom',
    'bailian/gpt-5-turbo',
    'gpt-5-chat-latest',
    'openai/gpt-5.2-chat-latest',
    'openai/gpt-5.2-chat-latest:batch',
    'gpt-5.4custom:free',
    'gpt-6',
    'gpt-6-astra-custom',
    'my-gpt-6-astra',
    'gpt-6-astra-chat-latest',
    'qwen3.8-max',
  ])('does not assign GPT reasoning controls to %s', (model) => {
    expect(getGptReasoningCapabilities(model)).toBeUndefined();
  });
});

// 【補足】isReasoningEffortPlaceholder: undefined / null / 空文字だけを「未指定」とみなし、
// 'none' や不正値・数値・false などの明示的な値は未指定扱いしない（そのまま保持する）ことを検証する。
// `%j` はテスト名に値を JSON 形式で埋め込む書式指定子。
describe('isReasoningEffortPlaceholder', () => {
  it.each([undefined, null, ''])(
    'accepts the cleared flat value %j',
    (value) => {
      expect(isReasoningEffortPlaceholder(value)).toBe(true);
    },
  );
  it.each(['none', 'high', 'ludicrous', 42, false])(
    'preserves the explicit flat value %j',
    (value) => {
      expect(isReasoningEffortPlaceholder(value)).toBe(false);
    },
  );
});

// 【補足】clamp の「上方向/下方向に探す」処理はこの配列の順序に依存するため、弱い順であることを固定する。
describe('REASONING_EFFORT_TIERS', () => {
  it('is ordered weakest to strongest', () => {
    expect(REASONING_EFFORT_TIERS).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });
});

// 【補足】normalizeReasoningEffort: 自由入力（`/effort X-High` など）を正規の段階名に変換する。
// 大文字小文字・区切り文字・別名（extra high / maximum / med）を受け付け、未知の値は undefined。
describe('normalizeReasoningEffort', () => {
  it('accepts canonical tiers case-insensitively', () => {
    expect(normalizeReasoningEffort('LOW')).toBe('low');
    expect(normalizeReasoningEffort('Medium')).toBe('medium');
    expect(normalizeReasoningEffort('high')).toBe('high');
  });

  it('accepts separators and aliases', () => {
    expect(normalizeReasoningEffort('x-high')).toBe('xhigh');
    expect(normalizeReasoningEffort('extra high')).toBe('xhigh');
    expect(normalizeReasoningEffort('  MAX ')).toBe('max');
    expect(normalizeReasoningEffort('maximum')).toBe('max');
    expect(normalizeReasoningEffort('med')).toBe('medium');
  });

  it('returns undefined for unknown or empty input', () => {
    expect(normalizeReasoningEffort('off')).toBeUndefined();
    expect(normalizeReasoningEffort('ultra')).toBeUndefined();
    expect(normalizeReasoningEffort('')).toBeUndefined();
    expect(normalizeReasoningEffort(undefined)).toBeUndefined();
    expect(normalizeReasoningEffort(null)).toBeUndefined();
  });

  it('returns undefined for non-string input without throwing', () => {
    // A hand-edited settings.json can hold a non-string reasoningEffort
    // (e.g. `true` or `123`); the runtime call site forwards the raw value,
    // so normalize must not call `.trim()` on it and crash at startup.
    // （手で編集した settings.json には文字列でない reasoningEffort（例: `true` や `123`）が入りうる。
    // 実行時の呼び出し箇所は生の値をそのまま渡すので、normalize はそれに `.trim()` を呼んで
    // 起動時にクラッシュしてはならない）
    expect(normalizeReasoningEffort(true as unknown as string)).toBeUndefined();
    expect(normalizeReasoningEffort(123 as unknown as string)).toBeUndefined();
    expect(normalizeReasoningEffort({} as unknown as string)).toBeUndefined();
  });
});

// 【補足】clampReasoningEffort(effort, supported?): 要求段階をモデルの対応段階に丸める。規則は
// (1) 対応していればそのまま、(2) 上限を超えていれば対応する最大段階へ下げる、
// (3) ちょうどの段階が無ければ 1 つ強い対応段階へ上げる、(4) 対応一覧が未指定・空なら丸めない。
describe('clampReasoningEffort', () => {
  it('keeps a supported tier unchanged', () => {
    expect(clampReasoningEffort('high')).toBe('high');
    expect(clampReasoningEffort('max', ['low', 'medium', 'high', 'max'])).toBe(
      'max',
    );
  });

  it('caps over-strong requests to the model ceiling (walk down)', () => {
    const supported: ReasoningEffort[] = ['low', 'medium', 'high'];
    expect(clampReasoningEffort('xhigh', supported)).toBe('high');
    expect(clampReasoningEffort('max', supported)).toBe('high');
  });

  it('rounds up to the next stronger supported tier when the exact one is missing', () => {
    expect(clampReasoningEffort('medium', ['low', 'high'])).toBe('high');
    expect(clampReasoningEffort('low', ['high', 'max'])).toBe('high');
  });

  it('falls back to the full ladder when no supported set is given', () => {
    for (const tier of REASONING_EFFORT_TIERS) {
      expect(clampReasoningEffort(tier)).toBe(tier);
    }
  });

  it('handles an empty supported list as no clamping', () => {
    expect(clampReasoningEffort('xhigh', [])).toBe('xhigh');
  });
});

// 【補足】applyReasoningEffort(config, effort): Config に推論強度を設定し、実際に反映されたかを boolean で返す。
// 思考が明示的に無効化されている場合 Config.setReasoningEffort は何もしないので false になる
// （呼び出し元の例: packages/cli/src/nonInteractive/control/controllers/systemController.ts が戻り値で
// 設定が反映されたかを判定している）。
describe('applyReasoningEffort', () => {
  // 【補足】setReasoningEffort / getReasoningEffort だけを持つ Config のフェイク。クロージャ変数 stored に値を保持する。
  function makeConfig(thinkingDisabled = false) {
    let stored: ReasoningEffort | undefined;
    return {
      setReasoningEffort(effort: ReasoningEffort | undefined) {
        // Mirrors Config: a no-op when thinking is explicitly disabled.
        // （本物の Config と同じく、思考が明示的に無効なら何もしない）
        if (thinkingDisabled) return;
        stored = effort;
      },
      getReasoningEffort() {
        return stored;
      },
    } as unknown as Config;
  }

  it('applies the tier and reports true when the config accepts it', () => {
    const config = makeConfig();
    expect(applyReasoningEffort(config, 'high')).toBe(true);
    expect(config.getReasoningEffort()).toBe('high');
  });

  it('reports false when setReasoningEffort no-ops (thinking disabled)', () => {
    const config = makeConfig(true);
    expect(applyReasoningEffort(config, 'high')).toBe(false);
    expect(config.getReasoningEffort()).toBeUndefined();
  });

  // 【補足】undefined（上書きの解除）は思考の有効・無効にかかわらず常に成功扱い（true）。
  it('clearing the override always reports true', () => {
    const active = makeConfig();
    applyReasoningEffort(active, 'max');
    expect(applyReasoningEffort(active, undefined)).toBe(true);
    expect(active.getReasoningEffort()).toBeUndefined();

    const disabled = makeConfig(true);
    expect(applyReasoningEffort(disabled, undefined)).toBe(true);
  });
});

// The one rule `/effort` and a workflow `agent({ effort })` share for putting a
// tier on a config. A per-agent config is spread from the session's, so the
// block must be replaced rather than mutated or the session would change too.
//
// 日本語
// `/effort` とワークフローの `agent({ effort })` が、設定に段階を書き込むときに共有する唯一のルール。
// エージェントごとの設定はセッションの設定をスプレッドで複製したものなので、reasoning ブロックは
// 変更（mutate）ではなく置き換えなければならない。そうしないとセッション側の設定まで変わってしまう。
// 【補足】reasoning: false は「思考オフ」を表し、その場合は書き込まず false を返す。
describe('setGeneratorReasoningEffort', () => {
  type ReasoningHolder = { reasoning?: ContentGeneratorConfig['reasoning'] };

  it('writes the tier onto a config with no reasoning block', () => {
    const cfg: ReasoningHolder = {};
    expect(setGeneratorReasoningEffort(cfg, 'low')).toBe(true);
    expect(cfg.reasoning).toEqual({ effort: 'low' });
  });

  // 【補足】budget_tokens などの兄弟フィールドは保持しつつ、元のオブジェクト（shared）は変更されないこと。
  it('keeps sibling fields and replaces the block instead of mutating it', () => {
    const shared = { effort: 'high' as const, budget_tokens: 2048 };
    const cfg: ReasoningHolder = { reasoning: shared };
    expect(setGeneratorReasoningEffort(cfg, 'max')).toBe(true);
    expect(cfg.reasoning).toEqual({ effort: 'max', budget_tokens: 2048 });
    expect(shared).toEqual({ effort: 'high', budget_tokens: 2048 });
  });

  it('leaves a config with thinking turned off alone', () => {
    const cfg: ReasoningHolder = { reasoning: false };
    expect(setGeneratorReasoningEffort(cfg, 'high')).toBe(false);
    expect(cfg.reasoning).toBe(false);
  });

  // 【補足】effort を消して空オブジェクト `{}` が残ると「設定あり」と誤解されうるため、undefined に畳む。
  it('collapses reasoning to undefined when clearing the last key', () => {
    const cfg: ReasoningHolder = { reasoning: { effort: 'medium' } };
    expect(setGeneratorReasoningEffort(cfg, undefined)).toBe(true);
    expect(cfg.reasoning).toBeUndefined();
  });

  it('reports false for a missing config', () => {
    expect(setGeneratorReasoningEffort(undefined, 'low')).toBe(false);
  });
});

// The tier set `/effort` offers a model, shared with the per-agent path.
// （`/effort` がモデルに対して提示する段階の集合。エージェント単位の経路とも共有される）
// 【補足】能力の宣言が無ければ全段階、オン/オフだけのモデル（toggleOnly）なら空、
// 宣言があればその段階だけ、という 3 パターンを確認する。
describe('reasoningEffortsForCapability', () => {
  it('offers every tier when the model declares nothing', () => {
    expect(reasoningEffortsForCapability(undefined)).toEqual(
      REASONING_EFFORT_TIERS,
    );
  });

  it('offers nothing for a toggle-only model', () => {
    const toggleOnly = parseModelReasoningCapabilities({
      thinking: true,
      disableField: 'enable_thinking',
      toggleOnly: true,
    });
    expect(toggleOnly).toBeDefined();
    expect(reasoningEffortsForCapability(toggleOnly)).toEqual([]);
  });

  it('offers exactly the declared tiers', () => {
    const declared = parseModelReasoningCapabilities({
      thinking: true,
      disableField: 'reasoning_effort',
      efforts: ['low', 'high'],
    });
    expect(declared).toBeDefined();
    expect(reasoningEffortsForCapability(declared)).toEqual(['low', 'high']);
  });
});

// 【補足】parseModelReasoningCapabilities(value): settings.json などから来る未検証の値を
// ModelReasoningCapabilities として受理できるか厳密に検証し、不完全・矛盾する宣言は丸ごと undefined にする。
// 正しい値は（コピーせず）同一オブジェクトを返すことも toBe で確認している。
describe('parseModelReasoningCapabilities', () => {
  const valid = {
    thinking: true,
    efforts: ['high', 'max'],
    defaultEffort: 'high',
    disableField: 'thinking',
  } as const;

  it('returns a complete capability unchanged', () => {
    expect(parseModelReasoningCapabilities(valid)).toBe(valid);
    expect(
      parseModelReasoningCapabilities({
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      }),
    ).toEqual({
      thinking: true,
      toggleOnly: true,
      disableField: 'enable_thinking',
    });
  });

  // 【補足】拒否されるケース: 型違い、thinking が true でない、disableField の欠落・未知値、
  // toggleOnly / canDisable の型不正、efforts の欠落・空・重複・未知の段階、efforts 外の defaultEffort。
  it.each([
    ['a missing capability', undefined],
    ['a non-object', 'high'],
    ['thinking not true', { ...valid, thinking: false }],
    ['a missing disableField', { thinking: true, efforts: ['high', 'max'] }],
    ['an unknown disableField', { ...valid, disableField: 'budget' }],
    ['a malformed toggleOnly', { ...valid, toggleOnly: 'yes' }],
    ['a malformed canDisable', { ...valid, canDisable: true }],
    ['a missing efforts list', { thinking: true, disableField: 'thinking' }],
    ['an empty efforts list', { ...valid, efforts: [] }],
    ['duplicate tiers', { ...valid, efforts: ['high', 'high'] }],
    [
      'an unknown tier',
      { thinking: true, efforts: ['ultra'], disableField: 'thinking' },
    ],
    ['a defaultEffort outside efforts', { ...valid, defaultEffort: 'low' }],
  ])('rejects %s', (_label, value) => {
    expect(parseModelReasoningCapabilities(value)).toBeUndefined();
  });
});
