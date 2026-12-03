/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { type CommandContext } from '../../ui/commands/types.js';
import { AtFileProcessor } from './atFileProcessor.js';
import { MessageType } from '../../ui/types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { PartUnion } from '@google/genai';

// 【補足】このファイルの役割: ./atFileProcessor.ts の AtFileProcessor の単体テスト。
// カスタムコマンド本文の `@{パス}` を、ワークスペース内ファイルの内容に置き換える処理を検証する。
// 実際のファイル読み込み（core の readPathFromWorkspace）はモックに差し替え、
// 「構文解析（@{...} の抽出）」「置換結果のパーツ配列」「失敗時・ignore 時の UI 通知」だけに集中して確認する。
// PartUnion は Gemini API 形式のメッセージ部品（{ text } など）で、プロンプトはこの配列として扱われる。

// Mock the core dependency
// 日本語
// core パッケージへの依存をモックする。
// 【補足】vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// その中で参照するモック関数も vi.hoisted() で先に作っておく必要がある。
// importOriginal で本物のモジュールを取り込み、readPathFromWorkspace だけを差し替えている（部分モック）。
const mockReadPathFromWorkspace = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original = await importOriginal<object>();
  return {
    ...original,
    readPathFromWorkspace: mockReadPathFromWorkspace,
  };
});

describe('AtFileProcessor', () => {
  let context: CommandContext;
  let mockConfig: Config;

  beforeEach(() => {
    vi.clearAllMocks();

    mockConfig = {
      // 日本語
      // プロセッサは config をそのまま受け渡すだけなので、完全なモックは不要。
      // 【補足】`as unknown as Config` は空オブジェクトを Config 型とみなさせる型だけの強制変換（実行時には何もしない）。
      // The processor only passes the config through, so we don't need a full mock.
    } as unknown as Config;

    context = createMockCommandContext({
      services: {
        config: mockConfig,
      },
    });

    // Default mock success behavior: return content wrapped in a text part.
    // 日本語
    // 既定のモック動作（成功時）: 内容をテキストパートに包んで返す。
    // 【補足】返す内容に path を埋め込むことで、どのファイルがどの位置に挿入されたかを結果で判別できるようにしている。
    mockReadPathFromWorkspace.mockImplementation(
      async (path: string): Promise<PartUnion[]> => [
        { text: `content of ${path}` },
      ],
    );
  });

  // 【補足】`@{` が無いプロンプトは一切加工せず、ファイル読み込みも呼ばれないことを確認（不要な I/O をしない）。
  it('should not change the prompt if no @{ trigger is present', async () => {
    const processor = new AtFileProcessor();
    const prompt: PartUnion[] = [{ text: 'This is a simple prompt.' }];
    const result = await processor.process(prompt, context);
    expect(result).toEqual(prompt);
    expect(mockReadPathFromWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】config（ワークスペース情報）が無い状況ではファイルを解決できないため、
  // 置換せず元のプロンプトを返すフォールバック動作を確認する。
  it('should not change the prompt if config service is missing', async () => {
    const processor = new AtFileProcessor();
    const prompt: PartUnion[] = [{ text: 'Analyze @{file.txt}' }];
    const contextWithoutConfig = createMockCommandContext({
      services: {
        config: null,
      },
    });
    const result = await processor.process(prompt, contextWithoutConfig);
    expect(result).toEqual(prompt);
    expect(mockReadPathFromWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】@{...} の抽出と置換結果の分割（前後のテキストと挿入内容が別パーツになる）を検証するグループ。
  describe('Parsing Logic', () => {
    // 【補足】1 つのプレースホルダーが、前半テキスト＋ファイル内容の 2 パーツに分割されることを確認。
    it('should replace a single valid @{path/to/file.txt} placeholder', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [
        { text: 'Analyze this file: @{path/to/file.txt}' },
      ];
      const result = await processor.process(prompt, context);
      expect(mockReadPathFromWorkspace).toHaveBeenCalledWith(
        'path/to/file.txt',
        mockConfig,
      );
      expect(result).toEqual([
        { text: 'Analyze this file: ' },
        { text: 'content of path/to/file.txt' },
      ]);
    });

    // 【補足】複数の @{...} がそれぞれ読み込まれ、間のテキスト（' with '）も保持されることを確認。
    it('should replace multiple different @{...} placeholders', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [
        { text: 'Compare @{file1.js} with @{file2.js}' },
      ];
      const result = await processor.process(prompt, context);
      expect(mockReadPathFromWorkspace).toHaveBeenCalledTimes(2);
      expect(mockReadPathFromWorkspace).toHaveBeenCalledWith(
        'file1.js',
        mockConfig,
      );
      expect(mockReadPathFromWorkspace).toHaveBeenCalledWith(
        'file2.js',
        mockConfig,
      );
      expect(result).toEqual([
        { text: 'Compare ' },
        { text: 'content of file1.js' },
        { text: ' with ' },
        { text: 'content of file2.js' },
      ]);
    });

    // 【補足】先頭・途中・末尾どの位置でも置換でき、空のテキストパートが生まれないことを確認。
    it('should handle placeholders at the beginning, middle, and end', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [
        { text: '@{start.txt} in the @{middle.txt} and @{end.txt}' },
      ];
      const result = await processor.process(prompt, context);
      expect(result).toEqual([
        { text: 'content of start.txt' },
        { text: ' in the ' },
        { text: 'content of middle.txt' },
        { text: ' and ' },
        { text: 'content of end.txt' },
      ]);
    });

    // 【補足】パス中に `{braces}` のような対応の取れた波括弧があっても、最初の `}` で切らずに
    // 括弧の対応を数えて正しい終端を見つけること（./injectionParser.ts の仕様）を確認する。
    it('should correctly parse paths that contain balanced braces', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [
        { text: 'Analyze @{path/with/{braces}/file.txt}' },
      ];
      const result = await processor.process(prompt, context);
      expect(mockReadPathFromWorkspace).toHaveBeenCalledWith(
        'path/with/{braces}/file.txt',
        mockConfig,
      );
      expect(result).toEqual([
        { text: 'Analyze ' },
        { text: 'content of path/with/{braces}/file.txt' },
      ]);
    });

    // 【補足】閉じ括弧の無い `@{world` は黙って無視せず、例外でコマンド作成者に誤りを知らせることを確認。
    it('should throw an error if the prompt contains an unclosed trigger', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [{ text: 'Hello @{world' }];
      // The new parser throws an error for unclosed injections.
      // 日本語
      // 新しいパーサーは閉じられていない注入（injection）に対してエラーを投げる。
      await expect(processor.process(prompt, context)).rejects.toThrow(
        /Unclosed injection/,
      );
    });
  });

  // 【補足】一部のファイル読み込みに失敗しても処理全体は止めず、失敗したものだけ元の表記を残すことを確認するグループ。
  describe('Integration and Error Handling', () => {
    it('should leave the placeholder unmodified if readPathFromWorkspace throws', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [
        { text: 'Analyze @{not-found.txt} and @{good-file.txt}' },
      ];
      mockReadPathFromWorkspace.mockImplementation(async (path: string) => {
        if (path === 'not-found.txt') {
          throw new Error('File not found');
        }
        return [{ text: `content of ${path}` }];
      });

      const result = await processor.process(prompt, context);
      expect(result).toEqual([
        { text: 'Analyze ' },
        { text: '@{not-found.txt}' }, // Placeholder is preserved as a text part （プレースホルダーはテキストパートとしてそのまま残る）
        { text: ' and ' },
        { text: 'content of good-file.txt' },
      ]);
    });
  });

  // 【補足】失敗や除外が発生したときに、ユーザーへ UI メッセージ（context.ui.addItem）で知らせることを検証するグループ。
  // addItem の第 2 引数はタイムスタンプなので expect.any(Number) で「何らかの数値」とだけ照合している。
  describe('UI Feedback', () => {
    // 【補足】読み込み失敗時、ERROR 種別でプレースホルダーとエラー理由を含むメッセージが 1 回表示されることを確認。
    it('should call ui.addItem with an ERROR on failure', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [{ text: 'Analyze @{bad-file.txt}' }];
      mockReadPathFromWorkspace.mockRejectedValue(new Error('Access denied'));

      await processor.process(prompt, context);

      expect(context.ui.addItem).toHaveBeenCalledTimes(1);
      expect(context.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: "Failed to inject content for '@{bad-file.txt}': Access denied",
        },
        expect.any(Number),
      );
    });

    // 【補足】【注意: 実装との差異】テスト名は WARNING だが、実際に期待しているのは MessageType.INFO。
    // 実装（./atFileProcessor.ts）も ignore による除外は「エラーではない」として INFO で通知している。
    it('should call ui.addItem with a WARNING if the file was ignored', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [{ text: 'Analyze @{ignored.txt}' }];
      // Simulate an ignored file by returning an empty array.
      // 日本語
      // 空配列を返すことで「ignore 対象のファイル」を再現する。
      mockReadPathFromWorkspace.mockResolvedValue([]);

      const result = await processor.process(prompt, context);

      // The placeholder should be removed, resulting in only the prefix.
      // 日本語
      // プレースホルダーは取り除かれ、その前のテキストだけが残るはず。
      expect(result).toEqual([{ text: 'Analyze ' }]);

      expect(context.ui.addItem).toHaveBeenCalledTimes(1);
      expect(context.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: "File '@{ignored.txt}' was ignored by .gitignore or configured Qwen ignore files and was not included in the prompt.",
        },
        expect.any(Number),
      );
    });

    // 【補足】正常に読めた場合は UI に余計なメッセージを出さないことを確認。
    it('should NOT call ui.addItem on success', async () => {
      const processor = new AtFileProcessor();
      const prompt: PartUnion[] = [{ text: 'Analyze @{good-file.txt}' }];
      await processor.process(prompt, context);
      expect(context.ui.addItem).not.toHaveBeenCalled();
    });
  });
});
