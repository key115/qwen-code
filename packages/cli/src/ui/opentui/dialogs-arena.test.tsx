/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The `/arena select` winner picker's zero-row guards. The native renderer is
 * faked the same way as dialogs-hooks.test.tsx: box/text render as div/span
 * and every useKeyboard consumer receives each key.
 *
 * 日本語
 * `/arena select`（勝者エージェントの選択画面）で、表示できる行数が 0 行になったときの
 * ガード処理を検証する。ネイティブレンダラーは dialogs-hooks.test.tsx と同じ方法で偽物にしている:
 * box/text は div/span として描画され、useKeyboard の全受信者が各キーを受け取る。
 */

// 【補足】このファイルの役割: dialogs-arena.tsx の OpenTuiArenaDialog のテスト。
// Arena は「同じタスクを複数モデルのエージェントに並行で解かせ、結果を比べて勝者の変更を採用する」機能で、
// mode="start" はモデル選択（チェックボックス）画面、mode="select" は結果比較と勝者選択画面。
// ここでは主に、高さの限られた領域（availableTerminalHeight）の中で、
// プレビュー（p キー）や詳細 diff（d キー）のペイン、折り返す文言の行数を正しく差し引き、
// 「縮められないダイアログ枠が領域からはみ出す」不具合が起きないことを確認する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render, screen } from '@testing-library/react';

// 【補足】vi.hoisted() は巻き上げられた vi.mock() から参照できるよう先に評価される。
// keyboardHandlers はマウント中のキーボード受信者一覧、width は偽の端末幅。
// buildJsxRuntime() は OpenTUI の <box>/<text> を <div>/<span> に置き換える偽 JSX ランタイムを作る。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

// 【補足】ネイティブ依存の @opentui/core・@opentui/react を最小限の偽物に置き換える。
// useKeyboard は登録をマウント中固定にし、常に最新のハンドラを呼ぶ（実レンダラーと同じ意味論）。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useKeyboard: (handler: (key: unknown) => void) => {
      const ref = React.useRef(handler);
      ref.current = handler;
      React.useEffect(() => {
        const fn = (key: unknown) => ref.current(key);
        mocks.state.keyboardHandlers.push(fn);
        return () => {
          const index = mocks.state.keyboardHandlers.indexOf(fn);
          if (index >= 0) mocks.state.keyboardHandlers.splice(index, 1);
        };
      }, []);
    },
    useRenderer: () => ({
      addInputHandler: () => {},
      removeInputHandler: () => {},
    }),
    useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
  };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】テーマ色はどの名前でも '#ffffff' を返す Proxy にする（色はテスト対象外）。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));

// 【補足】モック定義の後に本体を import する（vi.mock は巻き上げられるので順序は動作上必須ではないが、読みやすさのため）。
import { AgentStatus, type Config } from '@qwen-code/qwen-code-core';
import { clipToRows } from './dialogs-core.js';
import { OpenTuiArenaDialog } from './dialogs-arena.js';
import {
  sanitizeTerminalLine,
  getCachedStringWidth,
} from '../utils/textUtils.js';

// 【補足】OpenTUI の KeyEvent に似たオブジェクトを作るヘルパー。
function baseKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a',
    sequence: 'a',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    eventType: 'press',
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  };
}

// 【補足】キーを 1 つ押す。act() の中で全受信者へ配り、React の状態更新を確定させてから戻る。
async function press(name: string): Promise<void> {
  await act(async () => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler(baseKeyEvent({ name, sequence: name }));
    }
  });
}

// 【補足】ArenaManager の偽物（完了済みエージェント 1 件）。ダイアログは config.getArenaManager() 経由で
// getAgentStates()（進行状況）と getResult()（結果と diff 要約）を読む。
// `as unknown as Config` は、必要なメソッドだけ持つオブジェクトを Config 型として扱うための二段キャスト
// （TypeScript では無関係な型への直接キャストが禁止されるため unknown を経由する）。
const manager = {
  getAgentStates: () => [
    {
      agentId: 'a1',
      model: { modelId: 'model-a' },
      status: AgentStatus.COMPLETED,
      stats: { durationMs: 1000, outputTokens: 42 },
    },
  ],
  getResult: () => ({
    task: 'task',
    agents: [
      {
        agentId: 'a1',
        model: { modelId: 'model-a' },
        approachSummary: 'did the thing',
        stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
        diffSummary: { additions: 1, deletions: 0, files: [] },
      },
    ],
  }),
};

const config = {
  getArenaManager: () => manager,
} as unknown as Config;

// Four settled agents with a forty-line diff on the first, so the select
// list exactly fills a twenty-row region (12 chrome + 4 agents × 2 rows) and
// the panes have nowhere uncharged to grow into.
// 日本語
// 完了済みエージェントが 4 件、先頭のエージェントには 40 行の diff がある。これで選択リストが
// 20 行の領域をちょうど埋め（chrome 12 行 + 4 エージェント × 2 行）、ペインが広がる余地がなくなる。
const fourAgentManager = {
  getAgentStates: () =>
    [0, 1, 2, 3].map((i) => ({
      agentId: `a${i}`,
      model: { modelId: `model-a${i}` },
      status: AgentStatus.COMPLETED,
      stats: { durationMs: 1000, outputTokens: 42 },
    })),
  getResult: () => ({
    task: 'task',
    agents: [0, 1, 2, 3].map((i) => ({
      agentId: `a${i}`,
      model: { modelId: `model-a${i}` },
      approachSummary: 'did the thing',
      stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
      diffSummary: { additions: 40, deletions: 0, files: [] },
      diff: Array.from({ length: 40 }, (_, l) => `+line ${l}`).join('\n'),
    })),
  }),
};

const fourConfig = {
  getArenaManager: () => fourAgentManager,
} as unknown as Config;

// One settled agent whose model id pushes the detailed-diff title past the
// thirty columns a width-40 frame leaves, so the pane costs three rows
// (margin + a two-row title) instead of its two-row minimum.
// 日本語
// 完了済みエージェント 1 件。モデル id が長いため、幅 40 の枠に残る 30 桁を詳細 diff のタイトルが超え、
// ペインは最小の 2 行ではなく 3 行（余白 + 2 行に折り返したタイトル）を使う。
const wrappedTitleManager = {
  getAgentStates: () => [
    {
      agentId: 'a1',
      model: { modelId: 'qwen3-coder-plus' },
      status: AgentStatus.COMPLETED,
      stats: { durationMs: 1000, outputTokens: 42 },
    },
  ],
  getResult: () => ({
    task: 'task',
    agents: [
      {
        agentId: 'a1',
        model: { modelId: 'qwen3-coder-plus' },
        approachSummary: 'did the thing',
        stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
        diffSummary: { additions: 40, deletions: 0, files: [] },
        diff: Array.from({ length: 40 }, (_, l) => `+line ${l}`).join('\n'),
      },
    ],
  }),
};

const wrappedTitleConfig = {
  getArenaManager: () => wrappedTitleManager,
} as unknown as Config;

// 【補足】mode="start" 用の設定。選択可能なモデルが 2 件ある（Arena の開始には 2 モデル以上が必要）。
const twoModelStartConfig = {
  getArenaManager: () => ({
    getAgents: () => [],
  }),
  getContentGeneratorConfig: () => ({
    model: 'test-model',
    authType: 'openai',
  }),
  getAllConfiguredModels: () => [
    { authType: 'openai', id: 'm1', label: 'model-1' },
    { authType: 'openai', id: 'm2', label: 'model-2' },
  ],
} as unknown as Config;

// 【補足】リスト窓が 0 行のとき、ペインを「開く」操作は拒否するが「閉じる」操作は常に許す、という
// 非対称なガードのテスト。両方向を拒否すると、ペインが開いたまま閉じられなくなる。
describe('OpenTuiArenaDialog select panes at a zero-row window', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
  });

  it('refuses to open a pane at a zero-row window but never refuses to close one', async () => {
    // Region 24 leaves the agent list six rows, so the preview opens; at
    // region 12 the window has zero rows, and the pane eating the list's rows
    // must still close — a guard that refuses both directions strands it open.
    // 日本語
    // 領域 24 ではエージェント一覧に 6 行残るのでプレビューが開く。領域 12 では窓が 0 行になるが、
    // 一覧の行を食っているペインは閉じられなければならない。両方向を拒否するガードではペインが開いたまま取り残される。
    const { rerender } = render(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );

    await press('p');
    expect(screen.getByText(/Quick Preview/)).toBeTruthy();

    rerender(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={12}
      />,
    );
    await press('p');
    expect(screen.queryByText(/Quick Preview/)).toBeNull();

    // Still closed: opening is the direction the zero-row window refuses.
    // まだ閉じたまま: 0 行の窓が拒否するのは「開く」方向。
    await press('p');
    // At region 12 the region cannot pay any pane's chrome, so the pane does
    // not paint whatever the toggle state is — the nulls above observe
    // nothing. Grow the region back and read the state there: a guard that
    // refuses both directions left it open and it paints now.
    // 日本語
    // 領域 12 ではどのペインの chrome も払えないので、開閉状態に関係なくペインは描画されない。
    // つまり上の null 判定は実は何も観測していない。そこで領域を広げ直して状態を読む:
    // 両方向を拒否するガードなら開いたままになっていて、ここで描画されてしまう。
    rerender(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );
    expect(screen.queryByText(/Quick Preview/)).toBeNull();
  });

  it('walks the detailed-diff pane the same way: open, shrink, close, refuse', async () => {
    // The d guard is a copy of the p guard with a different state variable;
    // reading !showPreview there instead keeps every p-shaped assertion green
    // while the pane strands open, so the walk is repeated for d.
    // 日本語
    // d のガードは p のガードを別の状態変数でコピーしたもの。そこで誤って !showPreview を読んでいても
    // p 向けのアサーションはすべて通ってしまい、ペインだけが開いたまま取り残される。だから d でも同じ手順を繰り返す。
    const { rerender } = render(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );

    await press('d');
    expect(screen.getByText(/Detailed Diff/)).toBeTruthy();

    rerender(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={12}
      />,
    );
    await press('d');
    expect(screen.queryByText(/Detailed Diff/)).toBeNull();

    await press('d');
    // As above: region 12 cannot pay any pane's chrome, so the state is only
    // observable once the region grows back.
    // 上と同じ: 領域 12 ではペインの chrome を払えないので、領域を広げ直して初めて状態が観測できる。
    rerender(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );
    expect(screen.queryByText(/Detailed Diff/)).toBeNull();
  });

  it('decides the pane direction from the burst-live flag, not the render closure', async () => {
    // Two p presses delivered in one stdin read run against the same render
    // closure, whose `showPreview` is the pre-burst value for both keys: a
    // handler reading the closure writes the same state twice and strands the
    // pane open, while the ref sees the first press's write and ends closed.
    // Observed at region 24 with the pane closed, where an open pane paints —
    // at a zero-row window neither wiring paints anything.
    // 日本語
    // 1 回の stdin 読み込みで届いた 2 回の p は、同じ描画時のクロージャに対して実行される。
    // そのクロージャの `showPreview` は 2 キーとも連打前の値なので、クロージャを読むハンドラは同じ状態を
    // 2 回書き込み、ペインが開いたまま残ってしまう。一方 ref（useRef）は 1 回目の書き込みを見るので、最終的に閉じる。
    // 観測は、開いていれば描画される領域 24・ペイン閉じた状態で行う
    // （0 行の窓ではどちらの実装でも何も描画されないため）。
    // 【補足】React のクロージャは描画時点の state を捕まえるので、同じ描画サイクル内の連続イベントでは
    // 古い値を見る。最新値が必要な判定は useRef に持たせる、という React でよくある対策の検証。
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );
    expect(screen.queryByText(/Quick Preview/)).toBeNull();

    // 【補足】press() を 2 回呼ぶと間で再描画されてしまうので、1 つの act 内で同じハンドラを 2 回呼んで「連打」を再現する。
    await act(async () => {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler(baseKeyEvent({ name: 'p', sequence: 'p' }));
        handler(baseKeyEvent({ name: 'p', sequence: 'p' }));
      }
    });
    expect(screen.queryByText(/Quick Preview/)).toBeNull();
  });
});

// 【補足】select 画面で、各ペインや行が「払った（予算として計上した）行数」を超えて描画されないことを確認する。
describe('OpenTuiArenaDialog select pane charging', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('drops the agent stats segments its two-row charge cannot pay', async () => {
    // The select row is charged two physical rows (label + stats); the stats
    // run was the one run in the row not width-bounded, so a narrow terminal
    // wrapped it and the frame grew past the region. At width 40 the frame's
    // content is 30 columns: the status and duration segments paint, and the
    // diff-stat tail is dropped whole — a partial `+40` would paint `+4`, a
    // count that reads as the agent's real one.
    // 日本語
    // 選択行は物理 2 行（ラベル + 統計）として計上されている。統計の文字列は行内で唯一幅制限のない部分だったので、
    // 狭い端末では折り返して枠が領域からはみ出していた。幅 40 では枠の内側は 30 桁で、ステータスと所要時間は表示され、
    // diff 統計の末尾は丸ごと落とされる。中途半端に切ると `+40` が `+4` と表示され、本当の件数のように読めてしまうため。
    mocks.state.width = 40;
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={fourConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );

    const text = document.body.textContent ?? '';
    expect(text.includes('Done · 1.0s · 42 tokens')).toBe(true);
    expect(text.includes('+40')).toBe(false);
    expect(text.includes('+4')).toBe(false);
    expect(text.includes('42 tokens ·')).toBe(false);
  });

  it('clips each detailed-diff line to the one row its charge pays', async () => {
    // The pane is charged one row per painted line; an unclipped line wraps
    // and the frame grows past the region for every extra row. At width 40
    // the pane's lines own 28 columns (frame content 30, less the pane's
    // two-column margin), so a hundred-column line paints its first 28.
    // 日本語
    // ペインは描画する 1 行ごとに 1 行を計上している。切り詰めない行は折り返し、余分な行の分だけ枠が領域からはみ出す。
    // 幅 40 ではペインの各行が使えるのは 28 桁（枠の内側 30 からペインの左余白 2 桁を引く）なので、
    // 100 桁の行は先頭 28 桁だけが描画される。
    mocks.state.width = 40;
    const longLineManager = {
      getAgentStates: () => [
        {
          agentId: 'a1',
          model: { modelId: 'model-a1' },
          status: AgentStatus.COMPLETED,
          stats: { durationMs: 1000, outputTokens: 42 },
        },
      ],
      getResult: () => ({
        task: 'task',
        agents: [
          {
            agentId: 'a1',
            model: { modelId: 'model-a1' },
            approachSummary: 'did the thing',
            stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
            diffSummary: { additions: 1, deletions: 0, files: [] },
            diff: `+${'x'.repeat(99)}
-second line`,
          },
        ],
      }),
    };
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={{ getArenaManager: () => longLineManager } as unknown as Config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );

    await press('d');
    const text = document.body.textContent ?? '';
    expect(text.includes(`+${'x'.repeat(27)}`)).toBe(true);
    expect(text.includes('x'.repeat(28))).toBe(false);
    expect(text.includes('second line')).toBe(true);
  });

  it('charges the preview pane to the agent window', async () => {
    // Four agents exactly fill the twenty-row region (12 chrome + 4 × 2).
    // The preview pays five rows (margin, title, three runs), so the window
    // drops to floor((20 - 12 - 5) / 2) = 1 agent.
    // 日本語
    // 4 エージェントで 20 行の領域がちょうど埋まる（chrome 12 + 4 × 2）。プレビューは 5 行
    // （余白、タイトル、3 つの文字列ブロック）を払うので、窓は floor((20 - 12 - 5) / 2) = 1 エージェントに減る。
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={fourConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={20}
      />,
    );
    expect(screen.getByText('model-a0')).toBeTruthy();
    expect(screen.getByText('model-a3')).toBeTruthy();

    await press('p');
    expect(screen.getByText(/Quick Preview · model-a0/)).toBeTruthy();
    expect(screen.getByText('model-a0')).toBeTruthy();
    expect(screen.queryByText('model-a1')).toBeNull();
    expect(screen.queryByText('model-a3')).toBeNull();
  });

  it('clips the preview pane to the rows the region leaves', async () => {
    // The pane's rows were charged against the list window but the pane
    // itself painted unbounded: a long approachSummary grew the
    // unshrinkable frame past a sixteen-row region (12 chrome + 9 preview
    // rows into 16). The pane clips its runs to the region's leftover —
    // margin, title and two approach rows — and drops the runs that no
    // longer fit.
    // 日本語
    // ペインの行数は一覧の窓から差し引いていたが、ペイン自体は無制限に描画していた。
    // そのため長い approachSummary（エージェントの方針の要約）が、縮められない枠を 16 行の領域より
    // 大きくしていた（chrome 12 + プレビュー 9 行を 16 行に詰め込む）。現在はペインが領域の残り
    // （余白、タイトル、方針 2 行）に合わせて文字列を切り詰め、収まらない部分は描画しない。
    const longApproachManager = {
      getAgentStates: () =>
        [0, 1].map((i) => ({
          agentId: `a${i}`,
          model: { modelId: `model-a${i}` },
          status: AgentStatus.COMPLETED,
          stats: { durationMs: 1000, outputTokens: 42 },
        })),
      getResult: () => ({
        task: 'task',
        agents: [0, 1].map((i) => ({
          agentId: `a${i}`,
          model: { modelId: `model-a${i}` },
          approachSummary: 'w'.repeat(320),
          stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
          diffSummary: { additions: 1, deletions: 0, files: [] },
        })),
      }),
    };
    const longApproachConfig = {
      getArenaManager: () => longApproachManager,
    } as unknown as Config;
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={longApproachConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={16}
      />,
    );

    await press('p');
    expect(screen.getByText(/Quick Preview · model-a0/)).toBeTruthy();
    const text = document.body.textContent ?? '';
    // Two approach rows at the run's seventy-eight columns, not the five
    // rows the 320-column run wraps into unclipped.
    // 日本語
    // 方針は 78 桁で 2 行分。切り詰めなければ 320 桁の文字列は 5 行に折り返すが、そうはならない。
    expect(text.includes('w'.repeat(156))).toBe(true);
    expect(text.includes('w'.repeat(157))).toBe(false);
    // The leftover rows are spent on the approach; the files and metrics
    // runs stay unpainted rather than growing the frame past the region.
    // 日本語
    // 残りの行は方針の表示に使われる。ファイル一覧と指標（Metrics）の部分は、枠を領域より大きくするくらいなら描画しない。
    expect(screen.queryByText('Major files:')).toBeNull();
    expect(screen.queryByText('Metrics:')).toBeNull();
  });

  it('caps the detailed diff at the rows the region leaves and pays its chrome', async () => {
    // The diff pane pays its margin and title (2) plus as many lines as fit:
    // the list yields its zero-row floor, so six of forty lines paint with a
    // truncation marker, and no agent row does.
    // 日本語
    // diff ペインは余白とタイトル（2 行）に加えて、収まるだけの行を払う。一覧は最低 0 行まで縮むので、
    // 40 行のうち 6 行が省略マーカー付きで描画され、エージェント行は 1 つも描画されない。
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={fourConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={20}
      />,
    );

    await press('d');
    expect(screen.getByText(/Detailed Diff · model-a0/)).toBeTruthy();
    expect(screen.getByText('+line 4')).toBeTruthy();
    expect(screen.queryByText('+line 5')).toBeNull();
    expect(screen.getByText(/more rows than the region leaves/)).toBeTruthy();
    expect(screen.queryByText('model-a0')).toBeNull();
  });

  it('clips a config-supplied model label to the one row the start window charges', () => {
    // The start rows are charged one physical row each, but the renderer
    // word-wraps: an unclipped label paints a second row the window never
    // paid for. The label column is the frame's content (96 - 2 border - 4
    // padding) minus the checkbox's four, so a 120-column label keeps 85.
    // 日本語
    // start 画面の各行は物理 1 行として計上されているが、レンダラーは単語単位で折り返すので、
    // 切り詰めないラベルは窓が払っていない 2 行目を描画してしまう。ラベル欄の幅は枠の内側
    // （96 − 枠線 2 − 余白 4）からチェックボックスの 4 桁を引いたもので、120 桁のラベルは 85 桁が残る。
    // 【補足】ここでの「ラベル」は '[openai] ' 接頭辞（9 桁）込みの表示文字列。欄の幅 86 桁
    // （96 − 2 − 4 − 4）のうち、元の文字列から 85 桁（接頭辞 9 + L 76 個）を残し、最後の 1 桁に '…' を付ける。
    const longLabelConfig = {
      getArenaManager: () => ({
        getAgents: () => [],
      }),
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'openai',
      }),
      getAllConfiguredModels: () => [
        { authType: 'openai', id: 'm1', label: 'L'.repeat(120) },
      ],
    } as unknown as Config;
    render(
      <OpenTuiArenaDialog
        mode="start"
        config={longLabelConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );
    expect(screen.queryByText(/L{120}/)).toBeNull();
    expect(screen.getByText(/\[openai\] L{76}…/)).toBeTruthy();
  });

  it('refuses Space when the start window pays zero rows', async () => {
    // Region 8 pays the start chrome exactly, so the model window is zero
    // rows: no model paints, and Space must not check a row nothing painted
    // (Enter stays live — it only reads the checks already made, and reports
    // the too-few-models error).
    // 日本語
    // 領域 8 は start 画面の chrome をちょうど払うだけなので、モデルの窓は 0 行になる。どのモデルも描画されず、
    // 描画されていない行を Space でチェックしてはならない（Enter は有効なまま。Enter はすでに付いたチェックを
    // 読むだけで、モデル不足のエラーを報告する）。
    const twoModelConfig = {
      getArenaManager: () => ({ getAgents: () => [] }),
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'openai',
      }),
      getAllConfiguredModels: () => [
        { authType: 'openai', id: 'm1', label: 'model-1' },
        { authType: 'openai', id: 'm2', label: 'model-2' },
      ],
    } as unknown as Config;
    const { rerender } = render(
      <OpenTuiArenaDialog
        mode="start"
        config={twoModelConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={8}
      />,
    );

    expect(screen.queryByText(/model-1/)).toBeNull();
    await press('space');
    // The check state is invisible at a zero-row window, so the observable
    // is what a taller region paints after: a refused Space leaves the row
    // unchecked.
    // 日本語
    // 0 行の窓ではチェック状態は見えないので、より高い領域に描画し直した結果で観測する:
    // 拒否された Space なら行は未チェックのまま。
    rerender(
      <OpenTuiArenaDialog
        mode="start"
        config={twoModelConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );
    const text = document.body.textContent ?? '';
    expect(text.includes('[ ] [openai] model-1')).toBe(true);
    expect(text.includes('[x]')).toBe(false);
  });

  it('windows the start list, so Space only toggles a painted row', async () => {
    // Six models at a twelve-row region: the window pays four rows, and the
    // window follows the cursor down.
    // 日本語
    // 12 行の領域に 6 モデル: 窓は 4 行分を払い、カーソルを下へ動かすと窓が追従する。
    const sixModelConfig = {
      getArenaManager: () => ({
        getAgents: () => [],
      }),
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'openai',
      }),
      getAllConfiguredModels: () =>
        [0, 1, 2, 3, 4, 5].map((i) => ({
          authType: 'openai',
          id: `m${i}`,
          label: `model-${i}`,
        })),
    } as unknown as Config;
    render(
      <OpenTuiArenaDialog
        mode="start"
        config={sixModelConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={12}
      />,
    );
    expect(screen.queryByText(/model-5/)).toBeNull();
    for (let i = 0; i < 5; i++) await press('down');
    expect(screen.getByText(/\[openai\] model-5/)).toBeTruthy();
  });

  it('sheds the more-models guide rather than the model rows it would cost', async () => {
    // Two selectable models at a twelve-row region and an 80-column
    // terminal: the 88-column modelProviders URL wraps to two rows at the
    // frame's seventy-column content width, so the guide block costs four
    // rows. Paying it left the window zero rows — and because no key clears
    // the guide, Space and the arrows were refused forever and the dialog
    // could not start a session at all. The list is the interactive part, so
    // it keeps a one-row floor and the guide does not paint; one region row
    // more pays the guide's four rows and a model row together.
    // 日本語
    // 12 行の領域・80 桁の端末に選択可能なモデルが 2 つ。88 桁の modelProviders の URL は、
    // 枠の内側 70 桁で 2 行に折り返すので、案内ブロックは 4 行を要する。それを払うと窓は 0 行になり、
    // しかも案内を消すキーがないため、Space も矢印も永久に拒否され、セッションを一切開始できなかった。
    // 一覧は操作の要なので最低 1 行を確保し、案内は描画しない。領域があと 1 行あれば、
    // 案内の 4 行とモデル 1 行を同時に払える。
    mocks.state.width = 80;
    const start = (availableTerminalHeight: number) => (
      <OpenTuiArenaDialog
        mode="start"
        config={twoModelStartConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={availableTerminalHeight}
      />
    );
    const { rerender } = render(start(12));
    expect(screen.queryByText(/modelProviders guide/)).toBeNull();
    expect(screen.getByText(/\[openai\] model-1/)).toBeTruthy();
    await press('space');
    expect(
      (document.body.textContent ?? '').includes('[x] [openai] model-1'),
    ).toBe(true);
    rerender(start(13));
    expect(screen.getByText(/modelProviders guide/)).toBeTruthy();
    expect(screen.getByText(/\[openai\] model-1/)).toBeTruthy();
  });

  it('clears the start error on the next key, so a premature Enter cannot wedge the list', async () => {
    // Two models at a twelve-row region leave the model window one row.
    // Enter with fewer than two checks arms the error, whose two rows then
    // zero the window — and the zero-row refusal keeps Space off the only
    // rows that could satisfy the message, while nothing cleared the flag:
    // the dialog showed the error with no key able to resolve it. The next
    // key clears the error, the window comes back, and the list reaches the
    // two checks Enter asks for.
    // 日本語
    // 12 行の領域に 2 モデルだとモデルの窓は 1 行。チェックが 2 つ未満で Enter を押すとエラーが出て、
    // その 2 行が窓を 0 行にする。0 行時の拒否により、エラーを解消できる唯一の行に Space が届かず、
    // しかもエラーフラグを消すものがなかった。つまりエラーを表示したまま、どのキーでも解決できなかった。
    // 現在は次のキーでエラーが消え、窓が戻り、Enter が求める 2 つのチェックを付けられる。
    const onFillInput = vi.fn();
    render(
      <OpenTuiArenaDialog
        mode="start"
        config={twoModelStartConfig}
        onClose={() => {}}
        notify={() => {}}
        onFillInput={onFillInput}
        availableTerminalHeight={12}
      />,
    );

    await press('return'); // arms the error; the window drops to zero rows （エラーを出す。窓は 0 行に落ちる）
    expect(screen.getByText(/Please select at least 2 models/)).toBeTruthy();
    await press('down'); // clears the error; this stale closure refuses the move （エラーを消す。この古いクロージャは移動を拒否する）
    await press('space'); // checks the painted first row （描画された先頭行をチェックする）
    await press('down');
    await press('space'); // checks the second row （2 行目をチェックする）
    await press('return');
    // 【補足】onFillInput は「確定したコマンドを入力欄に流し込む」コールバック。ダイアログ自身は Arena を開始せず、
    // `/arena start --models ...` コマンドを組み立てて入力欄に入れる。
    expect(onFillInput).toHaveBeenCalledWith(
      '/arena start --models openai:m1,openai:m2 ',
    );
  });

  it('charges the start hint runs the rows they wrap into at the frame width', () => {
    // At width 80 the frame's content is seventy columns, so the 88-column
    // modelProviders URL wraps into two rows and the hint block costs four.
    // At a thirteen-row region the measured charge leaves the window exactly
    // one model row; a flat row per run would leave two and paint a row the
    // unshrinkable frame has no space for.
    // 日本語
    // 幅 80 では枠の内側は 70 桁なので、88 桁の modelProviders の URL は 2 行に折り返し、ヒント部分は 4 行を要する。
    // 13 行の領域では、測定した計上によって窓にちょうど 1 モデル行が残る。文字列 1 つにつき 1 行の固定計上だと
    // 2 行が残ってしまい、縮められない枠に置き場のない行を描画することになる。
    mocks.state.width = 80;
    render(
      <OpenTuiArenaDialog
        mode="start"
        config={twoModelStartConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={13}
      />,
    );
    expect(
      screen.getByText(
        'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/#modelproviders',
      ),
    ).toBeTruthy();
    expect(screen.getByText(/\[openai\] model-1/)).toBeTruthy();
    expect(screen.queryByText(/model-2/)).toBeNull();
  });

  it('sanitizes the preview and detailed-diff runs before they are measured and painted', async () => {
    // clipAgentPreview built, measured and painted its runs without
    // sanitizeTerminalLine while the sibling external runs in this file all
    // carry it: an approachSummary with a tab (measured zero columns, so the
    // clip kept a prefix that paints past its row budget) and a git-derived
    // path with a bidi override reached the terminal raw, and the diff
    // pane's title — the same externally-derived shape — painted raw too.
    // 日本語
    // clipAgentPreview は、このファイルの他の外部由来の文字列がすべて sanitizeTerminalLine を通しているのに、
    // それを通さずに文字列を作成・測定・描画していた。そのため、タブを含む approachSummary
    // （タブは 0 桁と測定されるので、切り詰めた結果が行予算を超えて描画される）や、bidi 制御文字
    // （文字の表示方向を反転させる Unicode 制御文字）を含む git 由来のパスがそのまま端末に届き、
    // 同じく外部由来の diff ペインのタイトルもそのまま描画されていた。
    // 【補足】制御文字（\x07 = BEL など）や bidi 制御文字は、端末表示の崩れや表示を偽装する攻撃に使われうるため、
    // 外部（LLM 出力や git）由来の文字列は必ず無害化（sanitize）してから描画する。
    const dirtyApproach = 'a\tb'.repeat(60);
    const dirtyPath = 'src/\u202Etnp.ts';
    const dirtyModel = 'model-\x07a1';
    const dirtyManager = {
      getAgentStates: () => [
        {
          agentId: 'a1',
          model: { modelId: dirtyModel },
          status: AgentStatus.COMPLETED,
          stats: { durationMs: 1000, outputTokens: 42 },
        },
      ],
      getResult: () => ({
        task: 'task',
        agents: [
          {
            agentId: 'a1',
            model: { modelId: dirtyModel },
            approachSummary: dirtyApproach,
            stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
            diffSummary: {
              additions: 1,
              deletions: 0,
              files: [{ path: dirtyPath, additions: 1, deletions: 0 }],
            },
            diff: '+x',
          },
        ],
      }),
    };
    const dirtyConfig = {
      getArenaManager: () => dirtyManager,
    } as unknown as Config;
    const view = (availableTerminalHeight: number) => (
      <OpenTuiArenaDialog
        mode="select"
        config={dirtyConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={availableTerminalHeight}
      />
    );
    const { rerender } = render(view(16));

    await press('p');
    // The title and the approach run are sanitized before they are measured:
    // the clip pays at most the two rows the region left the run, and no
    // control or bidi byte reaches the screen. (Read the frame text, not
    // getByText: a string matcher is compared un-normalized, so a clip that
    // ends on a space could never match.)
    // 日本語
    // タイトルと方針の文字列は測定前に無害化される: 切り詰めは領域が残した最大 2 行分しか払わず、
    // 制御文字や bidi 文字は画面に届かない。（getByText ではなく枠全体のテキストを読む。
    // 文字列マッチャーは正規化前の値と比較するので、空白で終わる切り詰め結果とは一致しえないため。）
    expect(screen.getByText('Quick Preview · model-a1')).toBeTruthy();
    const sanitizedApproach = sanitizeTerminalLine(dirtyApproach);
    const clippedApproach = clipToRows(sanitizedApproach, 78, 2);
    const painted = () => document.body.textContent ?? '';
    expect(painted()).toContain(clippedApproach);
    expect(painted()).not.toContain(sanitizedApproach);
    expect(painted()).not.toContain('\t');
    expect(painted()).not.toContain('\x07');
    expect(painted()).not.toContain('\u202E');

    // A taller region leaves the files run a row: the git-derived path is
    // stripped the same way.
    // 日本語
    // より高い領域ではファイル一覧に 1 行が割り当てられる: git 由来のパスも同様に無害化される。
    rerender(view(24));
    expect(screen.getByText('src/tnp.ts')).toBeTruthy();
    expect(painted()).not.toContain('\t');
    expect(painted()).not.toContain('\x07');
    expect(painted()).not.toContain('\u202E');

    // The detailed-diff pane's title is the same externally-derived shape.
    // 詳細 diff ペインのタイトルも同じく外部由来の文字列。
    await press('p'); // close the preview so the diff pane may open （プレビューを閉じて diff ペインを開けるようにする）
    await press('d');
    expect(screen.getByText('Detailed Diff · model-a1')).toBeTruthy();
    expect(painted()).not.toContain('\t');
    expect(painted()).not.toContain('\x07');
    expect(painted()).not.toContain('\u202E');
  });

  it('charges the detailed-diff title the rows it wraps into, like the preview title', async () => {
    // The diff pane paid its margin and title a flat two rows while the
    // sibling preview title measures its own wrap: at width 40 the pane's
    // content is thirty columns, so a thirty-column model id wraps the title
    // into two rows, and the flat charge grants one diff line the region
    // cannot pay.
    // 日本語
    // diff ペインは余白とタイトルを固定で 2 行と計上していたが、兄弟のプレビュータイトルは自身の折り返しを測っていた。
    // 幅 40 ではペインの内側は 30 桁なので、30 桁のモデル id があるとタイトルは 2 行に折り返し、
    // 固定の計上では領域が払えない diff 行を 1 行余分に与えてしまっていた。
    mocks.state.width = 40;
    const longIdManager = {
      getAgentStates: () => [
        {
          agentId: 'a1',
          model: { modelId: 'm'.repeat(30) },
          status: AgentStatus.COMPLETED,
          stats: { durationMs: 1000, outputTokens: 42 },
        },
      ],
      getResult: () => ({
        task: 'task',
        agents: [
          {
            agentId: 'a1',
            model: { modelId: 'm'.repeat(30) },
            approachSummary: 'did the thing',
            stats: { outputTokens: 42, durationMs: 1000, toolCalls: 1 },
            diffSummary: { additions: 40, deletions: 0, files: [] },
            diff: Array.from({ length: 40 }, (_, l) => `+line ${l}`).join('\n'),
          },
        ],
      }),
    };
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={{ getArenaManager: () => longIdManager } as unknown as Config}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={20}
      />,
    );

    await press('d');
    expect(screen.getByText('+line 3')).toBeTruthy();
    expect(screen.queryByText('+line 4')).toBeNull();
    // The marker is a diff line, clipped to the pane's 28 columns here.
    // 省略マーカーも diff の 1 行として扱われ、ここではペインの 28 桁に切り詰められる。
    expect(screen.getByText(/more rows than/)).toBeTruthy();
  });

  it('does not paint a detailed-diff pane the region cannot pay', async () => {
    // At width 40 the pane's content is thirty columns, so a sixteen-column
    // model id wraps the title into two rows and the pane costs three. A
    // fourteen-row region leaves two: the pane used to paint its margin and
    // title unconditionally while lineBudget and agentWindowRows clamped the
    // deficit away with Math.max(0, …), so the unshrinkable frame painted
    // fifteen rows into fourteen — the highlighted agent row vanished under a
    // title over zero diff lines. Affordability is now decided before the
    // pane paints, matching the sibling preview pane's rule that a budget
    // which cannot pay the chrome paints nothing.
    // 日本語
    // 幅 40 ではペインの内側は 30 桁なので、16 桁のモデル id でタイトルが 2 行に折り返し、ペインは 3 行を要する。
    // 14 行の領域では 2 行しか残らない。以前はペインが余白とタイトルを無条件に描画し、lineBudget と
    // agentWindowRows は Math.max(0, …) で不足分を握りつぶしていたので、縮められない枠が 14 行の領域に
    // 15 行を描画していた。その結果、ハイライト中のエージェント行が 0 行の diff のタイトルの下に消えていた。
    // 現在はペインを描画する前に払えるかどうかを判定する。これは「chrome を払えない予算なら何も描画しない」
    // という兄弟のプレビューペインのルールと揃えたもの。
    mocks.state.width = 40;
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={wrappedTitleConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={14}
      />,
    );

    await press('d');
    expect(screen.queryByText(/Detailed Diff/)).toBeNull();
    expect(screen.getByText('qwen3-coder-plus')).toBeTruthy();
  });

  it('drops a detailed-diff pane the shrunken region can no longer pay', async () => {
    // showDetailedDiff is component state and survives a resize, and nothing
    // re-checked affordability, so a pane opened at a tall region kept
    // painting its margin and title after the terminal shrank below what it
    // costs — the same overflow, reached without a narrow terminal.
    // 日本語
    // showDetailedDiff はコンポーネントの状態なのでリサイズ後も残り、払えるかどうかを再確認するものもなかった。
    // そのため高い領域で開いたペインは、端末がその必要行数より小さく縮んだ後も余白とタイトルを描画し続けた。
    // 狭い端末でなくても同じはみ出しが起きていた。
    mocks.state.width = 40;
    const { rerender } = render(
      <OpenTuiArenaDialog
        mode="select"
        config={wrappedTitleConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={24}
      />,
    );

    await press('d');
    expect(screen.getByText(/Detailed Diff · qwen3-coder-plus/)).toBeTruthy();

    rerender(
      <OpenTuiArenaDialog
        mode="select"
        config={wrappedTitleConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={14}
      />,
    );
    expect(screen.queryByText(/Detailed Diff/)).toBeNull();
    expect(screen.getByText('qwen3-coder-plus')).toBeTruthy();

    // The stranded-open flag still clears, so the pane is not wedged.
    // 取り残された「開いている」フラグもちゃんと消せるので、ペインが固まったままにはならない。
    await press('d');
    await press('d');
    expect(screen.queryByText(/Detailed Diff/)).toBeNull();
  });

  it('keeps the select prompt inside the row the chrome count pays for', () => {
    // The prompt is thirty-three columns and the frame's content is thirty at
    // width 40, so an unclipped prompt wrapped onto a second row the flat
    // twelve-row charge never paid for: the real chrome is thirteen, the
    // budget still leaves the one agent row it charged for, and the
    // unshrinkable frame paints fifteen rows into a fourteen-row region —
    // losing its bottom border and pushing the hint row past the region. The
    // task line above it and the frame's own hint already clip for exactly
    // this reason.
    // 日本語
    // プロンプトは 33 桁で、幅 40 での枠の内側は 30 桁。そのため切り詰めないプロンプトは、固定 12 行の計上が
    // 払っていない 2 行目に折り返していた。実際の chrome は 13 行なのに、予算は計上済みの 1 エージェント行を残すので、
    // 縮められない枠は 14 行の領域に 15 行を描画し、下枠線を失ってヒント行が領域の外に押し出されていた。
    // その上のタスク行と枠自身のヒントは、まさにこの理由ですでに切り詰めている。
    mocks.state.width = 40;
    render(
      <OpenTuiArenaDialog
        mode="select"
        config={wrappedTitleConfig}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={14}
      />,
    );

    const prompt = screen.getByText(/^Select a winner/);
    expect(prompt.textContent).not.toBe('Select a winner to apply changes:');
    expect(getCachedStringWidth(prompt.textContent ?? '')).toBeLessThanOrEqual(
      30,
    );
    expect(screen.getByText('qwen3-coder-plus')).toBeTruthy();
  });
});
