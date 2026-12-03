/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import type chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import { theme } from '../semantic-colors.js';
import { subscriptionSuccessMessage } from '../auth/subscription-success.js';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import { HistoryItemDisplay } from './HistoryItemDisplay.js';
import { type HistoryItem, ToolCallStatus } from '../types.js';
import { MessageType } from '../types.js';
import { SessionStatsProvider } from '../contexts/SessionContext.js';
import type {
  Config,
  ToolExecuteConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import { ToolGroupMessage } from './messages/ToolGroupMessage.js';
import { renderWithProviders, withProviders } from '../../test-utils/render.js';
import { LoadedSettings } from '../../config/settings.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { ThoughtExpandedProvider } from '../contexts/ThoughtExpandedContext.js';
import { VirtualViewportContext } from '../contexts/VirtualViewportContext.js';
import * as modRowHooks from '../hooks/use-mod-row.js';
import type { MouseEvent } from '../utils/mouse.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from '../utils/measure-element-position.js';

// 【補足】このファイルの役割: HistoryItemDisplay（会話履歴の 1 項目を、その type に応じて
// ユーザー発言・アシスタント応答・ツール実行グループ・思考（thinking）ブロック・統計表示・
// 終了サマリー等の適切なコンポーネントに振り分けて描画する「ディスパッチャー」）の単体テスト。
// 検証観点:
//   1. type ごとに正しい子コンポーネントが使われること
//   2. ANSI 制御コードのエスケープ（端末乗っ取り防止）
//   3. 端末の高さに合わせた長文の切り詰め（スナップショット比較）
//   4. 思考ブロックの折りたたみ/展開と、マウスクリックでの展開（仮想ビューポート VP 時のみ）
//   5. Mods（ユーザー拡張）による行の描き換え（useModRow）との連携
//   6. タイムスタンプ表示、サブスクリプションのサインイン成功メッセージの表示
// 呼び出し元の本体は MainContent などの履歴一覧描画部分。

// Mock child components
// 子コンポーネントをモック化する
// 【補足】ToolGroupMessage は空の <div /> に置き換え、「どんな props で呼ばれたか」だけを
// mock.calls から検査する（中身の描画は別テストの担当）。TerminalImage は画像の代わりに
// MIME タイプを文字で出す。マウス・座標計測・ハイパーリンク判定のユーティリティも
// モックにして、クリック処理をテストから直接駆動できるようにしている。
vi.mock('./messages/ToolGroupMessage.js', () => ({
  ToolGroupMessage: vi.fn(() => <div />),
}));

vi.mock('./TerminalImage.js', () => ({
  TerminalImage: ({ image }: { image: { mimeType: string } }) => (
    <Text>MockTerminalImage:{image.mimeType}</Text>
  ),
}));

vi.mock('../hooks/useMouseEvents.js', () => ({
  useMouseEvents: vi.fn(),
}));

vi.mock('../utils/measure-element-position.js', () => ({
  layoutRowForEvent: vi.fn(),
  measureElementPosition: vi.fn(),
}));

vi.mock('../utils/hyperlink-at.js', () => ({
  hyperlinkAtCell: vi.fn(),
}));

import { hyperlinkAtCell } from '../utils/hyperlink-at.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';

import { toggleKeyHint } from './messages/ConversationMessages.js';

describe('<HistoryItemDisplay />', () => {
  // 【補足】多くのテストで共通に使う最小限の Config と履歴項目の共通部分。
  const mockConfig = {
    getChatRecordingService: () => undefined,
  } as unknown as Config;
  const baseItem = {
    id: 1,
    timestamp: 12345,
    isPending: false,
    terminalWidth: 80,
    config: mockConfig,
  };

  // 【補足】以下しばらくは「type ごとに正しい表示コンポーネントへ振り分けられるか」の確認。
  // 文言の一部が出力に含まれるかで、どのコンポーネントが描画されたかを判断している。
  it('renders UserMessage for "user" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: MessageType.USER,
      text: 'Hello',
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay {...baseItem} item={item} />,
    );
    expect(lastFrame()).toContain('Hello');
  });

  it('renders UserMessage for "user" type with slash command', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: MessageType.USER,
      text: '/theme',
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay {...baseItem} item={item} />,
    );
    expect(lastFrame()).toContain('/theme');
  });

  // 【補足】アシスタント応答（type 'gemini'）は前の項目との区切りとして先頭に空行を 1 行入れ、
  // 「◆」マーク付きで表示する。下の tool_use_summary は逆に空行を入れない。
  it('renders assistant replies with a leading spacer row', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini',
      text: 'Hello',
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={100} isPending={false} />,
    );

    const output = lastFrame() ?? '';
    expect(output.startsWith('\n')).toBe(true);
    expect(output).toContain('◆\uFE0E Hello');
  });

  // 【補足】応答に含まれる画像はアシスタント表示に渡され、表示しきれない枚数
  // （omittedImageCount）は「[+2 more images]」と表示される。gemini は応答の先頭部分、
  // gemini_content は長い応答を分割した続きの部分を表す type。
  it.each(['gemini', 'gemini_content'] as const)(
    'passes images from a %s history item to the assistant renderer',
    (type) => {
      const item: HistoryItem = {
        id: 1,
        type,
        text: '',
        images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
        omittedImageCount: 2,
      };
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          item={item}
          terminalWidth={100}
          isPending={false}
        />,
      );

      expect(lastFrame()).toContain('MockTerminalImage:image/png');
      expect(lastFrame()).toContain('[+2 more images]');
    },
  );

  it.each([
    { type: 'gemini' as const, offset: 0 },
    { type: 'gemini_content' as const, offset: 2 },
  ])(
    'keeps only original source hints for rewritten $type rows',
    // 【補足】Mods が応答を描き換えた場合の「source: /copy latex N」等のコピー用ヒントの扱い。
    // 数式（LaTeX）や Mermaid 図には、/copy コマンドで元のソースをコピーするための通し番号付き
    // ヒントが付く。描き換え後の本文には、元の応答に存在したブロック（keptMath・keptDiagram）
    // にだけ元の番号のヒントを付け、重複ブロックや Mods が追加したブロック（addedDiagram）には
    // 付けない（/copy で取り出せるのは元のソースだけなので）。
    // offset は、長い応答が分割された続き（gemini_content）の場合に、前の部分で使った番号の分だけ
    // 番号をずらすための値（sourceCopyIndexOffsets）。
    // vi.spyOn(...).mockReturnValue で useModRow の戻り値（描き換え後の本文）を偽装し、
    // finally の mockRestore() で元に戻している。
    ({ type, offset }) => {
      const latex = (source: string) => `$$\n${source}\n$$`;
      const mermaid = (source: string) =>
        `\`\`\`mermaid\nflowchart LR\n  ${source}\n\`\`\``;
      const keptMath = latex('y = 22');
      const keptDiagram = mermaid('B[Middle] --> C[End]');
      const duplicate = latex('z = 33');
      const addedDiagram = mermaid('C[End] --> D[Added]');
      const item: HistoryItem = {
        type,
        id: 1,
        text: [
          mermaid('A[Start] --> B[Middle]'),
          latex('x = 11'),
          keptDiagram,
          keptMath,
          duplicate,
          duplicate,
        ].join('\n\n'),
      };
      const modRow = vi.spyOn(modRowHooks, 'useModRow').mockReturnValue({
        text: [keptMath, keptDiagram, duplicate, addedDiagram].join('\n\n'),
        isFirstOfReply: type === 'gemini',
      });
      try {
        const { lastFrame } = renderWithProviders(
          <HistoryItemDisplay
            item={item}
            terminalWidth={100}
            isPending={false}
            modSessionId="session"
            sourceCopyIndexOffsets={{
              codeBlockLanguageCounts: new Map([['mermaid', offset]]),
              mathBlockCount: offset,
            }}
          />,
        );
        const output = lastFrame() ?? '';
        expect(output).toContain('y = 22');
        expect(output).toContain('z = 33');
        expect(output).toContain('Added');
        expect(output.match(/source: \/copy (?:latex|mermaid) \d+/g)).toEqual([
          `source: /copy latex ${offset + 2}`,
          `source: /copy mermaid ${offset + 2}`,
        ]);
      } finally {
        modRow.mockRestore();
      }
    },
  );

  it('renders tool summaries without a leading spacer row', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'tool_use_summary',
      summary: 'Read txt files',
      precedingToolUseIds: ['c1'],
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={100} isPending={false} />,
    );

    const output = lastFrame() ?? '';
    expect(output.startsWith('\n')).toBe(false);
    expect(output).toContain('Read txt files');
  });

  // 【補足】画像を文字に変換した旨の通知（vision_notice）は薄い色の「◎」付きで表示する。
  // 画像入力に対応しないモデル向けに、別モデル（vm）で画像を説明文へ変換した場合に出る【推測】。
  it('renders the dim ◎ notice for "vision_notice" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: MessageType.VISION_NOTICE,
      text: 'Converted 1 image(s) to text via vm.',
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay {...baseItem} item={item} />,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('◎');
    expect(output).toContain('Converted 1 image(s) to text via vm.');
  });

  it('renders AdvisorMessage for "advisor" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: MessageType.ADVISOR,
      text: 'review body',
      model: 'qwen3-max',
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay {...baseItem} item={item} />,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('/advisor · qwen3-max');
    expect(output).toContain('review body');
  });

  // 【補足】/goal の状態変化を記録した goal_state 項目（v2 形式）が、状態・目標・ターン数・
  // 理由を含むライフサイクルカードとして表示されること。
  it('renders v2 goal_state history items through the lifecycle card', () => {
    const item: HistoryItem = {
      id: 1,
      type: MessageType.GOAL_STATE,
      snapshot: {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'goal-1',
          revision: 1,
          objective: 'ship the release',
          status: 'blocked',
          evidenceCursor: { recordId: 'record-1' },
          turnCount: 2,
          activeTimeMs: 4_000,
          tokensUsed: 0,
          createdAt: 1_000,
          updatedAt: 5_000,
          lastReason: 'waiting for approval',
        },
      },
    };

    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={80} isPending={false} />,
    );

    const output = lastFrame();
    expect(output).toContain('Goal blocked');
    expect(output).toContain('Goal: ship the release');
    expect(output).toContain('2 turns');
    expect(output).toContain('Reason: waiting for approval');
  });

  it('renders StatsDisplay for "stats" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: MessageType.STATS,
      duration: '1s',
    };
    const { lastFrame } = renderWithProviders(
      <SessionStatsProvider>
        <HistoryItemDisplay {...baseItem} item={item} />
      </SessionStatsProvider>,
    );
    expect(lastFrame()).toContain('Stats');
  });

  it('renders AboutBox for "about" type', () => {
    const item: HistoryItem = {
      id: 1,
      type: MessageType.ABOUT,
      systemInfo: {
        cliVersion: '1.0.0',
        osPlatform: 'test-os',
        osArch: 'x64',
        osRelease: '22.0.0',
        nodeVersion: 'v20.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'test-env',
        modelVersion: 'test-model',
        selectedAuthType: 'test-auth',
        ideClient: 'test-ide',
        sessionId: 'test-session-id',
        memoryUsage: '100 MB',
        baseUrl: undefined,
        gitCommit: undefined,
      },
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay {...baseItem} item={item} />,
    );
    expect(lastFrame()).toContain('Status');
  });

  it('renders ModelStatsDisplay for "model_stats" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: 'model_stats',
    };
    const { lastFrame } = renderWithProviders(
      <SessionStatsProvider>
        <HistoryItemDisplay {...baseItem} item={item} />
      </SessionStatsProvider>,
    );
    expect(lastFrame()).toContain(
      'No API calls have been made in this session.',
    );
  });

  it('renders ToolStatsDisplay for "tool_stats" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: 'tool_stats',
    };
    const { lastFrame } = renderWithProviders(
      <SessionStatsProvider>
        <HistoryItemDisplay {...baseItem} item={item} />
      </SessionStatsProvider>,
    );
    expect(lastFrame()).toContain(
      'No tool calls have been made in this session.',
    );
  });

  it('renders SkillStatsDisplay for "skill_stats" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: 'skill_stats',
    };
    const { lastFrame } = renderWithProviders(
      <SessionStatsProvider>
        <HistoryItemDisplay {...baseItem} item={item} />
      </SessionStatsProvider>,
    );
    expect(lastFrame()).toContain(
      'No skill calls have been made in this session.',
    );
  });

  it('renders SessionSummaryDisplay for "quit" type', () => {
    const item: HistoryItem = {
      ...baseItem,
      type: 'quit',
      duration: '1s',
    };
    const { lastFrame } = renderWithProviders(
      <ConfigContext.Provider value={mockConfig as never}>
        <SessionStatsProvider>
          <HistoryItemDisplay {...baseItem} item={item} />
        </SessionStatsProvider>
      </ConfigContext.Provider>,
    );
    expect(lastFrame()).toContain('Agent powering down. Goodbye!');
  });

  // 【補足】ユーザー入力などに含まれる ANSI 制御コード（ESC = \u001b で始まる色指定など）を
  // そのまま端末に出すと、色が変わるだけでなく表示を偽装できてしまう。そのため
  // 「\u001b」という見える文字列にエスケープして表示することを確認する。
  it('should escape ANSI codes in text content', () => {
    const historyItem: HistoryItem = {
      id: 1,
      type: 'user',
      text: 'Hello, \u001b[31mred\u001b[0m world!',
    };

    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        item={historyItem}
        terminalWidth={80}
        isPending={false}
      />,
    );

    // The ANSI codes should be escaped for display.
    //
    // 日本語
    // 表示用の ANSI 制御コードがエスケープされていること。
    expect(lastFrame()).toContain('Hello, \\u001b[31mred\\u001b[0m world!');
    // The raw ANSI codes should not be present.
    //
    // 日本語
    // 生の ANSI 制御コードが残っていないこと。
    expect(lastFrame()).not.toContain('Hello, \u001b[31mred\u001b[0m world!');
  });

  // 【補足】ツール実行の確認ダイアログ（ここではシェルコマンド）に渡すコマンド文字列も
  // エスケープされること。モックした ToolGroupMessage が受け取った props を
  // mock.calls[0][0]（1 回目の呼び出しの第 1 引数）から取り出して検査している。
  // ユーザーが承認する前に見るコマンドが偽装されると、危険なコマンドを誤って承認しかねない。
  it('should escape ANSI codes in tool confirmation details', () => {
    const historyItem: HistoryItem = {
      id: 1,
      type: 'tool_group',
      tools: [
        {
          callId: '123',
          name: 'run_shell_command',
          description: 'Run a shell command',
          resultDisplay: 'blank',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'exec',
            title: 'Run Shell Command',
            command: 'echo "\u001b[31mhello\u001b[0m"',
            rootCommand: 'echo',
            onConfirm: async () => {},
          },
        },
      ],
    };

    renderWithProviders(
      <HistoryItemDisplay
        item={historyItem}
        terminalWidth={80}
        isPending={false}
      />,
    );

    const passedProps = vi.mocked(ToolGroupMessage).mock.calls[0][0];
    const confirmationDetails = passedProps.toolCalls[0]
      .confirmationDetails as ToolExecuteConfirmationDetails;

    expect(confirmationDetails.command).toBe(
      'echo "\\u001b[31mhello\\u001b[0m"',
    );
  });

  // 【補足】以下 4 件: 50 行のコードブロックを含む長い応答の描画。availableTerminalHeight=10
  // のときは端末の高さに合わせて切り詰め、availableTerminalHeightLlm に非常に大きな値を渡すと
  // 全文を描画する。結果はスナップショット（__snapshots__）と比較する。
  const longCode =
    '# Example code block:\n' +
    '```python\n' +
    Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`).join('\n') +
    '\n```';

  it('should render a truncated gemini item', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini',
      text: longCode,
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        item={item}
        isPending={false}
        terminalWidth={80}
        availableTerminalHeight={10}
      />,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render a full gemini item when using availableTerminalHeightLlm', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini',
      text: longCode,
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        item={item}
        isPending={false}
        terminalWidth={80}
        availableTerminalHeight={10}
        availableTerminalHeightLlm={Number.MAX_SAFE_INTEGER}
      />,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render a truncated gemini_content item', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini_content',
      text: longCode,
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        item={item}
        isPending={false}
        terminalWidth={80}
        availableTerminalHeight={10}
      />,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render a full gemini_content item when using availableTerminalHeightLlm', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini_content',
      text: longCode,
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        item={item}
        isPending={false}
        terminalWidth={80}
        availableTerminalHeight={10}
        availableTerminalHeightLlm={Number.MAX_SAFE_INTEGER}
      />,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】連続したツール呼び出しの要約（tool_use_summary）は「●」付きの薄いバッジ行で表示する。
  it('renders tool_use_summary as a dim badge line in full mode', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'tool_use_summary',
      summary: 'Read txt files',
      precedingToolUseIds: ['c1', 'c2', 'c3', 'c4'],
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        {...baseItem}
        item={item}
        isPending={false}
        terminalWidth={80}
      />,
    );
    expect(lastFrame()).toContain('Read txt files');
    expect(lastFrame()).toContain('●');
  });

  // 【補足】ここから思考（thinking / reasoning）ブロックの表示テスト。
  // 確定済み（committed: isPending=false）の思考は既定で折りたたまれ、
  // 「Thought for N s」と展開キーのヒントだけを出し、本文は隠す。
  it('renders committed thinking collapsed by default', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini_thought',
      text: 'Inspecting the repository',
      durationMs: 1200,
    };

    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={100} isPending={false} />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('Thought for');
    expect(output).toContain(`${toggleKeyHint} to expand`);
    expect(output).not.toContain('Inspecting the repository');
  });

  // 【補足】「段階的な思考要約（staged summary）」の扱い。確定前（id: 0、isPending）でも
  // 要約のストリーミングが終わっていれば（isStreaming: false）、「Thinking…」ではなく
  // 折りたたまれた完了状態で表示する。thoughtGroupId（負の値）は確定前の項目を
  // 同一グループとしてまとめるための一時的な ID。
  it('renders a completed staged summary collapsed while later output is pending', () => {
    const item: HistoryItem = {
      id: 0,
      type: 'gemini_thought',
      text: 'Completed summary',
      durationMs: 1200,
      isStreaming: false,
      thoughtGroupId: -1,
    };
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={100} isPending />,
    );
    expect(lastFrame()).toContain('Thought for');
    expect(lastFrame()).toContain(`${toggleKeyHint} to expand`);
    expect(lastFrame()).not.toContain('Thinking…');
    expect(lastFrame()).not.toContain('Completed summary');
  });

  // 【補足】展開状態が確定（commit）前後で保たれることの検証。手順:
  //   1. 確定前: グループ -7（head と continuation）は展開指定済みなので本文が見え、
  //      別グループ -8（other）は見えない
  //   2. 確定後（id が 101〜 に振られ、thoughtHeadId=101 になる）でも同じ見え方が維持される
  // 確定のたびに展開が閉じたり、別グループまで開いたりすると、ユーザーの操作が失われる。
  it('keeps staged summary groups separate and expanded across their history commit', () => {
    const head: HistoryItem = {
      id: 0,
      type: 'gemini_thought',
      text: 'Summary head',
      durationMs: 1200,
      isStreaming: false,
      thoughtGroupId: -7,
    };
    const continuation: HistoryItem = {
      id: 0,
      type: 'gemini_thought_content',
      text: 'Summary continuation',
      isStreaming: false,
      thoughtGroupId: -7,
    };
    const other: HistoryItem = {
      ...head,
      text: 'Other summary',
      thoughtGroupId: -8,
    };
    const renderItems = (committed: boolean) => (
      <ThoughtExpandedProvider
        value={{
          allExpanded: false,
          expandedHeadIds: new Set([-7]),
          toggle: () => {},
        }}
      >
        {[head, continuation, other].map((item, index) => (
          <HistoryItemDisplay
            key={index}
            item={{ ...item, id: committed ? index + 101 : 0 }}
            terminalWidth={100}
            isPending={!committed}
            thoughtHeadId={committed ? 101 : undefined}
          />
        ))}
      </ThoughtExpandedProvider>
    );
    const { lastFrame, rerender } = renderWithProviders(renderItems(false));
    expect(lastFrame()).toContain('Summary head');
    expect(lastFrame()).toContain('Summary continuation');
    expect(lastFrame()).not.toContain('Other summary');
    rerender(withProviders(renderItems(true)));
    expect(lastFrame()).toContain('Summary head');
    expect(lastFrame()).toContain('Summary continuation');
    expect(lastFrame()).not.toContain('Other summary');
  });

  // 【補足】まだストリーミング中の要約は「Thinking…」のまま表示し、クリックで展開する
  // マウスハンドラーも無効（isActive: false）にしておくこと。
  it('keeps an active staged summary in its thinking state', () => {
    const item: HistoryItem = {
      id: 0,
      type: 'gemini_thought',
      text: 'Active summary',
      isStreaming: true,
      thoughtGroupId: -9,
    };
    vi.mocked(useMouseEvents).mockClear();
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={100} isPending />,
    );
    expect(lastFrame()).toContain('Thinking…');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]?.isActive).toBe(
      false,
    );
  });

  // 【補足】思考の続き部分（gemini_thought_content）は、折りたたみ時は丸ごと非表示。
  it('renders committed thinking continuations hidden by default', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini_thought_content',
      text: 'Continuing the reasoning',
    };

    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay item={item} terminalWidth={100} isPending={false} />,
    );

    expect(lastFrame()).not.toContain('Continuing the reasoning');
  });

  // 【補足】ThoughtExpandedProvider で「全展開（allExpanded）」が指定されていれば、
  // 本文と「折りたたむ」ヒントが表示される。
  it('renders committed thinking expanded when ThoughtExpandedProvider is true', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini_thought',
      text: 'Inspecting the repository',
      durationMs: 1200,
    };

    const { lastFrame } = renderWithProviders(
      <ThoughtExpandedProvider
        value={{
          allExpanded: true,
          expandedHeadIds: new Set<number>(),
          toggle: () => {},
        }}
      >
        <HistoryItemDisplay item={item} terminalWidth={100} isPending={false} />
      </ThoughtExpandedProvider>,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('Thought for');
    expect(output).toContain(`${toggleKeyHint} to collapse`);
    expect(output).toContain('Inspecting the repository');
  });

  it('fullDetail forces a committed thought expanded even when context/prop are collapsed', () => {
    const item: HistoryItem = {
      id: 1,
      type: 'gemini_thought',
      text: 'Inspecting the repository',
      durationMs: 1200,
    };

    // No ThoughtExpandedProvider (context defaults to false) and thoughtExpanded
    // is not passed — fullDetail alone must win and show the full text. This is
    // the transcript's forced-expansion path.
    // ThoughtExpandedProvider がなく（Context の既定値は false）、thoughtExpanded も
    // 渡していない。それでも fullDetail だけで全文を表示しなければならない。
    // これはトランスクリプト（全文表示画面）で強制的に展開する経路。
    const { lastFrame } = renderWithProviders(
      <HistoryItemDisplay
        item={item}
        terminalWidth={100}
        isPending={false}
        fullDetail
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('Thought for');
    expect(output).toContain('Inspecting the repository');
  });

  it.each(['gemini_thought', 'gemini_thought_content'] as const)(
    'offers an expanded committed %s to the Mods and draws their text',
    // 【補足】展開された確定済みの思考だけを Mods に描き換え候補として渡し（useModRow の
    // 第 3 引数 input）、Mods が返したテキストで描画すること。折りたたみ中は本文が
    // 見えないので input は undefined（Mods に渡さない）。渡す本文の末尾の空行は除かれる。
    (type) => {
      const item: HistoryItem = {
        id: 7,
        type,
        text: 'Inspecting the repository\n\n',
        durationMs: 1200,
      };
      const modRow = vi
        .spyOn(modRowHooks, 'useModRow')
        .mockImplementation((_config, _session, input) =>
          input ? { text: 'Rewritten thought' } : undefined,
        );
      try {
        const collapsed = renderWithProviders(
          <HistoryItemDisplay
            item={item}
            terminalWidth={100}
            isPending={false}
            modSessionId="session"
            isInViewport
          />,
        );
        // A collapsed thought shows no text, so it is not offered.
        // 折りたたまれた思考は本文を表示しないので、Mods には渡さない。
        expect(modRow).toHaveBeenLastCalledWith(
          undefined,
          'session',
          undefined,
          true,
        );
        collapsed.unmount();

        const { lastFrame } = renderWithProviders(
          <HistoryItemDisplay
            item={item}
            terminalWidth={100}
            isPending={false}
            modSessionId="session"
            fullDetail
            isInViewport
          />,
        );
        expect(modRow).toHaveBeenLastCalledWith(
          undefined,
          'session',
          {
            surface: 'terminal',
            component: 'Thinking',
            requestId: '7',
            props: { text: 'Inspecting the repository' },
          },
          true,
        );
        expect(lastFrame()).toContain('Rewritten thought');
        expect(lastFrame()).not.toContain('Inspecting the repository');
      } finally {
        modRow.mockRestore();
      }
    },
  );

  // 【補足】Mods が描き換えた思考の Markdown には、応答本文用の「/copy」ヒントを付けない
  // （/copy は応答本文の数式・図だけが対象のため）。数式や図そのものは描画される。
  it('does not add reply copy hints to rewritten thought Markdown', () => {
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockImplementation((_config, _session, input) =>
        input
          ? {
              text: '$$\nx = 7\n$$\n\n```mermaid\nflowchart LR\n  A[First] --> B[Second]\n```',
            }
          : undefined,
      );
    try {
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          item={{ id: 1, type: 'gemini_thought', text: 'Inspect the math.' }}
          terminalWidth={100}
          isPending={false}
          modSessionId="session"
          fullDetail
          isInViewport
        />,
      );
      const output = lastFrame();
      expect(output).toContain('LaTeX block');
      expect(output).toContain('Second');
      expect(output).not.toContain('/copy');
    } finally {
      modRow.mockRestore();
    }
  });

  // 【補足】確定前（ストリーミング中）の思考は Mods に渡さない（input が undefined）。
  // 書きかけの内容を毎回描き換えさせると無駄が多く、表示も不安定になるため【推測】。
  it('does not offer a pending thought to the Mods', () => {
    const modRow = vi.spyOn(modRowHooks, 'useModRow');
    try {
      renderWithProviders(
        <HistoryItemDisplay
          item={{ id: 1, type: 'gemini_thought', text: 'Still thinking' }}
          terminalWidth={100}
          isPending
          modSessionId="session"
          fullDetail
          isInViewport
        />,
      );
      expect(modRow).toHaveBeenLastCalledWith(
        undefined,
        'session',
        undefined,
        true,
      );
    } finally {
      modRow.mockRestore();
    }
  });

  // 【補足】fullDetail（全詳細表示）フラグがツール実行グループの表示コンポーネントへ
  // そのまま引き渡されること。
  it('forwards fullDetail to ToolGroupMessage for tool_group items', () => {
    vi.mocked(ToolGroupMessage).mockClear();
    const item: HistoryItem = {
      id: 1,
      type: 'tool_group',
      tools: [
        {
          callId: '123',
          name: 'run_shell_command',
          description: 'Run a shell command',
          resultDisplay: 'done',
          status: ToolCallStatus.Success,
          confirmationDetails: undefined,
        },
      ],
    };

    renderWithProviders(
      <HistoryItemDisplay
        item={item}
        terminalWidth={80}
        isPending={false}
        fullDetail
      />,
    );

    const passedProps = vi.mocked(ToolGroupMessage).mock.calls[0][0];
    expect(passedProps.fullDetail).toBe(true);
  });

  // 【補足】設定 output.showTimestamps によるタイムスタンプ「[HH:MM:SS]」表示の検証。
  // LoadedSettings はシステム / システム既定 / ユーザー / ワークスペースの各階層の設定を
  // まとめたもので、makeTimestampSettings では 3 番目（ユーザー設定）でだけ有効にしている。
  // 無効時は出ない、有効時はストリーミング中でも出る、timestamp 欠落時は出ない、を確認する。
  describe('showTimestamps', () => {
    const timestampItem: HistoryItem = {
      ...baseItem,
      type: 'gemini',
      text: 'Hello from assistant',
      timestamp: new Date('2026-01-15T14:30:45').getTime(),
    };

    const makeTimestampSettings = () =>
      new LoadedSettings(
        { path: '', settings: {}, originalSettings: {} },
        { path: '', settings: {}, originalSettings: {} },
        {
          path: '',
          settings: { output: { showTimestamps: true } },
          originalSettings: {},
        },
        { path: '', settings: {}, originalSettings: {} },
        true,
        new Set(),
      );

    it('does not render timestamp when showTimestamps is disabled', () => {
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          {...baseItem}
          item={timestampItem}
          isPending={false}
        />,
      );
      expect(lastFrame()).not.toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    });

    it('renders [HH:MM:SS] timestamp when showTimestamps is enabled', () => {
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          {...baseItem}
          item={timestampItem}
          isPending={false}
        />,
        { settings: makeTimestampSettings() },
      );
      expect(lastFrame()).toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    });

    it('renders timestamp even when isPending is true (streaming)', () => {
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          {...baseItem}
          item={timestampItem}
          isPending={true}
        />,
        { settings: makeTimestampSettings() },
      );
      expect(lastFrame()).toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    });

    it('does not render timestamp when timestamp field is missing', () => {
      const noTimestampItem: HistoryItem = {
        id: 1,
        type: 'gemini',
        text: 'Hello',
      };
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          {...baseItem}
          item={noTimestampItem}
          isPending={false}
        />,
        { settings: makeTimestampSettings() },
      );
      expect(lastFrame()).not.toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    });
  });

  describe('thinking-block mouse tracking is VP-gated (non-VP scroll fix)', () => {
    // A collapsed thinking block arms a click-to-expand mouse handler. The
    // VP-gating itself lives in useMouseEvents (covered by its own test); here
    // we pin the contract that the thinking block subscribes WITHOUT
    // `bypassVpGate`, i.e. it is subject to the gate — so in non-VP it never
    // turns on SGR mouse tracking and native terminal scrollback survives.
    // (Alt+T still expands the block in non-VP.)
    //
    // 日本語
    // 折りたたまれた思考ブロックは、クリックで展開するマウスハンドラーを有効にする。
    // VP（仮想ビューポート: CLI 自身がスクロールを管理する描画モード）での制限処理自体は
    // useMouseEvents 側にあり、そちらのテストで確認済み。ここでは、思考ブロックが
    // `bypassVpGate` なしで購読すること、つまり制限の対象になることを固定する。
    // これにより非 VP モードでは SGR マウストラッキングが有効にならず、端末本来の
    // スクロールバック（過去出力のスクロール）が壊れない。
    // （非 VP でも Alt+T で展開はできる。）
    // 【補足】マウストラッキングを有効にすると、端末がホイール操作をアプリに渡してしまい、
    // 通常のスクロールができなくなる。これが「non-VP scroll fix」の意味。
    const thoughtItem: HistoryItem = {
      id: 1,
      type: 'gemini_thought',
      text: 'Inspecting the repository',
      durationMs: 1200,
    };

    const settingsWithVp = (enabled: boolean) =>
      new LoadedSettings(
        { path: '', settings: {}, originalSettings: {} },
        { path: '', settings: {}, originalSettings: {} },
        {
          path: '',
          settings: { ui: { useTerminalBuffer: enabled } },
          originalSettings: {},
        },
        { path: '', settings: {}, originalSettings: {} },
        true,
        new Set(),
      );

    const mouseEvent = (name: MouseEvent['name'], col: number): MouseEvent => ({
      name,
      col,
      row: 1,
      shift: false,
      meta: false,
      ctrl: false,
      button: 'left',
    });

    // 【補足】思考ブロックを描画し、useMouseEvents に登録されたマウスハンドラーを返すヘルパー。
    // 要素の位置計測（measureElementPosition）と、イベントの行→要素内の行への変換
    // （layoutRowForEvent）をモックして、どの座標をクリックしても要素内に当たる状態にする。
    // mock.calls.at(-1)?.[0] は「最後の呼び出しの第 1 引数」= ハンドラー関数。
    const renderThoughtWithToggle = (
      toggle: (headId: number) => void,
      item: HistoryItem = thoughtItem,
      isPending = false,
    ) => {
      vi.mocked(measureElementPosition).mockReturnValue({
        x: 0,
        y: 0,
        width: 80,
        height: 3,
      });
      vi.mocked(layoutRowForEvent).mockImplementation((_node, row) => row - 1);
      renderWithProviders(
        <ThoughtExpandedProvider
          value={{
            allExpanded: false,
            expandedHeadIds: new Set<number>(),
            toggle,
          }}
        >
          <HistoryItemDisplay
            item={item}
            terminalWidth={100}
            isPending={isPending}
          />
        </ThoughtExpandedProvider>,
      );
      return vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    };

    it('subscribes the click handler without bypassVpGate (stays VP-gated)', () => {
      vi.mocked(useMouseEvents).mockClear();
      renderWithProviders(
        <HistoryItemDisplay
          item={thoughtItem}
          terminalWidth={100}
          isPending={false}
        />,
      );
      expect(vi.mocked(useMouseEvents)).toHaveBeenCalled();
      const opts = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1];
      // Collapsed thought → the handler is "active", but it must NOT bypass the
      // VP gate, so useMouseEvents only arms it in VP mode.
      // 折りたたみ中の思考 → ハンドラーは「有効（active）」だが、VP 制限を回避しては
      // いけない。そのため useMouseEvents は VP モードのときだけハンドラーを作動させる。
      expect(opts?.isActive).toBe(true);
      expect(opts?.bypassVpGate ?? false).toBe(false);
    });

    // 【補足】以下 2 件: 「click or Alt+T to expand」のクリック案内を出すかどうかは、
    // 設定値そのものではなく起動時に確定した VP の有効/無効（VirtualViewportContext）で決まる。
    // 実際にクリックできないのに案内だけ出る、という食い違いを防ぐため。
    it('shows the click hint when raw settings are unset but startup VP is enabled', () => {
      const { lastFrame } = renderWithProviders(
        <VirtualViewportContext.Provider value={true}>
          <HistoryItemDisplay
            item={thoughtItem}
            terminalWidth={100}
            isPending={false}
          />
        </VirtualViewportContext.Provider>,
      );

      expect(lastFrame()).toContain(`click or ${toggleKeyHint} to expand`);
    });

    it('hides the click hint when startup VP overrides an enabled setting', () => {
      const { lastFrame } = renderWithProviders(
        <VirtualViewportContext.Provider value={false}>
          <HistoryItemDisplay
            item={thoughtItem}
            terminalWidth={100}
            isPending={false}
          />
        </VirtualViewportContext.Provider>,
        { settings: settingsWithVp(true) },
      );

      expect(lastFrame()).not.toContain(`click or ${toggleKeyHint} to expand`);
    });

    // 【補足】ボタンを押した（press）だけでは切り替えず、離した（release）時点で
    // 1 回のクリックとして展開/折りたたみを切り替えること。
    it('toggles on a complete click', () => {
      const toggle = vi.fn();
      const handler = renderThoughtWithToggle(toggle);

      handler?.(mouseEvent('left-press', 5));
      expect(toggle).not.toHaveBeenCalled();
      handler?.(mouseEvent('left-release', 5));
      expect(toggle).toHaveBeenCalledWith(thoughtItem.id);
    });

    // 【補足】確定前（id: 0）の完了済み要約は、id の代わりに安定したグループ ID（-5）で
    // 切り替えること。id: 0 は全ての確定前項目で共通なので、それで切り替えると区別できない。
    it('allows clicking a completed staged summary using its stable group id', () => {
      const toggle = vi.fn();
      const handler = renderThoughtWithToggle(
        toggle,
        { ...thoughtItem, id: 0, thoughtGroupId: -5, isStreaming: false },
        true,
      );
      expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]?.isActive).toBe(
        true,
      );
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
      expect(toggle).toHaveBeenCalledWith(-5);
    });

    // 【補足】ドラッグ（press → move → release）はテキスト選択の操作なので切り替えない。
    it('does not toggle when selecting text by dragging', () => {
      const toggle = vi.fn();
      const handler = renderThoughtWithToggle(toggle);

      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('move', 20));
      handler?.(mouseEvent('left-release', 20));

      expect(toggle).not.toHaveBeenCalled();
    });

    // 【補足】OSC 8 ハイパーリンク（端末でクリック可能なリンクを埋め込むエスケープシーケンス）の
    // 上でのクリックはリンクを開く操作に予約されているので、展開を切り替えない。
    it('does not toggle on a plain click over an OSC 8 hyperlink (reserved for the link gesture)', () => {
      vi.mocked(hyperlinkAtCell).mockReturnValue('https://example.com');
      const toggle = vi.fn();
      const handler = renderThoughtWithToggle(toggle);

      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));

      expect(toggle).not.toHaveBeenCalled();
    });

    // 【補足】VP が有効でも、設定 ui.mouseTracking: false ならマウスを使わないので案内を出さない。
    it('hides the click hint when ui.mouseTracking is false despite VP being on', () => {
      const settingsNoMouse = new LoadedSettings(
        { path: '', settings: {}, originalSettings: {} },
        { path: '', settings: {}, originalSettings: {} },
        {
          path: '',
          settings: { ui: { useTerminalBuffer: true, mouseTracking: false } },
          originalSettings: {},
        },
        { path: '', settings: {}, originalSettings: {} },
        true,
        new Set(),
      );
      const { lastFrame } = renderWithProviders(
        <HistoryItemDisplay
          item={thoughtItem}
          terminalWidth={100}
          isPending={false}
        />,
        { settings: settingsNoMouse },
      );

      expect(lastFrame()).not.toContain(`click or ${toggleKeyHint} to expand`);
    });
  });
});

// 【補足】ここからは describe の外にある、サブスクリプション（Qwen の有料プラン）で
// サインインに成功したときのメッセージ関連テスト。
// subscriptionSuccessMessage は、バックエンドから返る会員種別（member_type）を
// 大文字小文字に関係なく先頭大文字の表示名（Free / Pro / Plus ...）に整形する。
// 未知の種別（future-plan）もそのまま整形して表示する（将来のプラン追加への備え）。
it.each([
  ['free', 'Free'],
  ['lite', 'Lite'],
  ['PRO', 'Pro'],
  ['pLuS', 'Plus'],
  ['future-plan', 'Future-plan'],
])('uses backend membership %s as %s in the summary', (member_type, plan) => {
  const text = subscriptionSuccessMessage(
    {
      sub: 'synthetic',
      name: 'Builder',
      email: 'builder@example.com',
      member_type,
    },
    'server-model',
  );
  expect(text).toContain(`Current plan: Qwen ${plan}. Qwen Code is ready.`);
});

// 【補足】サインイン成功メッセージの専用装飾（✓ マーク、薄い色の補足行、コマンド一覧）は、
// 項目に presentation: 'subscription-success' が明示されたときだけ適用すること。
// 指定がなければ通常の info メッセージ（● 付き）として描画する。
// ink が内部で使う chalk（端末に色を付けるライブラリ）を createRequire で ink 経由に解決して
// 取得し、色レベルを 3（TrueColor）に固定して、期待される色付き文字列を正確に作っている。
// 共有オブジェクトを書き換えるので、finally で元の色レベルに戻す。
it.each([true, false])(
  'renders subscription styling only with an explicit presentation flag (%s)',
  async (subscriptionPresentation) => {
    const inkRequire = createRequire(
      createRequire(import.meta.url).resolve('ink'),
    );
    const inkChalk: typeof chalk = (await import(inkRequire.resolve('chalk')))
      .default;
    const previousLevel = inkChalk.level;
    inkChalk.level = 3;
    const text = subscriptionSuccessMessage(
      {
        sub: 'synthetic',
        name: 'Builder',
        email: 'builder@example.com',
        member_type: 'pro',
      },
      'qwen3.8-max',
    );
    const ui = renderWithProviders(
      <Box width={180}>
        <HistoryItemDisplay
          item={{
            id: 1,
            type: 'info',
            text,
            ...(subscriptionPresentation
              ? { presentation: 'subscription-success' as const }
              : {}),
          }}
          terminalWidth={180}
          isPending={false}
        />
      </Box>,
    );
    try {
      const frame = ui.lastFrame() ?? '';
      const check = inkChalk.hex(theme.status.success)('✓');
      if (subscriptionPresentation) {
        expect(stripAnsi(frame)).not.toMatch(/[●•]/u);
        expect(frame).toContain(
          `${check} Signed in successfully · builder@example.com`,
        );
        expect(frame).toContain(
          `${check} Current plan: Qwen Pro. Qwen Code is ready.`,
        );
        expect(frame).toContain(
          inkChalk.hex(theme.text.secondary)(
            'Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.',
          ),
        );
        expect(frame).toContain(
          '/usage   /upgrade   /model   /effort   /status   /logout',
        );
      } else {
        expect(stripAnsi(frame)).toMatch(/[●•]/u);
        expect(frame).not.toContain(check);
      }
    } finally {
      ui.unmount();
      inkChalk.level = previousLevel;
    }
  },
);

// 【補足】45 列の狭い幅でも、✓ が 2 つとも残り、各行が幅を超えず、空白を除いた本文が
// 1 文字も欠けない（折り返されるだけ）こと。stringWidth は全角文字を 2 列と数える表示幅関数。
it('keeps both checks and all subscription summary text at a narrow width', () => {
  const text = subscriptionSuccessMessage(
    {
      sub: 'synthetic',
      name: 'Builder',
      email: 'builder@example.com',
      member_type: 'pro',
    },
    'qwen3.8-max',
  );
  const ui = renderWithProviders(
    <Box width={45}>
      <HistoryItemDisplay
        item={{
          id: 1,
          type: 'info',
          text,
          presentation: 'subscription-success',
        }}
        terminalWidth={45}
        isPending={false}
      />
    </Box>,
  );
  try {
    const frame = stripAnsi(ui.lastFrame() ?? '');
    expect(frame.match(/✓/gu)).toHaveLength(2);
    for (const line of frame.split('\n')) {
      expect(stringWidth(line)).toBeLessThanOrEqual(45);
    }
    expect(frame.replace(/\s/gu, '')).toBe(text.replace(/\s/gu, ''));
  } finally {
    ui.unmount();
  }
});
