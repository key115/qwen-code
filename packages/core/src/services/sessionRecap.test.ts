/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { LlmChat } from '../core/llm-chat.js';
import { getAutoMemorySnapshot } from '../memory/request-context.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../core/environmentContext.js';
import { generateSessionRecap } from './sessionRecap.js';
import { content } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: sessionRecap.ts の generateSessionRecap()（セッションの「ここまでの要約」
// を高速モデルへの副問い合わせ（side query）で作る関数）の単体テスト。
// 検証の主眼は「要約用 LLM に渡す入力から、会話ではないメタ情報を除去しているか」と
// 「元のチャット履歴を書き換えていないか」。LLM 呼び出しは generateText の vi.fn() モックで置き換え、
// 実際のネットワーク通信は行わない。Config も必要なメソッドだけを持つオブジェクトを
// `as unknown as Config` で型を偽装して渡している（Java のモックライブラリでスタブするのに近い）。

// 【補足】本文を <system-reminder> ... </system-reminder> タグで包むヘルパー。
// 本番では起動時や会話途中で、スキル一覧・MCP ツール追加・プランモード等の通知がこの形で
// ユーザーメッセージに差し込まれる。recap ではこれらを除去する必要がある。
const reminder = (body: string) =>
  `${SYSTEM_REMINDER_OPEN}\n${body}\n${SYSTEM_REMINDER_CLOSE}`;

describe('generateSessionRecap', () => {
  // 【補足】it.each は同じテストを引数を変えて複数回実行する（JUnit の @ParameterizedTest 相当）。
  // %j はテスト名に引数を JSON 形式で埋め込む指定。
  // 検証内容:
  // 1. 1 件目のユーザーメッセージに付いた自動メモリのカタログ（getAutoMemorySnapshot が作るパート）は
  //    要約入力から除外される（カタログ文字列が空でも非空でも同じ）。
  // 2. 空テキストのモデル応答は捨てられるが、2 つのユーザー発言は結合されず別々のメッセージとして残る
  //    （生の会話の境界を保つ）。
  // 3. generateText に渡る contents の最後（要約指示プロンプト）を除いた部分が [first, second, answer]。
  // 4. 応答の <recap> タグの中身だけが返る。
  // 5. 元の履歴（chat.getHistoryShallow()）は structuredClone で取った複製と一致し、変更されていない。
  it.each(['CATALOG_SENTINEL', ''])(
    'omits catalog metadata while preserving raw dialog boundaries, catalog=%j',
    async (catalog) => {
      const first = content('user', { text: 'First parser request' });
      const second = content('user', { text: 'Second parser request' });
      const answer = content('model', { text: 'Fixed parser' });
      const history = [
        content(
          'user',
          ...first.parts!,
          getAutoMemorySnapshot([], 'CATALOG_SENTINEL')!,
        ),
        content('model', { text: '' }),
        second,
        answer,
      ];
      // 【補足】structuredClone はディープコピー。後で履歴が破壊的に変更されていないかを比べるため。
      const original = structuredClone(history);
      // 【補足】本物の LlmChat を使い、自動メモリのコンテキストを返す最小限の Config だけ渡す。
      const chat = new LlmChat(
        { getAutoMemoryContext: () => catalog } as Config,
        {},
        history,
      );
      // 【補足】要約用 LLM 呼び出しのモック。<recap> タグ付きの固定応答を返す。
      const generateText = vi.fn(async (_opts: { contents: Content[] }) => ({
        text: '<recap>Fixing parser.</recap>',
        usage: undefined,
      }));
      const config = {
        getFastModel: () => 'qwen-turbo',
        getModel: () => 'qwen-plus',
        getLlmClient: () => chat,
        getBaseLlmClient: () => ({ generateText }),
        getOutputLanguageFilePath: () => undefined,
      } as unknown as Config;
      expect(
        await generateSessionRecap(config, new AbortController().signal),
      ).toBe('Fixing parser.');
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(generateText.mock.calls[0][0].contents.slice(0, -1)).toEqual([
        first,
        second,
        answer,
      ]);
      expect(chat.getHistoryShallow()).toEqual(original);
    },
  );

  // 【補足】起動時（先頭メッセージ内）と会話途中（単独メッセージや本文末尾に埋め込み）の
  // <system-reminder> ブロックが、要約用 LLM への入力からすべて除去されることを検証する。
  // 除去しないと、スキル一覧や IDE 情報などのメタ情報が要約文に混入する（セッションタイトル汚染と同種の問題）。
  // 一方、ユーザーの実際の発言（'fix session title pollution' 等）は残っていなければならない。
  it('strips startup and mid-session system reminders from recap input', async () => {
    const history: Content[] = [
      content(
        'user',
        { text: reminder('STARTUP_SKILL_LIST') },
        { text: 'fix session title pollution' },
      ),
      { role: 'model', parts: [{ text: 'I found the title service.' }] },
      { role: 'user', parts: [{ text: reminder('ADDED_MCP_TOOLS') }] },
      content(
        'user',
        { text: reminder('PLAN_MODE_REMINDER') },
        {
          text: `continue with recap coverage\n${reminder('IDE_CONTEXT')}`,
        },
      ),
    ];

    // 【補足】generateText に渡された contents を横取りして保存し、後で JSON 文字列化して中身を検査する。
    let captured: Content[] | null = null;
    const generateText = vi.fn(async (opts: { contents: Content[] }) => {
      captured = opts.contents;
      return {
        text: '<recap>Fixing session title pollution. Next: verify tests.</recap>',
        usage: undefined,
      };
    });
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        // 【補足】こちらのテストでは LlmChat を使わず、履歴を返すだけのスタブで十分。
        getHistoryShallow: () => history,
      })),
      getBaseLlmClient: vi.fn(() => ({ generateText })),
      getOutputLanguageFilePath: vi.fn(() => undefined),
    } as unknown as Config;

    const result = await generateSessionRecap(
      config,
      new AbortController().signal,
    );

    expect(result).toBe('Fixing session title pollution. Next: verify tests.');
    expect(captured).not.toBeNull();
    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain('STARTUP_SKILL_LIST');
    expect(serialized).not.toContain('ADDED_MCP_TOOLS');
    expect(serialized).not.toContain('PLAN_MODE_REMINDER');
    expect(serialized).not.toContain('IDE_CONTEXT');
    expect(serialized).toContain('fix session title pollution');
    expect(serialized).toContain('continue with recap coverage');
  });
});
