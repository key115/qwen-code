/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolGroupMessage（1 回のモデル応答で発生した複数のツール呼び出しを
// 1 つのグループとして表示する Ink コンポーネント）の単体テスト。主な検証観点:
//   - 読み取り・検索系ツールを 1 行の要約（CompactToolGroupDisplay）に畳むか、個別表示するかの振り分け
//   - 設定 ui.showToolCallArgs（引数表示）・fullDetail（Ctrl+O の全詳細表示）による展開
//   - メモリ操作のバッジ（"Recalled N memories" 等）、サブエージェント（subagent）のフォーカス割り当て
//   - 結果表示に割り当てる高さの計算、確認ダイアログの表示、LiveAgentPanel との表示の受け渡し
// 子コンポーネント ToolMessage / ToolConfirmationMessage はモックに置き換え、ToolGroupMessage 自身の
// 振る舞いだけを見る（実際の描画高さは ToolGroupMessage.heightBudget.test.tsx で検証）。
// 対象: ./ToolGroupMessage.tsx（HistoryItemDisplay などから履歴のツールグループ表示として使われる）。
import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import { Text } from 'ink';
import type React from 'react';
import { ToolGroupMessage } from './ToolGroupMessage.js';
import { ToolMessage } from './ToolMessage.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import type {
  AgentResultDisplay,
  Config,
  ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import { TOOL_STATUS } from '../../constants.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../../config/settings.js';
// Global compact mode was removed (#5666); type-based tool rendering no longer
// consumes a compact-mode context.
// 日本語: グローバルなコンパクトモードは削除された（#5666）。種類ベースのツール表示は、
// もはやコンパクトモード用の Context を参照しない。

// Mock child components to isolate ToolGroupMessage behavior
// Spread the real module so non-component exports (TOOL_ARGS_INLINE_MAX_LINES,
// which ToolGroupMessage reserves height with) keep their real values — a
// hand-written literal here would let the two drift apart silently.
//
// 日本語
// 子コンポーネントをモックし、ToolGroupMessage 自身の振る舞いだけを切り出して検証する。
// 本物のモジュールをスプレッドで展開し、コンポーネント以外のエクスポート（ToolGroupMessage が高さの
// 確保に使う TOOL_ARGS_INLINE_MAX_LINES）は本物の値を保つ — ここに手書きの数値を置くと、
// 両者の値が気付かないうちにずれてしまう。
// 【補足】モック版 ToolMessage は受け取った props を「MockTool[callId]: 状態記号 name - description
// (emphasis) [forceShow] [args]」という 1 行テキストにして描画する。テストはこの文字列の有無で、
// どのツールが個別表示されたか・どの props が渡されたかを判定する。サブエージェント結果
// （type === 'task_execution'）の場合は「MockSubagent[callId]: focused=… force=…」を出す。
// vi.fn() で包んでいるので、vi.mocked(ToolMessage).mock.calls で渡された props も検査できる。
vi.mock('./ToolMessage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ToolMessage.js')>()),
  ToolMessage: vi.fn(
    ({
      callId,
      name,
      description,
      status,
      emphasis,
      resultDisplay,
      isFocused,
      forceShowResult,
      showToolCallArgs,
    }: {
      callId: string;
      name: string;
      description: string;
      status: ToolCallStatus;
      emphasis: string;
      resultDisplay?: unknown;
      isFocused?: boolean;
      forceShowResult?: boolean;
      showToolCallArgs?: boolean;
    }) => {
      // Use the same constants as the real component
      // 本物のコンポーネントと同じ定数（状態ごとの記号）を使う
      const statusSymbolMap: Record<ToolCallStatus, string> = {
        [ToolCallStatus.Success]: TOOL_STATUS.SUCCESS,
        [ToolCallStatus.Pending]: TOOL_STATUS.PENDING,
        [ToolCallStatus.Executing]: TOOL_STATUS.EXECUTING,
        [ToolCallStatus.Confirming]: TOOL_STATUS.CONFIRMING,
        [ToolCallStatus.Canceled]: TOOL_STATUS.CANCELED,
        [ToolCallStatus.Error]: TOOL_STATUS.ERROR,
      };
      const statusSymbol = statusSymbolMap[status] || '?';
      if (
        resultDisplay &&
        typeof resultDisplay === 'object' &&
        (resultDisplay as { type?: string }).type === 'task_execution'
      ) {
        // `forceShowResult` is the gate that lets `SubagentScrollbackSummary`
        // render in compact mode — surfaced in the mock so tests can
        // assert it was passed for terminal subagent tools.
        // 日本語: `forceShowResult` は、コンパクト表示でも `SubagentScrollbackSummary` を描画させるための
        // ゲート（通過条件）。終了済みサブエージェントのツールにこれが渡されたかをテストで確認できるよう、
        // モックの出力に含めている。
        return (
          <Text>
            MockSubagent[{callId}]: focused={String(isFocused)} force=
            {String(Boolean(forceShowResult))}
          </Text>
        );
      }

      return (
        <Text>
          MockTool[{callId}]: {statusSymbol} {name} - {description} ({emphasis})
          {forceShowResult ? ' [forceShow]' : ''}
          {showToolCallArgs ? ' [args]' : ''}
        </Text>
      );
    },
  ),
}));

// 【補足】確認ダイアログもモック化。info 型ならプロンプト、それ以外はタイトルを
// 「MockConfirmation: …」として表示し、どの確認が表示されたかを文字列で判定できるようにする。
vi.mock('./ToolConfirmationMessage.js', () => ({
  ToolConfirmationMessage: function MockToolConfirmationMessage({
    confirmationDetails,
  }: {
    confirmationDetails: ToolCallConfirmationDetails;
  }) {
    const displayText =
      confirmationDetails?.type === 'info'
        ? (confirmationDetails as { prompt: string }).prompt
        : confirmationDetails?.title || 'confirm';
    return <Text>MockConfirmation: {displayText}</Text>;
  },
}));

describe('<ToolGroupMessage />', () => {
  // 【補足】空の Config。ToolGroupMessage が Config のメソッドを呼ばない経路ではこれで足りる
  // （呼ぶ経路では registryConfig のように必要なメソッドだけ持つモックを別途用意している）。
  const mockConfig: Config = {} as Config;

  // 【補足】テスト用のツール呼び出し表示データを作るファクトリ。既定値（成功した test-tool）に
  // overrides を上書きする。Partial<T> は「T の全プロパティを省略可能にした型」。
  const createToolCall = (
    overrides: Partial<IndividualToolCallDisplay> = {},
  ): IndividualToolCallDisplay => ({
    callId: 'tool-123',
    name: 'test-tool',
    description: 'A tool for testing',
    resultDisplay: 'Test result',
    status: ToolCallStatus.Success,
    confirmationDetails: undefined,
    renderOutputAsMarkdown: false,
    ...overrides,
  });

  // 【補足】全テスト共通の ToolGroupMessage の props（幅 80、フォーカスあり）。
  const baseProps = {
    groupId: 1,
    contentWidth: 80,
    isFocused: true,
  };

  // Helper to wrap component with required providers
  // 必要な Provider でコンポーネントを包むヘルパー
  const renderWithProviders = (component: React.ReactElement) =>
    render(
      <ConfigContext.Provider value={mockConfig}>
        {component}
      </ConfigContext.Provider>,
    );

  // 【補足】設定 ui.showToolCallArgs = true の SettingsContext も追加して描画するヘルパー。
  const renderWithToolCallArgs = (component: React.ReactElement) =>
    render(
      <SettingsContext.Provider
        value={
          {
            merged: { ui: { showToolCallArgs: true } },
          } as LoadedSettings
        }
      >
        <ConfigContext.Provider value={mockConfig}>
          {component}
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

  // 【補足】設定 ui.showToolCallArgs（ツール呼び出しの引数を表示する）の効果を検証するテスト群。
  // readBatch は ReadFile×2 + Grep の「畳める（collapsible）」ツールだけのバッチで、
  // 通常は「Searched pattern / read a.ts, b.ts」のような 1 行要約になる。
  describe('ui.showToolCallArgs', () => {
    const readBatch = [
      createToolCall({
        callId: 'r1',
        name: 'ReadFile',
        description: 'a.ts',
        args: { absolute_path: 'a.ts' },
      }),
      createToolCall({
        callId: 'r2',
        name: 'ReadFile',
        description: 'b.ts',
        args: { absolute_path: 'b.ts' },
      }),
      createToolCall({
        callId: 'g1',
        name: 'Grep',
        description: 'pattern',
        args: { pattern: 'pattern' },
      }),
    ];

    // 【補足】設定 OFF なら従来どおり 1 行要約で表示され、個別の ToolMessage は描画されないこと。
    it('keeps the compact partition summary when the setting is off', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={readBatch} />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('read a.ts, b.ts');
      expect(frame).not.toContain('MockTool');
    });

    // 【補足】設定 ON なら、引数を見せるために畳まず 1 件ずつ個別表示すること。
    it('renders every collapsible tool individually when the setting is on', () => {
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={readBatch}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockTool[r1]');
      expect(frame).toContain('MockTool[r2]');
      expect(frame).toContain('MockTool[g1]');
      expect(frame).not.toContain('read a.ts, b.ts');
    });

    // 【補足】各 ToolMessage に showToolCallArgs が渡されること（モック出力の [args] で確認）。
    it('forwards showToolCallArgs down to each ToolMessage', () => {
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={readBatch}
        />,
      );
      expect(lastFrame() ?? '').toContain('[args]');
    });

    // 【補足】引数表示は結果出力の強制表示とは別物。結果を開くのは引き続き Ctrl+O の役割であること。
    it('does not force result output open (that stays Ctrl+O)', () => {
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={readBatch}
        />,
      );
      expect(lastFrame() ?? '').not.toContain('[forceShow]');
    });

    it('keeps the compact partition when no tool carries args (daemon path)', () => {
      // Daemon-built groups never carry args across the boundary. Expanding
      // them would give a noisier transcript and zero args rows, reading as
      // "these tools were called with no arguments".
      // 日本語: デーモン（daemon）側で組み立てたグループは境界を越えて args を運ばない。それを展開しても
      // 表示がうるさくなるうえ引数行は 0 行で、「これらのツールは引数なしで呼ばれた」と誤読されてしまう。
      // 【補足】分割代入 `({ args: _args, ...rest })` で args だけを取り除いたコピーを作っている。
      const daemonShaped = readBatch.map(({ args: _args, ...rest }) => rest);
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage {...baseProps} toolCalls={daemonShaped} />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('read a.ts, b.ts');
      expect(frame).not.toContain('MockTool');
    });

    // 【補足】args が空オブジェクト {} の場合も「表示する引数なし」とみなし、要約表示のままにすること。
    it('treats an empty args object as nothing to render', () => {
      const emptyArgs = readBatch.map((t) => ({ ...t, args: {} }));
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage {...baseProps} toolCalls={emptyArgs} />,
      );
      expect(lastFrame() ?? '').toContain('read a.ts, b.ts');
    });

    it('expands a memory-only group instead of collapsing to the badge', () => {
      // "Wrote 1 memory" would hide the very parameters the setting exists to
      // surface.
      // 日本語: 「Wrote 1 memory」というバッジにまとめると、この設定がまさに見せたいはずの
      // パラメータが隠れてしまう。そのためメモリ操作だけのグループでも個別表示に展開する。
      const memoryOps = [
        createToolCall({
          callId: 'm1',
          name: 'WriteFile',
          description: 'QWEN.md',
          args: { file_path: 'QWEN.md', content: 'remember this' },
          isMemoryOp: 'write',
        }),
      ];
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={memoryOps}
          memoryWriteCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockTool[m1]');
      expect(frame).not.toContain('Wrote 1 memory');
    });

    // 【補足】設定 OFF ならメモリ操作グループは従来どおりバッジ表示であること。
    it('keeps the memory badge when the setting is off', () => {
      const memoryOps = [
        createToolCall({
          callId: 'm1',
          name: 'WriteFile',
          description: 'QWEN.md',
          args: { file_path: 'QWEN.md' },
          isMemoryOp: 'write',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={memoryOps}
          memoryWriteCount={1}
        />,
      );
      expect(lastFrame() ?? '').toContain('Wrote 1 memory');
    });

    it('keeps the dense panel for a pure parallel-agent group', () => {
      // The deliberate carve-out: ToolGroupMessage documents that rendering
      // running agents inline while LiveAgentPanel also lists them overflows
      // the viewport and triggers ink's clear-screen scroll-snap loop (#5798).
      // The setting must not reach that gate — this pins the exemption so a
      // later "make it consistent" edit cannot silently reintroduce the bug.
      //
      // 日本語
      // 意図的な例外: ToolGroupMessage のコメントにあるとおり、実行中のエージェントをインライン表示しつつ
      // LiveAgentPanel にも一覧表示すると画面からあふれ、ink の「画面クリア → スクロール位置が飛ぶ」ループを
      // 引き起こす（#5798）。この設定がその分岐に影響してはならない — 後から「挙動を揃えよう」という編集で
      // このバグが黙って再発しないよう、例外扱いをここで固定する。
      const agent = (name: string): AgentResultDisplay => ({
        type: 'task_execution',
        subagentName: name,
        taskDescription: `${name} task`,
        taskPrompt: `Run ${name}`,
        status: 'completed',
        toolCalls: [],
      });
      const agents = [
        createToolCall({
          callId: 'agent-1',
          name: 'agent',
          status: ToolCallStatus.Success,
          args: { prompt: 'review the diff' },
          resultDisplay: agent('reviewer'),
        }),
        createToolCall({
          callId: 'agent-2',
          name: 'agent',
          status: ToolCallStatus.Success,
          args: { prompt: 'plan the work' },
          resultDisplay: agent('planner'),
        }),
      ];
      // InlineParallelAgentsDisplay reads the registry off config; the bare
      // `{}` mockConfig would make `getBackgroundTaskRegistry` throw, ink
      // would swallow it, and the frame would be empty — which a negative
      // assertion alone would pass vacuously. Mirrors `registryConfig` below.
      // 日本語: InlineParallelAgentsDisplay は config からレジストリを読む。空の `{}` の mockConfig だと
      // `getBackgroundTaskRegistry` が例外を投げ、ink がそれを握りつぶしてフレームが空になる — すると
      // 否定のアサーションだけでは中身のないまま通ってしまう。下の `registryConfig` と同じ形。
      const registryConfig = {
        getBackgroundTaskRegistry: () => ({ get: () => undefined }),
      } as unknown as Config;
      const { lastFrame } = render(
        <SettingsContext.Provider
          value={
            { merged: { ui: { showToolCallArgs: true } } } as LoadedSettings
          }
        >
          <ConfigContext.Provider value={registryConfig}>
            <ToolGroupMessage
              {...baseProps}
              contentWidth={120}
              toolCalls={agents}
              isPending={false}
            />
          </ConfigContext.Provider>
        </SettingsContext.Provider>,
      );
      const frame = lastFrame() ?? '';
      // Positive first: the dense panel really rendered (an empty frame would
      // satisfy the negation below on its own).
      // 日本語: まず肯定の確認: 集約パネルが本当に描画されたこと（空のフレームだと下の否定だけで通ってしまう）。
      expect(frame).toContain('Parallel agents');
      // And not per-agent ToolMessages. Ctrl+O (fullDetail) is the documented
      // way to expand these — covered by its own test above.
      // 日本語: そしてエージェントごとの ToolMessage にはなっていないこと。これらを展開する正式な方法は
      // Ctrl+O（fullDetail）— それは専用のテストで検証している。
      // 【注意: 実装との差異】英語では「above（上）」とあるが、該当テスト
      // 'renders a pure parallel-agent group as individual ToolMessages ... when fullDetail' はこのファイルの下方にある。
      expect(frame).not.toContain('MockSubagent[agent-1]');
    });

    // 【補足】SettingsContext の Provider が無くても落ちず、設定 OFF 扱いになること。
    it('renders without a SettingsProvider (defaults to off)', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={readBatch} />,
      );
      expect(lastFrame() ?? '').toContain('read a.ts, b.ts');
    });
  });

  // 【補足】ゴールデンスナップショット（toMatchSnapshot）: 描画結果を __snapshots__ 配下の保存済み出力と
  // 比較し、表示の意図しない変化を検出する。表示を意図的に変えたときは --update で更新する。
  // 同じ describe 内には、スナップショットでなく文字列の有無で振り分けを確認するテストも含まれる。
  describe('Golden Snapshots', () => {
    it('renders single successful tool call', () => {
      const toolCalls = [createToolCall()];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders multiple tool calls with different statuses', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'successful-tool',
          description: 'This tool succeeded',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'pending-tool',
          description: 'This tool is pending',
          status: ToolCallStatus.Pending,
        }),
        createToolCall({
          callId: 'tool-3',
          name: 'error-tool',
          description: 'This tool failed',
          status: ToolCallStatus.Error,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders non-collapsible tools individually', () => {
      const toolCalls = [
        createToolCall({ callId: 'tool-1', name: 'first-tool' }),
        createToolCall({ callId: 'tool-2', name: 'second-tool' }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={100}
          toolCalls={toolCalls}
        />,
      );
      const frame = lastFrame() ?? '';
      // Non-collapsible tools (unknown → 'other') render individually
      // 畳めないツール（未知の名前 → 'other' 分類）は個別に描画される
      expect(frame).toContain('MockTool[tool-1]');
      expect(frame).toContain('MockTool[tool-2]');
    });

    // 【補足】hideDetails 指定時は、ツール名と展開ヒントだけの 1 行に縮め、引数や結果を出さず、
    // ToolMessage も一切呼ばないこと（frame が 1 行であることまで確認）。
    it('renders a one-line summary without tool arguments or results', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          name: 'exec',
          description: 'const source = "many lines";',
          resultDisplay: 'large tool output',
        }),
      ];

      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          hideDetails
          expandHint="click to expand"
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('exec');
      expect(frame).toContain('click to expand');
      expect(frame).not.toContain('const source');
      expect(frame).not.toContain('large tool output');
      expect(ToolMessage).not.toHaveBeenCalled();
      expect(frame.split('\n')).toHaveLength(1);
    });

    // 【補足】畳めるツール（読み取り・検索）は CompactToolGroupDisplay による要約行になること。
    it('renders collapsible tools as summary via CompactToolGroupDisplay', () => {
      const toolCalls = [
        createToolCall({ callId: 'r1', name: 'ReadFile', description: 'a.ts' }),
        createToolCall({ callId: 'r2', name: 'ReadFile', description: 'b.ts' }),
        createToolCall({ callId: 'g1', name: 'Grep', description: 'pattern' }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // CATEGORY_ORDER: search first (capitalized), then read (lowercased)
      // CATEGORY_ORDER の順: 検索が先（先頭大文字）、次に読み取り（小文字始まり）
      expect(frame).toContain('Searched pattern');
      expect(frame).toContain('read a.ts, b.ts');
      expect(frame).not.toContain('MockTool');
    });

    // 【補足】画像を含む読み取り結果は、要約に畳むと画像が見えなくなるため個別表示すること。
    it('renders image-bearing collapsible tools individually', () => {
      const toolCalls = [
        createToolCall({
          callId: 'image-read',
          name: 'ReadFile',
          description: 'chart.png',
          images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );

      expect(lastFrame()).toContain('MockTool[image-read]');
    });

    // 【補足】画像そのものは無くても「省略された画像がある（omittedImageCount）」場合は、
    // その事実を伝えるため個別表示すること。
    it('renders an overflow-only collapsible tool individually', () => {
      const toolCalls = [
        createToolCall({
          callId: 'overflow-read',
          name: 'ReadFile',
          description: 'many charts',
          omittedImageCount: 2,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );

      expect(lastFrame()).toContain('MockTool[overflow-read]');
    });

    // 【補足】畳めるツールと畳めないツールが混在するグループでは、前者は要約、後者は個別表示になること。
    it('renders mixed group with summary + individual tools', () => {
      const toolCalls = [
        createToolCall({ callId: 'r1', name: 'ReadFile', description: 'a.ts' }),
        createToolCall({
          callId: 's1',
          name: 'Shell',
          description: 'npm test',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // Collapsible → summary line
      // 畳めるツール → 要約行
      expect(frame).toContain('Read a.ts');
      // Non-collapsible → individual ToolMessage
      // 畳めないツール → 個別の ToolMessage
      expect(frame).toContain('MockTool[s1]');
    });

    // 【補足】グループ内にエラーのツールがあれば（forceExpandAll）、要約に畳まず全ツールを個別表示すること。
    // エラーの前後で何が起きたかをユーザーが追えるようにするため。
    it('forceExpandAll bypasses partition when group has error', () => {
      const toolCalls = [
        createToolCall({ callId: 'r1', name: 'ReadFile', description: 'a.ts' }),
        createToolCall({
          callId: 'e1',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Error,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // All tools render individually — no summary line
      // すべてのツールが個別に描画される — 要約行は無い
      expect(frame).toContain('MockTool[r1]');
      expect(frame).toContain('MockTool[e1]');
      expect(frame).not.toContain('Read a.ts');
    });

    // 【補足】テスト名は「成功した兄弟にも forceShowResult を渡す」だが、実際の検証は
    // 「forceShowResult はツール単位で、エラーのツールにだけ付く（[forceShow] が 1 件）」こと。
    it('forceExpandAll passes forceShowResult to Success siblings in error group', () => {
      const toolCalls = [
        createToolCall({
          callId: 'ok1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'err1',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Error,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // forceShowResult is per-tool: only the errored tool gets it
      // forceShowResult はツールごとの指定: エラーになったツールだけが受け取る
      expect(frame).toContain('MockTool[ok1]');
      expect(frame).toContain('MockTool[err1]');
      // Only the Error tool has [forceShow]
      // [forceShow] が付くのはエラーのツールだけ
      const forceShowCount = (frame.match(/\[forceShow\]/g) || []).length;
      expect(forceShowCount).toBe(1);
    });

    // 【補足】キャンセルされた読み取りは要約に吸収せず個別表示し、途中までの出力を見られるようにすること。
    it('canceled collapsible tool renders individually (not absorbed into summary)', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'r2',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Canceled,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // Successful ReadFile → summary line
      // 成功した ReadFile → 要約行
      expect(frame).toContain('Read a.ts');
      // Canceled ReadFile → individual ToolMessage (partial output visible)
      // キャンセルされた ReadFile → 個別の ToolMessage（途中までの出力が見える）
      expect(frame).toContain('MockTool[r2]');
    });

    // 【補足】メモリ参照数（memoryReadCount）が渡されたら、混在グループでもメモリバッジを表示すること。
    it('mixed group with memory counts renders memory badge', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'config.yaml',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 's1',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={2}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recalled 2 memories');
      // Collapsible tool still summarized
      // 畳めるツールは引き続き要約される
      expect(frame).toContain('Read config.yaml');
      // Non-collapsible tool rendered individually
      // 畳めないツールは個別に描画される
      expect(frame).toContain('MockTool[s1]');
    });

    // 【補足】畳めるツールだけのグループでも、要約行とメモリバッジ（単数形 "1 memory"）が両方出ること。
    it('all-collapsible group with memory counts renders memory badge', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'r2',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Read a.ts, b.ts');
      expect(frame).toContain('Recalled 1 memory');
    });

    it('renders tool call awaiting confirmation', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-confirm',
          name: 'confirmation-tool',
          description: 'This tool needs confirmation',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'info',
            title: 'Confirm Tool Execution',
            prompt: 'Are you sure you want to proceed?',
            onConfirm: vi.fn(),
          },
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders shell command', () => {
      const toolCalls = [
        createToolCall({
          callId: 'shell-1',
          name: 'run_shell_command',
          description: 'Execute shell command',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders mixed tool calls including shell command', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'read_file',
          description: 'Read a file',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'run_shell_command',
          description: 'Run command',
          status: ToolCallStatus.Executing,
        }),
        createToolCall({
          callId: 'tool-3',
          name: 'write_file',
          description: 'Write to file',
          status: ToolCallStatus.Pending,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    // 【補足】端末の高さが限られる（10 行）場合の描画をスナップショットで固定する。
    it('renders with limited terminal height', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'tool-with-result',
          description: 'Tool with output',
          resultDisplay:
            'This is a long result that might need height constraints',
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'another-tool',
          description: 'Another tool',
          resultDisplay: 'More output here',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={10}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders when not focused', () => {
      const toolCalls = [createToolCall()];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          isFocused={false}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders with narrow terminal width', () => {
      const toolCalls = [
        createToolCall({
          name: 'very-long-tool-name-that-might-wrap',
          description:
            'This is a very long description that might cause wrapping issues',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          contentWidth={40}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders empty tool calls array', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={[]} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });
  });

  // 【補足】メモリ操作（記憶の読み書き）だけのグループは「Recalled N memories / Wrote N memory」の
  // バッジ 1 行にまとめて表示される。その件数表示と単数・複数形の切り替えを検証する。
  describe('Memory-only group', () => {
    it('renders read/write counts for completed memory-only groups', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          isMemoryOp: 'read',
        }),
        createToolCall({
          callId: 'm2',
          name: 'SaveMemory',
          isMemoryOp: 'read',
        }),
        createToolCall({
          callId: 'm3',
          name: 'SaveMemory',
          isMemoryOp: 'write',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={2}
          memoryWriteCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recalled 2 memories');
      expect(frame).toContain('Wrote 1 memory');
    });

    it('renders singular form for single memory op', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          isMemoryOp: 'read',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={1}
          memoryWriteCount={0}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recalled 1 memory');
      expect(frame).not.toContain('Wrote');
    });
  });

  // Full-detail mode must NOT be short-circuited by the
  // memory-only / pure-parallel-agent early returns (which run before the
  // forceExpandAll computation). Each tool must render in full.
  //
  // 日本語
  // 全詳細モード（fullDetail、Ctrl+O で開くトランスクリプト表示）は、メモリ操作のみ・並列エージェントのみの
  // グループ向けの早期 return（forceExpandAll の計算より前に実行される）で打ち切られてはならない。
  // 各ツールを完全な形で描画する必要がある。
  describe('fullDetail bypasses compact early returns', () => {
    it('renders memory ops individually (not the "Recalled N" badge) when fullDetail', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          description: 'recall project goals',
          isMemoryOp: 'read',
          resultDisplay: 'remembered: ship the transcript view',
        }),
        createToolCall({
          callId: 'm2',
          name: 'SaveMemory',
          description: 'recall constraints',
          isMemoryOp: 'read',
          resultDisplay: 'remembered: keep main view clean',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={2}
          fullDetail
        />,
      );
      const frame = lastFrame() ?? '';
      // The compact "Recalled N" badge must NOT short-circuit fullDetail:
      // each memory op renders as its own ToolMessage with forceShowResult.
      // (ToolMessage is mocked in this suite as `MockTool[id]…[forceShow]`.)
      // 日本語: コンパクトな「Recalled N」バッジが fullDetail を打ち切ってはならない:
      // 各メモリ操作は forceShowResult 付きの独立した ToolMessage として描画される。
      // （このテストスイートでは ToolMessage は `MockTool[id]…[forceShow]` としてモックされている。）
      expect(frame).not.toContain('Recalled 2 memories');
      expect(frame).toContain('MockTool[m1]');
      expect(frame).toContain('MockTool[m2]');
      expect(frame).toContain('[forceShow]');
    });

    it('renders a pure parallel-agent group as individual ToolMessages (not the dense panel) when fullDetail', () => {
      const completedAgent = (name: string): AgentResultDisplay => ({
        type: 'task_execution',
        subagentName: name,
        taskDescription: `${name} task`,
        taskPrompt: `Run ${name}`,
        status: 'completed',
        toolCalls: [
          {
            callId: `${name}-read-1`,
            name: 'read_file',
            status: 'success',
            description: 'Read file',
          },
        ],
      });
      const toolCalls = [
        createToolCall({
          callId: 'agent-1',
          name: 'agent',
          status: ToolCallStatus.Success,
          resultDisplay: completedAgent('reviewer'),
        }),
        createToolCall({
          callId: 'agent-2',
          name: 'agent',
          status: ToolCallStatus.Success,
          resultDisplay: completedAgent('planner'),
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          isPending={false}
          fullDetail
        />,
      );
      const frame = lastFrame() ?? '';
      // fullDetail must bypass isPureParallelAgentGroup → each agent gets its
      // own full ToolMessage (mocked as MockSubagent[id]) instead of the dense
      // InlineParallelAgentsDisplay panel.
      // 日本語: fullDetail は isPureParallelAgentGroup の判定をバイパスしなければならない → 各エージェントは
      // 集約パネル InlineParallelAgentsDisplay ではなく、それぞれ完全な ToolMessage（モックでは MockSubagent[id]）になる。
      expect(frame).toContain('MockSubagent[agent-1]');
      expect(frame).toContain('MockSubagent[agent-2]');
    });

    // 【補足】fullDetail では高さによる切り詰めを外すこと。ToolMessage モックの呼び出し履歴
    // （mock.calls、各要素の [0] が props）から、渡された availableTerminalHeight を直接調べる。
    it('lifts per-tool height truncation when fullDetail (no availableTerminalHeight passed to ToolMessage)', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'shell-1',
          name: 'run_shell_command',
          description: 'echo hi',
          status: ToolCallStatus.Success,
          resultDisplay: 'a result with content',
        }),
      ];
      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={10}
          fullDetail
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-1');
      expect(call).toBeDefined();
      // fullDetail forces the height override to undefined so the tool output
      // renders untruncated, even though availableTerminalHeight=10 was given.
      // 日本語: fullDetail は高さの上書き値を undefined に強制し、availableTerminalHeight=10 が渡されていても
      // ツール出力を切り詰めずに描画させる。
      expect(call?.[0].availableTerminalHeight).toBeUndefined();
      expect(call?.[0].forceShowResult).toBe(true);
    });

    // 【補足】対照: fullDetail でなければ、ToolMessage には数値の高さ制限が渡されること。
    it('still truncates per-tool height when not fullDetail', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'shell-2',
          name: 'run_shell_command',
          description: 'echo hi',
          status: ToolCallStatus.Success,
          resultDisplay: 'a result with content',
        }),
      ];
      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={10}
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-2');
      expect(call?.[0].availableTerminalHeight).toBeTypeOf('number');
    });

    // 【補足】fullDetail と detailedDisplay（全詳細表示用の完全な出力）を ToolMessage にそのまま渡すこと。
    // §4.9 は設計文書の節番号と思われる【推測】。
    it('forwards fullDetail and detailedDisplay to each ToolMessage (§4.9)', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'read-1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
          resultDisplay: 'Read 1 file',
        }),
      ];
      // detailedDisplay is set on the display item by the scheduler/resume path.
      // detailedDisplay は、スケジューラー（scheduler）やセッション再開（resume）の経路で表示データに設定される。
      (toolCalls[0] as { detailedDisplay?: string }).detailedDisplay =
        'full a.ts contents';
      renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} fullDetail />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'read-1');
      expect(call?.[0].fullDetail).toBe(true);
      expect((call?.[0] as { detailedDisplay?: string }).detailedDisplay).toBe(
        'full a.ts contents',
      );
    });

    // 【補足】通常表示（トランスクリプト表示でない）では fullDetail=false が明示的に渡されること。
    it('passes fullDetail=false to ToolMessage in the normal (non-transcript) path', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'edit-1',
          name: 'Edit',
          description: 'a.ts',
          status: ToolCallStatus.Success,
          resultDisplay: 'edited',
        }),
      ];
      renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'edit-1');
      expect(call?.[0].fullDetail).toBe(false);
    });
  });

  // 【補足】ユーザー自身が起動したツール（例: ! で実行したシェルコマンドなど【推測】）のグループは、
  // 要約に畳まずすべて個別表示する。ユーザーが自分の操作結果を確実に見られるようにするため。
  describe('isUserInitiated', () => {
    it('user-initiated group renders all collapsible tools individually', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'r2',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          isUserInitiated={true}
        />,
      );
      const frame = lastFrame() ?? '';
      // All tools render individually, no summary line
      // すべてのツールが個別に描画され、要約行は無い
      expect(frame).toContain('MockTool[r1]');
      expect(frame).toContain('MockTool[r2]');
      expect(frame).not.toContain('Read 2 files');
    });
  });

  // 【補足】メモリ操作のみでもエラーを含む場合は、バッジにまとめずに通常の展開表示へ進むこと。
  describe('Memory-only group with error', () => {
    it('memory-only group with errored tool falls through to expanded path', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          isMemoryOp: 'read',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'm2',
          name: 'SaveMemory',
          isMemoryOp: 'write',
          status: ToolCallStatus.Error,
          resultDisplay: 'Memory write failed',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={1}
          memoryWriteCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      // Should NOT show compact memory badge — error forces expanded path
      // コンパクトなメモリバッジを出してはならない — エラーがあると展開表示に切り替わる
      expect(frame).toContain('MockTool[m1]');
      expect(frame).toContain('MockTool[m2]');
    });
  });

  // 【補足】サブエージェント（親エージェントから委譲されて動く子エージェント）表示のフォーカス割り当て。
  // フォーカス（focused=true）を持つサブエージェントだけが Ctrl+E などのショートカットで展開・承認できる。
  // 優先順位: ツール自体の確認ダイアログ ＞ 確認待ちのサブエージェント ＞ 最初の実行中サブエージェント。
  describe('SubAgent focus', () => {
    // Helper to build a running SubAgent result display
    // 実行中のサブエージェントの結果表示データを作るヘルパー
    const createRunningSubagentDisplay = (
      name: string,
    ): AgentResultDisplay => ({
      type: 'task_execution',
      subagentName: name,
      taskDescription: `${name} task`,
      taskPrompt: `Run ${name}`,
      status: 'running',
      toolCalls: [
        {
          callId: `${name}-read-1`,
          name: 'read_file',
          status: 'success',
          description: 'Read file',
        },
      ],
    });

    // Helper to build a completed SubAgent result display
    // 完了したサブエージェントの結果表示データを作るヘルパー
    const createCompletedSubagentDisplay = (
      name: string,
    ): AgentResultDisplay => ({
      type: 'task_execution',
      subagentName: name,
      taskDescription: `${name} task`,
      taskPrompt: `Run ${name}`,
      status: 'completed',
      toolCalls: [
        {
          callId: `${name}-read-1`,
          name: 'read_file',
          status: 'success',
          description: 'Read file',
        },
      ],
    });

    // 【補足】実行中のサブエージェントが 1 つなら、Ctrl+E で展開できるようフォーカスを持つこと。
    it('keeps a normal running subagent focused so Ctrl+E can expand it', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-1',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('reviewer'),
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-1]: focused=true');
    });

    // 【補足】親グループ自体にフォーカスが無ければ、サブエージェントもフォーカスを持たないこと。
    it('does not focus a running subagent when the parent group is not focused', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          isFocused={false}
          toolCalls={[
            createToolCall({
              callId: 'agent-1',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('reviewer'),
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-1]: focused=false');
    });

    it('gives focus to only the first running subagent when multiple are running', () => {
      // A non-agent sibling prevents isPureParallelAgentGroup from
      // routing the group to InlineParallelAgentsDisplay, so the
      // expanded path (and its focus routing) is exercised.
      // 日本語: エージェント以外の兄弟ツールを混ぜることで isPureParallelAgentGroup によって
      // InlineParallelAgentsDisplay へ振り分けられるのを防ぎ、展開表示の経路（とそのフォーカス割り当て）を通す。
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-1',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('first'),
            }),
            createToolCall({
              callId: 'agent-2',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('second'),
            }),
            createToolCall({
              callId: 'read-sibling',
              name: 'read_file',
              description: 'read helper.ts',
              status: ToolCallStatus.Success,
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-1]: focused=true');
      expect(lastFrame()).toContain('MockSubagent[agent-2]: focused=false');
    });

    // 【補足】確認待ち（pendingConfirmation）のサブエージェントは、先に並ぶ実行中のものよりフォーカスで優先されること。
    it('pending confirmation wins over running fallback', () => {
      const pendingDisplay: AgentResultDisplay = {
        ...createRunningSubagentDisplay('pending-agent'),
        pendingConfirmation: {
          type: 'info',
          title: 'Approve?',
          prompt: 'Allow this action?',
          onConfirm: vi.fn(),
        },
      };

      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-running',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('runner'),
            }),
            createToolCall({
              callId: 'agent-pending',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: pendingDisplay,
            }),
          ]}
        />,
      );

      // The subagent with pending confirmation gets focus, not the first running one
      // フォーカスを得るのは確認待ちのサブエージェントであり、最初の実行中のものではない
      expect(lastFrame()).toContain(
        'MockSubagent[agent-running]: focused=false',
      );
      expect(lastFrame()).toContain(
        'MockSubagent[agent-pending]: focused=true',
      );
    });

    // 【補足】グループ内のツール自体が確認ダイアログを出している間は、キー入力がそちらに向かうよう
    // サブエージェントにはショートカット用のフォーカスを与えないこと。
    it('direct tool-level confirmation blocks all subagent shortcut focus', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'tool-confirm',
              name: 'write_file',
              status: ToolCallStatus.Confirming,
              confirmationDetails: {
                type: 'info',
                title: 'Write file?',
                prompt: 'Allow write?',
                onConfirm: vi.fn(),
              },
            }),
            createToolCall({
              callId: 'agent-running',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('runner'),
            }),
          ]}
        />,
      );

      // Direct tool confirmation active → subagent gets no shortcut focus
      // ツール自体の確認が有効 → サブエージェントはショートカット用フォーカスを得ない
      expect(lastFrame()).toContain(
        'MockSubagent[agent-running]: focused=false',
      );
    });

    // 【補足】完了済みのサブエージェントは操作対象がないのでフォーカスを持たないこと。
    it('completed subagent does not receive focus', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-done',
              name: 'agent',
              status: ToolCallStatus.Success,
              resultDisplay: createCompletedSubagentDisplay('finished'),
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-done]: focused=false');
    });
  });

  // 【補足】ToolGroupMessage が各 ToolMessage の結果表示に割り当てる高さ（availableTerminalHeight）の計算。
  // 全体の高さから、要約行・ヒント行など固定的に使う行（staticHeight）と、結果を持たない 1 行ツールの
  // 行数を引き、残りを結果を持つツールで分け合う（ToolGroupMessage.tsx の高さ計算部分を参照）。
  describe('Height Calculation', () => {
    // 【補足】結果ありのツール 2 件と結果なし 1 件の配分結果をスナップショットで固定する。
    it('calculates available height correctly with multiple tools with results', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          status: ToolCallStatus.Executing,
          resultDisplay: 'Result 1',
        }),
        createToolCall({
          callId: 'tool-2',
          resultDisplay: 'Result 2',
        }),
        createToolCall({
          callId: 'tool-3',
          resultDisplay: '', // No result （結果なし）
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={20}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    // 【補足】幅 30 の狭い表示で長いファイルパスの要約行が折り返されて複数行になる場合、その折り返し後の
    // 行数を先に確保してから結果の高さを決めること。高さ 12 から要約などの分を引いた 8 が渡されるはず。
    it('reserves wrapped compact summary height before sizing tool results', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'read-long',
          name: 'ReadFile',
          description:
            'packages/cli/src/ui/components/messages/CompactToolGroupDisplay.tsx',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'shell-result',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Success,
          resultDisplay: 'shell output',
        }),
      ];

      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={30}
          toolCalls={toolCalls}
          availableTerminalHeight={12}
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-result');
      expect(call?.[0].availableTerminalHeight).toBe(8);
    });

    // 【補足】実行待ち（Pending）を含む要約行について、ヒント行の確保の有無を考慮して高さを決めること。
    it('reserves an active compact hint row before sizing tool results', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'read-complete',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'read-pending',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Pending,
        }),
        createToolCall({
          callId: 'shell-result',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Success,
          resultDisplay: 'shell output',
        }),
      ];

      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={12}
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-result');
      // 2 reads inline (no hint row) → summary is 1 row shorter than before.
      // 読み取り 2 件はインライン表示（ヒント行なし）→ 要約は以前より 1 行短くなる（結果に 10 行が渡る）。
      expect(call?.[0].availableTerminalHeight).toBe(10);
    });
  });

  // 【補足】確認待ちのツールが複数あっても、確認ダイアログは最初の 1 件分だけ表示すること
  // （同時に複数のダイアログがキー入力を奪い合わないようにするため）。
  describe('Confirmation Handling', () => {
    it('shows confirmation dialog for first confirming tool only', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'first-confirm',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'info',
            title: 'Confirm First Tool',
            prompt: 'Confirm first tool',
            onConfirm: vi.fn(),
          },
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'second-confirm',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'info',
            title: 'Confirm Second Tool',
            prompt: 'Confirm second tool',
            onConfirm: vi.fn(),
          },
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      // Should only show confirmation for the first tool
      // 確認ダイアログは最初のツールの分だけ表示されるべき
      expect(lastFrame()).toMatchSnapshot();
    });
  });

  describe('Compact mode + terminal subagent expansion', () => {
    // Helper that wraps the group with `compactMode: true` so the
    // `showCompact` branch is exercised. Verifies the safety net that
    // forces the group to expand when it carries a committed terminal
    // subagent — without it, `CompactToolGroupDisplay` would skip the
    // ToolMessage path and `SubagentScrollbackSummary` would never
    // surface in scrollback. The committed-summary handoff promised
    // by the LiveAgentPanel design depends on this.
    //
    // 日本語
    // グループを `compactMode: true` で包み、`showCompact` の分岐を通すためのヘルパー。確定済みの
    // 終了したサブエージェントを含むグループを強制的に展開する安全策を検証する — これが無いと
    // `CompactToolGroupDisplay` が ToolMessage の経路を飛ばし、`SubagentScrollbackSummary` が
    // スクロールバックに出てこない。LiveAgentPanel の設計が約束する「確定時の要約の引き継ぎ」はこれに依存する。
    // 【注意: 実装との差異】実際の renderCompact は ConfigContext で包むだけで compactMode を設定していない
    // （グローバルなコンパクトモードは #5666 で削除済み。ファイル冒頭のコメント参照）。
    // そのため現在は renderWithProviders と同じ描画になる。
    const renderCompact = (component: React.ReactElement) =>
      render(
        <ConfigContext.Provider value={mockConfig}>
          {component}
        </ConfigContext.Provider>,
      );

    // 【補足】サブエージェント状態（running/completed/failed/cancelled）から、対応するツール状態
    // （Executing/Success/Error）の task ツール呼び出しを作るヘルパー。ネストした三項演算子で対応付けている。
    const subagentCall = (
      status: 'running' | 'completed' | 'failed' | 'cancelled',
    ): IndividualToolCallDisplay =>
      createToolCall({
        callId: `task-${status}`,
        name: 'task',
        description: 'Delegate task to subagent',
        status:
          status === 'running'
            ? ToolCallStatus.Executing
            : status === 'completed'
              ? ToolCallStatus.Success
              : ToolCallStatus.Error,
        resultDisplay: {
          type: 'task_execution',
          subagentName: 'researcher',
          taskDescription: 'investigate the change',
          taskPrompt: 'investigate',
          status,
        } as AgentResultDisplay,
      });

    it('compact mode: committed group with completed subagent forces expand', () => {
      // isPending=false (committed) + completed subagent → expand,
      // routing through ToolMessage so the scrollback summary lands
      // in the persistent record.
      // 日本語: isPending=false（確定済み）＋完了したサブエージェント → 展開し、ToolMessage を経由させて
      // スクロールバックの要約が永続的な記録に残るようにする。
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={false}
        />,
      );
      const frame = lastFrame() ?? '';
      // The MockToolMessage's `MockSubagent[task-completed]` sentinel
      // proves we routed through the expanded path; absence would
      // mean CompactToolGroupDisplay swallowed the call.
      // 日本語: モック ToolMessage の `MockSubagent[task-completed]` という目印は、展開表示の経路を
      // 通ったことの証明。無ければ CompactToolGroupDisplay が呼び出しを飲み込んだことになる。
      expect(frame).toContain('MockSubagent[task-completed]');
    });

    it('compact mode: live group with running subagent stays compact', () => {
      // isPending=true (live) → panel below the composer owns the
      // row; staying compact keeps scrollback quiet until the parent
      // turn commits.
      // 日本語: isPending=true（ライブ中）→ その行はコンポーザー（入力欄）の下のパネルが担当する。
      // 親のターンが確定するまではコンパクトなままにして、スクロールバックを静かに保つ。
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running')]}
          isPending={true}
        />,
      );
      // Compact path renders the group header / count, NOT the
      // expanded MockToolMessage sentinel.
      // 日本語: コンパクト経路ではグループのヘッダー／件数を描画し、展開時の MockToolMessage の目印は出ない。
      expect(lastFrame() ?? '').not.toContain('MockSubagent[task-running]');
    });

    it('compact mode: live group with completed subagent force-expands so the summary bridges the panel-snapshot drop', () => {
      // The subagent terminated mid-turn while the parent is still
      // running. After #3921 swapped the order in
      // `unregisterForeground` (delete-then-emit), the panel snapshot
      // has already evicted the row by the time we render — so if the
      // group stayed compact, the user would see NOTHING for the run
      // until the parent commits. Force-expand here so
      // `SubagentScrollbackSummary` lands inline immediately and
      // bridges the gap. Mirrors `SubagentExecutionRenderer`'s
      // ungated terminal-summary path and
      // `mergeCompactToolGroups.isForceExpandGroup`'s no-isPending-gate
      // committed-history rule.
      //
      // 日本語
      // 親がまだ実行中なのに、サブエージェントはターンの途中で終了した。#3921 で `unregisterForeground` の
      // 順序が入れ替わった（削除してから通知）後は、描画する時点でパネルのスナップショットからその行が既に
      // 消えている — そのためグループがコンパクトのままだと、親が確定するまでユーザーにはその実行について
      // 何も見えなくなる。ここで強制展開して `SubagentScrollbackSummary` をすぐにインライン表示させ、
      // その空白を埋める。`SubagentExecutionRenderer` の条件なしの終了要約経路、および
      // `mergeCompactToolGroups.isForceExpandGroup` の「isPending に依らない確定履歴ルール」と対応している。
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={true}
        />,
      );
      expect(lastFrame() ?? '').toContain('MockSubagent[task-completed]');
    });

    it('live phase (non-compact): running subagent tool entry is hidden — panel owns the row', () => {
      // Without this filter the user sees the same subagent twice —
      // once as the parent tool group's `task` row, once as the
      // `LiveAgentPanel` row beneath the composer. Hide the inline
      // entry while `isPending=true` so the panel is the single
      // source of truth for in-flight subagents.
      // 日本語: このフィルタが無いと、ユーザーには同じサブエージェントが 2 回見える — 親ツールグループの
      // `task` 行と、コンポーザーの下の `LiveAgentPanel` の行。`isPending=true` の間はインラインの項目を隠し、
      // 実行中サブエージェントの情報源をパネルに一本化する。
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running')]}
          isPending={true}
        />,
      );
      // Pure-subagent group with everything panel-owned → entire
      // group is hidden so an empty bordered container doesn't
      // float above the panel.
      // 日本語: サブエージェントだけのグループで全項目がパネル担当 → グループ全体を隠し、
      // 中身の無い枠だけがパネルの上に浮かないようにする（フレームが空文字であることを確認）。
      expect(lastFrame() ?? '').toBe('');
    });

    it('live phase (non-compact): mixed group still renders sibling tools', () => {
      // Only the subagent entry is hidden in live phase — sibling
      // tools (Read / Edit / Bash) keep rendering normally so the
      // parent's tool stream stays continuous.
      // 日本語: ライブ中に隠すのはサブエージェントの項目だけ — 兄弟ツール（Read / Edit / Bash）は通常どおり
      // 描画し続け、親のツールの流れが途切れないようにする。
      const sibling = createToolCall({
        callId: 'read-1',
        name: 'read_file',
        description: 'read config.yaml',
        status: ToolCallStatus.Success,
      });
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running'), sibling]}
          isPending={true}
        />,
      );
      const frame = lastFrame() ?? '';
      // Sibling shown — read_file maps to 'other' (non-collapsible),
      // renders individually via ToolMessage.
      // 日本語: 兄弟ツールは表示される — read_file は 'other'（畳めない）に分類され、ToolMessage で個別描画される。
      expect(frame).toContain('read config.yaml');
      // Subagent hidden — panel owns the live row.
      // サブエージェントは非表示 — ライブ中の行はパネルが担当する。
      expect(frame).not.toContain('MockSubagent[task-running]');
    });

    it('live phase (non-compact): subagent with pending approval still renders', () => {
      // The focus-routed approval banner / queued marker is the
      // only inline surface that lets users answer the prompt
      // without opening the dialog, so the entry must NOT be
      // hidden when the subagent is awaiting confirmation.
      // 日本語: フォーカスに応じて出る承認バナー／待ち行列の目印は、ダイアログを開かずにプロンプトへ
      // 答えられる唯一のインライン表示なので、サブエージェントが確認待ちの間はこの項目を隠してはならない。
      const pending = createToolCall({
        callId: 'task-pending',
        name: 'task',
        description: 'Delegate task to subagent',
        status: ToolCallStatus.Executing,
        resultDisplay: {
          type: 'task_execution',
          subagentName: 'researcher',
          taskDescription: 'investigate the change',
          taskPrompt: 'investigate',
          status: 'running',
          pendingConfirmation: { type: 'info', title: 't', prompt: 'p' },
        } as AgentResultDisplay,
      });
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[pending]}
          isPending={true}
        />,
      );
      // Subagent entry rendered (banner / marker fires inside
      // ToolMessage); panel sits below as ambient progress.
      // 日本語: サブエージェントの項目は描画される（バナー／目印は ToolMessage 内で出る）。パネルは下側で
      // 全体の進行状況を示す役として残る。
      expect(lastFrame() ?? '').toContain('MockSubagent[task-pending]');
    });

    it('live phase (non-compact): TERMINAL subagent renders inline (panel snapshot already dropped)', () => {
      // Post-#3921 swap-order, `unregisterForeground` removes the
      // foreground entry from the panel snapshot the moment the
      // subagent finishes. If the inline path also stayed hidden in
      // the live phase, the user would see nothing for the run
      // until the parent commits — `SubagentScrollbackSummary` has
      // to bridge that gap. Live-phase hide applies only to
      // running / paused / background entries.
      // 日本語: #3921 の順序入れ替え以降、`unregisterForeground` はサブエージェントが終了した瞬間に
      // フォアグラウンド項目をパネルのスナップショットから削除する。もしライブ中にインライン側も隠したままだと、
      // 親が確定するまでユーザーにはその実行について何も見えない — その空白は `SubagentScrollbackSummary` が
      // 埋めなければならない。ライブ中に隠すのは実行中／一時停止中／バックグラウンドの項目だけ。
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={true}
        />,
      );
      // Terminal entry rendered → MockSubagent sentinel from the
      // ToolMessage mock; if the entry were still hidden the frame
      // would be empty.
      // 日本語: 終了した項目は描画される → ToolMessage モックの MockSubagent の目印が出る。
      // まだ隠されていたらフレームは空になる。
      expect(lastFrame() ?? '').toContain('MockSubagent[task-completed]');
    });

    it('committed phase (non-compact): subagent tool entry comes back for the audit trail', () => {
      // Once the parent turn commits the panel evicts the row and
      // the inline entry returns so SubagentScrollbackSummary lands
      // inside the parent's tool group as a permanent record.
      // 日本語: 親のターンが確定するとパネルはその行を削除し、インライン項目が戻ってくる。これにより
      // SubagentScrollbackSummary が親のツールグループ内に永続的な記録として残る（監査用の履歴 audit trail）。
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={false}
        />,
      );
      expect(lastFrame() ?? '').toContain('MockSubagent[task-completed]');
    });

    it('terminal subagent tool receives forceShowResult so the summary renders in compact mode', () => {
      // Force-expanding the group is necessary but not sufficient —
      // `ToolMessage`'s own compact-mode gate
      // (`!compactMode || forceShowResult`) would otherwise drop the
      // result block, so the inner SubagentScrollbackSummary never
      // gets a chance to render. ToolGroupMessage must propagate
      // `forceShowResult=true` for terminal subagent tools.
      // 日本語: グループの強制展開は必要条件だが十分条件ではない — `ToolMessage` 自身のコンパクト表示の
      // ゲート（`!compactMode || forceShowResult`）が結果ブロックを落としてしまい、内側の
      // SubagentScrollbackSummary が描画される機会が無くなる。ToolGroupMessage は終了済みサブエージェントの
      // ツールに `forceShowResult=true` を伝播させなければならない。
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={false}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockSubagent[task-completed]');
      expect(frame).toContain('force=true');
    });

    it('compact mode: committed group with failed subagent forces expand', () => {
      // Same as the completed case — the scrollback summary needs to
      // land for failed / cancelled foreground subagents too so the
      // user has a permanent record of the run's outcome.
      // 日本語: 完了の場合と同じ — 失敗／キャンセルされたフォアグラウンドのサブエージェントについても
      // スクロールバックの要約を残し、実行結果の永続的な記録をユーザーが持てるようにする。
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('failed')]}
          isPending={false}
        />,
      );
      expect(lastFrame() ?? '').toContain('MockSubagent[task-failed]');
    });

    it('compact mode: live mixed group with terminal subagent + sibling force-expands and renders both', () => {
      // Terminal subagent (drops from the panel snapshot the moment
      // it finishes) + sibling tool, in live + compact. The group
      // must force-expand so `SubagentScrollbackSummary` lands inline
      // for the subagent, while the sibling continues to render
      // through the normal ToolMessage path. Without this, the
      // sibling alone would have appeared in `CompactToolGroupDisplay`
      // and the subagent's outcome would have stayed invisible until
      // parent commit.
      // 日本語: 終了したサブエージェント（終了した瞬間にパネルのスナップショットから消える）＋兄弟ツールが、
      // ライブ中かつコンパクト表示にある状況。グループは強制展開され、サブエージェントには
      // `SubagentScrollbackSummary` がインラインで出て、兄弟ツールは通常の ToolMessage 経路で描画され続ける
      // 必要がある。これが無いと兄弟ツールだけが `CompactToolGroupDisplay` に表示され、サブエージェントの
      // 結果は親の確定まで見えないままになっていた。
      const sibling = createToolCall({
        callId: 'edit-1',
        name: 'edit_file',
        description: 'apply diff to handler.ts',
        status: ToolCallStatus.Success,
      });
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed'), sibling]}
          isPending={true}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockSubagent[task-completed]');
      expect(frame).toContain('MockTool[edit-1]');
    });

    it('compact mode: live mixed group filters panel-owned subagent out of count + active tool', () => {
      // Regression: in compact mode, the per-tool live-phase filter
      // used to live inside the expanded `.map()`, which `showCompact`
      // returned BEFORE. So a mixed live group (running subagent +
      // sibling tool) sent the unfiltered list to
      // `CompactToolGroupDisplay`, where the running subagent could
      // (a) inflate the count to N (`× N` suffix), and (b) win
      // `getActiveTool` (Executing beats sibling's Success / Pending),
      // overriding the header with the subagent's name. The fix
      // derives `inlineToolCalls` ONCE before any compact decision so
      // both the count and the active-tool selection see only what
      // will actually render inline.
      //
      // 日本語
      // 回帰テスト: コンパクト表示で、ツール単位のライブ中フィルタは展開表示用の `.map()` の中にあったが、
      // `showCompact` はそれより「前に」return していた。そのため混在したライブ中グループ（実行中サブエージェント
      // ＋兄弟ツール）では、フィルタ前の一覧が `CompactToolGroupDisplay` に渡り、実行中サブエージェントが
      // (a) 件数を N に水増しし（`× N` の接尾辞）、(b) `getActiveTool` で選ばれて（Executing は兄弟の
      // Success / Pending に勝つ）ヘッダーをサブエージェント名で上書きしていた。修正では、コンパクト表示の
      // 判定より前に `inlineToolCalls` を一度だけ導出し、件数とアクティブツールの選択の両方が実際に
      // インライン描画されるものだけを見るようにした。
      const sibling = createToolCall({
        callId: 'read-1',
        name: 'read_file',
        description: 'read config.yaml',
        status: ToolCallStatus.Success,
      });
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running'), sibling]}
          isPending={true}
        />,
      );
      const frame = lastFrame() ?? '';
      // Sibling is the only inline survivor — read_file maps to 'other'
      // (non-collapsible), renders individually via ToolMessage.
      // 日本語: インラインに残るのは兄弟ツールだけ — read_file は 'other'（畳めない）に分類され、
      // ToolMessage で個別描画される。
      expect(frame).toContain('read config.yaml');
      expect(frame).not.toMatch(/× 2/);
      expect(frame).not.toContain('Delegate task to subagent');
    });
  });

  describe('Pure parallel agent group: LiveAgentPanel hand-off (dedup)', () => {
    // Regression for the non-VP scroll snap-back (#5798): during the live
    // phase the pure-parallel inline panel used the UNFILTERED toolCalls,
    // so running subagents were rendered inline AND in LiveAgentPanel below
    // the composer. Two full rosters inflate the non-`<Static>` live frame
    // past the terminal height, at which point ink clears the whole screen
    // (incl. scrollback) on every repaint. The branch now routes through the
    // same `inlineToolCalls` hand-off as every other group.
    // InlineParallelAgentsDisplay reads the registry off config; give it a
    // real stub (the bare `{}` mockConfig would make `getBackgroundTaskRegistry`
    // throw). Empty registry → rows fall back to the tool-result data.
    //
    // 日本語
    // 非 VP のスクロール位置の跳ね戻り（#5798）に対する回帰テスト: ライブ中、純粋な並列エージェントの
    // インラインパネルはフィルタ前の toolCalls を使っていたため、実行中のサブエージェントがインラインと
    // コンポーザー下の LiveAgentPanel の両方に描画されていた。2 つの完全な一覧が `<Static>` でない
    // ライブフレームを端末の高さ以上に膨らませ、その時点で ink は再描画のたびに画面全体（スクロールバック
    // 含む）を消去する。現在この分岐も、他のすべてのグループと同じ `inlineToolCalls` の受け渡しを通る。
    // InlineParallelAgentsDisplay は config からレジストリを読むので、本物のスタブを渡す（空の `{}` の
    // mockConfig だと `getBackgroundTaskRegistry` が例外を投げる）。レジストリが空 → 各行はツール結果の
    // データにフォールバックする。
    // 【補足】「VP」は VirtualizedPane 等の仮想スクロール表示を指すと思われる【推測】。
    const registryConfig = {
      getBackgroundTaskRegistry: () => ({ get: () => undefined }),
    } as unknown as Config;
    const renderParallel = (component: React.ReactElement) =>
      render(
        <ConfigContext.Provider value={registryConfig}>
          {component}
        </ConfigContext.Provider>,
      );

    // 【補足】並列エージェント 1 件分の task ツール呼び出しを作るヘルパー。taskDescription を
    // 'RUNALPHA' のような一意な文字列にして、フレーム内に表示されたかを判定しやすくしている。
    const parallelAgent = (
      callId: string,
      taskDescription: string,
      status: AgentResultDisplay['status'],
    ): IndividualToolCallDisplay =>
      createToolCall({
        callId,
        name: 'task',
        description: taskDescription,
        status:
          status === 'running'
            ? ToolCallStatus.Executing
            : status === 'completed'
              ? ToolCallStatus.Success
              : ToolCallStatus.Error,
        resultDisplay: {
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription,
          taskPrompt: 'review',
          status,
        } as AgentResultDisplay,
      });

    // 【補足】ライブ中に全員実行中なら、一覧はパネルが担当するのでインラインには何も出さないこと。
    it('live phase: an all-running parallel group renders nothing inline (panel owns the roster)', () => {
      const { lastFrame } = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={true}
          toolCalls={[
            parallelAgent('a1', 'RUNALPHA', 'running'),
            parallelAgent('a2', 'RUNBETA', 'running'),
          ]}
        />,
      );
      const frame = lastFrame() ?? '';
      // No duplicate inline roster: header absent, neither running agent shown.
      // インラインに重複した一覧を出さない: ヘッダーも無く、実行中のエージェントはどちらも表示されない。
      expect(frame).not.toContain('Parallel agents');
      expect(frame).not.toContain('RUNALPHA');
      expect(frame).not.toContain('RUNBETA');
    });

    // 【補足】ライブ中の混在グループ: 終了済みだけをインライン表示し、実行中はパネルに任せ、
    // ヘッダーの合計件数（1/3 done）は全体の数を正しく保つこと。
    it('live phase: a mixed group shows only terminal agents inline, hides panel-owned running ones, keeps the full total', () => {
      const { lastFrame } = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={true}
          toolCalls={[
            parallelAgent('a1', 'DONEONE', 'completed'),
            parallelAgent('a2', 'RUNTWO', 'running'),
            parallelAgent('a3', 'RUNTHREE', 'running'),
          ]}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Parallel agents');
      // The completed agent surfaces inline (en route to scrollback).
      // 完了したエージェントはインラインに出る（スクロールバックへ移る途中）。
      expect(frame).toContain('DONEONE');
      // Running agents are owned by the panel — NOT duplicated inline.
      // 実行中のエージェントはパネルの担当 — インラインに重複表示しない。
      expect(frame).not.toContain('RUNTWO');
      expect(frame).not.toContain('RUNTHREE');
      // Header total stays honest (3 agents, 1 done) even though 1 row renders.
      // 描画されるのは 1 行でも、ヘッダーの合計は正確なまま（3 エージェント中 1 完了）。
      expect(frame).toContain('1/3 done');
    });

    // 【補足】確定後は全エージェントをインライン表示し、永続的な記録として残すこと。
    it('committed phase: renders every agent inline (the persistent record)', () => {
      const { lastFrame } = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={false}
          toolCalls={[
            parallelAgent('a1', 'COMMITA', 'completed'),
            parallelAgent('a2', 'COMMITB', 'completed'),
          ]}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Parallel agents');
      expect(frame).toContain('COMMITA');
      expect(frame).toContain('COMMITB');
      expect(frame).toContain('2/2 done');
    });

    it('forwards the height cap only in the live phase (committed phase = no cap)', () => {
      // The InlineParallelAgentsDisplay height backstop guards ONLY the live,
      // non-`<Static>` frame. ToolGroupMessage forwards
      // `isPending ? availableTerminalHeight : undefined`, so a tight budget
      // windows the live phase but never the committed scrollback record (where
      // MainContent passes staticAreaMaxItemHeight >= 100). Without the
      // conditional, completed agents would be permanently hidden behind a
      // static "+N more" in scrollback. The contrast pins that load-bearing
      // conditional — a regression that always forwards (or always drops) the
      // budget breaks exactly one of these two assertions.
      //
      // 日本語
      // InlineParallelAgentsDisplay の高さ上限（最後の防波堤）が守るのは、ライブ中の `<Static>` でない
      // フレームだけ。ToolGroupMessage は `isPending ? availableTerminalHeight : undefined` を渡すので、
      // 厳しい高さ予算はライブ中の表示を窓（window）で区切るが、確定後のスクロールバックの記録
      // （MainContent が staticAreaMaxItemHeight >= 100 を渡す）には決して効かない。この条件が無いと、
      // 完了したエージェントがスクロールバック内で静的な「+N more」の裏に永久に隠れてしまう。2 つの
      // 対比で、この重要な条件分岐を固定する — 常に渡す（または常に渡さない）退行は、2 つのアサーションの
      // どちらか一方を必ず失敗させる。
      const manyCompleted = Array.from({ length: 8 }, (_, i) =>
        parallelAgent(`cap-${i}`, `CAPAGENT${i}`, 'completed'),
      );

      // Live phase + tight budget → windowing kicks in, overflow indicator shows.
      // ライブ中＋厳しい高さ予算 → 窓表示が働き、あふれ表示（"more agent"）が出る。
      const live = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={true}
          availableTerminalHeight={5}
          toolCalls={manyCompleted}
        />,
      );
      expect(live.lastFrame() ?? '').toContain('more agent');

      // Committed phase, SAME tight budget → cap suppressed, every agent renders.
      // 確定後、同じ厳しい高さ予算 → 上限は無効化され、全エージェントが描画される。
      const committed = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={false}
          availableTerminalHeight={5}
          toolCalls={manyCompleted}
        />,
      );
      const committedFrame = committed.lastFrame() ?? '';
      expect(committedFrame).not.toContain('more agent');
      expect(committedFrame).toContain('CAPAGENT0');
      expect(committedFrame).toContain('CAPAGENT7');
      expect(committedFrame).toContain('8/8 done');
    });
  });
});
