/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import {
  buildRuntimeSnapshotId,
  resolveModelId,
  stripRuntimeSnapshotPrefix,
} from './modelId.js';

// 【補足】このファイルの役割: modelId.ts のテスト。サブエージェント定義などで書かれる
// 「モデル指定子（selector）」文字列を、実際に使うモデル ID と認証種別（AuthType = どのプロバイダーの
// 認証・API を使うか）に解決する処理を検証する。呼び出し元は subagents/subagent-manager.ts、
// subagents/validation.ts、agents/forkedAgent.ts、config/config.ts。
// 指定子の種類:
//   - 省略 / 'inherit' → 親（現在のセッション）と同じモデル
//   - 'fast' → 設定の fastModel（軽量・高速なモデル）
//   - 'glm-5' のような素のモデル ID、'openai:glm-5' のような「認証種別:モデル ID」
// また、内部で使う '$runtime|{auth}|{model}' 形式のランタイムスナップショット ID の生成・除去も検証する。

// 【補足】ランタイムスナップショット ID: 認証種別とモデルをまとめて 1 つの文字列で表す内部 ID の組み立て。
describe('buildRuntimeSnapshotId', () => {
  it('builds the canonical $runtime|{auth}|{model} id', () => {
    expect(buildRuntimeSnapshotId('openai', 'qwen3.6-27b-autoround')).toBe(
      '$runtime|openai|qwen3.6-27b-autoround',
    );
  });
});

describe('stripRuntimeSnapshotPrefix', () => {
  it('returns bare model IDs unchanged', () => {
    expect(stripRuntimeSnapshotPrefix('qwen3.6-27b-autoround')).toBe(
      'qwen3.6-27b-autoround',
    );
  });

  it('strips a single runtime snapshot prefix', () => {
    expect(
      stripRuntimeSnapshotPrefix('$runtime|openai|qwen3.6-27b-autoround'),
    ).toBe('qwen3.6-27b-autoround');
  });

  // 【補足】過去の不具合で '$runtime|...' が二重に付いて保存された設定でも、すべて剥がして
  // 素のモデル ID に戻す（壊れたデータの自己修復）。一方、モデル ID が空の不正な形は変更せず返す。
  it('strips nested runtime snapshot prefixes (corruption self-heal)', () => {
    expect(
      stripRuntimeSnapshotPrefix(
        '$runtime|openai|$runtime|openai|qwen3.6-27b-autoround',
      ),
    ).toBe('qwen3.6-27b-autoround');
  });

  it('returns the input unchanged for a malformed prefix with no model ID', () => {
    expect(stripRuntimeSnapshotPrefix('$runtime|openai|')).toBe(
      '$runtime|openai|',
    );
    expect(stripRuntimeSnapshotPrefix('$runtime|')).toBe('$runtime|');
  });
});

// 【補足】resolveModelId の基本挙動。戻り値 undefined は「解決できない（呼び出し側で既定動作にする）」の意味。
// authType を含まない戻り値は「呼び出し側の現在の認証種別で使う」の意味になる。
describe('resolveModelId', () => {
  it('returns undefined for omitted models without a current model', () => {
    expect(resolveModelId(undefined)).toBeUndefined();
  });

  it('resolves omitted models to the current model when provided', () => {
    expect(
      resolveModelId(undefined, {
        currentModel: 'main-model',
        currentAuthType: AuthType.USE_ANTHROPIC,
      }),
    ).toEqual({
      authType: AuthType.USE_ANTHROPIC,
      modelId: 'main-model',
    });
  });

  it('resolves explicit inherit to the current model', () => {
    expect(
      resolveModelId('inherit', {
        currentModel: 'main-model',
        currentAuthType: AuthType.USE_OPENAI,
      }),
    ).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'main-model',
    });
  });

  it('returns undefined for fast when no fast model is available', () => {
    expect(resolveModelId('fast')).toBeUndefined();
  });

  it('resolves fast to the configured fast model', () => {
    expect(resolveModelId('fast', { fastModel: 'fast-model' })).toEqual({
      modelId: 'fast-model',
    });
  });

  it('resolves fast to authType-prefixed configured fast models', () => {
    expect(resolveModelId('fast', { fastModel: 'openai:fast-model' })).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'fast-model',
    });
  });

  // 【補足】fastModel 自体が 'fast' だと無限に参照し合うため、解決せず undefined を返すこと。
  it('returns undefined for recursive fast selectors', () => {
    expect(resolveModelId('fast', { fastModel: 'fast' })).toBeUndefined();
  });

  it('parses bare model IDs to concrete model IDs', () => {
    expect(resolveModelId('glm-5')).toEqual({
      modelId: 'glm-5',
    });
  });

  it('parses authType-prefixed model IDs', () => {
    expect(resolveModelId('openai:glm-5')).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'glm-5',
    });
  });

  it('drops the "\0<baseUrl>" endpoint disambiguator from persisted selectors', () => {
    // The model picker persists aux selectors as `authType:modelId\0baseUrl`
    // so same-id endpoints stay distinct (#12760). The baseUrl is routing
    // metadata for the registry, not part of the model id.
    // モデル選択画面は補助モデルの指定子を `authType:modelId\0baseUrl` の形で保存する。
    // 同じモデル ID でもエンドポイントが違えば区別できるようにするためである（#12760）。
    // baseUrl はモデルレジストリ向けの振り分け情報であって、モデル ID の一部ではない。
    // 【補足】'\0' は NUL 文字（通常のモデル名には現れない区切り文字として使われている）。
    expect(resolveModelId('openai:glm-5\0https://api.example.com/v1')).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'glm-5',
    });
    expect(resolveModelId('glm-5\0https://api.example.com/v1')).toEqual({
      modelId: 'glm-5',
    });
  });

  it('trims authType-prefixed model IDs', () => {
    expect(resolveModelId(' openai : glm-5 ')).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'glm-5',
    });
  });

  // 【補足】コロンの前が既知の認証種別名でなければ、コロンを含めた全体をモデル ID として扱う。
  // 'gpt-4o:online' のようにモデル名自体にコロンを含むプロバイダーがあるため。
  // 逆に 'openai:' のように既知の認証種別の後ろが空なら、設定ミスとして例外を投げる。
  it('treats unknown prefix as bare model ID (colon in model ID)', () => {
    expect(resolveModelId('invalid:glm-5')).toEqual({
      modelId: 'invalid:glm-5',
    });
  });

  it('treats model IDs with colons as bare model IDs', () => {
    expect(resolveModelId('gpt-4o:online')).toEqual({
      modelId: 'gpt-4o:online',
    });
  });

  it('rejects missing model IDs after valid authType prefixes', () => {
    expect(() => resolveModelId('openai:')).toThrow(
      'Model selector must include a model ID after the authType',
    );
  });
});

// 【補足】設定済みモデル一覧（getAvailableModels）を渡したときの、素のモデル ID の認証種別の決め方:
//   1. 現在の認証種別にそのモデルが登録されていれば、現在の認証種別を使う
//   2. 現在の認証種別に無く、別の認証種別に登録されていれば、そちらを使う
//   3. どこにも登録が無ければ、現在の認証種別にフォールバックする
// 'fast' で解決した fastModel にも同じ規則が適用される。
// getAvailableModels のモックは、引数の authTypes（絞り込み条件）に応じて返す一覧を変えることで、
// 実装がどの順で問い合わせているかを間接的に検証している。
describe('resolveModelId with configured model context', () => {
  it('resolves bare model IDs under the current auth type when available', () => {
    expect(
      resolveModelId('deepseek-v4-flash', {
        currentAuthType: AuthType.USE_OPENAI,
        getAvailableModels: (authTypes) =>
          authTypes?.includes(AuthType.USE_OPENAI)
            ? [{ id: 'deepseek-v4-flash', authType: AuthType.USE_OPENAI }]
            : [
                {
                  id: 'deepseek-v4-flash',
                  authType: AuthType.USE_ANTHROPIC,
                },
              ],
      }),
    ).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('resolves bare model IDs to another configured auth type when current auth does not own them', () => {
    expect(
      resolveModelId('deepseek-v4-flash', {
        currentAuthType: AuthType.USE_ANTHROPIC,
        getAvailableModels: (authTypes) =>
          authTypes?.includes(AuthType.USE_ANTHROPIC)
            ? []
            : [{ id: 'deepseek-v4-flash', authType: AuthType.USE_OPENAI }],
      }),
    ).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('falls back to current auth type for bare model IDs with no configured match', () => {
    expect(
      resolveModelId('unknown-model', {
        currentAuthType: AuthType.USE_ANTHROPIC,
        getAvailableModels: () => [],
      }),
    ).toEqual({
      authType: AuthType.USE_ANTHROPIC,
      modelId: 'unknown-model',
    });
  });

  it('resolves fast through an authType-prefixed fast model', () => {
    expect(
      resolveModelId('fast', {
        currentAuthType: AuthType.USE_ANTHROPIC,
        fastModel: 'openai:deepseek-v4-flash',
      }),
    ).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('falls back to current auth type for bare fast models without configured model context', () => {
    expect(
      resolveModelId('fast', {
        currentAuthType: AuthType.USE_ANTHROPIC,
        fastModel: 'deepseek-v4-flash',
      }),
    ).toEqual({
      authType: AuthType.USE_ANTHROPIC,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('resolves bare fast models under the current auth type when available', () => {
    expect(
      resolveModelId('fast', {
        currentAuthType: AuthType.USE_OPENAI,
        fastModel: 'deepseek-v4-flash',
        getAvailableModels: (authTypes) =>
          authTypes?.includes(AuthType.USE_OPENAI)
            ? [{ id: 'deepseek-v4-flash', authType: AuthType.USE_OPENAI }]
            : [
                {
                  id: 'deepseek-v4-flash',
                  authType: AuthType.USE_ANTHROPIC,
                },
              ],
      }),
    ).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('resolves bare fast models to their configured auth type when current auth does not own them', () => {
    expect(
      resolveModelId('fast', {
        currentAuthType: AuthType.USE_ANTHROPIC,
        fastModel: 'deepseek-v4-flash',
        getAvailableModels: (authTypes) =>
          authTypes?.includes(AuthType.USE_ANTHROPIC)
            ? []
            : [{ id: 'deepseek-v4-flash', authType: AuthType.USE_OPENAI }],
      }),
    ).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('returns undefined for fast when no fast model is configured', () => {
    expect(
      resolveModelId('fast', {
        currentAuthType: AuthType.USE_OPENAI,
      }),
    ).toBeUndefined();
  });
});
