/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import type { Config } from '../config/config.js';
import { summarizeToolOutput } from './summarizer.js';
import { runLogger } from './runLogger.js';

// 【補足】このファイルの役割: summarizer.ts の summarizeToolOutput() のテスト。
// ツールの出力（シェルコマンドの長い出力など）が長すぎるとき、軽量モデルに要約させて短くする。
// tools/shell.ts から呼ばれる。テキストが短ければ（文字数 < 最大出力トークン数 2000）モデルを呼ばずにそのまま返し、
// 要約に失敗した場合も元のテキストを返す（要約はベストエフォートで、失敗してもツール結果は失わない）。
// Config をモックし、モデルプロバイダー管理（getModelProviderManager）の select（用途に応じたモデル選択）と
// inference（推論実行）を差し替えて、LLM を呼ばずにリクエスト内容を検証する。
describe('summarizeToolOutput', () => {
  let select: Mock;
  let inference: Mock;
  let config: Config;
  const abortSignal = new AbortController().signal;
  const model = { key: 'lite', source: 'qwen-provider', limits: {} };

  // 【補足】inference の戻り値を、完了時に text ブロック 1 つを返すストリーミング応答風のオブジェクトに設定するヘルパー。
  const respond = (text: string) =>
    inference.mockResolvedValue({
      completed: Promise.resolve({ blocks: [{ type: 'text', text }] }),
    });

  beforeEach(() => {
    select = vi.fn().mockResolvedValue({ model, config: {} });
    inference = vi.fn();
    config = {
      getSessionId: () => 'session-1',
      getModelProviderManager: () => ({ select, inference }),
    } as unknown as Config;
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns short or empty text without calling the model', async () => {
    for (const text of ['', 'This is a short text.']) {
      expect(
        await summarizeToolOutput(config, text, abortSignal),
      ).toBe(text);
    }
    expect(select).not.toHaveBeenCalled();
  });

  // 【補足】長文（約 5000 文字）では purpose: 'summary' でモデルを選び、maxTokens 2000 で推論し、
  // プロンプトに元テキストが引用符付きで埋め込まれることを確認する。
  it('summarizes long text through the summary purpose', async () => {
    const longText = 'This is a very long text.'.repeat(200);
    respond('This is a summary.');

    const result = await summarizeToolOutput(config, longText, abortSignal);

    expect(select).toHaveBeenCalledWith({ purpose: 'summary' });
    const request = inference.mock.calls[0][0];
    expect(request.model).toBe(model);
    expect(request.maxTokens).toBe(2000);
    expect(request.messages[0].content).toContain(`"${longText}"`);
    expect(result).toBe('This is a summary.');
  });

  it('returns the original text when inference fails', async () => {
    const longText = 'This is a very long text.'.repeat(200);
    inference.mockRejectedValue(new Error('API Error'));

    expect(
      await summarizeToolOutput(config, longText, abortSignal),
    ).toBe(longText);
  });
});
