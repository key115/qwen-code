/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /insight コマンド（insightCommand.ts）の単体テスト。
// /insight は過去のセッション記録（<実行時ベースディレクトリ>/projects 配下）を分析し、
// HTML のレポートを生成してブラウザで開くコマンド。実行モードごとに振る舞いが異なる:
// - 対話モード: 生成先パスを表示してからブラウザで開く
// - ACP モード: 進捗を stream_messages（非同期イテレータ）で逐次返す
// - 非対話モード: 生成先パスを含むメッセージを返すだけでブラウザは開かない
// レポート生成器（StaticInsightGenerator）とブラウザ起動（openBrowserSecurely）はモック。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import path from 'path';
import { pathToFileURL } from 'node:url';
import { parseInsightMessage, Storage } from '@qwen-code/qwen-code-core';
import { insightCommand } from './insightCommand.js';
import type { CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】mockGenerateStaticInsight は vi.mock のファクトリ内で「呼ばれた時点」で参照されるだけなので通常の const でよいが、
// mockOpenBrowserSecurely はファクトリ実行時（巻き上げ後のモジュール読み込み時）に値が必要なので vi.hoisted() で作る。
const mockGenerateStaticInsight = vi.fn();
const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());

// 【補足】core はほぼ本物を使い、外部ブラウザを開く openBrowserSecurely だけを差し替える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    openBrowserSecurely: mockOpenBrowserSecurely,
  };
});

// 【補足】レポート生成器クラスをモックし、generateStaticInsight() が生成済み HTML のパスを返すようにする。
vi.mock('../../services/insight/generators/StaticInsightGenerator.js', () => ({
  StaticInsightGenerator: vi.fn(() => ({
    generateStaticInsight: mockGenerateStaticInsight,
  })),
}));

describe('insightCommand', () => {
  let mockContext: CommandContext;

  // 【補足】実行時ベースディレクトリ（通常 ~/.qwen）をテスト用の runtime-output に向け、afterEach で元に戻す。
  beforeEach(() => {
    Storage.setRuntimeBaseDir(path.resolve('runtime-output'));
    mockGenerateStaticInsight.mockResolvedValue(
      path.resolve('runtime-output', 'insights', 'insight-2026-03-05.html'),
    );
    mockOpenBrowserSecurely.mockClear();
    mockOpenBrowserSecurely.mockResolvedValue(undefined);

    mockContext = createMockCommandContext({
      services: {
        config: {} as CommandContext['services']['config'],
      },
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
        setDebugMessage: vi.fn(),
      },
    } as unknown as CommandContext);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
  });

  // 【補足】分析対象として実行時ベースディレクトリ配下の projects を渡し、生成された HTML を
  // file:// URL で開くこと。allowedFilePaths で開いてよいファイルをそのレポート 1 つに限定している（安全なブラウザ起動）。
  it('uses runtime base dir to locate projects directory', async () => {
    if (!insightCommand.action) {
      throw new Error('insight command must have action');
    }

    await insightCommand.action(mockContext, '');

    expect(mockGenerateStaticInsight).toHaveBeenCalledWith(
      path.join(Storage.getRuntimeBaseDir(), 'projects'),
      expect.any(Function),
    );
    expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(
      pathToFileURL(
        path.resolve('runtime-output', 'insights', 'insight-2026-03-05.html'),
      ).href,
      {
        allowFile: true,
        allowedFilePaths: [
          path.resolve('runtime-output', 'insights', 'insight-2026-03-05.html'),
        ],
      },
    );
  });

  // 【補足】ブラウザが自動で開かない場合に備え、先に生成先パスを案内すること（「Opening insights」は表示しない）。
  it('shows the generated file path before attempting to open the browser', async () => {
    if (!insightCommand.action) {
      throw new Error('insight command must have action');
    }

    await insightCommand.action(mockContext, '');

    const messages = vi
      .mocked(mockContext.ui.addItem)
      .mock.calls.map(([item]) =>
        'text' in item && typeof item.text === 'string' ? item.text : '',
      );
    expect(messages).toContain(
      `Insights generated at: ${path.resolve(
        'runtime-output',
        'insights',
        'insight-2026-03-05.html',
      )}. If the browser does not open automatically, open this file manually.`,
    );
    expect(
      messages.some((message) => message.includes('Opening insights')),
    ).toBe(false);
  });

  // 【補足】ACP モードでは、生成の完了を待たずにすぐ stream_messages を返し、進捗を順次流すこと。
  // 手順:
  // 1. 生成器のモックは進捗コールバックを保存し、resolveInsight を呼ぶまで完了しない Promise を返す
  // 2. Promise.race で「アクションの結果」と「次のタイマーで 'pending' になる Promise」を競わせ、即座に返ることを確認
  // 3. for await でメッセージを集めつつ、進捗コールバックを 1 回呼んでから生成を完了させる
  // 4. 集めたメッセージが「案内 → 開始（0%）→ 分析中（42%）→ 完了（パス）」の順であることを確認
  // 進捗メッセージは parseInsightMessage() で解釈できる形式（ACP クライアントが解析する）で送られる。
  it('streams ACP progress messages without waiting for generation to finish', async () => {
    let resolveInsight: ((outputPath: string) => void) | null = null;
    let progressCallback:
      | ((stage: string, progress: number, detail?: string) => void)
      | null = null;

    mockGenerateStaticInsight.mockImplementation(
      async (
        _projectsDir: string,
        onProgress: (stage: string, progress: number, detail?: string) => void,
      ) => {
        progressCallback = onProgress;
        return await new Promise<string>((resolve) => {
          resolveInsight = resolve;
        });
      },
    );

    const acpContext = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {} as CommandContext['services']['config'],
      },
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
        setDebugMessage: vi.fn(),
      },
    } as unknown as CommandContext);

    if (!insightCommand.action) {
      throw new Error('insight command must have action');
    }

    const actionPromise = insightCommand.action(acpContext, '');
    const initialResult = await Promise.race([
      actionPromise,
      new Promise<'pending'>((resolve) => {
        setTimeout(() => resolve('pending'), 0);
      }),
    ]);

    expect(initialResult).not.toBe('pending');
    expect(initialResult).toMatchObject({ type: 'stream_messages' });

    if (!initialResult || initialResult === 'pending') {
      throw new Error('ACP insight result did not resolve immediately');
    }

    const result = initialResult;
    if (result.type !== 'stream_messages') {
      throw new Error('ACP insight result must be stream_messages');
    }

    const messagesPromise = (async () => {
      const messages: Array<{
        messageType: 'info' | 'warning' | 'error';
        content: string;
      }> = [];
      for await (const message of result.messages) {
        messages.push(message);
      }
      return messages;
    })();

    // 【補足】TypeScript の制御フロー解析では、コールバック内で代入した変数が null のままと推論されるため、型アサーションで型を戻している。
    const emitProgress = progressCallback as
      | ((stage: string, progress: number, detail?: string) => void)
      | null;
    if (emitProgress) {
      emitProgress('Analyzing sessions', 42, '21/50');
    }
    const finishInsight = resolveInsight as
      | ((outputPath: string) => void)
      | null;
    if (finishInsight) {
      finishInsight(
        path.resolve('runtime-output', 'insights', 'insight-2026-03-05.html'),
      );
    }

    const messages = await messagesPromise;

    expect(messages[0]).toEqual({
      messageType: 'info',
      content: 'This may take a couple minutes. Sit tight!',
    });
    expect(parseInsightMessage(messages[1].content)).toEqual({
      type: 'insight_progress',
      stage: 'Starting insight generation...',
      progress: 0,
      detail: undefined,
    });
    expect(parseInsightMessage(messages[2].content)).toEqual({
      type: 'insight_progress',
      stage: 'Analyzing sessions',
      progress: 42,
      detail: '21/50',
    });
    expect(parseInsightMessage(messages[3].content)).toEqual({
      type: 'insight_ready',
      path: path.resolve(
        'runtime-output',
        'insights',
        'insight-2026-03-05.html',
      ),
    });
  });

  // 非対話モードでは生成先パスを含む info を返し、ブラウザは開かないこと。
  it('non_interactive: returns message with output path and does not open browser', async () => {
    const nonInteractiveContext = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {} as CommandContext['services']['config'],
      },
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
        setDebugMessage: vi.fn(),
      },
    } as unknown as CommandContext);

    if (!insightCommand.action) {
      throw new Error('insight command must have action');
    }

    const result = await insightCommand.action(nonInteractiveContext, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
    expect((result as { content: string }).content).toContain(
      path.resolve('runtime-output', 'insights', 'insight-2026-03-05.html'),
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  // 非対話モードで生成に失敗したら、原因を含むエラーメッセージを返すこと。
  it('non_interactive: returns error message when generation fails', async () => {
    mockGenerateStaticInsight.mockRejectedValue(new Error('disk full'));

    const nonInteractiveContext = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {} as CommandContext['services']['config'],
      },
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
        setDebugMessage: vi.fn(),
      },
    } as unknown as CommandContext);

    if (!insightCommand.action) {
      throw new Error('insight command must have action');
    }

    const result = await insightCommand.action(nonInteractiveContext, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
    expect((result as { content: string }).content).toContain('disk full');
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });
});
