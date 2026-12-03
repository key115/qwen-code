/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 【補足】このファイルの役割: atCommandProcessor.ts の handleAtCommand() のうち、
// `@session:<id|タイトル>`（過去セッションを参照コンテキストとしてプロンプトに添付する機能）の扱いだけを
// 切り出して検証するテスト。ファイル参照などの一般的な @ 処理は atCommandProcessor.test.ts 側で検証する。
// 実際のセッション読み込みは core の SessionReferenceService.resolve()、タイトル検索は
// SessionService.findSessionsByTitle() が担うため、どちらもモックに差し替えて戻り値・例外を制御する。
// 検証観点: 正常解決時の注入と表示カード、タイトル解決とエスケープ、見つからない/曖昧/I/O エラー時の
// フォールバック（元のトークンを文字列として残しエラーカードを出す）、同一セッション参照の重複排除。

// 【補足】SessionReferenceService.resolve と SessionService.findSessionsByTitle のモック。
const mockResolve = vi.fn();
const mockFindSessionsByTitle = vi.fn();

// 【補足】core モジュールのうち 2 つのサービスクラスだけを差し替える部分モック（他は本物を使う）。
// vi.mock は巻き上げられるため、下の import より先に効く。
vi.mock('@qwen-code/qwen-code-core', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    SessionReferenceService: class {
      resolve = mockResolve;
    },
    SessionService: class {
      findSessionsByTitle = mockFindSessionsByTitle;
    },
  };
});

import { handleAtCommand } from './atCommandProcessor.js';
import { ToolCallStatus } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  FileDiscoveryService,
  StandardFileSystemService,
  COMMON_IGNORE_PATTERNS,
} from '@qwen-code/qwen-code-core';
import * as os from 'node:os';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

// 【補足】セッション ID として使うダミーの UUID。ID 形式なのでタイトル検索を経ずに直接 resolve される。
const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

describe('handleAtCommand @session:', () => {
  let testRootDir: string;
  let mockConfig: Config;
  const mockAddItem: Mock<UseHistoryManagerReturn['addItem']> = vi.fn();
  const mockOnDebugMessage: Mock<(message: string) => void> = vi.fn();
  let abortController: AbortController;

  // 【補足】毎回一時ディレクトリを作り、handleAtCommand が参照する Config のメソッドだけを持つ
  // 簡易オブジェクトを用意する。ファイル探索系は本物のサービス（FileDiscoveryService 等）を使う。
  beforeEach(async () => {
    vi.clearAllMocks();
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'at-session-test-'),
    );
    abortController = new AbortController();
    mockConfig = {
      getTargetDir: () => testRootDir,
      getProjectRoot: () => testRootDir,
      isSandboxed: () => false,
      getFileService: () => new FileDiscoveryService(testRootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getFileSystemService: () => new StandardFileSystemService(),
      getEnableRecursiveFileSearch: vi.fn(() => true),
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: () => true,
        getDirectories: () => [testRootDir],
      }),
      getMcpServers: () => ({}),
      getActiveExtensions: () => [],
      getToolRegistry: () => ({}),
      getDebugMode: () => false,
      getFileExclusions: () => ({
        getCoreIgnorePatterns: () => COMMON_IGNORE_PATTERNS,
        getReadManyFilesExcludes: () => [],
      }),
    } as unknown as Config;
  });

  afterEach(async () => {
    abortController.abort();
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  // 【補足】正常系: resolve が返した「軽量化（slimmed）済みのセッション本文」がプロンプトに注入され、
  // 元の `@session:<uuid>` トークンも本文中に残り、TUI に「Referenced Session」カードが出ることを確認する。
  it('injects slimmed session text for a valid @session:<uuid>', async () => {
    mockResolve.mockResolvedValue({
      text: '--- Referenced session "s1" (slimmed, read-only) ---\nUser: hi',
      meta: { sessionId: UUID, title: 's1', messageCount: 1, approxTokens: 5 },
      truncated: false,
    });
    const result = await handleAtCommand({
      query: `see @session:${UUID} please`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 1,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    expect(joined).toContain('User: hi');
    // @session: token kept verbatim in the prompt text
    // @session: トークンはプロンプト本文にそのまま残る
    expect(joined).toContain(`@session:${UUID}`);
    // a display card is emitted
    // 表示用のカードが出力される
    expect(
      result.toolDisplays?.some((d) => d.name === 'Referenced Session'),
    ).toBe(true);
  });

  // 【補足】ID ではなくタイトルで参照した場合、findSessionsByTitle で 1 件に絞れたらその ID で resolve する。
  it('resolves a title to a single session', async () => {
    mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);
    mockResolve.mockResolvedValue({
      text: '--- Referenced session "My Chat" (slimmed, read-only) ---\nUser: hi',
      meta: {
        sessionId: UUID,
        title: 'My Chat',
        messageCount: 1,
        approxTokens: 5,
      },
      truncated: false,
    });
    const result = await handleAtCommand({
      // spaces in a title must be escaped, exactly like file paths
      // タイトル中の空白はファイルパスと同じくバックスラッシュでエスケープする必要がある
      query: '@session:My\\ Chat',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 2,
      signal: abortController.signal,
    });
    expect(mockFindSessionsByTitle).toHaveBeenCalledWith('My Chat');
    expect(mockResolve).toHaveBeenCalledWith(UUID, { title: 'My Chat' });
    expect(JSON.stringify(result.processedQuery)).toContain('User: hi');
  });

  // 【補足】POSIX 環境では `\\&`（エスケープされたバックスラッシュ + &）を解析した結果、
  // リテラルのバックスラッシュが残ったタイトル 'a\&b' で検索されることを確認する。
  // Windows ではパスのエスケープ規則が違うためスキップ（it.skipIf）。
  it.skipIf(process.platform === 'win32')(
    'preserves a literal escaped shell special after parsing',
    async () => {
      mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);
      mockResolve.mockResolvedValue({
        text: '--- Referenced session "a\\&b" (slimmed, read-only) ---',
        meta: {
          sessionId: UUID,
          title: 'a\\&b',
          messageCount: 1,
          approxTokens: 5,
        },
        truncated: false,
      });

      await handleAtCommand({
        query: '@session:a\\\\&b',
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 3,
        signal: abortController.signal,
      });

      expect(mockFindSessionsByTitle).toHaveBeenCalledWith('a\\&b');
    },
  );

  // 【補足】process.platform を 'win32' に偽装（vi.spyOn の getter モック）して、Windows では
  // `\&` のエスケープが外れ、プロンプト本文もタイトル検索も 'a&b' に正規化されることを確認する。
  // finally で必ず spy を戻し、他のテストにプラットフォーム偽装が漏れないようにしている。
  it('normalizes escaped Windows session titles in prompt text', async () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);
    mockResolve.mockResolvedValue({
      text: '--- Referenced session "a&b" (slimmed, read-only) ---',
      meta: {
        sessionId: UUID,
        title: 'a&b',
        messageCount: 1,
        approxTokens: 5,
      },
      truncated: false,
    });

    try {
      const result = await handleAtCommand({
        query: '@session:a\\&b',
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 4,
        signal: abortController.signal,
      });

      const firstPart = Array.isArray(result.processedQuery)
        ? result.processedQuery[0]
        : undefined;
      expect(firstPart).toEqual({ text: '@session:a&b' });
      expect(mockFindSessionsByTitle).toHaveBeenCalledWith('a&b');
    } finally {
      platformSpy.mockRestore();
    }
  });

  // 【補足】セッションが見つからない場合も送信は止めず（shouldProceed=true）、トークンを文字列のまま残し
  // エラー状態のカードで理由を示すことを確認する。
  it('falls back to literal text with an error card when not found', async () => {
    mockResolve.mockResolvedValue({ notFound: true });
    const result = await handleAtCommand({
      query: `look @session:${UUID}`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 3,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    // literal token retained
    // リテラルのトークンは残る
    expect(joined).toContain(`@session:${UUID}`);
    // an error card explains the miss
    // 見つからなかった理由をエラーカードで説明する
    expect(
      result.toolDisplays?.some(
        (d) =>
          d.name === 'Referenced Session' && d.status === ToolCallStatus.Error,
      ),
    ).toBe(true);
  });

  // 【補足】タイトルが複数セッションに一致する場合、勝手にどれかを選ばず（resolve を呼ばない）、
  // 「ambiguous（曖昧）」とカードで知らせることを確認する。誤ったセッションを注入しないための安全策。
  it('reports an ambiguous title without guessing', async () => {
    mockFindSessionsByTitle.mockResolvedValue([
      { sessionId: UUID },
      { sessionId: 'other' },
    ]);
    const result = await handleAtCommand({
      query: '@session:Ambiguous',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 4,
      signal: abortController.signal,
    });
    expect(mockResolve).not.toHaveBeenCalled();
    expect(result.shouldProceed).toBe(true);
    expect(JSON.stringify(result.processedQuery)).toContain(
      '@session:Ambiguous',
    );
    const card = result.toolDisplays?.find(
      (d) => d.name === 'Referenced Session',
    );
    expect(card).toBeDefined();
    expect(card!.resultDisplay).toContain('ambiguous');
  });

  // 【補足】タイトル検索中のファイルシステムエラー（EACCES: 権限なし）でも例外で落ちず、
  // エラー内容をカードに表示して送信を続けることを確認する。本文のトークンはエスケープを外した形で残る。
  it('survives a filesystem error during title lookup', async () => {
    mockFindSessionsByTitle.mockRejectedValue(
      Object.assign(new Error('EACCES'), { code: 'EACCES' }),
    );
    const result = await handleAtCommand({
      query: '@session:Some\\ Title',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 5,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    expect(joined).toContain('@session:Some Title');
    const card = result.toolDisplays?.find(
      (d) => d.name === 'Referenced Session',
    );
    expect(card).toBeDefined();
    expect(card!.resultDisplay).toContain('EACCES');
    expect(mockResolve).not.toHaveBeenCalled();
  });

  // 【補足】セッション本体の読み込み失敗（壊れた JSONL など）でも同様に、エラーをカードに出して続行する。
  it('survives a load error during session resolve', async () => {
    mockResolve.mockRejectedValue(
      Object.assign(new Error('corrupted JSONL'), { code: 'EIO' }),
    );
    const result = await handleAtCommand({
      query: `see @session:${UUID} please`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 6,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    expect(joined).toContain(`@session:${UUID}`);
    const card = result.toolDisplays?.find(
      (d) => d.name === 'Referenced Session',
    );
    expect(card).toBeDefined();
    expect(card!.resultDisplay).toContain('corrupted JSONL');
  });

  // 【補足】ID 指定とタイトル指定という別の書き方でも、解決結果が同じセッションなら 1 回だけ注入する
  // （コンテキストの二重添付によるトークン浪費を防ぐ）。重複分はデバッグメッセージに記録される。
  it('deduplicates cross-form refs (UUID + title) resolving to the same session', async () => {
    mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);
    mockResolve.mockResolvedValue({
      text: '--- Referenced session "s1" (slimmed, read-only) ---\nUser: hi',
      meta: { sessionId: UUID, title: 's1', messageCount: 1, approxTokens: 5 },
      truncated: false,
    });
    const result = await handleAtCommand({
      query: `compare @session:${UUID} with @session:My\\ Chat`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 8,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    // Both refs resolve to the same session id — resolve called only once
    // 2 つの参照は同じセッション ID に解決されるので、resolve は 1 回しか呼ばれない
    expect(mockResolve).toHaveBeenCalledTimes(1);
    const cards = result.toolDisplays?.filter(
      (d) => d.name === 'Referenced Session',
    );
    expect(cards).toHaveLength(1);
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      expect.stringContaining('already referenced'),
    );
  });

  // 【補足】まったく同じ `@session:<uuid>` が 2 回書かれた場合も 1 回だけ解決・注入されることを確認する。
  it('deduplicates identical session mentions', async () => {
    mockResolve.mockResolvedValue({
      text: '--- Referenced session "s1" (slimmed, read-only) ---\nUser: hi',
      meta: { sessionId: UUID, title: 's1', messageCount: 1, approxTokens: 5 },
      truncated: false,
    });
    const result = await handleAtCommand({
      query: `compare @session:${UUID} with @session:${UUID}`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 7,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    expect(mockResolve).toHaveBeenCalledTimes(1);
    const cards = result.toolDisplays?.filter(
      (d) => d.name === 'Referenced Session',
    );
    expect(cards).toHaveLength(1);
  });
});
