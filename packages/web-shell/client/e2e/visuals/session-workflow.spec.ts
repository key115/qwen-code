/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Session Workflow（AI が立てた計画の Todo 同士の依存関係をグラフで表示する
// 「コックピット」画面）の visuals テスト。
// - モックデーモンに (1) 実験的設定 experimental.sessionWorkflow を有効として広告させ、
//   (2) 依存関係付きの Todo リスト（todo_write ツール呼び出し）と (3) 各 Todo に紐づくサブエージェントの実行状況を与える。
// - `?view=cockpit` の URL で依存関係キャンバスを直接開き、ノード数・辺の数・実行時間表示を確認してから撮影する。
import { expect, test } from '@playwright/test';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from '../utils/mockDaemon';
import {
  captureScreenshot,
  clearFocus,
  gotoSession,
  installScenario,
  resolveBaseURL,
  VISUAL_VIEWPORT,
  type VisualTheme,
} from './harness';

// 【補足】撮影用の固定ビューポートを全テストに適用する。
test.use({ viewport: { ...VISUAL_VIEWPORT } });

// Fixed clock so runtimes render identically between the base and head passes
// of the before/after preview.
// 時刻を固定し、before/after プレビューの base 実行と head 実行で実行時間の表示が同一になるようにする。
// 【補足】ここで表示される時間はタスクの runtimeMs から計算されるため、現在時刻に依存しない固定値でよい。
// s(n) は秒をミリ秒に変換するヘルパー。`1_756_100_000_000` の `_` は数値の桁区切り（Java と同じ）。
const T0 = 1_756_100_000_000;
const s = (n: number) => n * 1000;

/**
 * The Session Workflow surfaces are gated on this setting, so the mock daemon
 * has to advertise it as effective — without it `App` passes `planTodos={[]}`
 * and the graph never mounts.
 *
 * 日本語
 * Session Workflow の画面はこの設定で有効/無効が切り替わるため、モックデーモンはこの設定を
 * 「有効（effective）」として広告しなければならない。これが無いと `App` は `planTodos={[]}` を渡し、
 * グラフは一切マウントされない。
 */
const sessionWorkflowSetting: DaemonSettingDescriptor = {
  key: 'experimental.sessionWorkflow',
  type: 'boolean',
  label: 'Session Workflow Plan & Review',
  category: 'experimental',
  requiresRestart: false,
  default: false,
  values: { effective: true, user: true },
};

// A diamond so the capture exercises what the graph exists to draw: more than
// one layer, a node with two upstreams, and a step that unblocks two others.
// Stable ids and dependency edges travel in `_meta.qwenTodo`, and that is
// what this capture exercises. `parseTodoItemsFromEntries` reads `blockedBy`
// from there first and falls back to a top-level `blockedBy` when `_meta` is
// absent — the `_meta` copy always wins when both are present.
//
// 日本語
// グラフが本来描くべきものを撮影で確実に通すため、ダイヤモンド型の依存関係にしている:
// 複数の階層、上流を 2 つ持つノード、そして 2 つの後続を解放するステップ。
// 安定した ID と依存の辺は `_meta.qwenTodo` に載せて運ばれ、この撮影が試すのはまさにそこである。
// `parseTodoItemsFromEntries` は `blockedBy` をまずそこから読み、`_meta` が無いときだけ
// トップレベルの `blockedBy` にフォールバックする。両方ある場合は常に `_meta` 側が優先される。
// 【補足】todo() は 1 件分の Todo を作るヘルパー。`...(blockedBy ? { blockedBy } : {})` は
// blockedBy が指定されたときだけプロパティを追加するスプレッド構文の定番パターン。
// 依存: readme と package（並行）→ compare（両方を待つ）→ summary。辺は合計 3 本。
const todo = (
  id: string,
  content: string,
  status: string,
  blockedBy?: readonly string[],
) => ({
  content,
  status,
  _meta: { qwenTodo: { id, ...(blockedBy ? { blockedBy } : {}) } },
});

const todos = [
  todo('inspect-readme', 'Read README.md', 'completed'),
  todo('inspect-package', 'Read package.json', 'in_progress'),
  todo('compare-findings', 'Compare the two findings', 'pending', [
    'inspect-readme',
    'inspect-package',
  ]),
  todo('write-summary', 'Write the orientation summary', 'pending', [
    'compare-findings',
  ]),
];

// Pinned to the SDK type so a reshape of the agent-task payload fails this
// spec at compile time instead of silently degrading the capture (the graph
// count assertions only guard the todo panel, not the task rendering).
// SDK の型に固定しておくことで、エージェントタスクのペイロードの形が変わったときに、撮影結果が黙って劣化する
// のではなくこの spec がコンパイル時に失敗する（グラフの件数 assert は Todo パネルしか守らず、タスクの描画は守らない）。
const agentTasks: DaemonSessionAgentTaskStatus[] = [
  {
    kind: 'agent',
    id: 'task-readme',
    label: 'Explore',
    description: 'Reading README.md',
    status: 'completed',
    startTime: T0,
    endTime: T0 + s(18),
    runtimeMs: s(18),
    isBackgrounded: true,
    subagentType: 'Explore',
    toolUseId: 'agent-readme',
    stats: { toolUses: 3, totalTokens: 1_840, durationMs: s(18) },
    recentActivities: [
      { name: 'read_file', description: 'Read README.md', at: T0 + s(4) },
    ],
  },
  {
    kind: 'agent',
    id: 'task-package',
    label: 'Explore',
    description: 'Reading package.json',
    status: 'running',
    startTime: T0 + s(2),
    runtimeMs: s(74),
    isBackgrounded: true,
    subagentType: 'Explore',
    toolUseId: 'agent-package',
    stats: { toolUses: 2, totalTokens: 960, durationMs: s(74) },
    recentActivities: [
      { name: 'read_file', description: 'Read package.json', at: T0 + s(9) },
    ],
  },
];

// 【補足】設定・実行中タスク・トランスクリプトをまとめたモックシナリオを作る。
// Agent ツール呼び出しの todo_id が Todo の id と対応し、どのノードでどのエージェントが動いているかが紐づく。
function createSessionWorkflowScenario() {
  return createWebShellDaemonScenario({
    settings: { v: 1, settings: [sessionWorkflowSetting] },
    workflowTasks: agentTasks,
    events: [
      userTextEvent('Prepare a repository orientation.', { id: 1 }),
      // The `sessionWorkflow` marker is what separates a Workflow plan from an
      // ordinary Todo list; `blockedBy` on the entries is what gives the graph
      // its edges.
      // `sessionWorkflow` マーカーが、Workflow の計画を普通の Todo リストと区別する。
      // 各項目の `blockedBy` がグラフの辺になる。
      toolCallEvent(
        'todo-call',
        'todo_write',
        { todos },
        {
          id: 2,
          rawOutput: { sessionWorkflow: true, todos },
        },
      ),
      toolCallEvent(
        'agent-readme',
        'Agent',
        { description: 'Read README.md', todo_id: 'inspect-readme' },
        { id: 3 },
      ),
      toolCallEvent(
        'agent-package',
        'Agent',
        { description: 'Read package.json', todo_id: 'inspect-package' },
        { id: 4 },
      ),
      assistantTextEvent('Both explorations are underway.', { id: 5 }),
      turnCompleteEvent('prompt-session-workflow', { id: 6 }),
    ],
  });
}

// `?view=cockpit` is the addressable entry to the dependency canvas, so the
// capture does not depend on finding and clicking the floating Todo summary.
// `?view=cockpit` は依存関係キャンバスへ直接到達できる入口なので、浮いている Todo サマリーを探して
// クリックする操作に撮影が依存しない。
for (const theme of [
  'light',
  'dark',
] as const satisfies readonly VisualTheme[]) {
  test(`session workflow cockpit ${theme}`, async ({ page }, testInfo) => {
    const scenario = createSessionWorkflowScenario();
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, theme, { view: 'cockpit' });

    // The graph, not just the page: without these the capture can race the
    // measure pass and land on an empty canvas.
    // ページだけでなくグラフそのものを待つ: これが無いと、撮影がレイアウト計測の処理と競合して
    // 空のキャンバスを撮ってしまうことがある。
    await expect(page.locator('[data-plan-node-id]')).toHaveCount(todos.length);
    // Edge count rather than visibility: an SVG `<path>` with a stroke and no
    // fill is not what Playwright calls visible, and the count also catches
    // the failure this fixture actually hit — dependencies declared at the
    // wrong nesting level render four nodes, zero edges and the flat layout,
    // which looks like a plausible graph until you count the lines.
    // 可視性ではなく辺の本数で確認する: 線（stroke）だけで塗り（fill）の無い SVG `<path>` は、Playwright の
    // 言う「visible」に当たらない。また本数の確認なら、このフィクスチャで実際に起きた失敗も検出できる。
    // 依存関係を誤った入れ子の階層に宣言すると、ノード 4 つ・辺 0 本・平坦なレイアウトで描画され、
    // 線を数えるまではもっともらしいグラフに見えてしまう。
    await expect(page.locator('[data-plan-edge]')).toHaveCount(3);
    // Gate the capture on task-derived content: the counts above only guard
    // the todo graph. A broken tool-call ↔ task linkage (e.g. a `toolUseId`
    // drift) still renders the canvas but silently drops the runtime metric
    // and the inspector's agent row. `1m 14s` is `formatRuntime(runtimeMs)`
    // for the fixture's running task — locale-independent. It prints on
    // both the node face and the inspector's agent row, so a page-wide
    // locator would match both and throw a strict-mode violation; gate each
    // surface separately, keeping both halves load-bearing.
    // タスク由来の内容が出るまで撮影を待つ: 上の件数はTodo グラフしか守らない。ツール呼び出し ↔ タスクの
    // 紐づけが壊れても（例: `toolUseId` のずれ）キャンバスは描画されるが、実行時間の表示とインスペクタの
    // エージェント行が黙って消える。`1m 14s` はフィクスチャの実行中タスクに対する `formatRuntime(runtimeMs)`
    // の結果で、ロケールに依存しない。これはノード上とインスペクタのエージェント行の両方に表示されるため、
    // ページ全体のロケータだと両方に一致して strict モード違反（複数一致エラー）になる。
    // そこで表示箇所ごとに別々に待ち、どちらの確認も意味を持つようにしている。
    await expect(
      page.locator('[data-plan-node-id="inspect-package"]').getByText('1m 14s'),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="workflow-step-detail"]').getByText('1m 14s'),
    ).toBeVisible();
    // The cockpit focuses its back button on mount, and whether Chrome paints
    // the `:focus-visible` ring for that programmatic focus is a heuristic —
    // so this view rendered with and without a ring off one unchanged tree,
    // each flip scoring 0.05% against the 0.02% threshold (#11465). The ring is
    // not the subject of the capture; drop it. See `clearFocus` for why this is
    // per-scenario rather than inside `captureScreenshot`.
    // コックピットはマウント時に戻るボタンへフォーカスを移す。そのプログラムによるフォーカスに Chrome が
    // `:focus-visible` のリングを描くかどうかはヒューリスティック（状況次第）である。そのため同じツリーのまま
    // リング有り/無しの両方で描画され、切り替わるたびに 0.02% の閾値に対して 0.05% の差分になった（#11465）。
    // リングは撮影の対象ではないので取り除く。これを `captureScreenshot` の中でなくシナリオごとに行う理由は
    // `clearFocus` を参照。
    await clearFocus(page);
    await captureScreenshot(page, `session-workflow-cockpit-${theme}`);
  });
}
