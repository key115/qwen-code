/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI model dialog reproduces the original ink ModelDialog
 * display logic: modality formatting, API-key masking, context-window
 * formatting, the authType::modelId[\0baseUrl] selection keys, the dialog
 * title per mode/persist-scope, and the row label markers.
 *
 * 日本語
 * OpenTUI 版モデル選択ダイアログが、元の Ink 版 ModelDialog の表示ロジックを
 * 再現しているかを検証する: 入力モダリティ（modality）の整形、API キーのマスク、
 * コンテキストウィンドウ長の整形、authType::modelId[\0baseUrl] 形式の選択キー、
 * モード/保存スコープごとのダイアログタイトル、各行ラベルの目印。
 */

// 【補足】このファイルの役割: ./dialogs-model.tsx の純粋関数（文字列整形・キーの組み立て/分解・
// 表示行数の計算）を単体テストする。/model コマンドで開くダイアログで、主モデルのほか
// fast / vision / voice / compaction / image など用途別の補助モデルも選べる。
// 選択キーは「認証種別::モデル ID」に、必要なら NUL 文字(\0)区切りで baseUrl を連結した文字列で、
// 同じモデル ID でも接続先エンドポイントを区別するために使われる。

import { describe, it, expect, vi } from 'vitest';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
//
// 日本語
// theme.ts はモジュール読み込み時に SyntaxStyle を生成するが、それには OpenTUI の
// ネイティブ FFI が必要で、テスト実行環境では使えない。描画まわりをスタブに置き換える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  buildModelSelectionKey,
  computeModelDialogMaxItems,
  encodeVisionModelSelector,
  formatContextWindow,
  formatModalities,
  formatModelOptionLabel,
  maskApiKey,
  modelDialogTitle,
  parseModelSelectionKey,
  MAX_MODEL_ITEMS_TO_SHOW,
  type OpenTuiModelEntry,
} from './dialogs-model.js';

describe('formatModalities', () => {
  it('reports text-only when nothing is declared', () => {
    expect(formatModalities(undefined)).toBe('text-only');
    expect(formatModalities({})).toBe('text-only');
  });

  it('lists enabled input modalities after text', () => {
    expect(
      formatModalities({ image: true, pdf: true, audio: true, video: true }),
    ).toBe('text · image · pdf · audio · video');
    expect(formatModalities({ image: true })).toBe('text · image');
  });
});

// 【補足】詳細パネルに API キーをそのまま出すと画面共有やログで漏洩するため、
// 短いキーは完全に伏せ、長いキーは先頭 3 文字と末尾 4 文字だけ残して判別できるようにする。
describe('maskApiKey', () => {
  it('shows (not set) for missing/blank keys', () => {
    expect(maskApiKey(undefined)).toBe('(not set)');
    expect(maskApiKey('   ')).toBe('(not set)');
  });

  it('masks short keys completely', () => {
    expect(maskApiKey('abc123')).toBe('***');
  });

  it('keeps 3 head + 4 tail characters for long keys', () => {
    expect(maskApiKey('sk-abcdef123456')).toBe('sk-…3456');
  });
});

describe('formatContextWindow', () => {
  it('formats unknown and known sizes like the original', () => {
    expect(formatContextWindow(undefined)).toBe('(unknown)');
    expect(formatContextWindow(1048576)).toBe('1,048,576 tokens');
  });
});

// 【補足】選択キーの組み立て（build）と分解（parse）が往復しても情報が失われないこと
// （round-trip）を検証する。baseUrl は URL に含まれ得ない NUL(\0) で区切る。
describe('model selection keys', () => {
  it('round-trips authType and modelId', () => {
    const key = buildModelSelectionKey('use-openai', 'gpt-x');
    expect(parseModelSelectionKey(key)).toEqual({
      authType: 'use-openai',
      modelId: 'gpt-x',
    });
  });

  it('preserves baseUrl through the \\0 separator', () => {
    const key = buildModelSelectionKey('use-openai', 'gpt-x', 'https://a');
    expect(parseModelSelectionKey(key)).toEqual({
      authType: 'use-openai',
      modelId: 'gpt-x',
      baseUrl: 'https://a',
    });
  });

  it('falls back to a bare id when no separator exists', () => {
    expect(parseModelSelectionKey('plain-id')).toEqual({
      authType: '',
      modelId: 'plain-id',
    });
  });
});

// 【補足】ダイアログ内部の選択キー（authType::modelId\0baseUrl）を、設定ファイルへ
// 保存する補助モデル指定子（authType:modelId\0baseUrl、コロン 1 個）へ変換する処理を検証する。
describe('encodeVisionModelSelector', () => {
  it('keeps a clean baseUrl suffix byte-identical', () => {
    expect(
      encodeVisionModelSelector(
        buildModelSelectionKey('use-openai', 'gpt-x', 'https://a.example/v1'),
      ),
    ).toBe('use-openai:gpt-x\0https://a.example/v1');
  });

  it('persists a credential-bearing suffix registry-exact so the pin resolves', () => {
    // The suffix is the routing key: `modelRegistry` copies the configured
    // baseUrl verbatim and the vision, image and advisor consumers compare it
    // with `===`. Scrubbing it on write makes the pin resolve to nothing for
    // exactly the credential-bearing endpoints, so re-adding a write-path
    // strip must red this row. Egress surfaces scrub on the way out instead.
    //
    // 日本語
    // このサフィックスはルーティングキーそのもの: `modelRegistry` は設定された baseUrl を
    // そのままコピーし、vision / image / advisor の各利用側は `===` で比較する。
    // 書き込み時に（URL 内の認証情報を）除去してしまうと、まさに認証情報付きエンドポイントの
    // ときだけ指定が何にも一致しなくなる。だから書き込み経路に除去処理を再導入したら
    // このテストが失敗（red）しなければならない。除去は外部へ出す箇所で行う。
    expect(
      encodeVisionModelSelector(
        'use-openai::gpt-x\0https://user:sk-secret@a.example/v1',
      ),
    ).toBe('use-openai:gpt-x\0https://user:sk-secret@a.example/v1');
  });
});

describe('modelDialogTitle', () => {
  it('uses the mode-specific title', () => {
    expect(modelDialogTitle('primary')).toBe('Select Model');
    expect(modelDialogTitle('fast')).toBe('Select Fast Model');
    expect(modelDialogTitle('voice')).toBe('Select Voice Model');
    expect(modelDialogTitle('vision')).toBe('Select Vision Model');
    expect(modelDialogTitle('compaction')).toBe('Select Compaction Model');
    expect(modelDialogTitle('image')).toBe('Select Image Model');
  });

  it('appends the persist-scope suffix', () => {
    expect(modelDialogTitle('primary', 'workspace')).toBe(
      'Select Model (this project)',
    );
    expect(modelDialogTitle('primary', 'user')).toBe('Select Model (global)');
  });
});

describe('formatModelOptionLabel', () => {
  const base: OpenTuiModelEntry = {
    key: 'k',
    value: 'use-openai::gpt-x',
    authType: 'use-openai',
    label: 'GPT X',
    modelId: 'gpt-x',
  };

  it('shows the authType tag, label, and model id suffix', () => {
    expect(formatModelOptionLabel(base)).toBe('[use-openai] GPT X (gpt-x)');
  });

  it('omits the id suffix when id equals the label', () => {
    expect(formatModelOptionLabel({ ...base, label: 'gpt-x' })).toBe(
      '[use-openai] gpt-x',
    );
  });

  it('marks runtime and discontinued rows', () => {
    expect(formatModelOptionLabel({ ...base, isRuntime: true })).toBe(
      '[use-openai] GPT X (gpt-x) (Runtime)',
    );
    expect(formatModelOptionLabel({ ...base, isQwenOAuth: true })).toBe(
      '[use-openai] GPT X (gpt-x) (Discontinued)',
    );
    // Runtime wins over the discontinued marker (original behavior).
    // 両方該当する場合は (Runtime) が (Discontinued) より優先される（元の挙動どおり）。
    expect(
      formatModelOptionLabel({ ...base, isRuntime: true, isQwenOAuth: true }),
    ).toBe('[use-openai] GPT X (gpt-x) (Runtime)');
  });
});

// 【補足】端末の高さに応じて一覧に同時表示する行数を計算する処理を検証する。
// 固定部分（タイトル・詳細パネル・フッター等で 14 行）とエラー表示の行数を差し引き、
// 説明付きの項目は 1 件 2 行として割り算する。小さい端末で詳細やフッターが
// 画面外へ押し出されないようにするのが目的。
describe('computeModelDialogMaxItems (availableTerminalHeight parity)', () => {
  it('uses the full window when no height is provided', () => {
    expect(computeModelDialogMaxItems(undefined, false, 0)).toBe(
      MAX_MODEL_ITEMS_TO_SHOW,
    );
  });

  it('caps the list so the detail panel and footer stay visible', () => {
    // 24-row terminal, no descriptions: (24 - 14 fixed) / 1 row = 10, but
    // never more than MAX_MODEL_ITEMS_TO_SHOW.
    // 24 行の端末・説明なし: (24 - 固定 14 行) / 1 行 = 10。ただし MAX_MODEL_ITEMS_TO_SHOW を超えない。
    expect(computeModelDialogMaxItems(24, false, 0)).toBeLessThanOrEqual(
      MAX_MODEL_ITEMS_TO_SHOW,
    );
    // Short terminal shrinks the window below the default.
    // 低い端末では既定値より少ない表示行数に縮む（18 - 14 = 4）。
    expect(computeModelDialogMaxItems(18, false, 0)).toBe(4);
  });

  it('counts two rows for entries with descriptions', () => {
    expect(computeModelDialogMaxItems(24, true, 0)).toBe(
      Math.floor((24 - 14) / 2),
    );
  });

  it('reserves rows for a visible error box', () => {
    expect(computeModelDialogMaxItems(24, false, 4)).toBe(
      Math.floor((24 - 14 - 4) / 1),
    );
  });

  it('never shows fewer than one row', () => {
    expect(computeModelDialogMaxItems(5, false, 0)).toBe(1);
    expect(computeModelDialogMaxItems(0, true, 10)).toBe(1);
  });
});
