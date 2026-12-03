/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド /fork（forkCommand.ts）の単体テスト。
// /fork <指示> は、現在の会話を引き継いだバックグラウンドエージェント（fork サブエージェント）を
// Agent ツール経由で起動するコマンド。ここでは Agent ツール・LLM クライアント・設定（Config）を
// すべてモックに置き換え、次の点を検証する:
// 1. 入力不足・設定不足・応答中・履歴なしなどの「起動してはいけない」ケースでエラーを返すこと
// 2. 起動時に Agent ツールへ渡すパラメータ（prompt / run_in_background / subagent_type）が正しいこと
// 3. キャンセル（AbortSignal）・起動失敗・履歴記録失敗の扱い
// 関連: packages/cli/src/ui/commands/forkCommand.ts、packages/cli/src/test-utils/mockCommandContext.ts
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { forkCommand } from './forkCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { CommandKind } from './types.js';

// 【補足】i18n の t() をモック化。翻訳ファイルを読まずにキー文字列をそのまま返し、
// {{name}} 形式のプレースホルダだけを置換する。これでテストは英語の元文言で結果を比較できる。
vi.mock('../../i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (params) {
      return Object.entries(params).reduce(
        (str, [k, v]) => str.replace(`{{${k}}}`, v),
        key,
      );
    }
    return key;
  },
}));

// 【補足】core パッケージ全体を読み込むと重いので、forkCommand.ts が使う 3 つだけを差し替える。
// ToolNames.AGENT は Agent ツールの登録名、FORK_SUBAGENT_TYPE は fork 用サブエージェント種別。
vi.mock('@qwen-code/qwen-code-core', () => ({
  createDebugLogger: () => ({ debug: () => undefined }),
  ToolNames: { AGENT: 'agent' },
  FORK_SUBAGENT_TYPE: 'fork',
}));

describe('forkCommand', () => {
  let mockContext: CommandContext;
  let mockExecute: ReturnType<typeof vi.fn>;
  let mockBuild: ReturnType<typeof vi.fn>;
  let mockGetTool: ReturnType<typeof vi.fn>;
  let mockAddHistory: ReturnType<typeof vi.fn>;

  // 【補足】「最初のやり取りが済んだ」状態の会話履歴（user と model が 1 往復）。
  // fork は会話を引き継ぐため、履歴が空だと起動を拒否する仕様になっている。
  // `as const` はリテラル型 'user' / 'model' に固定するための TypeScript 構文（Java にはない）。
  const historyWithTurn = [
    { role: 'user' as const, parts: [{ text: 'hello' }] },
    { role: 'model' as const, parts: [{ text: 'hi there' }] },
  ];

  // 【補足】Config のモックを作るヘルパー。overrides で一部のメソッドだけ差し替えられる
  // （スプレッド構文 ...overrides が後勝ちで上書きする）。
  const createConfig = (overrides: Record<string, unknown> = {}) => ({
    getLlmClient: () => ({
      addHistory: mockAddHistory,
      getHistoryShallow: () => historyWithTurn,
    }),
    getModel: () => 'test-model',
    getToolRegistry: () => ({ getTool: mockGetTool }),
    ...overrides,
  });

  // 【補足】毎回モックを作り直す。getTool() → { build } → build() → { execute } という
  // Agent ツールの呼び出し連鎖を再現し、execute は「起動成功」を返す。
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecute = vi.fn().mockResolvedValue({ llmContent: 'launched' });
    mockBuild = vi.fn().mockReturnValue({ execute: mockExecute });
    mockGetTool = vi.fn().mockReturnValue({ build: mockBuild });
    mockAddHistory = vi.fn();
    mockContext = createMockCommandContext({
      services: { config: createConfig() },
    });
  });

  // コマンド名・種別（組み込み）・説明文が定義されていることを確認する。
  it('has correct metadata', () => {
    expect(forkCommand.name).toBe('fork');
    expect(forkCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(forkCommand.description).toBeTruthy();
  });

  // 空白だけの引数ではツールを起動せず、使い方（Usage）を含むエラーを返すこと。
  it('returns usage error when no directive is provided', async () => {
    const result = await forkCommand.action!(mockContext, '   ');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Please provide a directive. Usage: /fork <directive>',
    });
    expect(mockBuild).not.toHaveBeenCalled();
  });

  // Config が無い（初期化前など）場合はエラーを返すこと。
  it('returns error when config is not available', async () => {
    const noConfig = createMockCommandContext({
      services: { config: null },
    });
    const result = await forkCommand.action!(noConfig, 'do something');
    expect(result).toMatchObject({
      messageType: 'error',
      content: 'Config is not available.',
    });
  });

  // 【補足】isIdleRef.current === false は「モデル応答中またはツール実行中」を表す。
  // その最中に会話を複製すると中途半端な状態を引き継いでしまうため、起動を拒否する。
  it('refuses to fork while a response/tool call is in progress', async () => {
    const busy = createMockCommandContext({
      services: { config: createConfig() },
      ui: { isIdleRef: { current: false } },
    });
    const result = await forkCommand.action!(busy, 'do something');
    expect(result).toMatchObject({ messageType: 'error' });
    expect(String((result as { content: string }).content)).toContain(
      'in progress',
    );
    expect(mockBuild).not.toHaveBeenCalled();
  });

  // モデル名が空のときは起動せずエラーにすること。
  it('returns error when no model is configured', async () => {
    const noModel = createMockCommandContext({
      services: {
        config: createConfig({
          getModel: () => '',
        }),
      },
    });
    const result = await forkCommand.action!(noModel, 'do something');
    expect(result).toMatchObject({
      messageType: 'error',
      content: 'No model configured.',
    });
    expect(mockBuild).not.toHaveBeenCalled();
  });

  // 履歴が空（まだ 1 往復もしていない）なら fork を拒否すること。
  it('refuses to fork before the first conversation turn', async () => {
    const fresh = createMockCommandContext({
      services: {
        config: createConfig({
          getLlmClient: () => ({ getHistoryShallow: () => [] }),
        }),
      },
    });
    const result = await forkCommand.action!(fresh, 'do something');
    expect(result).toMatchObject({
      messageType: 'error',
      content: 'Cannot fork before the first conversation turn.',
    });
    expect(mockBuild).not.toHaveBeenCalled();
  });

  // 【補足】履歴の取得自体が例外を投げても、クラッシュせず「履歴なし」と同じエラーに倒すこと。
  it('refuses to fork when reading history fails', async () => {
    const unreadableHistory = createMockCommandContext({
      services: {
        config: createConfig({
          getLlmClient: () => ({
            getHistoryShallow: () => {
              throw new Error('history unavailable');
            },
          }),
        }),
      },
    });
    const result = await forkCommand.action!(unreadableHistory, 'do something');
    expect(result).toMatchObject({
      messageType: 'error',
      content: 'Cannot fork before the first conversation turn.',
    });
    expect(mockBuild).not.toHaveBeenCalled();
  });

  // ツールレジストリに Agent ツールが登録されていない場合のエラー。
  it('errors when the agent tool is unavailable', async () => {
    mockGetTool.mockReturnValue(undefined);
    const result = await forkCommand.action!(mockContext, 'do something');
    expect(result).toMatchObject({ messageType: 'error' });
    expect(String((result as { content: string }).content)).toContain(
      'agent tool',
    );
  });

  // 【補足】コマンド開始時点で既に中断（abort）済みなら、何も起動せず履歴にも記録しない。
  // 戻り値 undefined は「メッセージを表示しない」ことを意味する。
  it('does not launch a fork when its command was already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const context = { ...mockContext, abortSignal: controller.signal };

    expect(await forkCommand.action!(context, 'do something')).toBeUndefined();
    expect(mockBuild).not.toHaveBeenCalled();
    expect(mockAddHistory).not.toHaveBeenCalled();
  });

  // 【補足】起動待ちの最中に中断された場合のテスト。execute のモックは、受け取った signal が
  // コンテキストの abortSignal と同一であることを確認し、abort イベントで reject する Promise を返す。
  // 期待: コマンドは例外を外へ投げず undefined で終わり、「fork した」記録も履歴に残さない。
  it('passes cancellation through to a waiting launch without recording it', async () => {
    const controller = new AbortController();
    mockExecute.mockImplementation((signal: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    });

    const result = forkCommand.action!(
      { ...mockContext, abortSignal: controller.signal },
      'do something',
    );
    controller.abort();

    await expect(result).resolves.toBeUndefined();
    expect(mockAddHistory).not.toHaveBeenCalled();
  });

  // 正常系: Agent ツールをバックグラウンド起動し、完了を待たずに即座に結果を返すこと。
  it('launches a background fork via the Agent tool and returns immediately', async () => {
    const result = await forkCommand.action!(
      mockContext,
      'review the current code',
    );

    // Fetches the Agent tool by its registered name.
    // 登録名 'agent' で Agent ツールを取得していること。
    expect(mockGetTool).toHaveBeenCalledWith('agent');

    // Builds a background fork: full directive as prompt, run_in_background,
    // and an explicit subagent_type "fork" (→ FORK_AGENT; omitting it would
    // select a general-purpose subagent instead).
    // バックグラウンドの fork として組み立てていること: 指示全文を prompt に入れ、run_in_background を付け、
    // subagent_type に明示的に "fork" を指定する（→ FORK_AGENT。省略すると汎用サブエージェントが選ばれてしまう）。
    expect(mockBuild).toHaveBeenCalledTimes(1);
    const builtParams = mockBuild.mock.calls[0][0];
    expect(builtParams.prompt).toBe('review the current code');
    expect(builtParams.run_in_background).toBe(true);
    expect(builtParams.subagent_type).toBe('fork');
    expect(builtParams.description).toBeTruthy();

    expect(mockExecute).toHaveBeenCalledTimes(1);
    // 【補足】メイン会話の履歴に「ユーザーが /fork を起動した」旨を user ロールで追記する。
    // これにより、以後メインのモデルも fork が走っていることを把握できる。
    expect(mockAddHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [
        {
          text: 'User launched a background fork via /fork: review the current code',
        },
      ],
    });

    // Immediate, non-blocking confirmation.
    // すぐに返る（ブロックしない）確認メッセージであること。
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
  });

  // 【補足】履歴への記録はおまけの処理なので、失敗しても起動自体は成功として info を返すこと。
  it('still reports success when recording the fork event in history fails', async () => {
    mockAddHistory.mockImplementation(() => {
      throw new Error('history disconnected');
    });

    const result = await forkCommand.action!(mockContext, 'do something');

    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(mockAddHistory).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
  });

  // 【補足】長い指示でも prompt には全文を渡し、パネル表示用の description だけを 60 文字以内に切り詰めること。
  it('truncates an overlong directive for the panel label', async () => {
    const long = 'x'.repeat(200);
    await forkCommand.action!(mockContext, long);
    const builtParams = mockBuild.mock.calls[0][0];
    expect(builtParams.prompt).toBe(long); // full directive preserved （指示全文はそのまま保持）
    expect(builtParams.description.length).toBeLessThanOrEqual(60); // label truncated （ラベルは切り詰め）
  });

  // execute が例外を投げた場合、そのメッセージをエラーとして表示すること。
  it('surfaces an error when the launch throws', async () => {
    mockExecute.mockRejectedValue(new Error('concurrency cap reached'));
    const result = await forkCommand.action!(mockContext, 'do something');
    expect(result).toMatchObject({ messageType: 'error' });
    expect(String((result as { content: string }).content)).toContain(
      'concurrency cap reached',
    );
  });

  it('surfaces an error when the launch fails without throwing (e.g. concurrency cap)', async () => {
    // 【補足】同時実行数の上限などで起動に失敗しても、Agent ツールは reject せず
    // returnDisplay.status === 'failed' の結果で resolve する。その場合もエラーとして扱うことを確認する。
    // The Agent tool does not reject on a failed background launch — it
    // resolves with a result whose display status is 'failed'.
    // Agent ツールはバックグラウンド起動に失敗しても reject しない。
    // 表示ステータス（display status）が 'failed' の結果で resolve する。
    mockExecute.mockResolvedValue({
      llmContent: 'Cannot start background agent: maximum (10) reached.',
      returnDisplay: { status: 'failed' },
    });
    const result = await forkCommand.action!(mockContext, 'do something');
    expect(result).toMatchObject({ messageType: 'error' });
    expect(String((result as { content: string }).content)).toContain(
      'maximum (10) reached',
    );
  });

  // 失敗結果に本文（llmContent）が無い場合は、既定の文言でエラーを表示すること。
  it('uses a fallback error when failed launch has no text content', async () => {
    mockExecute.mockResolvedValue({ returnDisplay: { status: 'failed' } });
    const result = await forkCommand.action!(mockContext, 'do something');
    expect(result).toMatchObject({ messageType: 'error' });
    expect(String((result as { content: string }).content)).toContain(
      'the background agent could not be started.',
    );
  });

  // status が 'failed' 以外（例: 'background'）なら起動成功として info を返すこと。
  it('treats a non-failed result as a successful launch', async () => {
    mockExecute.mockResolvedValue({
      llmContent: 'Background agent launched successfully.',
      returnDisplay: { status: 'background' },
    });
    const result = await forkCommand.action!(mockContext, 'do something');
    expect(result).toMatchObject({ messageType: 'info' });
  });
});
