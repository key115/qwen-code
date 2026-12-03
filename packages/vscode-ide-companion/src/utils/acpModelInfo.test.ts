/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { invalidateModelCatalog } from '@qwen-code/qwen-code-core/models/model-catalog.js';
import {
  extractModelInfoFromNewSessionResult,
  extractSessionModelState,
} from './acpModelInfo.js';

// 【補足】このファイルの役割:
// - acpModelInfo.ts の 2 つのパーサーを検証するユニットテスト。
//   - extractSessionModelState(): ACP の session/new 応答から「現在のモデル + 選択可能なモデル一覧」を取り出す
//   - extractModelInfoFromNewSessionResult(): 同じ応答から「現在のモデル 1 件」だけを取り出す
// - 応答は外部プロセス（qwen CLI の ACP サーバー）から来るため形が揺れる。新形式・旧形式（配列 / model / modelInfo）
//   や不正なエントリを渡しても、拡張機能側の UI（モデル選択・コンテキスト上限表示）が壊れないことを保証する。
// - contextLimit（モデルが扱えるトークン上限）が応答に無いときは、core のモデルカタログ（model catalog）から
//   補完される。その補完結果がテスト環境に左右されないよう、beforeAll/afterAll で環境変数を隔離している。

// 【補足】テスト前の環境変数を退避しておく変数。afterAll で元に戻すために使う。

let tempDir: string;
let previousHome: string | undefined;
let previousSwitch: string | undefined;

// 【補足】全テストの前に 1 回だけ実行する準備処理（Java の JUnit でいう @BeforeAll に相当）。
// 1. 空の一時ディレクトリを作り、QWEN_HOME（設定・キャッシュの保存先）をそこへ向ける
//    → 開発者のマシンに保存済みのモデルカタログのキャッシュを読まないようにする
// 2. QWEN_CODE_MODELS_DEV（外部のモデル情報 models.dev を使うかの切り替え）を消し、既定動作にする
// 3. invalidateModelCatalog() でプロセス内にキャッシュ済みのカタログを捨て、上記設定で読み直させる
// これが無いと、実行環境によって contextLimit の補完値が変わり、テスト結果が不安定になる。
beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-model-info-'));
  previousHome = process.env['QWEN_HOME'];
  previousSwitch = process.env['QWEN_CODE_MODELS_DEV'];
  process.env['QWEN_HOME'] = tempDir;
  delete process.env['QWEN_CODE_MODELS_DEV'];
  invalidateModelCatalog();
});

// 【補足】全テスト後に環境変数を元の値へ戻し（元が未設定なら削除）、カタログキャッシュと一時ディレクトリを片付ける。
// 同じプロセスで動く他のテストファイルへ影響を残さないための後始末。
afterAll(() => {
  if (previousHome === undefined) {
    delete process.env['QWEN_HOME'];
  } else {
    process.env['QWEN_HOME'] = previousHome;
  }
  if (previousSwitch === undefined) {
    delete process.env['QWEN_CODE_MODELS_DEV'];
  } else {
    process.env['QWEN_CODE_MODELS_DEV'] = previousSwitch;
  }
  invalidateModelCatalog();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// 【補足】extractSessionModelState(): モデル選択 UI 用に「現在のモデル ID + 選択肢一覧」を作る関数のテスト。
describe('extractSessionModelState', () => {
  // 【補足】ACP 標準形式（models.currentModelId + models.availableModels）を、
  // description: null や _meta.contextLimit も含めてそのまま保持して返すことを確認する。
  it('extracts full model state from NewSessionResponse.models', () => {
    const result = extractSessionModelState({
      sessionId: 's',
      models: {
        currentModelId: 'qwen3-coder-plus',
        availableModels: [
          {
            modelId: 'qwen3-coder-plus',
            name: 'Qwen3 Coder Plus',
            description: null,
            _meta: { contextLimit: 123 },
          },
          {
            modelId: 'qwen3-coder',
            name: 'Qwen3 Coder',
            description: 'Standard model',
            _meta: { contextLimit: 64 },
          },
        ],
      },
    });

    expect(result).toEqual({
      currentModelId: 'qwen3-coder-plus',
      availableModels: [
        {
          modelId: 'qwen3-coder-plus',
          name: 'Qwen3 Coder Plus',
          description: null,
          _meta: { contextLimit: 123 },
        },
        {
          modelId: 'qwen3-coder',
          name: 'Qwen3 Coder',
          description: 'Standard model',
          _meta: { contextLimit: 64 },
        },
      ],
    });
  });

  // 【補足】一覧が先頭 1 件などに切り詰められず、元の順序のまま全件返ることを確認する。
  it('returns all available models', () => {
    const result = extractSessionModelState({
      models: {
        currentModelId: 'model-a',
        availableModels: [
          { modelId: 'model-a', name: 'Model A' },
          { modelId: 'model-b', name: 'Model B' },
          { modelId: 'model-c', name: 'Model C' },
        ],
      },
    });

    expect(result?.availableModels).toHaveLength(3);
    expect(result?.availableModels.map((m) => m.modelId)).toEqual([
      'model-a',
      'model-b',
      'model-c',
    ]);
  });

  // 【補足】currentModelId が無い応答でも、UI が「選択中なし」にならないよう先頭モデルを現在のモデルとみなす。
  it('defaults to first model if currentModelId is missing', () => {
    const result = extractSessionModelState({
      models: {
        availableModels: [
          { modelId: 'first', name: 'First Model' },
          { modelId: 'second', name: 'Second Model' },
        ],
      },
    });

    expect(result?.currentModelId).toBe('first');
  });

  // 【補足】古い実装は models をオブジェクトではなくモデルの配列で返していた。
  // その場合も同じ形に正規化し、先頭を currentModelId にすることを確認する（後方互換）。
  it('handles legacy array format', () => {
    const result = extractSessionModelState({
      models: [
        { modelId: 'legacy-1', name: 'Legacy 1' },
        { modelId: 'legacy-2', name: 'Legacy 2' },
      ],
    });

    expect(result).toEqual({
      currentModelId: 'legacy-1',
      availableModels: [
        { modelId: 'legacy-1', name: 'Legacy 1' },
        { modelId: 'legacy-2', name: 'Legacy 2' },
      ],
    });
  });

  // 【補足】name が空・欠落したエントリは除外され、有効な 1 件だけが残ることを確認する。
  it('filters out invalid model entries', () => {
    const result = extractSessionModelState({
      models: {
        currentModelId: 'valid',
        availableModels: [
          { name: '', modelId: '' }, // invalid （不正: name が空）
          { modelId: 'valid', name: 'Valid Model' },
          {}, // invalid （不正: name が無い）
        ],
      },
    });

    expect(result?.availableModels).toHaveLength(1);
    expect(result?.availableModels[0].modelId).toBe('valid');
  });

  // 【補足】models が無い・入力が null の場合は「モデル情報なし」として null を返す（例外にしない）。
  it('returns null when models field is missing', () => {
    expect(extractSessionModelState({})).toBeNull();
    expect(extractSessionModelState(null)).toBeNull();
    expect(extractSessionModelState({ sessionId: 's' })).toBeNull();
  });

  it('returns null when availableModels is empty after filtering', () => {
    const result = extractSessionModelState({
      models: {
        currentModelId: 'none',
        availableModels: [{ name: '', modelId: '' }, { name: '' }],
      },
    });

    // When all models are invalid, availableModels will be empty
    // The function should still return a state with empty availableModels
    //
    // 日本語
    // すべてのモデルが不正なら availableModels は空になる。
    // それでも関数は null ではなく、空の availableModels を持つ状態を返すべき。
    // 【注意: 実装との差異】テスト名は「null を返す」だが、実際の検証内容は「空配列の状態を返す」こと。
    expect(result?.availableModels).toHaveLength(0);
  });

  // 【補足】応答に _meta.contextLimit が無い場合、core のモデルカタログから既知の上限（gpt-4o なら 128000）を
  // 補完して _meta に入れることを確認する。beforeAll でカタログ環境を固定しているのはこのテストのため。
  it('derives catalog contextLimit when the ACP payload omits it', () => {
    const result = extractSessionModelState({
      models: {
        currentModelId: 'gpt-4o',
        availableModels: [{ modelId: 'gpt-4o', name: 'GPT-4o' }],
      },
    });

    expect(result).toEqual({
      currentModelId: 'gpt-4o',
      availableModels: [
        {
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          _meta: { contextLimit: 128000 },
        },
      ],
    });
  });
});

// 【補足】extractModelInfoFromNewSessionResult(): 応答から「現在のモデル 1 件」の ModelInfo を取り出す関数のテスト。
// 新形式 models → 単一の model → 旧形式 modelInfo の順にフォールバックする。
describe('extractModelInfoFromNewSessionResult', () => {
  // 【補足】標準形式（SessionModelState）から currentModelId に該当するモデルを返すことを確認する。
  it('extracts from NewSessionResponse.models (SessionModelState)', () => {
    expect(
      extractModelInfoFromNewSessionResult({
        sessionId: 's',
        models: {
          currentModelId: 'qwen3-coder-plus',
          availableModels: [
            {
              modelId: 'qwen3-coder-plus',
              name: 'Qwen3 Coder Plus',
              description: null,
              _meta: { contextLimit: 123 },
            },
          ],
        },
      }),
    ).toEqual({
      modelId: 'qwen3-coder-plus',
      name: 'Qwen3 Coder Plus',
      description: null,
      _meta: { contextLimit: 123 },
    });
  });

  // 【補足】不正なエントリを飛ばして最初の有効なモデルを返す。contextLimit: null（「上限不明」と明示）は
  // カタログ値で上書きされずにそのまま保持される点も確認している。
  it('skips invalid model entries and returns first valid one', () => {
    expect(
      extractModelInfoFromNewSessionResult({
        models: {
          currentModelId: 'ok',
          availableModels: [
            { name: '', modelId: '' },
            { name: 'Ok', modelId: 'ok', _meta: { contextLimit: null } },
          ],
        },
      }),
    ).toEqual({ name: 'Ok', modelId: 'ok', _meta: { contextLimit: null } });
  });

  // 【補足】models が無いとき、単一の `model` オブジェクトを使うフォールバックを確認する。
  it('falls back to single `model` object', () => {
    expect(
      extractModelInfoFromNewSessionResult({
        model: {
          name: 'Single',
          modelId: 'single',
          _meta: { contextLimit: 999 },
        },
      }),
    ).toEqual({
      name: 'Single',
      modelId: 'single',
      _meta: { contextLimit: 999 },
    });
  });

  // 【補足】さらに古い `modelInfo` 形式にも対応し、modelId が無ければ name で代用することを確認する。
  it('falls back to legacy `modelInfo`', () => {
    expect(
      extractModelInfoFromNewSessionResult({
        modelInfo: { name: 'legacy' },
      }),
    ).toEqual({ name: 'legacy', modelId: 'legacy' });
  });

  // 【補足】どの形式の情報も無ければ null を返す。
  it('returns null when missing', () => {
    expect(extractModelInfoFromNewSessionResult({})).toBeNull();
    expect(extractModelInfoFromNewSessionResult(null)).toBeNull();
  });

  // 【補足】_meta 自体が null の場合はカタログから contextLimit を補完する。
  // （_meta.contextLimit が null の場合とは扱いが異なる点に注意。次のテストと対になっている）
  it('derives catalog contextLimit when the payload has null metadata', () => {
    expect(
      extractModelInfoFromNewSessionResult({
        model: {
          name: 'GPT-4o',
          modelId: 'gpt-4o',
          _meta: null,
        },
      }),
    ).toEqual({
      name: 'GPT-4o',
      modelId: 'gpt-4o',
      _meta: { contextLimit: 128000 },
    });
  });

  // 【補足】カタログに無い未知のモデルで contextLimit: null が明示されていれば、null のまま保持する。
  it('preserves null contextLimit for unknown models', () => {
    expect(
      extractModelInfoFromNewSessionResult({
        model: {
          name: 'Unknown',
          modelId: 'unknown-model-v1.0',
          _meta: { contextLimit: null },
        },
      }),
    ).toEqual({
      name: 'Unknown',
      modelId: 'unknown-model-v1.0',
      _meta: { contextLimit: null },
    });
  });
});
