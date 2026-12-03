/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import type { BackgroundApproval, Config } from '@qwen-code/qwen-code-core';
import { LiveAgentPanel } from './LiveAgentPanel.js';
import {
  BackgroundTaskViewActionsContext,
  BackgroundTaskViewStateContext,
  type BackgroundTaskViewActions,
} from '../../contexts/BackgroundTaskViewContext.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import type {
  AgentDialogEntry,
  DialogEntry,
} from '../../hooks/useBackgroundTaskView.js';

// 【補足】このファイルの役割:
// - ./LiveAgentPanel.tsx（入力欄の下に常時表示される「実行中サブエージェント一覧」パネル）の描画テスト。
// - パネルは React Context から状態を受け取るので、renderPanel() で 3 つの Provider
//   （ConfigContext / BackgroundTaskViewActionsContext / BackgroundTaskViewStateContext）で包んで描画する。
// - パネルは 1 秒ごとのタイマー（setInterval）で経過時間を更新し、そのたびにレジストリ
//   （BackgroundTaskRegistry）から最新の活動履歴を取り直す。テストでは vi.useFakeTimers() で
//   時計を偽物に差し替え、vi.advanceTimersByTime() で時間を進めてこの挙動を確かめる。
// - 主な検証観点: 表示/非表示の条件、行の内容（状態アイコン・経過時間・トークン数・承認待ち）、
//   行数上限によるウィンドウ処理、終了後 8 秒で消える仕組み、レジストリとスナップショットの整合、
//   ANSI エスケープ（端末制御コード）の無害化、ネストしたサブエージェントのツリー表示。
//
// 【補足】agentEntry / shellEntry は一覧項目を作るテスト用ファクトリ（overrides で一部だけ上書き）。

function agentEntry(
  overrides: Partial<AgentDialogEntry> = {},
): AgentDialogEntry {
  return {
    kind: 'agent',
    agentId: 'a',
    description: 'desc',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    ...overrides,
  } as AgentDialogEntry;
}

function shellEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'shell',
    shellId: 'bg_x',
    command: 'sleep 60',
    cwd: '/tmp',
    status: 'running',
    startTime: 0,
    outputPath: '/tmp/x.out',
    abortController: new AbortController(),
    ...overrides,
  } as DialogEntry;
}

function renderPanel(
  options: {
    entries: readonly DialogEntry[];
    dialogOpen?: boolean;
    width?: number;
    maxRows?: number;
    /**
     * Stub Config supplying a `getBackgroundTaskRegistry()` for the
     * panel's per-tick live re-pull. Omit when the test cares only
     * about the snapshot path (panel falls back gracefully).
     *
     * 日本語
     * パネルが tick（1 秒ごと）にライブの値を取り直すための `getBackgroundTaskRegistry()` を
     * 提供するスタブ Config。スナップショット経路だけを見たいテストでは省略する
     * （その場合パネルは問題なくスナップショットにフォールバックする）。
     */
    config?: Config;
    livePanelFocused?: boolean;
    actions?: Partial<BackgroundTaskViewActions>;
  } = { entries: [] },
) {
  const state = {
    entries: options.entries,
    selectedIndex: 0,
    dialogMode: options.dialogOpen ? ('list' as const) : ('closed' as const),
    dialogOpen: Boolean(options.dialogOpen),
    autoOpened: false,
    pillFocused: false,
    livePanelFocused: Boolean(options.livePanelFocused),
    livePanelSelectedIndex: 0,
  };
  const actions = {
    moveSelectionUp: () => false,
    moveSelectionDown: () => false,
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    enterDetail: vi.fn(),
    exitDetail: vi.fn(),
    cancelSelected: vi.fn(),
    resumeSelected: async () => {},
    enterDetailFromPanel: vi.fn(),
    setPillFocused: vi.fn(),
    setLivePanelFocused: vi.fn(),
    setLivePanelSelectedIndex: vi.fn(),
    setSelectedIndex: vi.fn(),
    ...options.actions,
  } as BackgroundTaskViewActions;
  // Wrap render() in act() so the panel's mount-time effect (the
  // 1s wall-clock interval) is flushed inside React's scheduler boundary
  // — silences the "update inside a test was not wrapped in act"
  // warning ink-testing-library otherwise leaks for every render.
  //
  // 日本語
  // render() を act() で包み、パネルのマウント時の effect（1 秒間隔の壁時計タイマー）を
  // React のスケジューラ境界の内側で確定させる。こうしないと ink-testing-library が描画のたびに
  // 「テスト内の更新が act で包まれていない」という警告を漏らす。
  // 【補足】`let result!:` の `!` は確定代入アサーション（definite assignment assertion）。
  // act のコールバック内で代入されることをコンパイラに伝え、「未代入のまま使用」エラーを抑える。
  let result!: ReturnType<typeof render>;
  act(() => {
    result = render(
      <ConfigContext.Provider value={options.config}>
        <BackgroundTaskViewActionsContext.Provider value={actions}>
          <BackgroundTaskViewStateContext.Provider value={state}>
            <LiveAgentPanel width={options.width} maxRows={options.maxRows} />
          </BackgroundTaskViewStateContext.Provider>
        </BackgroundTaskViewActionsContext.Provider>
      </ConfigContext.Provider>,
    );
  });
  return result;
}

/**
 * Build a stub Config exposing only `getBackgroundTaskRegistry` — the
 * one method the panel calls. Returning a Map-backed registry whose
 * `get` reads from the live store lets a test mutate `recentActivities`
 * after render and observe the panel pick up the new value on the next
 * tick (the actual production behavior we want to lock in).
 *
 * 日本語
 * パネルが呼ぶ唯一のメソッドである `getBackgroundTaskRegistry` だけを公開するスタブ Config を作る。
 * `get` がライブのストア（Map）から読むレジストリを返すので、テストは描画後に `recentActivities` を
 * 書き換え、次の tick でパネルが新しい値を拾うことを観察できる（これこそ固定したい本番の振る舞い）。
 * 【補足】戻り値の store をテスト側で書き換えることで「レジストリ上の値が変わった」状況を再現する。
 */
function makeRegistryConfig(agents: readonly AgentDialogEntry[]): {
  config: Config;
  store: Map<string, AgentDialogEntry>;
} {
  const store = new Map<string, AgentDialogEntry>();
  for (const a of agents) store.set(a.agentId, a);
  const config = {
    getBackgroundTaskRegistry: () => ({
      get: (id: string) => store.get(id),
    }),
  } as unknown as Config;
  return { config, store };
}

describe('<LiveAgentPanel />', () => {
  // 【補足】各テストの前に偽タイマーを有効化し、現在時刻を 0（1970-01-01）に固定する。
  // これにより startTime: -5_000 なら「5 秒前」と決定的に計算できる。後処理で本物のタイマーに戻す。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】以下 3 件: エージェントがいない／シェルのみ／ダイアログ表示中（同じ一覧の二重表示を避ける）ならパネルは何も描かない。
  it('hides when there are no agent entries', () => {
    const { lastFrame } = renderPanel({ entries: [] });
    expect(lastFrame() ?? '').toBe('');
  });

  it('hides when only non-agent entries exist (shell-only)', () => {
    const { lastFrame } = renderPanel({ entries: [shellEntry()] });
    expect(lastFrame() ?? '').toBe('');
  });

  it('hides when the background dialog is open (avoids duplicate roster)', () => {
    const { lastFrame } = renderPanel({
      entries: [agentEntry({ subagentType: 'researcher' })],
      dialogOpen: true,
    });
    expect(lastFrame() ?? '').toBe('');
  });

  // 【補足】基本形: 「main」ヘッダーと、実行中エージェント 1 行（種別・説明・最新活動・経過時間）を描く。
  it('renders header and a single running agent row', () => {
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'a-1',
          subagentType: 'researcher',
          description: 'researcher: scan repo for TODO markers',
          startTime: -5_000, // 5s ago at fake-time 0 （偽の時刻 0 から見て 5 秒前）
          recentActivities: [
            { name: 'Glob', description: '**/*.ts', at: -1000 },
          ],
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('main');
    expect(frame).toContain('researcher');
    expect(frame).toContain('scan repo for TODO markers');
    // Latest activity is rendered next to the row, with elapsed time.
    // 最新の活動（ツール呼び出し）が経過時間とともに行の横に表示される。
    expect(frame).toContain('Glob');
    expect(frame).toContain('5s');
  });

  it('shows the newest inline approval instead of the latest activity', () => {
    // A parallel batch keeps starting calls after the one that asked, so
    // the latest activity is not the call the agent is waiting on.
    // 並列実行のバッチでは、承認を求めた呼び出しの後にも別の呼び出しが始まり続けるので、
    // 「最新の活動」はエージェントが承認を待っている呼び出しとは限らない。
    // 【補足】そのため、承認待ち（inlineApprovals）があれば最新活動ではなく、承認待ちのうち最新の 1 件
    // （'general' in settings）を表示する。より古い承認（previous.txt）や最新活動（plain.txt）は出さない。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'a-wait',
          description: 'modec probe',
          isBackgrounded: false,
          recentActivities: [
            {
              name: 'grep_search',
              description: "'general' in settings",
              at: 1,
            },
            { name: 'grep_search', description: "'world' in plain.txt", at: 2 },
          ],
          inlineApprovals: [
            {
              callId: 'earlier',
              name: 'grep_search',
              description: "'earlier' in previous.txt",
              at: 0,
            },
            {
              callId: 'c1',
              name: 'grep_search',
              description: "'general' in settings",
              at: 1,
            },
          ],
        }),
      ],
      width: 160,
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('needs approval');
    expect(frame).toContain("Grep 'general' in settings");
    expect(frame).not.toContain('previous.txt');
    expect(frame).not.toContain('plain.txt');
  });

  // 【補足】80 桁の狭い端末でも、長い説明文より「⚠ needs approval」と経過時間・トークン数を優先して残す
  // （説明文の末尾 multi-workspace runtime は切り詰められて見えなくなる）。
  it('keeps the approval status visible before long task text at 80 columns', () => {
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'a-narrow',
          description:
            'Check authorization and deployment docs for the new multi-workspace runtime',
          subagentType: 'authorization-and-deployment-review-specialist',
          startTime: -11_000,
          stats: {
            totalTokens: 5,
            outputTokens: 5,
            toolUses: 1,
            durationMs: 11_000,
          },
          inlineApprovals: [
            {
              callId: 'c1',
              name: 'grep_search',
              description: 'settings',
              at: 1,
            },
          ],
        }),
      ],
      width: 80,
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('⚠ needs approval');
    expect(frame).toContain('▶ 11s · 5 tokens');
    expect(frame).not.toContain('multi-workspace runtime');
  });

  // 【補足】バックグラウンドのエージェントが抱える承認待ち（pendingApprovals）は、ダイアログが提示するのと同じ
  // 「最も古い 1 件」（rm -rf tmp）を表示する。内部ツール名 run_shell_command は表示名 Shell に変換される。
  it('shows the oldest parked background approval presented by the dialog', () => {
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'a-parked',
          description: 'bg probe',
          recentActivities: [{ name: 'Glob', description: '**/*.ts', at: 2 }],
          pendingApprovals: [
            {
              callId: 'c1',
              name: 'run_shell_command',
              description: 'rm -rf tmp',
              at: 1,
            } as unknown as BackgroundApproval,
            {
              callId: 'c2',
              name: 'grep_search',
              description: 'later.txt',
              at: 2,
            } as unknown as BackgroundApproval,
          ],
        }),
      ],
      width: 160,
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('needs approval');
    expect(frame).toContain('Shell rm -rf tmp');
    expect(frame).not.toContain('later.txt');
    expect(frame).not.toContain('**/*.ts');
  });

  it('elides the default `general-purpose` subagent type from the row', () => {
    // The DEFAULT_BUILTIN_SUBAGENT_TYPE elision suppresses the
    // redundant `general-purpose: ` prefix on rows where the type
    // adds no identity beyond the description. A future regression
    // that flipped the comparison (or hard-coded the wrong literal)
    // would silently re-introduce the prefix without failing
    // existing cases.
    //
    // 日本語
    // DEFAULT_BUILTIN_SUBAGENT_TYPE（既定の組み込みサブエージェント種別）の省略処理は、種別が説明文以上の
    // 識別情報を持たない行で、冗長な `general-purpose: ` 接頭辞を出さないようにするもの。将来の変更で
    // 比較が反転したり（あるいは誤った文字列を直書きしたり）すると、既存のケースを落とさないまま
    // 接頭辞が黙って復活してしまうので、それを検出するためのテスト。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'gp-1',
          subagentType: 'general-purpose',
          description: 'investigate the change in component layer',
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('investigate the change');
    expect(frame).not.toContain('general-purpose:');
  });

  it('truncates the description tail when the panel width is too narrow', () => {
    // The width prop is plumbed all the way down to the row's outer
    // Box; without exercising a narrow case the truncation behavior
    // (left flex-shrink + truncate-end) is uncovered. Anchor the
    // test on the right-pinned tail (` · Ns`) which must remain
    // visible regardless of how aggressive the truncation gets.
    //
    // 日本語
    // width prop は行の外側の Box まで受け渡されている。幅が狭いケースを実行しないと、切り詰め処理
    // （左側の flex-shrink ＋末尾の truncate-end）が未検証のままになる。どれほど強く切り詰められても
    // 見えていなければならない右端固定の末尾（` · Ns`）を基準に検証する。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'narrow-1',
          subagentType: 'researcher',
          description:
            'researcher: scan the entire repository for occurrences of TODO and FIXME markers and triage them by area',
          startTime: -3_000,
        }),
      ],
      width: 50,
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('…');
    // Right column still intact at the tail.
    // 右側の列（経過時間）は末尾に残っている。
    expect(frame).toContain('▶ 3s');
  });

  it('clears the 1s tick interval when unmounted with live work in flight', () => {
    // The closest existing case (`tears the 1s tick down when the
    // bg-tasks dialog opens`) short-circuits BEFORE the interval is
    // ever scheduled. This case mounts with a running agent — the
    // interval IS scheduled — and asserts unmount tears it down so
    // setNow can't fire on a discarded fiber.
    //
    // 日本語
    // 最も近い既存ケース（`tears the 1s tick down when the bg-tasks dialog opens`）は、タイマーが
    // 設定される前に処理が打ち切られる。このケースは実行中のエージェントでマウントするのでタイマーが
    // 実際に設定され、アンマウント時にそれが解除されることを確認する。解除されないと、破棄済みの
    // fiber（React の内部の描画単位）に対して setNow が発火してしまう。
    // 【補足】vi.spyOn で setInterval / clearInterval を監視（スパイ）し、設定されたタイマー ID が
    // すべて clearInterval に渡されたかを調べる。最後に mockRestore で元に戻す。
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const running = agentEntry({
      agentId: 'unmount-1',
      subagentType: 'researcher',
      description: 'researcher: investigate',
      startTime: -1_000,
    });
    const { config } = makeRegistryConfig([running]);
    const { unmount } = renderPanel({ entries: [running], config });
    // Interval scheduled because there's running work.
    // 実行中の作業があるのでタイマーが設定されている。
    expect(setIntervalSpy).toHaveBeenCalled();
    const intervalIdsBefore = setIntervalSpy.mock.results
      .map((r) => r.value)
      .filter(Boolean);
    act(() => unmount());
    // Each interval the panel scheduled should be cleared on unmount.
    // パネルが設定した各タイマーは、アンマウント時に解除されているはず。
    for (const id of intervalIdsBefore) {
      expect(clearIntervalSpy).toHaveBeenCalledWith(id);
    }
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it('maps internal tool names to user-facing display names in the activity field', () => {
    // `recentActivities[].name` carries the internal tool name from
    // AgentToolCallEvent (e.g. `run_shell_command`, `glob`). Without
    // mapping through ToolDisplayNames the panel would surface those
    // raw identifiers while BackgroundTasksDialog shows `Shell` /
    // `Glob` — vocabulary drift between two views of the same data.
    //
    // 日本語
    // `recentActivities[].name` には AgentToolCallEvent 由来の内部ツール名（例: `run_shell_command`、`glob`）が
    // 入っている。ToolDisplayNames を通して変換しないと、BackgroundTasksDialog が `Shell` / `Glob` と
    // 表示するのに対しパネルは生の識別子を出してしまい、同じデータの 2 つの表示で用語が食い違う。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'shell-1',
          subagentType: 'researcher',
          description: 'researcher: scan repo',
          recentActivities: [
            { name: 'run_shell_command', description: 'rg TODO', at: 0 },
          ],
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Shell');
    expect(frame).not.toContain('run_shell_command');
  });

  it('renders elapsed + token count for completed agents with stats', () => {
    // Locks in the cost-visibility win the panel is partly motivated
    // by — completed entries should surface `▶ Ns · Nk tokens`. Using
    // a completed entry (rather than running) so the assertion is
    // stable against the running-tally heuristic.
    //
    // 日本語
    // パネルを作った動機の 1 つである「コストの見える化」を固定する。完了したエントリは
    // `▶ Ns · Nk tokens` を表示すべき。実行中ではなく完了済みのエントリを使うのは、
    // 実行中の集計の推定処理（heuristic）に左右されず安定して検証するため。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'done-1',
          subagentType: 'researcher',
          description: 'researcher: investigate',
          status: 'completed',
          startTime: -12_000,
          endTime: 0,
          stats: {
            totalTokens: 2400,
            outputTokens: 800,
            toolUses: 5,
            durationMs: 12_000,
          },
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('12s');
    expect(frame).toContain('800 tokens');
  });

  // 【補足】一時停止中のエージェントは ⏸ 記号で描かれる。
  it('renders paused agents with the paused glyph', () => {
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'paused-1',
          subagentType: 'researcher',
          description: 'researcher: paused waiting on resume',
          status: 'paused',
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('main');
    expect(frame).toContain('⏸');
  });

  it.each([
    ['paused', '⏸'],
    ['failed', '✖'],
    ['cancelled', '✖'],
  ] as const)('renders the %s status with the %s glyph', (status, glyph) => {
    // Status routing is otherwise uncovered for paused / failed /
    // cancelled — a future regression that flattened the switch
    // would slip past the existing running / completed cases.
    //
    // 日本語
    // それ以外では paused / failed / cancelled の状態ごとの振り分けが未検証。将来 switch が平坦化される
    // ような退行が起きても、既存の running / completed のケースだけでは見逃してしまう。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: `${status}-1`,
          subagentType: 'researcher',
          description: 'researcher: status routing fixture',
          status,
          // paused entries don't carry an endTime; failed / cancelled do.
          // paused には endTime がなく、failed / cancelled にはある。
          endTime: status === 'paused' ? undefined : 0,
        }),
      ],
    });
    expect(lastFrame() ?? '').toContain(glyph);
  });

  it('strips the subagentType: prefix from the description case-insensitively', () => {
    // `descriptionWithoutPrefix` lowercases both sides — the existing
    // tests only feed lowercase prefixes, so a future revert to
    // strict `startsWith` would silently re-introduce
    // `Researcher: Researcher: …` double-prefix on capitalised inputs.
    //
    // 日本語
    // `descriptionWithoutPrefix` は両辺を小文字化して比較する。既存のテストは小文字の接頭辞しか与えていない
    // ので、将来厳密な `startsWith` に戻されると、大文字始まりの入力で `Researcher: Researcher: …` という
    // 接頭辞の二重表示が黙って復活してしまう。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'cap-1',
          subagentType: 'researcher',
          description: 'Researcher: cap-mismatch description',
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    // The prefix MUST have been stripped — the descriptive tail
    // should appear exactly once, with no leading "Researcher: ".
    // 接頭辞は必ず取り除かれていること。説明の本体はちょうど 1 回だけ、先頭の "Researcher: " なしで表示される。
    expect(frame).toContain('cap-mismatch description');
    expect(frame).not.toContain('Researcher: cap-mismatch');
  });

  it('does NOT surface a flavor marker on foreground agents', () => {
    // Foreground vs background distinction stays with BackgroundTasksDialog
    // (where cancel semantics differ); the panel reads as a glance roster
    // and the marker added more confusion than signal.
    // フォアグラウンド/バックグラウンドの区別は BackgroundTasksDialog（キャンセル時の意味が異なる場所）に任せる。
    // パネルは一目で見るための一覧であり、印（marker）を付けても有益な情報より混乱の方が大きかった。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'fg-1',
          subagentType: 'editor',
          description: 'editor: tighten import order',
          isBackgrounded: false,
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    // Neither the legacy `[in turn]` (pre-rename) nor the current
    // `[blocking]` (BackgroundTasksDialog convention) should bleed
    // into the glance panel — only the dialog surfaces the flavor
    // distinction, where the cancel semantics warrant it.
    // 旧名の `[in turn]`（改名前）も、現在の `[blocking]`（BackgroundTasksDialog の表記）も
    // 一目用のパネルには漏れ出してはならない。この区別はキャンセルの意味上それが必要なダイアログだけが表示する。
    expect(frame).not.toContain('[in turn]');
    expect(frame).not.toContain('[blocking]');
    expect(frame).toContain('editor');
    expect(frame).toContain('tighten import order');
  });

  it('windows from the tail when entries exceed maxRows', () => {
    // Entries arrive newest-first from `useBackgroundTaskView`. The
    // panel reverses internally so it can window from the tail in
    // launch order, with the newest row sitting closest to the
    // composer.
    //
    // 日本語
    // エントリは `useBackgroundTaskView` から新しい順に届く。パネルは内部で順序を反転し、起動順に並べた
    // 末尾からウィンドウ処理（最後の N 件だけ表示）を行う。最も新しい行が入力欄（composer）に一番近く来る。
    const entries = [
      agentEntry({
        agentId: 'a-3',
        subagentType: 'fresh-agent',
        description: 'fresh work',
        startTime: 300,
      }),
      agentEntry({
        agentId: 'a-2',
        subagentType: 'mid-agent',
        description: 'mid work',
        startTime: 200,
      }),
      agentEntry({
        agentId: 'a-1',
        subagentType: 'old-agent',
        description: 'old work',
        startTime: 100,
      }),
    ];
    const { lastFrame } = renderPanel({ entries, maxRows: 2 });
    const frame = lastFrame() ?? '';
    // `more above` callout flagged with the dropped count and points
    // at the dialog (the only surface where the user can scroll
    // through the full roster + take action).
    // 「more above」の案内は、表示しきれなかった件数を示し、ダイアログを案内する
    // （一覧全体をスクロールして操作できるのはダイアログだけ）。
    expect(frame).toContain('1 more above');
    expect(frame).toContain('to view all');
    // Tail window keeps the newest two rows.
    // 末尾のウィンドウには新しい 2 行が残る。
    expect(frame).toContain('mid-agent');
    expect(frame).toContain('fresh-agent');
    // Oldest row falls outside the window.
    // 最も古い行はウィンドウの外に出る。
    expect(frame).not.toContain('old-agent');
    // "main" header is always present.
    // 「main」ヘッダーは常に表示される。
    expect(frame).toContain('main');
  });

  it('re-pulls recentActivities from the live registry on each tick', () => {
    // The snapshot from useBackgroundTaskView only refreshes on
    // statusChange — appendActivity is intentionally silenced there to
    // protect the footer pill / AppContainer from per-tool churn. The
    // panel must reach back into the registry on every tick or it
    // would freeze on whatever activities the snapshot captured at
    // register time (typically empty, since register fires before any
    // tools run).
    //
    // 日本語
    // useBackgroundTaskView のスナップショットは statusChange（状態変化）のときにしか更新されない。
    // フッターの pill や AppContainer をツール呼び出しごとの頻繁な更新から守るため、appendActivity は
    // あえて通知しないようにしている。そのため、パネルは毎 tick レジストリへ取りに行かなければならない。
    // そうしないと、登録時点でスナップショットが捉えた活動（登録はツール実行前なので通常は空）のまま固まってしまう。
    const initial = agentEntry({
      agentId: 'live-1',
      subagentType: 'researcher',
      description: 'researcher: investigate',
      recentActivities: [], // snapshot has nothing （スナップショットには何もない）
    });
    const { config, store } = makeRegistryConfig([initial]);
    const { lastFrame } = renderPanel({ entries: [initial], config });

    // First paint: snapshot says no activities, registry agrees.
    // 初回描画: スナップショットに活動はなく、レジストリも同じ。
    expect(lastFrame() ?? '').not.toContain('Glob');

    // Mutate the registry the way `appendActivity` would in production
    // (replace the array reference on the same entry object) and
    // advance the wall-clock tick. The panel should re-pull and show
    // the new activity without needing a statusChange.
    //
    // 日本語
    // 本番で `appendActivity` が行うのと同じ方法（同じエントリの配列参照を置き換える）でレジストリを変更し、
    // 壁時計の tick を進める。パネルは statusChange なしでも値を取り直し、新しい活動を表示するはず。
    // 【補足】`store.get('live-1')!` の `!` は非 null アサーション（値が必ずあるとコンパイラに伝える）。
    const live = store.get('live-1')!;
    store.set('live-1', {
      ...live,
      recentActivities: [
        { name: 'Glob', description: '**/*.ts', at: Date.now() },
      ],
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(lastFrame() ?? '').toContain('Glob');
  });

  // 【補足】完了したエージェントは終了直後しばらく（TERMINAL_VISIBLE_MS = 8 秒）表示され、
  // 9 秒進めると消える。「何が終わったか」を一瞬だけ見せ、一覧を溜め込まないための仕組み。
  it('shows terminal status briefly then falls off after the visibility window', () => {
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'done-1',
          subagentType: 'finisher',
          description: 'finisher: wrap up',
          status: 'completed',
          startTime: -2000,
          endTime: 0, // just terminal （終了したばかり）
        }),
      ],
    });
    // Within the visibility window the row is still on screen but the
    // running tally drops to 0/1.
    // 表示期間内では行はまだ画面に残るが、実行中の件数は 0/1 に下がる。
    expect(lastFrame() ?? '').toContain('finisher');

    act(() => {
      vi.advanceTimersByTime(9000);
    });
    // Past TERMINAL_VISIBLE_MS the row is evicted from the panel; with
    // nothing left to show the panel hides itself.
    // TERMINAL_VISIBLE_MS（8 秒）を過ぎると行はパネルから退避（evict）される。
    // 表示するものが何も残らないので、パネル自体が非表示になる。
    expect(lastFrame() ?? '').toBe('');
  });

  it('reconciles snapshots the live registry no longer knows about as neutral-finished', () => {
    // `unregisterForeground` calls `emitStatusChange(entry)` BEFORE
    // it deletes the entry, so a snapshot taken on that callback
    // captures the agent as "still running" while the very next
    // render's `registry.get()` returns undefined. Naively falling
    // back to the snap leaves a ghost-running row that never clears;
    // dropping the row outright makes the agent disappear instantly
    // and the user loses the "what just finished?" beat. Synthesize
    // a terminal version so the 8s visibility window gives feedback
    // and then evicts the row cleanly.
    //
    // The synthesis MUST use a neutral glyph rather than the success
    // ✔ — foreground subagents do not transition through
    // `complete`/`fail`/`cancel` on the registry before unregister,
    // so the panel cannot tell whether the run succeeded or failed.
    // Showing ✔ for 8s on a run the user just saw fail (via the
    // inline tool result) would be a confusing lie.
    //
    // 日本語
    // `unregisterForeground` は、エントリを削除する「前」に `emitStatusChange(entry)` を呼ぶ。そのため、
    // このコールバックで取られたスナップショットはエージェントを「まだ実行中」として捉える一方、直後の描画の
    // `registry.get()` は undefined を返す。単純にスナップショットへフォールバックすると、いつまでも消えない
    // 「実行中の幽霊行」が残る。逆に行をすぐ消すと、エージェントが瞬時に消え、ユーザーは「今何が終わったか」を
    // 確認する間を失う。そこで終了状態のエントリを合成し、8 秒の表示期間でフィードバックを出した後、きれいに退避させる。
    //
    // 合成したエントリは成功の ✔ ではなく中立的な記号を使わなければならない。フォアグラウンドのサブエージェントは
    // unregister 前にレジストリ上で `complete`/`fail`/`cancel` を経由しないので、パネルには成功か失敗かが分からない。
    // ユーザーが（インラインのツール結果で）失敗を見たばかりの実行に 8 秒間 ✔ を出すのは、紛らわしい嘘になる。
    const ghost = agentEntry({
      agentId: 'ghost-1',
      subagentType: 'editor',
      description: 'editor: long-gone foreground task',
      status: 'running',
    });
    const { config } = makeRegistryConfig([]);
    const { lastFrame } = renderPanel({ entries: [ghost], config });
    let frame = lastFrame() ?? '';
    expect(frame).toContain('editor');
    expect(frame).toContain('long-gone foreground task');
    // The synthesis sets status='completed' for the visibility-window
    // logic but flags `synthesized: true` so the row renders the
    // neutral `·` glyph instead of the success `✔`.
    // 合成処理は表示期間のロジックのために status='completed' を設定するが、`synthesized: true` の印を付けるので、
    // 行は成功の `✔` ではなく中立の `·` 記号で描画される。
    expect(frame).not.toContain('✔');
    expect(frame).toContain('·');
    // After the visibility window the row evicts and the panel hides.
    // 表示期間を過ぎると行は退避され、パネルは非表示になる。
    act(() => {
      vi.advanceTimersByTime(9000);
    });
    frame = lastFrame() ?? '';
    expect(frame).toBe('');
  });

  it('escapes ANSI control codes in user-controlled strings', () => {
    // `subagentType` (subagent config) and `recentActivities[].description`
    // (LLM-generated) can carry ANSI escape sequences. Without
    // sanitization they bleed through Ink's <Text> and corrupt the
    // panel chrome (color overrides, cursor moves, screen clears).
    // HistoryItemDisplay applies `escapeAnsiCtrlCodes` for the same
    // reason; the panel must do the same.
    //
    // 日本語
    // `subagentType`（サブエージェント設定）と `recentActivities[].description`（LLM が生成）には ANSI エスケープ
    // シーケンスが含まれ得る。無害化（sanitization）しないと Ink の <Text> を素通りし、パネルの枠や表示を壊す
    // （色の上書き、カーソル移動、画面消去など）。HistoryItemDisplay も同じ理由で `escapeAnsiCtrlCodes` を
    // 適用しており、パネルも同じことをしなければならない。
    // 【補足】LLM 出力やユーザー設定は信頼できない入力として扱う、というセキュリティ上の検証。
    const malicious = '[31mEVIL[0m';
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'ansi-1',
          subagentType: malicious,
          description: `${malicious}: scan ${malicious} repo`,
          recentActivities: [{ name: 'Glob', description: malicious, at: 0 }],
        }),
      ],
    });
    const frame = lastFrame() ?? '';
    // Raw escape sequence MUST NOT appear; the JSON-string-escaped
    // form (visible literal ``) is acceptable since it's
    // inert at the terminal level.
    // 生のエスケープシーケンスは絶対に出てはならない。JSON 文字列としてエスケープされた形
    // （目に見えるリテラル ``）は、端末上では何の効果もないので許容する。
    expect(frame).not.toContain('[31m');
    expect(frame).not.toContain('[0m');
    // The visible word survives the escaping (the wrapper became
    // visible literals, the payload didn't disappear).
    // 目に見える単語は無害化後も残る（囲みのエスケープは見えるリテラルになり、中身は消えていない）。
    expect(frame).toContain('EVIL');
  });

  it('keeps the success glyph for entries the registry still tracks (non-synthesized)', () => {
    // Sibling assertion to the synthesized case above — when the
    // registry HAS the entry (an authentic completed transition,
    // e.g. a background subagent reaching `complete()`), the panel
    // should keep rendering the green ✔. The neutral glyph is
    // synthesis-only.
    //
    // 日本語
    // 上の「合成」ケースと対になる確認。レジストリにエントリが「ある」場合（本物の完了遷移。例: バックグラウンドの
    // サブエージェントが `complete()` に到達した）は、パネルは緑の ✔ を表示し続けるべき。中立記号は合成時専用。
    const real = agentEntry({
      agentId: 'real-1',
      subagentType: 'researcher',
      description: 'researcher: real completion',
      status: 'completed',
      startTime: -3_000,
      endTime: 0,
    });
    const { config } = makeRegistryConfig([real]);
    const { lastFrame } = renderPanel({ entries: [real], config });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('✔');
    expect(frame).not.toContain('·');
  });

  it('keeps terminal snapshots visible until the TTL even when the registry forgot them', () => {
    // Cancelled / failed foreground subagents go through
    // `cancel`/`fail` (which stamp `endTime` and emit statusChange)
    // followed by `unregisterForeground` (which deletes silently).
    // The snap captures the real `endTime`, so the panel must keep
    // it on screen until the visibility window expires — dropping
    // immediately would contradict the "brief terminal visibility"
    // contract the synthesized-completion path also relies on.
    //
    // 日本語
    // キャンセル/失敗したフォアグラウンドのサブエージェントは、`cancel`/`fail`（`endTime` を刻んで statusChange を発行）
    // の後に `unregisterForeground`（通知なしで削除）を通る。スナップショットには本物の `endTime` が入っているので、
    // パネルは表示期間が切れるまで画面に残さなければならない。すぐに消すと、合成完了の経路も前提としている
    // 「終了状態を短時間表示する」という約束に反する。
    const cancelled = agentEntry({
      agentId: 'cancelled-1',
      subagentType: 'researcher',
      description: 'researcher: was cancelled then unregistered',
      status: 'cancelled',
      startTime: -2_000,
      endTime: 0, // fresh terminal at fake-time 0 （偽の時刻 0 で終了したばかり）
    });
    const { config } = makeRegistryConfig([]);
    const { lastFrame } = renderPanel({ entries: [cancelled], config });
    let frame = lastFrame() ?? '';
    // Within the window the row stays on screen with the cancelled
    // glyph (✖, warning color routing — see status-icon test).
    // 表示期間内では、行はキャンセルの記号（✖、警告色。状態アイコンのテスト参照）で画面に残る。
    expect(frame).toContain('was cancelled');
    expect(frame).toContain('✖');
    // After TERMINAL_VISIBLE_MS the row evicts and the panel hides.
    // TERMINAL_VISIBLE_MS を過ぎると行は退避され、パネルは非表示になる。
    act(() => {
      vi.advanceTimersByTime(9000);
    });
    frame = lastFrame() ?? '';
    expect(frame).toBe('');
  });

  // 【補足】Issue #5067 の回帰テスト。パネルにフォーカスがあるのに、選択中の行が表示期限切れで消えている場合、
  // フォーカスを解除（setLivePanelFocused(false)）する。解除しないと見えない行にキー操作が向いたままになる。
  it('releases focus when the selected terminal row has aged out (#5067)', () => {
    const setLivePanelFocused = vi.fn();
    const expired = agentEntry({
      agentId: 'expired-focus-1',
      subagentType: 'researcher',
      description: 'researcher: already gone',
      status: 'completed',
      startTime: -10_000,
      endTime: -9_000,
    });

    renderPanel({
      entries: [expired],
      livePanelFocused: true,
      actions: { setLivePanelFocused },
    });

    expect(setLivePanelFocused).toHaveBeenCalledWith(false);
  });

  it('drops rows where the snapshot is terminal AND has no endTime', () => {
    // Defensive: terminal status without endTime is an upstream
    // invariant violation (`complete`/`fail`/`cancel` always stamp
    // endTime). Drop rather than render an entry the visibility
    // window has no way to evict.
    //
    // 日本語
    // 防御的な処理: endTime のない終了状態は上流の不変条件違反（`complete`/`fail`/`cancel` は必ず endTime を刻む）。
    // 表示期間の仕組みでは退避させる手段がないエントリを描画するより、最初から落とす。
    const broken = agentEntry({
      agentId: 'broken-1',
      subagentType: 'researcher',
      description: 'researcher: malformed snapshot',
      status: 'failed',
      endTime: undefined,
    });
    const { config } = makeRegistryConfig([]);
    const { lastFrame } = renderPanel({ entries: [broken], config });
    expect(lastFrame() ?? '').toBe('');
  });

  it('tears the 1s tick down when the bg-tasks dialog opens', () => {
    // While the dialog is open the panel returns null and the dialog
    // owns the same data — a still-running interval is a wasted
    // re-render budget. Verify by checking that advancing the clock
    // past the visibility window with dialogOpen=true does not flip
    // the panel into its "expired" state (which would only happen if
    // the tick advanced `now`).
    //
    // 日本語
    // ダイアログが開いている間、パネルは null を返し、同じデータはダイアログが持っている。動き続けるタイマーは
    // 再描画コストの無駄になる。dialogOpen=true のまま時計を表示期間より先へ進めても、パネルが「期限切れ」状態に
    // 切り替わらない（tick が `now` を進めた場合にだけ起こる）ことを確かめて検証する。
    const initial = agentEntry({
      agentId: 'live-1',
      subagentType: 'researcher',
      description: 'researcher: investigate',
      status: 'completed',
      startTime: -2000,
      endTime: 0,
    });
    const { config } = makeRegistryConfig([initial]);
    const { lastFrame } = renderPanel({
      entries: [initial],
      config,
      dialogOpen: true,
    });
    // Dialog open → panel hidden, no opportunity for `now` to drift.
    // ダイアログが開いている → パネルは非表示で、`now` が進む機会もない。
    expect(lastFrame() ?? '').toBe('');
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    // Still hidden. The fact that we got here without the panel ever
    // mounting an interval means subsequent renders won't churn either.
    // まだ非表示のまま。パネルが一度もタイマーを設定せずにここまで来たということは、
    // 以降の描画でも無駄な更新は起きないということ。
    expect(lastFrame() ?? '').toBe('');
  });

  it('still shows the snapshot when no Config is mounted (test fixtures)', () => {
    // Without a Config provider the panel can't reach the registry, so
    // it has to trust the snapshot — this is the one place the legacy
    // "fall back to snap" behavior is correct (and the seven other
    // tests in this file rely on it).
    //
    // 日本語
    // Config プロバイダーがないとパネルはレジストリに到達できないので、スナップショットを信用するしかない。
    // これは旧来の「スナップショットにフォールバックする」動作が正しい唯一の場面であり
    // （このファイルの他の 7 つのテストもこれに依存している）。
    const { lastFrame } = renderPanel({
      entries: [
        agentEntry({
          agentId: 'snap-only',
          subagentType: 'researcher',
          description: 'researcher: snapshot-only path',
        }),
      ],
    });
    expect(lastFrame() ?? '').toContain('researcher');
    expect(lastFrame() ?? '').toContain('snapshot-only path');
  });

  // 【補足】ネストしたサブエージェント（親が子を起動）のツリー表示。並べ替え自体は agent-forest.ts が担当。
  describe('nested sub-agent tree', () => {
    it('indents a nested child with ↳ beneath its parent', () => {
      // Snapshot order is newest-first (child registered after parent);
      // the panel renders oldest-first with the child grouped under it.
      // スナップショットの順序は新しい順（子は親より後に登録される）。
      // パネルは古い順に描画し、子を親の下にまとめる。
      // 【補足】'\uFE0E' は異体字セレクタ（テキスト表示を指定）で、記号 ○ を絵文字ではなく文字として描くためのもの。
      const parent = agentEntry({
        agentId: 'parent',
        description: 'parent work',
      });
      const child = agentEntry({
        agentId: 'child',
        description: 'child work',
        parentAgentId: 'parent',
        depth: 1,
      });
      const { lastFrame } = renderPanel({ entries: [child, parent] });
      const frame = lastFrame() ?? '';
      expect(frame).toContain('↳ ○\uFE0E child work');
      expect(frame.indexOf('parent work')).toBeLessThan(
        frame.indexOf('child work'),
      );
    });

    it('groups a child under its parent past an interleaving sibling', () => {
      // Registration order P, Q, then P's child — newest-first snapshot
      // is [child, q, p]. The tree pass must pull the child directly
      // beneath P instead of leaving it flat after Q.
      // 登録順は P、Q、P の子。新しい順のスナップショットは [child, q, p] になる。ツリー化の処理は、
      // 子を Q の後ろに平らに置いたままにせず、P の真下へ引き上げなければならない。
      const p = agentEntry({ agentId: 'p', description: 'p work' });
      const q = agentEntry({ agentId: 'q', description: 'q work' });
      const child = agentEntry({
        agentId: 'c',
        description: 'c work',
        parentAgentId: 'p',
        depth: 1,
      });
      const { lastFrame } = renderPanel({ entries: [child, q, p] });
      const frame = lastFrame() ?? '';
      expect(frame.indexOf('p work')).toBeLessThan(frame.indexOf('c work'));
      expect(frame.indexOf('c work')).toBeLessThan(frame.indexOf('q work'));
    });

    it('promotes an orphaned child to root level with a from-parent note', () => {
      // Parent already evicted: the child renders at root indent but keeps
      // the ↳ marker and says who launched it.
      // 親が既に退避済み: 子はルートのインデントで描かれるが、↳ の印は残し、誰が起動したか（from 〜）を示す。
      const orphan = agentEntry({
        agentId: 'o',
        description: 'orphan work',
        parentAgentId: 'gone',
        parentName: 'researcher',
        depth: 2,
      });
      const { lastFrame } = renderPanel({ entries: [orphan] });
      const frame = lastFrame() ?? '';
      expect(frame).toContain('↳ ○\uFE0E orphan work');
      expect(frame).toContain('· from researcher');
      // Root gutter only (paddingX 2 + prefix 2 = 4 cols) — no tree indent
      // despite the launch depth of 2, which would add 4+ more columns.
      // ルートの余白のみ（paddingX 2 ＋接頭辞 2 = 4 桁）。起動時の深さは 2 だが、ツリーのインデント
      // （さらに 4 桁以上）は付かない。
      expect(frame).not.toContain('        ↳');
    });
  });
});
