/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回の応答で LLM が複数のサブエージェント（agent ツールの
// task_execution）を並列起動したとき（例: /review の多数エージェント展開）に、ツールグループ内に
// 「Parallel agents」パネルとして各エージェントの状態を 1 行ずつ表示する
// InlineParallelAgentsDisplay.tsx のテスト。呼び出し元は ToolGroupMessage.tsx。
// - 各行: 状態アイコン · エージェント名 · 経過時間 · トークン数、ヘッダーに「完了数/総数 done」
// - 実行中の詳細（直近のツール操作・開始時刻）は Config の背景タスクレジストリ（BackgroundTaskRegistry）
//   から読み、レジストリから消えた完了済みエージェントは executionSummary から読む
// - availableTerminalHeight による高さ上限（はみ出すと Ink が画面を再描画してスクロール位置が戻るため）
// を検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import type {
  AgentResultDisplay,
  AgentTask,
  Config,
} from '@qwen-code/qwen-code-core';
import { InlineParallelAgentsDisplay } from './InlineParallelAgentsDisplay.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';

// 【補足】テスト用エージェント呼び出しの「種」。必要最小限の項目だけ指定して agentToolCall() で展開する。
interface AgentCallSeed {
  callId: string;
  subagentName: string;
  taskDescription: string;
  status?: AgentResultDisplay['status'];
  tokenCount?: number;
}

// 【補足】サブエージェント起動ツール（name: 'agent'）の表示用データを作る。resultDisplay の
// type: 'task_execution' がパネルに表示する対象かどうかの判定材料になる。
function agentToolCall(seed: AgentCallSeed): IndividualToolCallDisplay {
  const resultDisplay: AgentResultDisplay = {
    type: 'task_execution',
    subagentName: seed.subagentName,
    taskDescription: seed.taskDescription,
    taskPrompt: 'irrelevant prompt',
    status: seed.status ?? 'running',
    tokenCount: seed.tokenCount,
  };
  return {
    callId: seed.callId,
    name: 'agent',
    description: seed.taskDescription,
    resultDisplay,
    status: ToolCallStatus.Pending,
    confirmationDetails: undefined,
  };
}

/**
 * Build a stub Config with a backing Map registry — same pattern
 * LiveAgentPanel.test uses so the test can mutate `recentActivities`
 * between renders and observe the new value pick up on the next tick.
 *
 * 日本語
 * Map を裏に持つレジストリ付きのスタブ Config を作る。LiveAgentPanel.test と同じ方式で、
 * 描画の合間に `recentActivities` を書き換え、次の tick でその新しい値が反映されるのを
 * 観察できるようにしている。
 * 【補足】本物の BackgroundTaskRegistry の代わりに、get(id) だけを持つオブジェクトを返す。
 * agentId を持たないエントリは登録しない。
 */
function makeRegistryConfig(entries: Array<Partial<AgentTask>>): {
  config: Config;
  store: Map<string, AgentTask>;
} {
  const store = new Map<string, AgentTask>();
  for (const e of entries) {
    if (e.agentId) {
      store.set(e.agentId, e as AgentTask);
    }
  }
  const config = {
    getBackgroundTaskRegistry: () => ({
      get: (id: string) => store.get(id),
    }),
  } as unknown as Config;
  return { config, store };
}

// 【補足】ConfigContext でスタブ Config を供給しつつパネルを描画するヘルパー。
// `let result!:` の `!` は「代入前に使っていない」とコンパイラに伝える確定代入アサーション。
// act() の中で render して、初回描画時の副作用（タイマー登録など）を確定させる。
function renderInline(options: {
  toolCalls: IndividualToolCallDisplay[];
  config?: Config;
}) {
  let result!: ReturnType<typeof render>;
  act(() => {
    result = render(
      <ConfigContext.Provider value={options.config}>
        <InlineParallelAgentsDisplay
          toolCalls={options.toolCalls}
          contentWidth={120}
        />
      </ConfigContext.Provider>,
    );
  });
  return result;
}

describe('<InlineParallelAgentsDisplay />', () => {
  // 【補足】偽タイマーで現在時刻を 0 に固定し、経過時間表示（例: 5s）を決定的にする。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders one row per agent with header tally', () => {
    const toolCalls = [
      agentToolCall({
        callId: 'c1',
        subagentName: 'general-purpose',
        taskDescription: 'Agent 1: Correctness',
      }),
      agentToolCall({
        callId: 'c2',
        subagentName: 'general-purpose',
        taskDescription: 'Agent 2: Security',
      }),
      agentToolCall({
        callId: 'c3',
        subagentName: 'general-purpose',
        taskDescription: 'Agent 3: Code Quality',
      }),
    ];
    const { lastFrame } = renderInline({ toolCalls });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Parallel agents');
    expect(frame).toContain('3');
    // Each agent's display name is surfaced.
    // 各エージェントの表示名が表示されている。
    expect(frame).toContain('Agent 1: Correctness');
    expect(frame).toContain('Agent 2: Security');
    expect(frame).toContain('Agent 3: Code Quality');
    // `0/3 done` tally — none have reached a terminal state.
    // `0/3 done` の集計 — まだどれも終了状態（完了/失敗/キャンセル）に達していない。
    expect(frame).toContain('0/3 done');
  });

  it('renders nothing for an empty toolCalls list', () => {
    const { lastFrame } = renderInline({ toolCalls: [] });
    expect(lastFrame() ?? '').toBe('');
  });

  it('reflects completed agent in the done tally with a check glyph', () => {
    const toolCalls = [
      agentToolCall({
        callId: 'c1',
        subagentName: 'general-purpose',
        taskDescription: 'Agent 1: Correctness',
        status: 'completed',
      }),
      agentToolCall({
        callId: 'c2',
        subagentName: 'general-purpose',
        taskDescription: 'Agent 2: Security',
        status: 'running',
      }),
    ];
    const { lastFrame } = renderInline({ toolCalls });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('1/2 done');
    // Completed glyph rendered for the finished agent.
    // 完了したエージェントには完了アイコンが描画される。
    expect(frame).toContain('✔');
    // Running glyph for the in-flight one.
    // 実行中のエージェントには実行中アイコン。
    expect(frame).toContain('○');
  });

  it('surfaces live activity + elapsed from the registry', () => {
    const { config } = makeRegistryConfig([
      {
        agentId: 'general-purpose-c1',
        kind: 'agent',
        startTime: -5_000, // 5s ago at fake-time 0 （偽時刻 0 から見て 5 秒前）
        recentActivities: [{ name: 'glob', description: '**/*.ts', at: -1000 }],
      } as Partial<AgentTask>,
    ]);
    const toolCalls = [
      agentToolCall({
        callId: 'c1',
        subagentName: 'general-purpose',
        taskDescription: 'Agent 1: Correctness',
      }),
    ];
    // contentWidth narrow enough to keep this minimal, but wide enough
    // for all the assertion targets — the activity label gets truncated
    // by Ink at small widths.
    // contentWidth は最小限に抑えつつ、検証対象がすべて収まる程度には広くする —
    // 幅が小さいと Ink が活動ラベルを切り詰めてしまうため。
    let result!: ReturnType<typeof render>;
    act(() => {
      result = render(
        <ConfigContext.Provider value={config}>
          <InlineParallelAgentsDisplay
            toolCalls={toolCalls}
            contentWidth={120}
          />
        </ConfigContext.Provider>,
      );
    });
    const frame = result.lastFrame() ?? '';
    // Live activity from the registry (display name `Glob` from the
    // tool-name map, plus the description).
    // レジストリから取得したリアルタイムの活動（ツール名マップによる表示名 `Glob` と説明）。
    expect(frame).toContain('Glob');
    expect(frame).toContain('**/*.ts');
    // 5s elapsed since the agent's startTime.
    // エージェントの startTime から 5 秒経過。
    expect(frame).toContain('5s');
  });

  it('falls back to executionSummary when the registry has unregistered the agent', () => {
    // After unregisterForeground fires for a finished foreground
    // subagent, `registry.get(agentId)` returns undefined — so the
    // panel must source elapsed + tokens from the terminal
    // `AgentResultDisplay.executionSummary` instead. Without the
    // fallback, completed rows render as just the name (the
    // production trace showed `✔ Agent 2: Security review  8.1k tok`
    // with no elapsed column).
    // 完了したフォアグラウンドのサブエージェントに対して unregisterForeground が実行されると、
    // `registry.get(agentId)` は undefined を返す。そのためパネルは経過時間とトークン数を
    // 終了時の `AgentResultDisplay.executionSummary` から取得しなければならない。この
    // フォールバックがないと、完了行は名前だけの表示になる（本番のトレースでは
    // `✔ Agent 2: Security review  8.1k tok` と、経過時間の列が欠けていた）。
    const toolCall: IndividualToolCallDisplay = {
      callId: 'c1',
      name: 'agent',
      description: 'A1',
      resultDisplay: {
        type: 'task_execution',
        subagentName: 'general-purpose',
        taskDescription: 'A1',
        taskPrompt: 'p',
        status: 'completed',
        executionSummary: {
          rounds: 1,
          totalDurationMs: 12_000,
          totalToolCalls: 3,
          successfulToolCalls: 3,
          failedToolCalls: 0,
          successRate: 1,
          inputTokens: 0,
          outputTokens: 800,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: 2400,
          toolUsage: [],
        },
      } as AgentResultDisplay,
      status: ToolCallStatus.Success,
      confirmationDetails: undefined,
    };
    // No registry — explicit `config: undefined` so the panel exercises
    // the unregistered path.
    // レジストリなし — `config: undefined` を明示し、パネルが「登録解除済み」の経路を通るようにする。
    const { lastFrame } = renderInline({ toolCalls: [toolCall] });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('12s');
    // outputTokens: 800 → "800" per formatTokenCount (not totalTokens: 2400).
    // outputTokens: 800 → formatTokenCount により "800"（totalTokens の 2400 ではない）。
    expect(frame).toContain('800 tok');
  });

  it('ignores non task_execution tool calls in the same group', () => {
    const nonAgent: IndividualToolCallDisplay = {
      callId: 'shell-1',
      name: 'shell',
      description: 'ls',
      resultDisplay: 'irrelevant string',
      status: ToolCallStatus.Success,
      confirmationDetails: undefined,
    };
    const agent = agentToolCall({
      callId: 'c1',
      subagentName: 'general-purpose',
      taskDescription: 'Solo agent',
    });
    const { lastFrame } = renderInline({ toolCalls: [nonAgent, agent] });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Solo agent');
    // The non-agent tool's description does NOT bleed into the panel.
    // エージェント以外のツールの説明がパネルに紛れ込んではいけない。
    expect(frame).not.toContain('ls');
    // Tally counts only the agent.
    // 集計はエージェントだけを数える。
    expect(frame).toContain('0/1 done');
  });

  // 【補足】高さの安全装置（backstop）のテスト群。ライブ表示領域（Ink の <Static> でない部分）が
  // 端末の残り高さを超えると、Ink は毎回画面全体を消して再描画し、スクロール位置が先頭に戻ってしまう。
  // それを防ぐため、予算（availableTerminalHeight）を超える場合は新しい行だけ残し、
  // 「+N more agents」の 1 行に畳む。行数 = ヘッダー 1 + データ行 + （必要なら）省略表示 1。
  describe('height backstop (availableTerminalHeight)', () => {
    const manyAgents = (n: number): IndividualToolCallDisplay[] =>
      Array.from({ length: n }, (_, i) =>
        agentToolCall({
          callId: `cap-${i}`,
          subagentName: 'general-purpose',
          taskDescription: `CapAgent ${i}`,
          status: 'completed',
        }),
      );

    const renderCapped = (
      toolCalls: IndividualToolCallDisplay[],
      availableTerminalHeight?: number,
    ) =>
      render(
        <ConfigContext.Provider value={undefined}>
          <InlineParallelAgentsDisplay
            toolCalls={toolCalls}
            contentWidth={120}
            availableTerminalHeight={availableTerminalHeight}
          />
        </ConfigContext.Provider>,
      );

    it('without a budget, renders every agent (no cap)', () => {
      const { lastFrame } = renderCapped(manyAgents(10));
      const frame = lastFrame() ?? '';
      // header + 10 rows, no overflow indicator.
      // ヘッダー + 10 行、はみ出し表示なし。
      expect(frame.split('\n').length).toBe(11);
      expect(frame).not.toContain('more agent');
    });

    it('at the exact-fit budget, renders every agent (backstop is a no-op)', () => {
      // Budget = rows.length + 1 = 11 pins the `>` boundary precisely:
      //   11 > 11  = false → correct, no windowing (renders all 10 + header)
      //   11 >= 11 = true  → a regression to `>=` would fire windowing and emit
      //                      a "+1 more" indicator even though everything fits.
      // The `not.toContain('more agent')` assertion is what catches that flip
      // (the line count alone coincides at 11 in both branches).
      // 予算 = 行数 + 1 = 11 にすることで、比較演算子 `>` の境界をぴったり固定する:
      //   11 > 11  = false → 正しい。ウィンドウ化しない（10 行 + ヘッダーをすべて描画）
      //   11 >= 11 = true  → `>=` に退行すると、全部収まるのにウィンドウ化が働き
      //                      "+1 more" の表示が出てしまう。
      // その反転を検出するのは `not.toContain('more agent')` の検証である
      // （行数だけだと、どちらの分岐でも 11 で一致してしまう）。
      const { lastFrame } = renderCapped(manyAgents(10), 11);
      const frame = lastFrame() ?? '';
      expect(frame.split('\n').length).toBe(11);
      expect(frame).not.toContain('more agent');
    });

    it('with a budget, windows to the most recent rows + "+N more" and never exceeds the budget', () => {
      const budget = 6;
      const { lastFrame } = renderCapped(manyAgents(10), budget);
      const frame = lastFrame() ?? '';
      // The whole non-Static frame must fit the budget, else ink clears the
      // terminal every repaint (the scroll snap-back this guards against).
      // <Static> 以外の描画全体が予算に収まらなければならない。さもないと Ink は再描画のたびに
      // 端末をクリアする（このテストが防ごうとしているスクロール位置の巻き戻り）。
      expect(frame.split('\n').length).toBeLessThanOrEqual(budget);
      // rowBudget = budget - 2 = 4 visible rows → 6 hidden.
      // 行予算 = 予算 − 2（ヘッダーと省略表示）= 4 行表示 → 6 行は隠れる。
      expect(frame).toContain('+6 more agents');
      // Windows from the END (most recent), so the last agent shows and the
      // first does not.
      // 末尾（最新）側から表示範囲を取るので、最後のエージェントは表示され、最初のものは表示されない。
      expect(frame).toContain('CapAgent 9');
      expect(frame).not.toContain('CapAgent 0');
      // Header tally still reflects the full count.
      // ヘッダーの集計は引き続き全件数を反映する。
      expect(frame).toContain('10/10 done');
    });

    it('at a budget of 3, shows exactly one (most-recent) row + indicator', () => {
      // The transition point: budget 2 shows zero data rows, budget 3 shows the
      // first one (rowsFit = budget - 2 = 1). Pins the off-by-one in
      // `rowsFit = availableTerminalHeight - 2` and in `rows.slice(...)`.
      // 切り替わりの境界: 予算 2 ではデータ行 0、予算 3 で最初の 1 行が出る
      // （rowsFit = 予算 − 2 = 1）。`rowsFit = availableTerminalHeight - 2` と
      // `rows.slice(...)` の off-by-one（1 ずれ）を固定する。
      const budget = 3;
      const { lastFrame } = renderCapped(manyAgents(10), budget);
      const frame = lastFrame() ?? '';
      expect(frame.split('\n').length).toBe(budget);
      expect(frame).toContain('+9 more agents');
      // The single visible row is the most recent agent, not an older one.
      // 唯一表示される行は最新のエージェントであり、古いものではない。
      expect(frame).toContain('CapAgent 9');
      expect(frame).not.toContain('CapAgent 0');
      expect(frame).toContain('10/10 done');
    });

    it('at a budget of 2, keeps the header + indicator only (drops every row)', () => {
      const budget = 2;
      const { lastFrame } = renderCapped(manyAgents(10), budget);
      const frame = lastFrame() ?? '';
      // header (1) + "+N more" indicator (1) = 2 rows, exactly the budget — no
      // data row may slip in, or the frame overflows and snaps back.
      // ヘッダー（1）+ "+N more" 表示（1）= 2 行でちょうど予算どおり — データ行が 1 行でも
      // 紛れ込むと描画がはみ出してスクロール位置が戻ってしまう。
      expect(frame.split('\n').length).toBeLessThanOrEqual(budget);
      expect(frame).toContain('+10 more agents');
      expect(frame).not.toContain('CapAgent');
      expect(frame).toContain('10/10 done');
    });

    it('at a budget of 1, keeps only the header (drops rows and the indicator)', () => {
      const budget = 1;
      const { lastFrame } = renderCapped(manyAgents(10), budget);
      const frame = lastFrame() ?? '';
      // Only the header fits; even the overflow indicator would overflow.
      // ヘッダーしか収まらない。省略表示を出すだけでもはみ出してしまう。
      expect(frame.split('\n').length).toBeLessThanOrEqual(budget);
      expect(frame).not.toContain('more agent');
      expect(frame).not.toContain('CapAgent');
      // The header label still carries the full tally.
      // ヘッダーのラベルには引き続き全件の集計が載る。
      expect(frame).toContain('10/10 done');
    });
  });
});
