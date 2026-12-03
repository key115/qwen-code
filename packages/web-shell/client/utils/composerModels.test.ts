/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  HIDDEN_COMPOSER_MODEL_IDS,
  appendUnavailableComposerModels,
  isDiscontinuedSettingsModel,
  isStandaloneModelPickerUnavailable,
} from './composerModels';

// 【補足】このファイルの役割: utils/composerModels.ts（入力欄のモデル選択肢を決めるヘルパー群）の単体テスト。
// - isDiscontinuedSettingsModel(): 提供終了した組み込み OAuth モデル（qwen-oauth の coder-model）を
//   設定画面のモデル一覧から隠すべきか判定する。ただし今そのモデルで動いているセッションの行は残す。
// - isStandaloneModelPickerUnavailable(): セッション未接続の standalone 画面で、選べるモデルが
//   1 つもない（未取得・空・隠しモデルのみ）ためにモデル選択 UI を無効化すべきかを判定する。
// - appendUnavailableComposerModels(): ホストアプリ（Web Shell を埋め込む側）が渡した「利用不可モデル」を
//   disabled: true として一覧の末尾に追加する（例: 上位プランが必要なモデルをツールチップ付きで見せる）。
// モデル ID は `<モデル名>(<認証種別>)` 形式（例: 'coder-model(qwen-oauth)'）。

describe('isDiscontinuedSettingsModel', () => {
  const oauth = { authType: 'qwen-oauth' };
  const registryRow = { baseModelId: 'coder-model', isCurrent: false };

  it('hides the registry entry of the discontinued built-in OAuth model', () => {
    expect(isDiscontinuedSettingsModel(oauth, registryRow)).toBe(true);
  });

  it('keeps the row the session is currently running', () => {
    // The daemon's provider list skips runtime rows and hardcodes
    // `isRuntime: false`, so `isCurrent` is the only signal that a live
    // qwen-oauth session still needs its own model listed.
    //
    // 日本語
    // daemon のプロバイダー一覧はランタイム行を飛ばし、`isRuntime: false` を固定値で返す。
    // そのため、実行中の qwen-oauth セッションが自分のモデルを一覧に残す必要があると分かる
    // 手がかりは `isCurrent` しかない。
    expect(
      isDiscontinuedSettingsModel(oauth, {
        baseModelId: 'coder-model',
        isCurrent: true,
      }),
    ).toBe(false);
  });

  it('keeps a same-named model on another auth type', () => {
    expect(
      isDiscontinuedSettingsModel({ authType: 'openai' }, registryRow),
    ).toBe(false);
  });

  it('derives the hidden ids from HIDDEN_COMPOSER_MODEL_IDS', () => {
    // The composer hides `coder-model(qwen-oauth)`; Settings must reach the
    // same verdict for every id on that shared list instead of hardcoding one.
    // （訳）入力欄は `coder-model(qwen-oauth)` を隠している。設定画面も、1 つを決め打ちするのではなく、
    // 共有リストにあるすべての ID について同じ判定を下さなければならない。
    // 【補足】正規表現で 'モデル名(認証種別)' を分解し、parsed[1] = モデル名、parsed[2] = 認証種別として渡す。
    for (const id of HIDDEN_COMPOSER_MODEL_IDS) {
      const parsed = /^(.*)\(([^)]+)\)$/.exec(id);
      expect(parsed).not.toBeNull();
      expect(
        isDiscontinuedSettingsModel(
          { authType: parsed[2] },
          { baseModelId: parsed[1], isCurrent: false },
        ),
      ).toBe(true);
    }
  });

  it('keeps another model on the OAuth auth type', () => {
    expect(
      isDiscontinuedSettingsModel(oauth, {
        baseModelId: 'qwen3-coder-plus',
        isCurrent: false,
      }),
    ).toBe(false);
  });
});

describe('isStandaloneModelPickerUnavailable', () => {
  it('is available when a session is attached', () => {
    expect(
      isStandaloneModelPickerUnavailable({
        sessionId: 'session-1',
        sessionContextKind: 'standalone',
        models: undefined,
      }),
    ).toBe(false);
  });

  it('is available outside standalone contexts', () => {
    expect(
      isStandaloneModelPickerUnavailable({
        sessionId: undefined,
        sessionContextKind: 'workspace',
        models: [],
      }),
    ).toBe(false);
  });

  it('is unavailable before the catalog hydrates', () => {
    expect(
      isStandaloneModelPickerUnavailable({
        sessionId: undefined,
        sessionContextKind: 'standalone',
        models: undefined,
      }),
    ).toBe(true);
  });

  it('is unavailable when the hydrated catalog is empty', () => {
    expect(
      isStandaloneModelPickerUnavailable({
        sessionId: undefined,
        sessionContextKind: 'standalone',
        models: [],
      }),
    ).toBe(true);
  });

  it('is unavailable when the catalog only holds hidden models', () => {
    expect(
      isStandaloneModelPickerUnavailable({
        sessionId: undefined,
        sessionContextKind: 'standalone',
        models: [{ id: 'coder-model(qwen-oauth)' }],
      }),
    ).toBe(true);
  });

  it('is available when the catalog has a user-selectable model', () => {
    expect(
      isStandaloneModelPickerUnavailable({
        sessionId: undefined,
        sessionContextKind: 'standalone',
        models: [
          { id: 'coder-model(qwen-oauth)' },
          { id: 'qwen3-max(USE_OPENAI)' },
        ],
      }),
    ).toBe(false);
  });
});

describe('appendUnavailableComposerModels', () => {
  it('appends injected models after available ones', () => {
    expect(
      appendUnavailableComposerModels(
        [{ id: 'qwen-plus', label: 'Qwen Plus' }],
        [{ id: 'qwen-max', label: 'Qwen Max', tooltip: 'Need Pro' }],
      ),
    ).toEqual([
      { id: 'qwen-plus', label: 'Qwen Plus' },
      {
        id: 'qwen-max',
        label: 'Qwen Max',
        tooltip: 'Need Pro',
        disabled: true,
      },
    ]);
  });

  // 【補足】利用可能な一覧に既にある ID は、ホストが利用不可として渡しても上書きしない（実際に使えるため）。
  it('keeps an available model when the host injects the same id', () => {
    expect(
      appendUnavailableComposerModels(
        [{ id: 'qwen-plus', label: 'Live' }],
        [{ id: 'qwen-plus', label: 'Catalog', tooltip: 'Locked' }],
      ),
    ).toEqual([{ id: 'qwen-plus', label: 'Live' }]);
  });

  it('skips empty, hidden, and duplicate injected ids', () => {
    expect(
      appendUnavailableComposerModels(
        [{ id: 'qwen-plus' }],
        [
          { id: '  ' },
          { id: 'coder-model(qwen-oauth)', tooltip: 'hidden' },
          { id: 'qwen-max', tooltip: 'first' },
          { id: 'qwen-max', tooltip: 'second' },
        ],
      ),
    ).toEqual([
      { id: 'qwen-plus' },
      { id: 'qwen-max', tooltip: 'first', disabled: true },
    ]);
  });

  it('leaves the list unchanged when the host omits unavailable models', () => {
    expect(
      appendUnavailableComposerModels([{ id: 'qwen-plus', label: 'Plus' }]),
    ).toEqual([{ id: 'qwen-plus', label: 'Plus' }]);
  });
});
