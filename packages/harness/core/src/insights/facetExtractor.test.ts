/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { readCache, writeCache, isCacheFresh } from './cache.js';
import { extractFacets } from './facetExtractor.js';
import type { SessionMeta } from './types.js';

// 【補足】このファイルの役割: insights/facetExtractor.ts の extractFacets() の単体テスト。
// extractFacets() は /insights コマンドの処理（pipeline.ts の generateInsights()）から
// セッションごとに呼ばれ、過去セッションのユーザー発言を LLM に渡して
// 「話題・言語・意図・感情・複雑度」などのファセット（分類情報）を JSON で得る。
// ここでは ModelProvider（モデル選択 select() と推論 inference()）との連携、
// キャッシュ（cache.ts）の利用・保存、失敗時の既定値を検証する。LLM 通信は一切行わずモックで代替する。

// 【補足】vi.hoisted は vi.mock のファクトリより先に変数を用意するための仕組み
// （vi.mock はファイル先頭に巻き上げられるため、通常の const はまだ未定義）。
// resolveSession は「履歴ファイルからセッションのメッセージを読み込む」処理のモック。
const { resolveSession } = vi.hoisted(() => ({ resolveSession: vi.fn() }));
// 【補足】cache.js は自動モック（全関数が vi.fn() になる）。キャッシュの読み書きをファイルに行わず、
// 呼ばれ方だけを検査する。TranscriptRepository は resolveSession だけを持つ偽クラスに置き換える。
vi.mock('./cache.js');
vi.mock('../services/transcript/repository.js', () => ({
  TranscriptRepository: class {
    resolveSession = resolveSession;
  },
}));

// 【補足】解析対象の過去セッションのメタ情報と、LLM が返すと想定したファセット（正常応答）。
const session: SessionMeta = {
  id: 'history-session',
  projectRoot: '/project',
  filePath: '/project/session.jsonl',
  startTime: 1,
  lastUpdated: 2,
  messageCount: 1,
  userMessageCount: 1,
};
const semanticFacets = {
  topics: ['testing'],
  languages: ['TypeScript'],
  intents: ['fix'],
  entities: ['vitest'],
  sentiment: 'neutral',
  complexityEstimate: 'medium',
};

// 【補足】Config と ModelProvider の最小限の偽物を組み立てるヘルパー。
//   - select(): insights 用途のモデルを選ぶ（ここでは selectedModel と推論設定を返す）
//   - inference(): 推論を開始し、completed（完了時の応答を返す Promise）にファセット JSON を入れて返す
//   - listModels(): 選択可能なモデル一覧
// `as unknown as Config` は、必要なメソッドだけ持つオブジェクトを Config 型とみなす強制キャスト
// （テストで巨大なクラスを丸ごと用意しないための常套手段）。
function setup() {
  const selectedModel = {
    key: 'selected',
    source: 'fixture-provider',
    limits: { maxOutputTokens: 2048 },
  };
  const select = vi.fn(async () => ({
    model: selectedModel,
    config: { reasoning: { effort: 'none' } },
  }));
  const inference = vi.fn(async () => ({
    completed: Promise.resolve({
      stopReason: 'end_turn',
      blocks: [{ type: 'text', text: JSON.stringify(semanticFacets) }],
    }),
  }));
  const provider = {
    listModels: async () => [
      { ...selectedModel, key: 'fixture-provider/session-model' },
      selectedModel,
    ],
    setMainModel: vi.fn(),
    select,
    inference,
  };
  const getModelProviderManager = vi.fn(() => provider);
  const config = {
    getModel: () => 'fixture-provider/session-model',
    isConfiguredCustomProviderModelKey: () => true,
    getModelProviderManager,
    getSessionId: () => 'facet-session',
    getModelRequestIdentity: () => 'test-account',
  } as unknown as Config;
  return {
    config,
    select,
    inference,
    selectedModel,
    getModelProviderManager,
  };
}

// 【補足】既定ではキャッシュは古い（isCacheFresh = false）＝ LLM で抽出する状態にし、
// セッションには可視のユーザー発言が 1 件ある状態にしておく。
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isCacheFresh).mockResolvedValue(false);
  resolveSession.mockResolvedValue({
    messages: [createUserMessage('Fix TypeScript tests')],
  });
});

describe('extractFacets ModelProvider integration', () => {
  // 【補足】キャッシュが無い通常ケース。確認内容:
  //   1. select() は purpose: 'insights' で 1 回だけ呼ばれる
  //   2. inference() には選択結果（resolution）・解析対象セッションの ID（現在のセッション ID
  //      'facet-session' ではなく履歴側の 'history-session'）・ユーザー発言を含むプロンプトが渡る
  //   3. 結果にはセッション ID が付き、言語名は小文字に正規化される（'TypeScript' → 'typescript'）
  //   4. 結果がそのまま facets キャッシュに保存される
  it('selects and infers for an uncached session, preserving the history session ID and cache shape', async () => {
    const f = setup();
    const result = await extractFacets(
      session,
      f.config,
      new AbortController().signal,
    );
    expect(f.select).toHaveBeenCalledExactlyOnceWith({ purpose: 'insights' });
    expect(f.inference).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        resolution: {
          model: f.selectedModel,
          config: { reasoning: { effort: 'none' } },
        },
        qoder: expect.objectContaining({
          identity: expect.objectContaining({ sessionId: 'history-session' }),
        }),
        prompt: expect.objectContaining({ messages: expect.arrayContaining([
          {
            role: 'user',
            content:
              'Analyze this coding session and extract facets:\n\nFix TypeScript tests',
          },
        ]), }),
      }),
    );
    expect(result).toEqual({
      ...semanticFacets,
      sessionId: session.id,
      languages: ['typescript'],
    });
    expect(writeCache).toHaveBeenCalledExactlyOnceWith(
      'facets',
      session.id,
      result,
    );
  });

  // 【補足】キャッシュが新しければ、履歴の読み込み・モデル取得・キャッシュ書き込みを一切せず、
  // キャッシュの値をそのまま（同一オブジェクトで）返すことを確認する。LLM コストを避けるため。
  it('uses fresh cached facets without touching selection or inference', async () => {
    const f = setup();
    const cached = { ...semanticFacets, sessionId: session.id };
    vi.mocked(isCacheFresh).mockResolvedValueOnce(true);
    vi.mocked(readCache).mockResolvedValueOnce(cached);
    expect(
      await extractFacets(session, f.config, new AbortController().signal),
    ).toBe(cached);
    expect(resolveSession).not.toHaveBeenCalled();
    expect(f.getModelProviderManager).not.toHaveBeenCalled();
    expect(writeCache).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーに見える発言が無い（isMeta: true の内部メッセージだけ）セッションでは、
  // 分析する材料が無いのでモデルを選ばず、空の既定ファセットを返してキャッシュすることを確認する。
  it('does not select a model for a session with no visible user messages', async () => {
    const f = setup();
    resolveSession.mockResolvedValueOnce({
      messages: [createUserMessage('hidden', { isMeta: true })],
    });
    const result = await extractFacets(
      session,
      f.config,
      new AbortController().signal,
    );
    expect(result.topics).toEqual([]);
    expect(f.select).not.toHaveBeenCalled();
    expect(writeCache).toHaveBeenCalledWith('facets', session.id, result);
  });

  // 【補足】モデル選択に失敗した場合、例外を投げずに既定ファセットを返し、推論を呼ばず、
  // 失敗結果をキャッシュしない（次回の実行で再挑戦できるようにする）ことを確認する。
  it('preserves default facets after selection failure without calling legacy inference or caching failure', async () => {
    const f = setup();
    f.select.mockRejectedValueOnce(new Error('model unavailable'));
    const result = await extractFacets(
      session,
      f.config,
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      sessionId: session.id,
      topics: [],
      sentiment: 'neutral',
      complexityEstimate: 'low',
    });
    expect(f.inference).not.toHaveBeenCalled();
    expect(writeCache).not.toHaveBeenCalled();
  });
});
