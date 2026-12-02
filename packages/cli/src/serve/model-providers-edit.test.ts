/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/model-providers-edit.ts の単体テスト。
//   - removeModelFromProviders(): modelProviders から 1 モデルを除いたコピーを作る純粋関数
//   - isActiveModelSelection(): 削除対象が現在選択中のモデルか（選択をクリアすべきか）の判定
// どちらもファイル入出力を伴わないため、オブジェクトを直接渡して戻り値だけを検証する。
// isActiveModelSelection は packages/cli/src/serve/routes/workspace-models.ts のモデル削除処理で使われる。
import { describe, it, expect } from 'vitest';
import {
  isActiveModelSelection,
  removeModelFromProviders,
} from './model-providers-edit.js';

// 【補足】removeModelFromProviders の検証。プロトコル解決（組み込み / カスタム ID）、baseUrl による区別、
// サニタイズ済み baseUrl への ID のみフォールバック、空になったキーの保持、入力の非破壊性を確認する。
describe('removeModelFromProviders', () => {
  // 【補足】同じ ID・baseUrl でも wireApi が responses のものだけ（authType: openai-responses）を削除できることを検証。
  // gateway は providerProtocol で openai に解決されるカスタムプロバイダーで、組み込みと同じ結果になることも確認する。
  it.each(['openai', 'gateway'])(
    'removes only the requested API from %s',
    (providerId) => {
      const chat = {
        id: 'same',
        baseUrl: 'https://api.example/v1',
        wireApi: 'chat-completions' as const,
      };
      const responses = { ...chat, wireApi: 'responses' as const };
      const result = removeModelFromProviders(
        { [providerId]: [chat, responses] },
        { gateway: 'openai' },
        {
          authType: 'openai-responses',
          modelId: 'same',
          baseUrl: chat.baseUrl,
        },
      );
      expect(result.removed).toBe(true);
      expect(result.next).toEqual({ [providerId]: [chat] });
    },
  );

  // 【補足】組み込みプロバイダー（キー＝authType）から 1 件だけ削除し、入力オブジェクトは変更しない（イミュータブル）ことを検証。
  it('removes a model from a built-in provider and keeps the rest', () => {
    const providers = {
      openai: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }],
    };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'gpt-4o',
    });
    expect(result.removed).toBe(true);
    expect(result.next).toEqual({ openai: [{ id: 'deepseek-v4' }] });
    // input is not mutated
    // 入力オブジェクトは変更されていない
    expect(providers.openai).toHaveLength(2);
  });

  // 【補足】最後の 1 件を削除してもキーは消さず空配列で残すことを検証（settings の書き込みがキー単位マージのため。
  // キーを消すとファイルに古いエントリが残ってしまう。model-providers-edit.ts の buildRemoval() 参照）。
  it('empties the provider array (without dropping adjacent keys) on last removal', () => {
    const providers = { openai: [{ id: 'gpt-4o' }], gemini: [{ id: 'g-2.5' }] };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'gpt-4o',
    });
    expect(result.removed).toBe(true);
    // openai emptied (so the merge-based settings write clears it), gemini kept.
    // openai は空配列になり（マージ方式の settings 書き込みで確実に消えるように）、gemini は残る。
    expect(result.next).toEqual({ openai: [], gemini: [{ id: 'g-2.5' }] });
  });

  // 【補足】カスタムプロバイダー ID（idealab）が providerProtocol で openai に解決され、authType 'openai' 指定で削除できることを検証。
  it('resolves a custom provider id to its protocol', () => {
    const providers = {
      openai: [{ id: 'gpt-4o' }],
      idealab: [{ id: 'idea-model' }],
    };
    const result = removeModelFromProviders(
      providers,
      { idealab: 'openai' },
      { authType: 'openai', modelId: 'idea-model' },
    );
    expect(result.removed).toBe(true);
    expect(result.next).toEqual({ openai: [{ id: 'gpt-4o' }], idealab: [] });
  });

  // 【補足】同じ ID のモデルが複数あるとき、baseUrl で削除対象を 1 件に絞れることを検証。
  it('disambiguates same-id models by baseUrl', () => {
    const providers = {
      openai: [
        { id: 'model-x', baseUrl: 'https://a.example' },
        { id: 'model-x', baseUrl: 'https://b.example' },
      ],
    };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'model-x',
      baseUrl: 'https://b.example',
    });
    expect(result.removed).toBe(true);
    expect(result.next).toEqual({
      openai: [{ id: 'model-x', baseUrl: 'https://a.example' }],
    });
  });

  it('falls back to an id-only match when the baseUrl was normalized away', () => {
    // Stored baseUrl carries credentials; the caller's value was sanitized, so
    // it no longer matches exactly — id-only fallback still removes the model.
    //
    // 日本語
    // 保存された baseUrl には認証情報が含まれ、呼び出し側の値はサニタイズ済みなので完全一致しない。
    // それでも ID のみのフォールバックでモデルは削除される。
    const providers = {
      openai: [{ id: 'gpt-4o', baseUrl: 'https://user:pass@api.example' }],
    };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.example',
    });
    expect(result.removed).toBe(true);
    expect(result.next).toEqual({ openai: [] });
    // The removed entry's stored (raw, credential-bearing) baseUrl is reported
    // so callers compare active selection against it, not the sanitized request.
    //
    // 日本語
    // 削除したエントリに保存されていた（加工前・認証情報入りの）baseUrl を返す。呼び出し側は
    // サニタイズ済みの要求値ではなく、これと選択中モデルを比較する。
    expect(result.removedBaseUrl).toBe('https://user:pass@api.example');
  });

  // 【補足】削除したエントリに baseUrl が無ければ removedBaseUrl を返さない（キー自体を含めない）ことを検証。
  it('reports no removedBaseUrl when the removed entry had none', () => {
    const providers = { openai: [{ id: 'gpt-4o' }] };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'gpt-4o',
    });
    expect(result.removed).toBe(true);
    expect(result.removedBaseUrl).toBeUndefined();
  });

  // 【補足】完全一致する baseUrl があれば、走査順で先にある ID のみ一致（a.example）ではなく、完全一致（b.example）を削除することを検証。
  it('prefers the exact baseUrl match over the id-only fallback', () => {
    const providers = {
      openai: [
        { id: 'm', baseUrl: 'https://a.example' },
        { id: 'm', baseUrl: 'https://b.example' },
      ],
    };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'm',
      baseUrl: 'https://b.example',
    });
    expect(result.next).toEqual({
      openai: [{ id: 'm', baseUrl: 'https://a.example' }],
    });
  });

  // 【補足】一致するモデルが無ければ removed=false とし、next は入力と同一の参照（toBe）を返すことを検証。
  it('reports not-removed when nothing matches', () => {
    const providers = { openai: [{ id: 'gpt-4o' }] };
    const result = removeModelFromProviders(providers, undefined, {
      authType: 'openai',
      modelId: 'missing',
    });
    expect(result.removed).toBe(false);
    expect(result.next).toBe(providers);
  });
});

// 【補足】isActiveModelSelection の検証。モデル削除時に選択中モデル（model.name）をクリアすべきかの判定で、
// 誤ってクリアすると選択が外れ、誤ってクリアしないと削除済みモデルを指す宙に浮いた選択が残る。
describe('isActiveModelSelection', () => {
  // 【補足】選択中のモデルが ID・baseUrl は同じでも別 API（openai-responses）なら、openai 側の削除で選択をクリアしないことを検証。
  it('preserves the selected other-API sibling', () => {
    expect(
      isActiveModelSelection(
        'same',
        'https://api.example/v1',
        {
          authType: 'openai',
          modelId: 'same',
          baseUrl: 'https://api.example/v1',
        },
        'openai-responses',
      ),
    ).toBe(false);
  });

  // 【補足】選択中モデルが baseUrl に固定されていなければ、ID 一致だけで「選択中」と判定することを検証。
  it('matches by id when no active baseUrl is pinned', () => {
    expect(
      isActiveModelSelection('gpt-4o', undefined, {
        authType: 'openai',
        modelId: 'gpt-4o',
      }),
    ).toBe(true);
  });

  // 【補足】選択中モデルが baseUrl に固定されている場合、削除対象の baseUrl が一致したときだけ「選択中」と判定することを検証。
  it('requires baseUrl agreement when the active selection is pinned', () => {
    expect(
      isActiveModelSelection('gpt-4o', 'https://a.example', {
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://b.example',
      }),
    ).toBe(false);
    expect(
      isActiveModelSelection('gpt-4o', 'https://a.example', {
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://a.example',
      }),
    ).toBe(true);
  });

  it('does not clear a pinned active selection on an id-only delete', () => {
    // Active model is pinned to a baseUrl but the delete target has none — the
    // id-only delete may have removed a different variant, so don't clear it.
    //
    // 日本語
    // 選択中モデルは baseUrl に固定されているが、削除対象には baseUrl が無い。ID のみの削除は
    // 別のバリエーションを消した可能性があるので、選択はクリアしない。
    expect(
      isActiveModelSelection('gpt-4o', 'https://a.example', {
        authType: 'openai',
        modelId: 'gpt-4o',
      }),
    ).toBe(false);
  });

  // 【補足】選択中モデルの ID が削除対象と異なれば false になることを検証。
  it('does not match a different active model', () => {
    expect(
      isActiveModelSelection('other', undefined, {
        authType: 'openai',
        modelId: 'gpt-4o',
      }),
    ).toBe(false);
  });
});
