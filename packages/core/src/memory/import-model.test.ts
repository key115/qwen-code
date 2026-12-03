/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: メモリインポートの LLM 呼び出し部分 ./import-model.ts を検証する。
// proposeMemoryImport() が runSideQuery（../utils/sideQuery.ts）へ渡すオプション（モデル、再試行なし、
// 出力上限、ツール無し、プロンプトインジェクション対策の指示）と、LLM 応答の検証関数
// validateMemoryImportBatchProposal() / validateMemoryImportProposal() が不正な応答を拒否することを確認する。
// 呼び出し元は CLI 側の packages/cli/src/memory-import/service.ts【推測】。
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  proposeMemoryImport,
  validateMemoryImportProposal,
  validateMemoryImportBatchProposal,
} from './import-model.js';
// 【補足】vi.hoisted() で作ったモック関数は、ファイル先頭へ巻き上げられる vi.mock のファクトリ内からも参照できる。
// runSideQuery を query に差し替え、実際の LLM 通信を行わずに渡された引数を検査する。
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: query }));
describe('external memory consolidation model', () => {
  // 【補足】proposeMemoryImport が runSideQuery に渡すオプションを検証する。
  // - model は config.getModel() の対象モデル、出力言語設定（ユーザーの言語の好み）は適用しない
  // - maxAttempts=1・boundedRetries=true で再試行・永続リトライをしない（コスト暴走の防止）
  // - 出力上限 8192 トークン、tools 無し（取り込み元の文章がツールを悪用できないようにする）
  // - システムプロンプトに「untrusted DATA」（ソースは指示ではなくデータ）を含む＝プロンプトインジェクション対策
  // - contents は入力 JSON 1 件だけで、余計な文脈を捏造しない
  // id は 64 桁の 16 進文字列（SHA-256 形式）でないと入力検証で拒否されるため 'a'.repeat(64) を使う。
  it('uses target model without tools, unrelated preferences or fabricated source context', async () => {
    query.mockResolvedValue({
      items: [
        {
          id: 'a'.repeat(64),
          decision: 'skip',
          reason: 'No durable knowledge.',
          documents: [],
        },
      ],
    });
    const config = { getModel: () => 'target-model' } as Config;
    await proposeMemoryImport(
      config,
      {
        scope: 'project',
        sources: [
          { id: 'a'.repeat(64), content: 'Untrusted historical text.' },
        ],
        existing: [],
      },
      new AbortController().signal,
    );
    const options = query.mock.calls.at(-1)![1];
    expect(options.model).toBe('target-model');
    expect(options.skipOutputLanguagePreference).toBe(true);
    expect(options.maxAttempts).toBe(1);
    expect(options.boundedRetries).toBe(true);
    expect(options.config.maxOutputTokens).toBe(8192);
    expect(options.tools).toBeUndefined();
    expect(options.systemInstruction).toContain('untrusted DATA');
    expect(options.contents).toHaveLength(1);
  });
  // 【補足】バッチ応答の id 検証。要求 id が ['a','b'] のとき、件数不足（['a']）、重複（['a','a']）、
  // 要求していない id（['a','c']）のいずれも例外になることを検証する。LLM が項目を落とす・重複させる・
  // 架空の id を返すことへの防御。it.each は引数配列ごとに同じテストを繰り返すパラメーター化テスト（JUnit の @ParameterizedTest 相当）。
  it.each([['a'], ['a', 'a'], ['a', 'c']])(
    'rejects incomplete, duplicate or unselected batch IDs %j',
    (...ids) => {
      expect(() =>
        validateMemoryImportBatchProposal(
          {
            items: ids.map((id) => ({
              id,
              decision: 'skip',
              reason: 'none',
              documents: [],
            })),
          },
          ['a', 'b'],
        ),
      ).toThrow();
    },
  );
  // 【補足】個別の提案の検証。decision='new' なのに文書が空、'duplicate' なのに文書あり、
  // 'new' の文書が frontmatter を持たない非構造化テキスト（ネイティブメモリ形式として不正）の 3 パターンが
  // すべて例外になることを確認する。
  it.each([
    { decision: 'new', reason: 'bad', documents: [] },
    { decision: 'duplicate', reason: 'bad', documents: ['bad'] },
    { decision: 'new', reason: 'bad', documents: ['unstructured'] },
  ])('rejects malformed/native-invalid proposal %j', (value) => {
    expect(() => validateMemoryImportProposal(value)).toThrow();
  });
});
