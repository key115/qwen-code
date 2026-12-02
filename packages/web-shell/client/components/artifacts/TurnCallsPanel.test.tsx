// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonSessionTurnIndexEntry } from '@qwen-code/sdk/daemon';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../../constants/sessions';

// 【補足】このファイルの役割: TurnCallsPanel.tsx（1 ターン内のツール呼び出し一覧パネル）のテスト。
// - collectTurnCallRows（純粋関数）: トランスクリプトのブロック列から、指定ターンのツール呼び出し行を親子の深さ付きで抜き出す規則
// - パネル描画: 呼び出しの表示名・所要時間・状態・展開時の引数/結果の整形（JSON・シェル出力・差分）・絞り込み・ファイル/エージェントを開く操作
// - ライブ（useTranscriptBlocks）と保存済み履歴（client.getSessionToolCalls → loadTurnCalls.ts）の使い分けとマージ、
//   ターン選択（プロンプト選択ドロップダウン）、ターンインデックス（getSessionTurnIndexPage）による prompt/record の解決
// - 非同期の競合: ターンやセッションを切り替えた後に届いた古い応答を捨てること
// 用語: turnId はトランスクリプト上のユーザーブロック ID、recordId は daemon に保存されたターン記録の ID、
// promptId はプロンプト送信単位の ID。ライブ表示中と保存後とで ID が変わるため、複数の ID で同じターンを追跡する。

// 【補足】vi.hoisted() で作った共有状態。vi.mock() のファクトリ（import より先に実行）から参照でき、各テストで書き換えて条件を作る。
// - transcript.blocks: useTranscriptBlocks() が返すライブのブロック列
// - connection: 接続中のセッション ID とワークスペース cwd
// - client: daemon クライアント（ターンインデックス・会話ログのページ・保存済みツール呼び出しの取得）のモック
// - loadCalls: loadTurnCalls のモック（既定では本物の実装に委譲する）
// - prompt.status: 現在のプロンプトの状態（idle / streaming / waiting）
// - navigation / navigationStore: ターンナビゲーション状態（インデックスのページ、ターンの位置、送信直後の暫定ターン）とその操作
const {
  transcript,
  connection,
  client,
  loadCalls,
  fileActions,
  navigation,
  navigationStore,
  prompt,
} = vi.hoisted(() => ({
  transcript: { blocks: [] as unknown[] },
  connection: {
    sessionId: undefined as string | undefined,
    workspaceCwd: '/workspace',
  },
  client: {
    getSessionTurnIndexPage: vi.fn(),
    getSessionTranscriptPage: vi.fn(),
    getSessionToolCalls: vi.fn(),
    workspaceByCwd: vi.fn(),
  },
  loadCalls: vi.fn(),
  fileActions: { stat: vi.fn() },
  prompt: { status: 'idle' },
  navigationStore: {
    refreshHead: vi.fn(),
    loadOrdinal: vi.fn(),
    listeners: new Set<() => void>(),
  },
  navigation: {
    mode: 'ready',
    error: undefined as { operation: string; message: string } | undefined,
    totalTurns: 0,
    indexPages: new Map<
      number,
      { snapshot?: string; turns: DaemonSessionTurnIndexEntry[] }
    >(),
    locations: new Map<
      string,
      { turnId: string; blockId: string; view: 'live' | 'historical' }
    >(),
    provisionalTurns: [] as Array<{
      promptId: string;
      provisionalId: string;
      blockId?: string;
      label: string;
    }>,
  },
}));

// 【補足】loadTurnCalls だけをモック関数に差し替え、それ以外の export は本物を使う（importOriginal で元のモジュールを取得）。
vi.mock('./loadTurnCalls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./loadTurnCalls')>()),
  loadTurnCalls: loadCalls,
}));

// 【補足】daemon 接続用の React フックを差し替える。useTurnNavigationState は navigationStore.listeners に再描画関数を登録し、
// テスト側からリスナーを呼ぶとコンポーネントが再描画される（ストア購読の簡易版）。
// totalTurns は、インデックスのページに含まれる最大 ordinal + 1 と navigation.totalTurns の大きい方にしている。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const { useReducer, useEffect } = await import('react');
  return {
    useTranscriptBlocks: () => transcript.blocks,
    useWorkspace: () => ({ client, status: 'connected' }),
    useConnection: () => connection,
    usePromptStatus: () => prompt.status,
    useTurnNavigationState: () => {
      const [, update] = useReducer((n: number) => n + 1, 0);
      useEffect(() => {
        navigationStore.listeners.add(update);
        return () => {
          navigationStore.listeners.delete(update);
        };
      }, []);
      const totalTurns = Math.max(
        navigation.totalTurns,
        ...[...navigation.indexPages.values()].flatMap((page) =>
          page.turns.map((turn) => turn.ordinal + 1),
        ),
      );
      return {
        ...navigation,
        totalTurns,
        effectiveTurnCount: totalTurns + navigation.provisionalTurns.length,
      };
    },
    useTurnNavigationStore: () => navigationStore,
  };
});

// 【補足】ワークスペースのランタイムと、ファイルを開くための操作（fileActions.stat）を差し替える。
vi.mock('../../utils/workspace-context.js', () => ({
  useOptionalWorkspaceRuntime: () => ({
    client,
    status: 'connected',
    actions: fileActions,
  }),
}));

vi.mock('./artifact-workspace-target.js', () => ({
  useArtifactWorkspaceTargetFromRuntime: () => ({ actions: fileActions }),
}));

vi.mock('./useArtifactWorkspaceTarget', () => ({
  useArtifactWorkspaceTarget: () => ({ actions: fileActions }),
}));

// 【補足】モック定義の後で動的 import する。realLoadTurnCalls は本物の loadTurnCalls で、beforeEach で loadCalls の既定実装として使う。
const { TurnCallsPanel, collectTurnCallRows } = await import(
  './TurnCallsPanel'
);

const { loadTurnCalls: realLoadTurnCalls } =
  await vi.importActual<typeof import('./loadTurnCalls')>('./loadTurnCalls');

// 【補足】各テストの前にナビゲーション状態とモックを初期化する。
// refreshHead（最新ページの再取得）と loadOrdinal（指定 ordinal を含むページの取得）は、client.getSessionTurnIndexPage を
// 呼んで navigation.indexPages を更新し、リスナーへ通知する簡易実装にしている（100 件単位のページ）。
// 取得に失敗したら navigation.error に operation: 'index' のエラーを入れる。
beforeEach(() => {
  client.workspaceByCwd.mockReturnValue(client);
  prompt.status = 'idle';
  navigation.mode = 'ready';
  navigation.error = undefined;
  navigation.totalTurns = 0;
  navigation.indexPages.clear();
  navigation.locations.clear();
  connection.workspaceCwd = '/workspace';
  const loadIndex = async (start?: number) => {
    try {
      const page = await client.getSessionTurnIndexPage(connection.sessionId, {
        limit: 100,
        ...(start !== undefined ? { start } : {}),
      });
      navigation.indexPages = new Map(
        start === undefined ? [] : navigation.indexPages,
      );
      navigation.indexPages.set(page.start, page);
      navigation.totalTurns = page.totalTurns;
      navigation.error = undefined;
    } catch {
      navigation.error = { operation: 'index', message: 'unavailable' };
    }
    navigationStore.listeners.forEach((listener) => listener());
  };
  navigationStore.refreshHead.mockReset().mockImplementation(() => loadIndex());
  navigationStore.loadOrdinal
    .mockReset()
    .mockImplementation((ordinal: number) =>
      loadIndex(Math.floor(ordinal / 100) * 100),
    );
  navigation.provisionalTurns = [];
  loadCalls.mockReset().mockImplementation(realLoadTurnCalls);
  client.getSessionToolCalls.mockReset();
  client.getSessionTurnIndexPage.mockReset().mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 0,
    turns: [],
  });
});

// 【補足】ツール呼び出しブロックの既定値と、それを上書きして作るヘルパー（toolBlock）・ユーザーブロック（userBlock）・
// シェル実行結果の構造化データ（shellResult）。`as never` は型チェックを回避してテスト用の部分的なオブジェクトを渡すため。
const base = {
  kind: 'tool',
  title: '',
  status: 'completed',
  preview: {},
  clientReceivedAt: 1000,
  createdAt: 1000,
  updatedAt: 1000,
};

function toolBlock(overrides: Record<string, unknown>) {
  return { ...base, ...overrides } as never;
}

function userBlock(id: string, eventId: number) {
  return {
    id,
    kind: 'user',
    text: 'prompt',
    eventId,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } as never;
}

function shellResult(output = '', overrides: Record<string, unknown> = {}) {
  return {
    type: 'shell_result',
    version: 1,
    text: 'Legacy envelope',
    output,
    directory: '/workspace',
    exitCode: 0,
    signal: null,
    pid: 42,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
    ...overrides,
  };
}

// 【補足】React に act() を使うテスト環境であることを伝えるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】各テスト後にアンマウントして DOM を片付け、偽タイマーを本物に戻し、モックの呼び出し履歴を消す。
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
  connection.sessionId = undefined;
  vi.clearAllMocks();
});

// 【補足】指定言語の I18nProvider で包んで描画し、描画先のコンテナを返す。
function render(ui: ReactNode, language: 'en' | 'zh-CN' = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<I18nProvider language={language}>{ui}</I18nProvider>);
  });
  return container;
}

// 【補足】ツールブロックに promptId が無くても、ユーザーブロック u1 の後に続く呼び出しをそのターンのものとして集めること。
it('finds a turn whose blocks carry no promptId at all', () => {
  // Regression: the transcript stamps `promptId` on the user block but not on
  // foreground tool blocks, so selecting a turn's calls by `promptId` finds
  // nothing. The turn is selected by its leading user block instead.
  // 日本語
  // 回帰テスト: トランスクリプトはユーザーブロックには `promptId` を付けるが、フォアグラウンドのツールブロックには付けない。
  // そのため、`promptId` でターンの呼び出しを選ぶと何も見つからない。代わりに、ターン先頭のユーザーブロックでターンを選ぶ。
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'b1', toolCallId: 'c1', eventId: 2 }),
      toolBlock({ id: 'b2', toolCallId: 'c2', eventId: 3 }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.block.toolCallId)).toEqual(['c1', 'c2']);
});

// 【補足】次のユーザーブロック（u2）が来たらターンの終わりとみなし、それ以降の呼び出しを含めないこと。
it('keeps only the requested turn and stops at the next user block', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'b1', toolCallId: 'c1', eventId: 2 }),
      userBlock('u2', 3),
      toolBlock({ id: 'b2', toolCallId: 'c2', eventId: 4 }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.block.toolCallId)).toEqual(['c1']);
});

// 【補足】指定ターンのユーザーブロックが読み込まれていなければ空配列を返すこと。
it('returns nothing when the turn is not in the loaded blocks', () => {
  expect(collectTurnCallRows([userBlock('u2', 1)], 'u1')).toEqual([]);
});

// 【補足】ライブのブロック列が刈り込まれ（trim）て先頭のユーザーブロックが消えても、promptId で呼び出しを特定し続けること。
// 実行中（streaming）は履歴を読まずにライブの呼び出しを表示し、新しい呼び出しが増えても追従する。
// プロンプトが idle（完了）になったら、recordId で保存済み履歴を 1 回だけ読み込む。
it('keeps retained calls by prompt identity after their user anchor is trimmed', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  const retained = toolBlock({
    id: 'retained',
    toolCallId: 'retained',
    promptId: 'prompt-1',
    status: 'in_progress',
    rawInput: { description: 'Retained running call' },
  });
  transcript.blocks = [
    toolBlock({
      id: 'other',
      toolCallId: 'other',
      promptId: 'other-prompt',
      rawInput: { description: 'Other prompt call' },
    }),
    retained,
  ];
  loadCalls.mockResolvedValue([]);
  const selected = {
    turnId: 'evicted',
    recordId: 'record-1',
    promptId: 'prompt-1',
  };
  await act(async () => {
    render(<TurnCallsPanel {...selected} />);
  });
  expect(container?.textContent).toContain('Retained running call');
  expect(container?.textContent).not.toContain('Other prompt call');
  expect(loadCalls).not.toHaveBeenCalled();
  transcript.blocks = [
    retained,
    toolBlock({
      id: 'new',
      toolCallId: 'new',
      promptId: 'prompt-1',
      status: 'in_progress',
      rawInput: { description: 'New running call' },
    }),
  ];
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel {...selected} />
      </I18nProvider>,
    );
  });
  expect(container?.querySelectorAll('li')).toHaveLength(2);
  expect(container?.textContent).toContain('New running call');
  expect(loadCalls).not.toHaveBeenCalled();
  prompt.status = 'idle';
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel {...selected} />
      </I18nProvider>,
    );
  });
  expect(loadCalls).toHaveBeenCalledTimes(1);
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'record-1');
});

// 【補足】ローカルのユーザーブロック ID が再利用されて別のプロンプト（new-prompt）を指している場合、それを選択中のターンと取り違えないこと。
// 選択の recordId / promptId が一致しないので、ライブの呼び出しを出さず、old-record の履歴を読み込む。
it('does not mistake a reused local user id for a trimmed durable selection', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    Object.assign(userBlock('user-1', 1), {
      promptId: 'new-prompt',
      sourceRecordIds: ['new-record'],
    }),
    toolBlock({
      id: 'new',
      toolCallId: 'new',
      promptId: 'new-prompt',
      status: 'in_progress',
      rawInput: { description: 'Unrelated running call' },
    }),
  ];
  loadCalls.mockResolvedValue([]);
  await act(async () => {
    render(
      <TurnCallsPanel
        turnId="user-1"
        recordId="old-record"
        promptId="old-prompt"
      />,
    );
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'old-record');
  expect(container?.textContent).not.toContain('Unrelated running call');
});

// 【補足】ターンの範囲内にあっても、バックグラウンドタスク（backgroundTurn 付き）の呼び出しは一覧から除外すること。
it('skips a background task call that lands inside the turn span', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({
        id: 'b1',
        toolCallId: 'bg',
        eventId: 2,
        backgroundTurn: { turnId: 'task' },
      }),
      toolBlock({ id: 'b2', toolCallId: 'c1', eventId: 3 }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.block.toolCallId)).toEqual(['c1']);
});

// 【補足】parentToolCallId をたどって、親 → 子 → 孫の深さ（depth）を 0, 1, 2 と付けること（サブエージェント内の呼び出しの入れ子表示）。
it('nests a call under the parent that made it', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'b1', toolCallId: 'parent', eventId: 2 }),
      toolBlock({
        id: 'b2',
        toolCallId: 'child',
        eventId: 3,
        parentToolCallId: 'parent',
      }),
      toolBlock({
        id: 'b3',
        toolCallId: 'grandchild',
        eventId: 4,
        parentToolCallId: 'child',
      }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.depth)).toEqual([0, 1, 2]);
});

// 【補足】バックグラウンド通知やターン途中で差し込まれたメッセージ（meta.source で識別）はユーザーブロックでもターンの区切りにしないこと。
// 本物のユーザー入力（u2）で初めてターンが終わる。
it.each(['background_notification', 'mid_turn_message_injected'])(
  'does not split a turn at injected user messages: %s',
  (source) => {
    const rows = collectTurnCallRows(
      [
        userBlock('u1', 1),
        toolBlock({ id: 'a', toolCallId: 'a' }),
        {
          id: 'injected',
          kind: 'user',
          text: 'more instructions',
          clientReceivedAt: 0,
          createdAt: 0,
          updatedAt: 0,
          meta: { source },
        },
        toolBlock({ id: 'b', toolCallId: 'b' }),
        userBlock('u2', 3),
        toolBlock({ id: 'c', toolCallId: 'c' }),
      ],
      'u1',
    );
    expect(rows.map((row) => row.block.toolCallId)).toEqual(['a', 'b']);
  },
);

// 【補足】スケジュールタスク（cron）からの、本文のあるプロンプトはそれぞれ独立したターンとして扱うこと。
// 本文が空の cron ブロックは区切りにせず、直前の cron ターンに呼び出しを含める。
it('starts a separate turn for each visible cron prompt and ignores empty cron chunks', () => {
  const blocks = [
    userBlock('user', 1),
    toolBlock({ id: 'manual-call', toolCallId: 'manual-call' }),
    Object.assign(userBlock('cron-1', 2), {
      text: 'First scheduled prompt',
      meta: { source: 'cron' },
    }),
    toolBlock({ id: 'cron-call-1', toolCallId: 'cron-call-1' }),
    Object.assign(userBlock('empty-cron', 3), {
      text: '',
      meta: { source: 'cron' },
    }),
    toolBlock({ id: 'cron-call-2', toolCallId: 'cron-call-2' }),
    Object.assign(userBlock('cron-2', 4), {
      text: 'Second scheduled prompt',
      meta: { source: 'cron' },
    }),
    toolBlock({ id: 'cron-call-3', toolCallId: 'cron-call-3' }),
  ];
  expect(
    collectTurnCallRows(blocks, 'user').map((row) => row.block.toolCallId),
  ).toEqual(['manual-call']);
  expect(
    collectTurnCallRows(blocks, 'cron-1').map((row) => row.block.toolCallId),
  ).toEqual(['cron-call-1', 'cron-call-2']);
  expect(
    collectTurnCallRows(blocks, 'cron-2').map((row) => row.block.toolCallId),
  ).toEqual(['cron-call-3']);
});

// 【補足】親の呼び出しの eventId が完了イベントで後ろにずれても、呼び出した順（親 → 子 → 次）の並びを保つこと。
it('keeps invocation order when a parent receives a later completion event', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({ id: 'parent', toolCallId: 'parent', eventId: 9 }),
      toolBlock({
        id: 'child',
        toolCallId: 'child',
        parentToolCallId: 'parent',
        eventId: 3,
      }),
      toolBlock({ id: 'next', toolCallId: 'next', eventId: 4 }),
    ],
    'u1',
  );
  expect(rows.map(({ block, depth }) => [block.toolCallId, depth])).toEqual([
    ['parent', 0],
    ['child', 1],
    ['next', 0],
  ]);
});

// 【補足】親がこのターン内に無い呼び出しは、深さ 0（最上位）として扱うこと。
it('treats a call whose parent is outside the turn as top level', () => {
  const rows = collectTurnCallRows(
    [
      userBlock('u1', 1),
      toolBlock({
        id: 'b1',
        toolCallId: 'c1',
        eventId: 2,
        parentToolCallId: 'not-in-this-turn',
      }),
    ],
    'u1',
  );
  expect(rows.map((row) => row.depth)).toEqual([0]);
});

// 【補足】行の見出しには呼び出しの対象（ファイルパス）を主に表示し、ツール名（ReadFile）はアイコンの隣に補助的に表示すること。
// 結果（エラーメッセージ）は折りたたみ時には出さず、見出しのクリックで展開したときに表示する。
it('shows the call object with the tool name as secondary, and expands details', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      eventId: 2,
      toolName: 'read_file',
      title: '',
      status: 'failed',
      rawInput: { file_path: 'src/orders.ts' },
      rawOutput: 'ENOENT: no such file',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  const header = view.querySelector('li > button');
  expect(view.textContent).toContain('src/orders.ts');
  expect(header?.textContent).toContain('ReadFile');
  const toolIcon = header?.querySelector('svg[class*="chatSummaryToolIcon"]');
  expect(toolIcon?.parentElement?.nextElementSibling?.textContent).toBe(
    'ReadFile',
  );

  expect(view.textContent).not.toContain('ENOENT');
  act(() => {
    header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(view.textContent).toContain('ENOENT');
});

// 【補足】所要時間の表示を確認する。clientReceivedAt から updatedAt までの差を 350ms / 1s / 5s のように丸めて表示する。
// 時刻情報が無い（0 の）過去の呼び出しは「—」とし、推測で時間を作らない。pending（未開始）の呼び出しには所要時間を出さない。
it('shows short and completed durations without inventing historical timing', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    ...[1350, 2000, 6000].map((updatedAt, index) =>
      toolBlock({ id: `b${index}`, toolCallId: `c${index}`, updatedAt }),
    ),
    toolBlock({
      id: 'history',
      toolCallId: 'history',
      clientReceivedAt: 0,
      createdAt: 0,
      updatedAt: 0,
    }),
    toolBlock({ id: 'pending', toolCallId: 'pending', status: 'pending' }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  const rows = view.querySelectorAll('li');
  expect(
    rows[0]?.querySelector('[aria-label="Elapsed: 350ms"]'),
  ).not.toBeNull();
  expect(rows[1]?.querySelector('[aria-label="Elapsed: 1s"]')).not.toBeNull();
  expect(rows[2]?.querySelector('[aria-label="Elapsed: 5s"]')).not.toBeNull();
  expect(rows[3]?.querySelector('[aria-label="Elapsed: —"]')).not.toBeNull();
  expect(rows[4]?.querySelector('[aria-label^="Elapsed:"]')).toBeNull();
});

// 【補足】記録された開始時刻（startedAt）と所要時間（durationMs）の両方がそろって完了した呼び出しでない限り、
// 所要時間の要素にツールチップ（開始・終了時刻）を付けないこと。各行は [status, 開始時刻あり, 所要時間あり]。
// vi.useFakeTimers() で時計を固定し、pointermove 後 300ms 進めてもツールチップが出ないことを確認する。
it.each([
  ['completed', false, true],
  ['completed', true, false],
  ['completed', false, false],
  ['in_progress', true, true],
])(
  'keeps elapsed without a tooltip unless both recorded times are complete (%s, start=%s, duration=%s)',
  (status, hasStart, hasDuration) => {
    vi.useFakeTimers();
    const start = new Date(2026, 8, 21, 10, 30, 0).getTime();
    vi.setSystemTime(start + 2000);
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'b1',
        toolCallId: 'c1',
        status,
        startedAt: hasStart ? start : undefined,
        durationMs: hasDuration ? 2000 : undefined,
        clientReceivedAt: start,
        updatedAt: start + 2000,
        rawInput: { description: 'Tool details' },
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
    const elapsed = view.querySelector('[aria-label^="耗时："]')!;
    expect(elapsed).not.toBeNull();
    expect(elapsed.hasAttribute('data-slot')).toBe(false);
    act(() => {
      elapsed.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(
      view.querySelector('li > button')?.hasAttribute('aria-description'),
    ).toBe(false);
  },
);

// 【補足】ツールチップの終了時刻は「記録された開始時刻 + 計測された所要時間」で計算し、
// リプレイ時にクライアントが受信した時刻（16:30:10）を使わないこと。保存済み履歴（loadCalls の timing）の値が優先される。
it.each([
  [4000, '10:30:04.000'],
  [255, '10:30:00.255'],
])(
  'uses recorded start plus measured duration for a %dms call, not replay receipt time',
  async (durationMs, end) => {
    vi.useFakeTimers();
    const startedAt = new Date(2026, 8, 21, 10, 30, 0).getTime();
    const receivedAt = new Date(2026, 8, 21, 16, 30, 10).getTime();
    vi.setSystemTime(receivedAt);
    connection.sessionId = 'session';
    transcript.blocks = [
      Object.assign(userBlock('u1', 1), { sourceRecordIds: ['record-1'] }),
      toolBlock({
        id: 'live',
        toolCallId: 'call',
        clientReceivedAt: receivedAt,
        updatedAt: receivedAt,
      }),
    ];
    client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
    loadCalls.mockResolvedValue([
      {
        depth: 0,
        block: toolBlock({
          id: 'saved',
          toolCallId: 'call',
          clientReceivedAt: 0,
          updatedAt: 0,
          rawOutput: 'Result',
        }),
        timing: { startedAt, durationMs },
        toolStatus: 'success',
      },
    ]);
    await act(async () => {
      render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
    });
    act(() => {
      container
        ?.querySelector('[aria-label^="耗时："]')
        ?.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      `开始时间：10:30:00.000结束时间：${end}`,
    );
  },
);

// 【補足】実行中の呼び出しは経過時間を 1 秒ごとなどに更新し、スピナーを表示すること。
// 完了したら経過時間の更新を止め（タイマーが残らない: getTimerCount が 0）、スピナーと「Running」表示を消す。
it('updates running time and stops when the call completes', () => {
  vi.useFakeTimers();
  vi.setSystemTime(3000);
  const running = toolBlock({
    id: 'b1',
    toolCallId: 'c1',
    status: 'in_progress',
  });
  transcript.blocks = [userBlock('u1', 1), running];
  const view = render(<TurnCallsPanel turnId="u1" />);
  expect(view.querySelector('[aria-label="Elapsed: 2s"]')).not.toBeNull();
  expect(view.querySelector('.animate-spin')).not.toBeNull();
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(view.querySelector('[aria-label="Elapsed: 4s"]')).not.toBeNull();
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({ id: 'b1', toolCallId: 'c1', updatedAt: 5000 }),
  ];
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    );
  });
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(view.querySelector('[aria-label="Elapsed: 4s"]')).not.toBeNull();
  expect(view.textContent).not.toContain('Running');
  expect(view.querySelector('.animate-spin')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

// 【補足】権限確認（permission_request → permission_resolved で承認）を経て実行中になったシェル呼び出しが、
// 承認時の引数（command / description）付きで 1 行だけ表示されること。preparing=true は、引数が空の準備段階の tool_call イベントが先に来るケース。
// 本物の SDK の reduceDaemonTranscriptEvents でイベント列からブロックを作り、実際のデータの流れに近づけている。
it.each([false, true])(
  'shows approved invocation details while running with preparation=%s',
  (preparing) => {
    connection.sessionId = 'session';
    prompt.status = 'streaming';
    const rawInput = {
      command: 'printf approved',
      description: 'Inspect approved command',
    };
    const toolCall = {
      toolCallId: 'approved-call',
      status: 'pending',
      rawInput,
      _meta: { toolName: 'run_shell_command' },
    };
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: 'Run command', promptId: 'p1' },
      ...(preparing
        ? normalizeDaemonEvent({
            v: 1,
            type: 'session_update',
            data: {
              ...toolCall,
              sessionUpdate: 'tool_call',
              rawInput: {},
            },
          })
        : []),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'permission_request',
        data: { requestId: 'permission-1', toolCall, options: [] },
      }),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'permission-1',
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        },
      }),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          ...toolCall,
          sessionUpdate: 'tool_call_update',
          status: 'in_progress',
          _meta: { toolName: 'run_shell_command', startedAt: Date.now() },
        },
      }),
    ]);
    transcript.blocks = [...state.blocks];
    const view = render(<TurnCallsPanel turnId={state.blocks[0]!.id} />);
    expect(view.querySelectorAll('li')).toHaveLength(1);
    expect(view.textContent).toContain(rawInput.description);
    expect(view.textContent).toContain('Running');
    act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
    expect(view.querySelector('pre')?.textContent).toBe(rawInput.command);
    expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  },
);

// 【補足】ツール名をローカライズ（中国語: 运行命令・读取文件）して表示し、内部名（run_shell_command 等）は出さないこと。
// 見出しには description（呼び出しの説明）をコマンドやタイトルより優先して表示し、説明が空白だけならファイルパスにフォールバックする。
// 展開すると引数（参数）としてコマンドと結果が表示される。
it('localizes names and prioritizes invocation descriptions over commands and titles', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      title: 'Shell: npm run format',
      rawInput: {
        command: 'npm run format',
        description: 'Format the updated design docs',
      },
      rawOutput: 'formatted',
    }),
    toolBlock({
      id: 'read',
      toolCallId: 'read',
      toolName: 'read_file',
      title: 'ReadFile: src/orders.ts',
      rawInput: { file_path: 'src/orders.ts', description: '检查订单逻辑' },
    }),
    toolBlock({
      id: 'fallback',
      toolCallId: 'fallback',
      toolName: 'read_file',
      rawInput: { file_path: 'src/fallback.ts', description: '   ' },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  const buttons = view.querySelectorAll<HTMLButtonElement>('li > button');
  const rows = view.querySelectorAll('li');
  expect(rows[0]?.textContent).toContain('运行命令');
  expect(rows[0]?.textContent).toContain('Format the updated design docs');
  expect(rows[0]?.textContent).not.toContain('npm run format');
  expect(rows[1]?.textContent).toContain('读取文件');
  expect(rows[1]?.textContent).toContain('检查订单逻辑');
  expect(rows[1]?.textContent).not.toContain('src/orders.ts');
  expect(rows[2]?.textContent).toContain('src/fallback.ts');
  expect(view.textContent).not.toMatch(/run_shell_command|read_file|ReadFile/);
  act(() => {
    buttons[0]?.click();
  });
  expect(view.textContent).toContain('参数');
  expect(view.textContent).toContain('npm run format');
  expect(view.textContent).toContain('formatted');
});

// 【補足】ツール種別の絞り込みドロップダウンの選択肢が、ローカライズしたツール名で重複なく並び、
// MCP ツール（mcp__サーバー__ツール）はサーバーが違っても「MCP」1 つにまとめられること。各選択肢で行数が変わることも確認する。
it('filters by localized tool names and groups MCP calls under one option', async () => {
  transcript.blocks = [
    userBlock('u1', 1),
    ...[
      'read_file',
      'read_file',
      'run_shell_command',
      'mcp__docs__lookup',
      'mcp__yuque__whoami',
    ].map((toolName, index) =>
      toolBlock({
        id: `tool-${index}`,
        toolCallId: `call-${index}`,
        toolName,
        rawOutput: 'done',
      }),
    ),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  const trigger = view.querySelector<HTMLButtonElement>(
    '[role="combobox"][aria-label="按工具类型筛选"]',
  )!;
  expect(trigger.dataset.slot).toBe('select-trigger');
  expect(trigger.classList.contains('ml-auto')).toBe(true);
  expect(trigger.textContent).toBe('全部工具');
  expect(view.querySelectorAll('li')).toHaveLength(5);

  async function select(label: string) {
    await act(async () => trigger.click());
    const options = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    expect(options.map((option) => option.textContent)).toEqual([
      '全部工具',
      '读取文件',
      '运行命令',
      'MCP',
    ]);
    const option = options.find((item) => item.textContent === label)!;
    await act(async () => option.click());
  }

  await select('读取文件');
  expect(view.querySelectorAll('li')).toHaveLength(2);
  expect(
    [...view.querySelectorAll('li')].every((row) =>
      row.textContent?.includes('读取文件'),
    ),
  ).toBe(true);
  await select('MCP');
  expect(view.querySelectorAll('li')).toHaveLength(2);
  expect(view.querySelectorAll('li [data-slot="badge"]')).toHaveLength(2);
  await select('全部工具');
  expect(view.querySelectorAll('li')).toHaveLength(5);
});

// 【補足】展開時、JSON の引数・結果は言語ラベル json 付きの Markdown コードブロックで整形表示すること。
// JSON として解釈できないシェル出力はそのまま（コードブロック化せず）表示する。
it('renders JSON arguments and results as Markdown code and keeps plain output unchanged', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'json',
      toolCallId: 'json',
      toolName: 'mcp__docs__lookup',
      rawInput: { query: 'orders' },
      rawOutput: '{"ok":true,"items":[1,2]}',
    }),
    toolBlock({
      id: 'plain',
      toolCallId: 'plain',
      toolName: 'run_shell_command',
      rawInput: { command: 'echo hello' },
      rawOutput: shellResult('hello {invalid JSON}'),
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const rows = view.querySelectorAll('li');
  expect(
    view.querySelector('[role="combobox"][aria-label="Filter by tool type"]')
      ?.textContent,
  ).toBe('All tools');
  const jsonBlocks = rows[0]!.querySelectorAll('pre code');
  expect(
    [...rows[0]!.querySelectorAll('[class*="codeBlockLang"]')].map(
      (label) => label.textContent,
    ),
  ).toEqual(['json', 'json']);
  expect(jsonBlocks).toHaveLength(2);
  expect(JSON.parse(jsonBlocks[0]!.textContent!)).toEqual({ query: 'orders' });
  expect(JSON.parse(jsonBlocks[1]!.textContent!)).toEqual({
    ok: true,
    items: [1, 2],
  });
  expect(rows[1]!.querySelector('[class*="codeBlockLang"]')).toBeNull();
  expect(
    [...rows[1]!.querySelectorAll('pre')]
      .filter((pre) => !pre.closest('details'))
      .map((pre) => pre.textContent),
  ).toEqual(['echo hello', 'hello {invalid JSON}']);
});

// 【補足】ターンにツール呼び出しが無ければ「No tool call records for this turn」の空表示を出すこと。
it('renders an empty state when the turn has no calls', () => {
  transcript.blocks = [userBlock('u1', 1)];
  const view = render(<TurnCallsPanel turnId="u1" />);
  expect(view.textContent).toContain('No tool call records for this turn');
});

// 【補足】5000 文字の値を含む長い JSON でも、表示は約 4100 文字未満に切り詰め「...」を付けること（巨大な出力で画面が重くならないため）。
it('keeps long JSON arguments and results in bounded Markdown code blocks', () => {
  const payload = { value: 'x'.repeat(5000) };
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'json',
      toolCallId: 'json',
      toolName: 'mcp__docs__lookup',
      rawInput: payload,
      rawOutput: JSON.stringify(payload),
    }),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      rawInput: { command: 'echo result' },
      rawOutput: shellResult(JSON.stringify(payload)),
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  const code = [...view.querySelectorAll('pre code')];
  expect(code).toHaveLength(3);
  for (const block of code) {
    expect(block.textContent).toContain('"value":');
    expect(block.textContent?.length).toBeLessThan(4100);
    expect(block.textContent).toContain('...');
  }
});

// 【補足】count 件のプロンプトを持つターンインデックス API を模す。start 指定が無ければ末尾（最新）のページを返す。
// snapshot は一覧の版を表す値で、ページをまたいで同じ版を読むために使われる。
function mockLongPromptIndex(count = 300) {
  const turns = Array.from({ length: count }, (_, index) => ({
    ordinal: index,
    turnId: `record-${index + 1}`,
    promptId: `prompt-${index + 1}`,
    kind: 'prompt' as const,
    label: `Prompt ${index + 1}`,
  }));
  client.getSessionTurnIndexPage.mockImplementation(
    async (_sessionId: string, options: { start?: number; limit: number }) => {
      const start = options.start ?? Math.max(0, turns.length - options.limit);
      return {
        snapshot: 'frozen-index',
        start,
        totalTurns: turns.length,
        turns: turns.slice(start, start + options.limit),
      };
    },
  );
}

// 【補足】5000 件のプロンプトがあっても、選択ドロップダウンは表示に必要なページだけ読み込む（選択肢は 20 件未満）こと。
// Home キーで先頭へ移動すると、先頭ページ（ordinal 0）を追加で読み込んで「Prompt 1」を表示する。
it('loads only the visible prompt page and supports keyboard navigation to early prompts', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  mockLongPromptIndex(5000);
  await navigationStore.refreshHead();
  loadCalls.mockResolvedValue([]);
  await act(async () => {
    render(<TurnCallsPanel turnId="record-5000" recordId="record-5000" />);
  });
  await act(async () => {
    container!
      .querySelector<HTMLButtonElement>('[aria-label="Prompt"]')!
      .click();
  });
  expect(document.querySelectorAll('[role="option"]').length).toBeLessThan(20);
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
  await act(async () =>
    document
      .querySelector('[role="listbox"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      ),
  );
  expect(document.querySelector('[role="option"]')?.textContent).toBe(
    'Prompt 1',
  );
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(2);
  expect(navigationStore.loadOrdinal).toHaveBeenCalledWith(0);
});

// 【補足】選択中の promptId（prompt-1）が最初に読む末尾ページに無い場合、同じ snapshot で先頭側のページを読み、
// 対応する recordId（record-1）を解決して履歴を読み込むこと。
it('restores an early prompt identity beyond the initial tail index page', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  mockLongPromptIndex();
  loadCalls.mockResolvedValue([]);
  await act(async () => {
    render(<TurnCallsPanel turnId="old-projection" promptId="prompt-1" />);
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'record-1');
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledWith('session', {
    snapshot: 'frozen-index',
    start: 0,
    limit: 300 - WEB_SHELL_TURN_INDEX_PAGE_SIZE,
  });
});

// 【補足】MCP 呼び出しには、折りたたみ時でも状態表示の前に「MCP」バッジを付けること。
// プレビューの kind が mcp_invocation の場合と、ツール名が mcp__ で始まる場合の両方を MCP と判定し、通常ツールには付けない。
it.each([
  [
    'lookup',
    { kind: 'mcp_invocation', serverId: 'docs', toolName: 'lookup' },
    true,
  ],
  ['mcp__docs__lookup', { kind: 'generic' }, true],
  ['read_file', { kind: 'generic' }, false],
])(
  'labels MCP calls before the status even when collapsed: %s',
  (toolName, preview, expected) => {
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'tool',
        toolCallId: 'call',
        toolName,
        preview,
        rawOutput: 'result text',
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
    const badge = view.querySelector('[data-slot="badge"]');
    expect(Boolean(badge)).toBe(expected);
    if (expected) {
      expect(badge?.textContent).toBe('MCP');
      expect(badge?.classList.contains('font-normal')).toBe(true);
      expect(badge?.classList.contains('text-[11px]')).toBe(true);
      expect(badge?.parentElement?.textContent).toBe('MCP已完成');
    }
    act(() => view.querySelector('li > button')?.click());
    expect(view.querySelector('pre')?.textContent).toBe('result text');
  },
);

// 【補足】汎用の tool_call 経由で MCP ツール（rawInput.name が mcp__...）を呼んだ場合も MCP と判定し、
// 「工具调用（ツール呼び出し）」という汎用名を見出しに出さないこと。
it('recognizes an MCP invocation inside tool_call', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      toolName: 'tool_call',
      rawInput: { name: 'mcp__yuque__yuque_whoami', arguments: {} },
      rawOutput: 'result',
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  expect(view.querySelector('[data-slot="badge"]')?.textContent).toBe('MCP');
  expect(view.querySelector('li > button')?.textContent).not.toContain(
    '工具调用',
  );
});

// 【補足】再接続後の実行中の呼び出しは、サーバーの startedAt ではなくブラウザーが受信した時刻を起点に経過時間を数えること
// （時計のずれを混ぜないため）。実行中はツールチップを出さない。
// 完了してサーバーの startedAt と durationMs がそろったら、それを使って開始・終了時刻のツールチップを表示する。
it('uses the browser clock after reconnect and server timing on completion', async () => {
  vi.useFakeTimers();
  const start = new Date(2026, 8, 21, 10, 30, 0).getTime();
  vi.setSystemTime(start + 4000);
  const user = Object.assign(userBlock('reloaded-user', 1), {
    promptId: 'prompt-1',
  });
  transcript.blocks = [
    user,
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      status: 'in_progress',
      startedAt: start,
      clientReceivedAt: start + 4000,
      updatedAt: start + 4000,
    }),
  ];
  const view = render(
    <TurnCallsPanel turnId="old-user-id" promptId="prompt-1" />,
    'zh-CN',
  );
  expect(view.querySelector('[aria-label="耗时：0ms"]')).not.toBeNull();
  act(() => {
    view
      .querySelector('[aria-label="耗时：0ms"]')
      ?.dispatchEvent(new Event('pointermove', { bubbles: true }));
    vi.advanceTimersByTime(300);
  });
  expect(
    view.querySelector('[aria-label="耗时：0ms"]')?.getAttribute('data-slot'),
  ).toBeNull();
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1700);
  });
  expect(view.querySelector('[aria-label="耗时：2s"]')).not.toBeNull();
  transcript.blocks = [
    user,
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      startedAt: start,
      durationMs: 4500,
      clientReceivedAt: start + 4000,
      updatedAt: start + 6000,
    }),
  ];
  await act(async () => {
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel turnId="old-user-id" promptId="prompt-1" />
      </I18nProvider>,
    );
  });
  act(() => {
    view
      .querySelector('[aria-label^="耗时："]')
      ?.dispatchEvent(new Event('pointermove', { bubbles: true }));
    vi.advanceTimersByTime(300);
  });
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
    '开始时间：10:30:00.000结束时间：10:30:04.500',
  );
});

// 【補足】シェル呼び出しを展開すると、コマンド・出力（前後の空白も保持）を別々に表示し、
// それ以外のメタ情報（timeout、notices、outputFiles、exitCode 等）は既定で閉じた「其他（その他）」の <details> にまとめること。
// 旧形式の text（Legacy envelope）は表示しない。
it('separates shell command, structured output and collapsed metadata', () => {
  const command = 'printf "hello\\n"\npwd';
  const output = '  hello\n/workspace\n';
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      rawInput: { command, description: 'Check workspace', timeout: 5000 },
      rawOutput: shellResult(output, {
        notices: ['cleanup notice'],
        outputFiles: ['output.log'],
      }),
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  act(() => view.querySelector('li > button')?.click());
  const fields = view.querySelectorAll('pre');
  expect(fields[0]?.textContent).toBe(command);
  expect(fields[1]?.textContent).toBe(output);
  expect(view.textContent).not.toContain('Legacy envelope');
  const other = view.querySelector('details');
  expect(other?.open).toBe(false);
  expect(other?.querySelector('summary')?.textContent).toBe('其他');
  expect(other?.textContent).toContain('5000');
  expect(other?.textContent).toContain('cleanup notice');
  expect(other?.textContent).toContain('output.log');
  expect(other?.textContent).toContain('exitCode');
  expect(other?.textContent).not.toContain('printf');
});

// 【補足】シェル出力が空の場合や旧形式・未知の版の結果でも、rawOutput を正として表示すること。
// 空なら「No output」、未知の版（version 2）なら text をフォールバック表示、旧形式の文字列はそのまま表示する。
// content にある古い内容（Do not show this stale content）は使わない。%j は値を JSON 形式でテスト名に埋め込む書式。
it.each([
  [shellResult(''), 'No output'],
  [shellResult('', { error: 'spawn failed', outcome: 'failed' }), 'No output'],
  [
    shellResult('not a known output', { version: 2, text: 'Future fallback' }),
    'Future fallback',
  ],
  [
    'Command: echo old\nOutput: old\nExit Code: 0',
    'Command: echo old\nOutput: old\nExit Code: 0',
  ],
  ['', 'No output'],
])(
  'keeps empty and legacy shell outputs authoritative: %j',
  (rawOutput, expected) => {
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'shell',
        toolCallId: 'shell',
        toolName: 'bash',
        rawInput: { command: 'echo old' },
        rawOutput,
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Do not show this stale content' },
          },
        ],
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />);
    act(() => view.querySelector('li > button')?.click());
    expect(view.querySelectorAll('pre')[1]?.textContent).toBe(expected);
  },
);

// 【補足】実行中のシェルの出力（ansiOutput を文字列化した 'working'）を本文に表示し、
// 進捗のメタ情報（totalLines 等）は <details> 側へ分けること。ansiOutput の生データは表示しない。
it('keeps live shell output separate from progress metadata', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'shell',
      toolCallId: 'shell',
      toolName: 'shell',
      status: 'in_progress',
      rawInput: { command: 'watch-task' },
      rawOutput: {
        ansiOutput: [[{ text: 'working', fg: '#00ff00' }]],
        totalLines: 1,
        totalBytes: 7,
        timeoutMs: 5000,
      },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector('li > button')?.click());
  expect(view.querySelectorAll('pre')[1]?.textContent).toBe('working');
  expect(view.querySelector('details')?.textContent).toContain('totalLines');
  expect(view.querySelector('details')?.textContent).not.toContain(
    'ansiOutput',
  );
});

// 【補足】read_file / write_file の行には「查看文件（ファイルを見る）」アイコンボタンを付け、
// 押すと行を展開せずに onOpenFile（添付ファイルとして右パネルで開く要求）を呼ぶこと。ボタンが見出しボタンの中に入れ子になっていないことも確認する。
it('opens read and write files independently of row expansion', async () => {
  const onOpenFile = vi.fn();
  fileActions.stat.mockResolvedValue({ type: 'file' });
  const filePath = `src/${'long-directory/'.repeat(20)}file.ts`;
  transcript.blocks = [
    userBlock('u1', 1),
    ...['read_file', 'write_file'].map((toolName) =>
      toolBlock({
        id: toolName,
        toolCallId: toolName,
        toolName,
        rawInput: { file_path: filePath },
      }),
    ),
  ];
  await act(async () => {
    render(
      <TurnCallsPanel
        turnId="u1"
        workspaceCwd="/workspace"
        onOpenFile={onOpenFile}
      />,
      'zh-CN',
    );
  });
  const buttons = [...(container?.querySelectorAll('button') ?? [])].filter(
    (button) => button.getAttribute('aria-label') === '查看文件',
  );
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    expect(button.textContent).toBe('');
    expect(button.querySelector('svg')).not.toBeNull();
    expect(button.parentElement?.closest('button')).toBeNull();
    await act(async () => button.click());
  }
  expect(onOpenFile).toHaveBeenCalledTimes(2);
  expect(onOpenFile).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: 'attachment',
      workspaceCwd: '/workspace',
      workspacePath: filePath,
    }),
  );
  expect(container?.querySelector('[aria-expanded="true"]')).toBeNull();
});

// 【補足】サブエージェント（agent ツール）の行をクリックすると、展開せずに onOpenAgent を呼び、
// 呼び出し ID・完全な結果・所属セッション ID・ワークスペースを渡すこと（サブエージェント詳細画面を開くため）。
it('opens agent details with the owning session and full tool result', () => {
  connection.sessionId = 'owner-session';
  const onOpenAgent = vi.fn();
  const rawOutput = { type: 'task_execution', executionId: 'agent-execution' };
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'agent',
      toolCallId: 'agent-call',
      toolName: 'agent',
      subagentSessionReady: true,
      rawInput: { subagent_type: 'test-engineer', description: 'Verify UI' },
      rawOutput,
    }),
  ];
  const view = render(
    <TurnCallsPanel
      turnId="u1"
      workspaceCwd="/workspace"
      onOpenAgent={onOpenAgent}
    />,
  );
  act(() => view.querySelector('li > button')?.click());
  expect(onOpenAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      callId: 'agent-call',
      rawOutput,
      subagentSessionReady: true,
    }),
    'owner-session',
    '/workspace',
  );
  expect(view.querySelector('li [aria-expanded]')).toBeNull();
});

// 【補足】edit（fileDiff を持つ結果）と write_file（content の diff）の結果を、チャットメッセージと同じ差分ビューで表示すること。
// 追加行・削除行がそれぞれのスタイル（lineAdd / lineDel）で描画され、fileDiff というキー名そのものは出さない。
it('renders edit and newly created file results with the message diff view', () => {
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'edit',
      toolCallId: 'edit',
      toolName: 'edit',
      rawInput: { file_path: 'edited.ts' },
      rawOutput: { fileDiff: '@@ -1 +1 @@\n-old value\n+updated value' },
    }),
    toolBlock({
      id: 'write',
      toolCallId: 'write',
      toolName: 'write_file',
      rawInput: { file_path: 'new.ts' },
      content: [{ type: 'diff', path: 'new.ts', newText: 'new file content' }],
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  expect(view.textContent).toContain('编辑文件');
  for (const button of view.querySelectorAll<HTMLButtonElement>('li > button'))
    act(() => button.click());
  expect(view.textContent).toContain('old value');
  expect(view.textContent).toContain('updated value');
  expect(view.textContent).toContain('new file content');
  expect(view.textContent).not.toContain('fileDiff');
  expect(view.querySelectorAll('[class*="codeBlockLang"]')).toHaveLength(2);
  expect(view.querySelectorAll('[class*="lineAdd"]')).toHaveLength(2);
  expect(
    view.querySelector('li')?.querySelectorAll('[class*="lineDel"]'),
  ).toHaveLength(1);
});

// 【補足】過去のターンは recordId で保存済み履歴を読み込み、記録された所要時間（219ms）と最終状態を表示すること。
// toolStatus が cancelled なら、ブロック上の failed ではなく「Cancelled」（警告色・斜線アイコン）として表示する。
it('loads historical calls by record identity with recorded timing and cancellation', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [userBlock('unrelated-live-user', 1)];
  client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
  loadCalls.mockResolvedValue([
    {
      kind: 'tool',
      key: 'tool:old',
      turnIndex: 1,
      depth: 0,
      block: toolBlock({
        id: 'old',
        toolCallId: 'old',
        toolName: 'run_shell_command',
        status: 'failed',
        clientReceivedAt: 0,
        updatedAt: 0,
        rawInput: { description: 'Historical call' },
        rawOutput: 'stopped',
      }),
      timing: { durationMs: 219 },
      toolStatus: 'cancelled',
    },
  ]);
  await act(async () => {
    render(
      <TurnCallsPanel turnId="history-page-1:user-1" recordId="durable-user" />,
    );
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'durable-user');
  expect(container?.textContent).toContain('Historical call');
  expect(container?.textContent).toContain('219ms');
  expect(container?.textContent).toContain('Cancelled');
  const cancelled = container?.querySelector(
    '.lucide-circle-slash',
  )?.parentElement;
  expect(cancelled?.textContent).toBe('Cancelled');
  expect(cancelled?.classList.contains('text-[var(--warning-color)]')).toBe(
    true,
  );
  expect(container?.querySelector('[aria-label="Failed"]')).toBeNull();
});

// 【補足】復元された選択が promptId だけで、ライブにそのブロックが無い場合、ターンインデックスで recordId を引いて履歴を読むこと。
it('resolves a restored prompt identity through the turn index when its live block is absent', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [userBlock('unrelated', 1)];
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 1,
    turns: [{ promptId: 'prompt-1', turnId: 'record-1' }],
  });
  loadCalls.mockResolvedValue([
    {
      depth: 0,
      block: toolBlock({
        id: 'old-tool',
        toolCallId: 'old-tool',
        rawInput: { description: 'Restored selected prompt' },
      }),
      timing: { durationMs: 515 },
    },
  ]);
  await act(async () => {
    render(<TurnCallsPanel turnId="old-projection" promptId="prompt-1" />);
  });
  expect(loadCalls).toHaveBeenCalledWith(expect.any(Function), 'record-1');
  expect(container?.textContent).toContain('Restored selected prompt');
});

// 【補足】古いターンの履歴読み込み中に別のターンへ切り替えたら、後から届いた古い結果を捨てること（競合状態の防止）。
it('discards a historical load after switching to another turn', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
  let finishOld: (rows: unknown[]) => void = () => {};
  loadCalls
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockResolvedValueOnce([]);
  await act(async () => {
    render(<TurnCallsPanel turnId="old" recordId="old-record" />);
  });
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="new" recordId="new-record" />
      </I18nProvider>,
    );
  });
  await act(async () => {
    finishOld([
      {
        kind: 'tool',
        key: 'old-call',
        depth: 0,
        turnIndex: 1,
        block: toolBlock({
          id: 'old-call',
          toolCallId: 'old-call',
          rawInput: { description: 'Wrong turn' },
        }),
      },
    ]);
  });
  expect(container?.textContent).not.toContain('Wrong turn');
  expect(container?.textContent).toContain('No tool call records');
});

// 【補足】完了済みターンでは、ライブの簡略化された出力（Compact preview）より保存済みの完全な結果を表示すること。
// その後ライブのブロック列から当該ターンが消えても、読み込み済みの結果と所要時間を保持し、再読み込みしない。
it('preserves full recorded results and the selected turn after live history is trimmed', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [
    Object.assign(userBlock('u1', 1), { sourceRecordIds: ['record-1'] }),
    toolBlock({
      id: 'live',
      toolCallId: 'call',
      updatedAt: 1250,
      rawOutput: 'Compact preview',
    }),
  ];
  client.getSessionTurnIndexPage.mockResolvedValue({ snapshot: 'snapshot' });
  loadCalls.mockResolvedValue([
    {
      depth: 0,
      block: toolBlock({
        id: 'saved',
        toolCallId: 'call',
        rawOutput: 'Full recorded output',
      }),
      timing: { durationMs: 250 },
      toolStatus: 'success',
    },
  ]);
  await act(async () => {
    render(<TurnCallsPanel turnId="u1" />);
  });
  act(() => container?.querySelector('li > button')?.click());
  expect(container?.textContent).toContain('Full recorded output');
  expect(container?.textContent).not.toContain('Compact preview');
  expect(
    container?.querySelector('li > button')?.getAttribute('aria-description'),
  ).toBeNull();
  transcript.blocks = [userBlock('later-turn', 10)];
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    );
  });
  expect(container?.textContent).toContain('Full recorded output');
  expect(container?.textContent).toContain('250ms');
  expect(loadCalls).toHaveBeenCalledTimes(1);
});

// 【補足】getSessionToolCalls が返す保存済みのイベント列（ユーザーメッセージ + 完了した read_file 呼び出し 1 件）を作るヘルパー。
// 本物の loadTurnCalls がこれを解釈して行に変換する。
function recordedCalls(recordId: string, description: string) {
  return {
    v: 1 as const,
    sessionId: 'session',
    turnId: recordId,
    events: [
      {
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Recorded prompt' },
          _meta: { qwenTranscript: { sourceRecordIds: [recordId] } },
        },
      },
      {
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: `${recordId}-call`,
          status: 'completed',
          rawInput: { description },
          _meta: { toolName: 'read_file', startedAt: 1000, durationMs: 500 },
        },
      },
    ],
  };
}

// 【補足】実行中（streaming / waiting）はライブのブロックだけを使い、履歴 API を呼ばないこと。Refresh はインデックスの再取得だけ。
// プロンプトが idle になったら保存済み履歴を 1 回だけ読み、読み込み中もライブの内容を表示し続けて空表示にちらつかない。
// 読み込み後は保存済みの内容に置き換わり、以後の再描画で再読み込みしない。
it('uses live blocks without history requests and reads once on settlement without flashing empty', async () => {
  connection.sessionId = 'session';
  prompt.status = 'waiting';
  const user = Object.assign(userBlock('live', 1), {
    sourceRecordIds: ['record-live'],
    promptId: 'prompt-live',
  });
  transcript.blocks = [
    user,
    toolBlock({
      id: 'live-call',
      toolCallId: 'record-live-call',
      rawInput: { description: 'Live description' },
      status: 'in_progress',
    }),
  ];
  const panel = () => (
    <TurnCallsPanel
      turnId="live"
      recordId="record-live"
      promptId="prompt-live"
    />
  );
  const view = render(panel());
  expect(view.textContent).toContain('Live description');
  for (const status of ['streaming', 'waiting', 'streaming']) {
    prompt.status = status;
    transcript.blocks = [...transcript.blocks];
    await act(async () =>
      root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
    );
  }
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  const refresh = [...view.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
  expect(view.textContent).toContain('Live description');

  let finish!: (result: ReturnType<typeof recordedCalls>) => void;
  client.getSessionToolCalls.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  prompt.status = 'idle';
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-live'],
  ]);
  expect(view.textContent).toContain('Live description');
  expect(view.querySelector('[data-web-shell-turn-calls-empty]')).toBeNull();
  await act(async () =>
    finish(recordedCalls('record-live', 'Recorded full description')),
  );
  expect(view.textContent).toContain('Recorded full description');
  expect(view.textContent).not.toContain('Live description');
  transcript.blocks = [...transcript.blocks];
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(client.getSessionToolCalls).toHaveBeenCalledTimes(1);
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
});

// 【補足】プロンプト選択ドロップダウンのレイアウトと動作を確認する。
// - 選択欄は件数表示・ツール絞り込みより前の行にあり、「All」の選択肢は無い。Refresh ボタンは右寄せ
// - 選択肢は ordinal 順の過去プロンプト + 送信直後の暫定プロンプト（Running prompt）
// - 過去プロンプトを選ぶとそのターンの履歴だけを読み、暫定プロンプトを選ぶと履歴を読まずにライブ表示へ切り替える
it('puts prompt selection before the count without All and loads only the selected historical turn', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    Object.assign(userBlock('live', 1), { promptId: 'prompt-live' }),
  ];
  const turns: DaemonSessionTurnIndexEntry[] = [
    {
      turnId: 'record-2',
      promptId: 'prompt-2',
      ordinal: 1,
      kind: 'prompt',
      label: 'Second prompt',
    },
    {
      turnId: 'record-1',
      promptId: 'prompt-1',
      ordinal: 0,
      kind: 'prompt',
      label: 'First prompt',
    },
  ];
  navigation.indexPages.set(0, { turns });
  navigation.provisionalTurns = [
    {
      promptId: 'prompt-live',
      provisionalId: 'pending',
      blockId: 'live',
      label: 'Running prompt',
    },
  ];
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 2,
    turns,
  });
  client.getSessionToolCalls.mockImplementation(
    (_sessionId: string, turnId: string) =>
      Promise.resolve(recordedCalls(turnId, `Calls for ${turnId}`)),
  );
  const onSelect = vi.fn(
    (
      turnId: string,
      recordId?: string,
      promptId?: string,
      promptLabel?: string,
    ) => {
      root?.render(
        <I18nProvider language="en">
          <TurnCallsPanel
            turnId={turnId}
            recordId={recordId}
            promptId={promptId}
            promptLabel={promptLabel}
            onSelectPrompt={onSelect}
          />
        </I18nProvider>,
      );
    },
  );
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="record-1"
        recordId="record-1"
        promptId="prompt-1"
        onSelectPrompt={onSelect}
      />,
    ),
  );
  const trigger = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Prompt"]',
  )!;
  expect(trigger.textContent).toBe('First prompt');
  expect(container!.querySelectorAll('[role="combobox"]')[0]).toBe(trigger);
  expect(trigger.classList.contains('flex-1')).toBe(false);
  expect(trigger.classList.contains('max-w-64')).toBe(true);
  const promptRow = trigger.parentElement!;
  expect(promptRow.textContent).toBe('First promptRefresh');
  expect(promptRow.nextElementSibling?.textContent).toBe(
    '1 tool callsAll tools',
  );
  expect(
    promptRow
      .querySelector('.lucide-refresh-cw')
      ?.closest('button')
      ?.classList.contains('ml-auto'),
  ).toBe(true);
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-1'],
  ]);
  await act(async () => trigger.click());
  const options = [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ];
  expect(options.map((option) => option.textContent)).toEqual([
    'First prompt',
    'Second prompt',
    'Running prompt',
  ]);
  await act(async () => options[1]!.click());
  expect(onSelect).toHaveBeenCalledWith(
    'record-2',
    'record-2',
    'prompt-2',
    'Second prompt',
  );
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-1'],
    ['session', 'record-2'],
  ]);
  expect(container!.textContent).toContain('Calls for record-2');
  expect(container!.textContent).not.toContain('Calls for record-1');
  await act(async () => trigger.click());
  const runningOption = [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((option) => option.textContent === 'Running prompt')!;
  await act(async () => runningOption.click());
  expect(onSelect).toHaveBeenLastCalledWith(
    'live',
    undefined,
    'prompt-live',
    'Running prompt',
  );
  expect(client.getSessionToolCalls).toHaveBeenCalledTimes(2);
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
});

// 【補足】送信直後でユーザーブロックも記録もまだ無い暫定プロンプトでも、選択欄にそのラベルを表示でき、履歴 API を呼ばないこと。
it('keeps a provisional running prompt selectable before its user block or record arrives', async () => {
  connection.sessionId = 'session';
  prompt.status = 'waiting';
  transcript.blocks = [];
  navigation.provisionalTurns = [
    {
      promptId: 'pending-prompt',
      provisionalId: 'pending',
      label: 'Pending prompt',
    },
  ];
  const view = render(
    <TurnCallsPanel turnId="pending" promptId="pending-prompt" />,
  );
  expect(view.querySelector('[aria-label="Prompt"]')?.textContent).toBe(
    'Pending prompt',
  );
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
});

// 【補足】履歴の読み込み中にセッションが切り替わったら、旧セッションの応答が後から届いても表示しないこと。
it('discards a history response that arrives after the session changes', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  let finish!: (result: ReturnType<typeof recordedCalls>) => void;
  client.getSessionToolCalls.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () =>
    render(<TurnCallsPanel turnId="old" recordId="record-old" />),
  );
  connection.sessionId = 'another-session';
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('record-new', 'New session calls'),
  );
  await act(async () =>
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="new" recordId="record-new" />
      </I18nProvider>,
    ),
  );
  await act(async () =>
    finish(recordedCalls('record-old', 'Old session calls')),
  );
  expect(container?.textContent).toContain('New session calls');
  expect(container?.textContent).not.toContain('Old session calls');
});

// 【補足】Refresh（刷新）を押すと、選択中のプロンプトを保ったまま履歴とインデックスを 1 回ずつ再取得し、
// 呼び出し一覧とプロンプトのラベルを更新すること。その後ナビゲーションのインデックスが更新されたら、追加の API 呼び出し無しでラベルが追従する。
it('refreshes historical calls and prompt labels once while retaining the selected prompt', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  client.getSessionToolCalls
    .mockResolvedValueOnce(recordedCalls('record-1', 'Initial calls'))
    .mockResolvedValueOnce(recordedCalls('record-1', 'Refreshed calls'));
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 'snapshot',
    start: 0,
    totalTurns: 1,
    turns: [
      {
        turnId: 'record-1',
        promptId: 'prompt-1',
        ordinal: 0,
        kind: 'prompt',
        label: 'Updated prompt label',
      },
    ],
  });
  const cachedTurn: DaemonSessionTurnIndexEntry = {
    turnId: 'record-1',
    promptId: 'prompt-1',
    ordinal: 0,
    kind: 'prompt',
    label: 'Selected prompt',
  };
  navigation.indexPages.set(0, {
    snapshot: 'older-snapshot',
    turns: [cachedTurn],
  });
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="record-1"
        recordId="record-1"
        promptId="prompt-1"
        promptLabel="Selected prompt"
      />,
      'zh-CN',
    ),
  );
  expect(container?.textContent).toContain('共 1 次工具调用');
  expect(container?.textContent).toContain('Initial calls');
  expect(client.getSessionToolCalls).toHaveBeenCalledTimes(1);
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
  const refresh = [...container!.querySelectorAll('button')].find(
    (button) => button.textContent === '刷新',
  )!;
  expect(refresh.querySelector('.lucide-refresh-cw')).not.toBeNull();
  await act(async () => refresh.click());
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'record-1'],
    ['session', 'record-1'],
  ]);
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  expect(container?.textContent).toContain('Refreshed calls');
  expect(container?.textContent).not.toContain('Initial calls');
  expect(container?.querySelector('[aria-label="提示词"]')?.textContent).toBe(
    'Updated prompt label',
  );
  navigation.indexPages = new Map(navigation.indexPages);
  navigation.indexPages.set(0, {
    snapshot: 'newer-snapshot',
    turns: [{ ...cachedTurn, label: 'New navigation label' }],
  });
  await act(async () =>
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel
          turnId="record-1"
          recordId="record-1"
          promptId="prompt-1"
        />
      </I18nProvider>,
    ),
  );
  expect(container?.querySelector('[aria-label="提示词"]')?.textContent).toBe(
    'New navigation label',
  );
  expect(client.getSessionTurnIndexPage).toHaveBeenCalledTimes(1);
});

// 【補足】実行中の cron プロンプトを選択した場合、そのターンのライブ呼び出しを表示し、履歴 API を一切呼ばないこと。
// 直前の手動ターンの呼び出しは含めず、後続の空の cron ブロックでもターンを区切らない。
it('uses live calls for the selected active cron prompt without reading history', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    userBlock('manual', 1),
    toolBlock({
      id: 'old-call',
      toolCallId: 'old-call',
      rawInput: { description: 'Earlier manual call' },
    }),
    Object.assign(userBlock('cron-live', 2), {
      text: 'Scheduled check',
      meta: { source: 'cron' },
      promptId: 'cron-prompt',
      sourceRecordIds: ['cron-record'],
    }),
    toolBlock({
      id: 'cron-call',
      toolCallId: 'cron-call',
      status: 'in_progress',
      rawInput: { description: 'Current scheduled call' },
    }),
    Object.assign(userBlock('empty-cron', 3), {
      text: '',
      meta: { source: 'cron' },
    }),
  ];
  await act(async () =>
    render(
      <TurnCallsPanel
        turnId="cron-live"
        recordId="cron-record"
        promptId="cron-prompt"
      />,
    ),
  );
  expect(container?.textContent).toContain('Current scheduled call');
  expect(container?.textContent).not.toContain('Earlier manual call');
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(client.getSessionTranscriptPage).not.toHaveBeenCalled();
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
});

// 【補足】結果の JSON 化（toJSON の呼び出し）は行を展開するまで遅延すること（大きな結果で無駄な処理をしないため）。
// 記録された所要時間 0 を「0ms」と表示し、パスはワークスペース相対（src/a.ts）で表示する。
it('defers serialization until expansion and displays recorded zero duration', () => {
  const toJSON = vi.fn(() => ({ answer: 42 }));
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'b1',
      toolCallId: 'c1',
      toolName: 'read_file',
      rawInput: { file_path: '/workspace/src/a.ts' },
      rawOutput: { toJSON },
      durationMs: 0,
      startedAt: 1000,
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  expect(toJSON).not.toHaveBeenCalled();
  expect(view.textContent).toContain('0ms');
  expect(view.textContent).toContain('src/a.ts');
  expect(view.textContent).not.toContain('/workspace/src/a.ts');
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(toJSON).toHaveBeenCalled();
});

// 【補足】選択中のプロンプトを特定できない場合は空表示ではなく「Could not locate」のアラートを出すこと。
// 選択欄を開いていない状態での Refresh 失敗も「Could not refresh the prompt list」のアラートで知らせ、リストは開かない。
it('shows unresolved prompt and closed-selector refresh failures as alerts', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  await act(async () =>
    render(<TurnCallsPanel turnId="missing" promptId="missing" />),
  );
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not locate',
  );
  expect(container?.textContent).not.toContain('No tool call records');
  client.getSessionTurnIndexPage.mockRejectedValue(new Error('unavailable'));
  const refresh = [...container!.querySelectorAll('button')].find(
    (b) => b.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not refresh the prompt list',
  );
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

// 【補足】受付済みの暫定プロンプトとインデックス上のプロンプトが同じ promptId なら 1 つの選択肢にまとめること。
// 既に読み込み済みのインデックスを再利用し、選択欄を開いても API を呼ばない。
it('merges admitted and indexed prompt identities and reuses the successful index', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [Object.assign(userBlock('u1', 1), { promptId: 'p1' })];
  navigation.provisionalTurns = [
    {
      promptId: 'p1',
      provisionalId: 'live:p1',
      blockId: 'u1',
      label: 'Same prompt',
    },
  ];
  navigation.indexPages.set(0, {
    snapshot: 'before-completion',
    turns: [
      {
        ordinal: 0,
        turnId: 'r1',
        promptId: 'p1',
        kind: 'prompt',
        label: 'Same prompt',
      },
    ],
  });
  client.getSessionTurnIndexPage.mockResolvedValue({
    snapshot: 's',
    start: 0,
    totalTurns: 1,
    turns: [
      {
        ordinal: 0,
        turnId: 'r1',
        promptId: 'p1',
        kind: 'prompt',
        label: 'Same prompt',
      },
    ],
  });
  navigation.provisionalTurns = [];
  const view = render(<TurnCallsPanel turnId="u1" promptId="p1" />);
  const trigger = view.querySelector<HTMLButtonElement>(
    '[aria-label="Prompt"]',
  )!;
  await act(async () => trigger.click());
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  await act(async () =>
    document.querySelector<HTMLElement>('[role="option"]')!.click(),
  );
  await act(async () => trigger.click());
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
});

// 【補足】ライブのブロックから保存済み履歴のブロックに置き換わっても、同じ呼び出しの展開状態（aria-expanded）を保つこと。
it('preserves expanded state when a call settles into a different projection block', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    Object.assign(userBlock('u1', 1), {
      sourceRecordIds: ['r1'],
      promptId: 'p1',
    }),
    toolBlock({
      id: 'live-block',
      toolCallId: 'r1-call',
      rawInput: { description: 'Live' },
    }),
  ];
  const panel = () => (
    <TurnCallsPanel turnId="u1" recordId="r1" promptId="p1" />
  );
  const view = render(panel());
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  client.getSessionToolCalls.mockResolvedValue(recordedCalls('r1', 'Saved'));
  prompt.status = 'idle';
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(view.textContent).toContain('Saved');
  expect(view.querySelector('li > button')?.getAttribute('aria-expanded')).toBe(
    'true',
  );
});

// 【補足】選択中の絞り込み対象のツールが一覧から消えたら絞り込みを「全部工具（すべて）」に戻し、
// そのツールが再び現れても以前の絞り込みを復元しないこと。失敗した呼び出しでも行に余計な画像アイコン（role="img"）を出さないことも確認する。
it('resets a vanished filter and does not restore it when that tool returns', async () => {
  const read = toolBlock({
    id: 'read',
    toolCallId: 'read',
    toolName: 'read_file',
    status: 'failed',
    rawOutput: 'failed',
  });
  const shell = toolBlock({
    id: 'shell',
    toolCallId: 'shell',
    toolName: 'run_shell_command',
  });
  const user = userBlock('u1', 1);
  transcript.blocks = [user, read, shell];
  const view = render(<TurnCallsPanel turnId="u1" />, 'zh-CN');
  expect(view.querySelector('li [role="img"]')).toBeNull();
  const trigger = view.querySelector<HTMLButtonElement>(
    '[aria-label="按工具类型筛选"]',
  )!;
  await act(async () => trigger.click());
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((el) => el.textContent === '读取文件')!
      .click(),
  );
  expect(view.querySelectorAll('li')).toHaveLength(1);
  transcript.blocks = [user, shell];
  await act(async () =>
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    ),
  );
  expect(trigger.textContent).toBe('全部工具');
  transcript.blocks = [user, read, shell];
  await act(async () =>
    root?.render(
      <I18nProvider language="zh-CN">
        <TurnCallsPanel turnId="u1" />
      </I18nProvider>,
    ),
  );
  expect(view.querySelectorAll('li')).toHaveLength(2);
  expect(trigger.textContent).toBe('全部工具');
});

// 【補足】JSON の数値表記（巨大な整数、1e400、-0）や重複キーを、JSON.parse/stringify で失わずに元の文字列どおり表示すること。
it('preserves JSON number lexemes and duplicate keys in Markdown', () => {
  const output = '{"id":12345678901234567890,"n":1e400,"zero":-0,"a":1,"a":2}';
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({ id: 'tool', toolCallId: 'call', rawOutput: output }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(view.querySelector('pre code')?.textContent?.trim()).toBe(output);
});

// 【補足】別のプロンプトが待ち行列にあっても、先に受け付けたプロンプトはライブ扱いのままで、履歴 API を呼ばず、アラートも出さないこと。
it('keeps an earlier admitted prompt live while another prompt is queued', async () => {
  connection.sessionId = 'session';
  prompt.status = 'waiting';
  transcript.blocks = [];
  navigation.provisionalTurns = ['first', 'second'].map((promptId) => ({
    promptId,
    provisionalId: promptId,
    label: promptId,
  }));
  await act(async () =>
    render(<TurnCallsPanel turnId="first" promptId="first" />),
  );
  expect(client.getSessionTurnIndexPage).not.toHaveBeenCalled();
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  expect(container?.querySelector('[role="alert"]')).toBeNull();
});

// 【補足】サーバーの時計が ±1 時間ずれていても、実行中の経過時間はブラウザーの時計（受信時刻からの差）で計算し、4 秒と表示すること。
it.each([3600000, -3600000])(
  'does not mix a server clock offset of %s with browser elapsed time',
  (offset) => {
    vi.useFakeTimers();
    vi.setSystemTime(10000000);
    prompt.status = 'streaming';
    transcript.blocks = [
      userBlock('u1', 1),
      toolBlock({
        id: 'tool',
        toolCallId: 'call',
        status: 'in_progress',
        startedAt: 9996000 + offset,
        clientReceivedAt: 9996000,
        updatedAt: 10000000,
      }),
    ];
    const view = render(<TurnCallsPanel turnId="u1" />);
    expect(
      view
        .querySelector('[aria-label^="Elapsed:"]')
        ?.getAttribute('aria-label'),
    ).toBe('Elapsed: 4s');
  },
);

// 【補足】ゴール機能のランタイム/制御から差し込まれたメッセージ（meta.source）でもターンを区切らないこと。
it.each(['goal_runtime', 'goal_control'])(
  'keeps calls after an injected %s message',
  (source) => {
    const rows = collectTurnCallRows(
      [
        userBlock('u1', 1),
        toolBlock({ id: 'first', toolCallId: 'first' }),
        Object.assign(userBlock('goal', 2), { meta: { source } }),
        toolBlock({ id: 'second', toolCallId: 'second' }),
      ],
      'u1',
    );
    expect(rows.map((row) => row.block.toolCallId)).toEqual([
      'first',
      'second',
    ]);
  },
);

// 【補足】過去ページの読み込み失敗（operation: 'older'）のように、インデックス以外のナビゲーションエラーではアラートを出さないこと。
it('does not turn an unrelated history navigation failure into an index alert', async () => {
  connection.sessionId = 'session';
  navigation.error = { operation: 'older', message: 'history unavailable' };
  transcript.blocks = [];
  loadCalls.mockResolvedValue([]);
  await act(async () =>
    render(<TurnCallsPanel turnId="record" recordId="record" />),
  );
  expect(container?.querySelector('[role="alert"]')).toBeNull();
});

// 【補足】保存済み履歴に親しか含まれていなくても、ライブに残っている子の呼び出しを親の直後に深さ 1 で表示すること。
// 深さは CSS 変数 --turn-call-depth で行に渡される。
it('keeps retained live children beside their recorded parent after settlement', async () => {
  connection.sessionId = 'session';
  const parent = toolBlock({
    id: 'parent',
    toolCallId: 'parent',
    toolName: 'agent',
    rawInput: { description: 'Parent' },
  });
  const child = toolBlock({
    id: 'child',
    toolCallId: 'child',
    toolName: 'read_file',
    parentToolCallId: 'parent',
    rawInput: { description: 'Child' },
  });
  const later = toolBlock({
    id: 'later',
    toolCallId: 'later',
    toolName: 'glob',
    rawInput: { description: 'Later' },
  });
  transcript.blocks = [
    Object.assign(userBlock('u1', 1), { sourceRecordIds: ['r1'] }),
    parent,
    child,
    later,
  ];
  loadCalls.mockResolvedValue([
    { block: parent, depth: 0 },
    { block: later, depth: 0 },
  ]);
  await act(async () => render(<TurnCallsPanel turnId="u1" recordId="r1" />));
  const rows = [
    ...container!.querySelectorAll<HTMLElement>(
      '[data-web-shell-turn-calls] > li',
    ),
  ];
  expect(
    rows.map((row) => row.textContent?.match(/Parent|Child|Later/)?.[0]),
  ).toEqual(['Parent', 'Child', 'Later']);
  expect(
    rows.map((row) => row.style.getPropertyValue('--turn-call-depth')),
  ).toEqual(['0', '1', '0']);
});

// 【補足】同じブロックのまま recordId が変わり、新しい記録の読み込みが失敗した場合、古い記録の行を残さず消してアラートを出すこと。
it('drops saved rows when the durable record changes and its replacement fails', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  loadCalls.mockResolvedValue([
    { block: toolBlock({ id: 'old', toolCallId: 'old' }), depth: 0 },
  ]);
  await act(async () =>
    render(<TurnCallsPanel turnId="same-block" recordId="old-record" />),
  );
  expect(container?.querySelectorAll('li')).toHaveLength(1);
  loadCalls.mockRejectedValue(new Error('unavailable'));
  await act(async () =>
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="same-block" recordId="new-record" />
      </I18nProvider>,
    ),
  );
  expect(container?.querySelectorAll('li')).toHaveLength(0);
  expect(container?.querySelector('[role="alert"]')).not.toBeNull();
});

// 【補足】実行中の経過時間の更新（時計のティック）で再描画されても、展開済みの結果を再び JSON 化しないこと（メモ化の確認）。
it('does not reserialize expanded results on clock ticks', () => {
  vi.useFakeTimers();
  vi.setSystemTime(5000);
  const toJSON = vi.fn(() => ({ answer: 42 }));
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'tool',
      toolCallId: 'call',
      status: 'in_progress',
      rawOutput: { toJSON },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(toJSON).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(2000));
  expect(toJSON).toHaveBeenCalledTimes(1);
});

// 【補足】3000 行の大きな差分は 6000 文字未満に切り詰め、「Diff truncated」の注記を表示すること。
// 差分表示に使わない結果オブジェクトは JSON 化しない。
it('bounds large file diffs with an explicit truncation notice without serializing the unused result', () => {
  const toJSON = vi.fn(() => ({ unused: 'result' }));
  transcript.blocks = [
    userBlock('u1', 1),
    toolBlock({
      id: 'edit',
      toolCallId: 'edit',
      toolName: 'edit',
      rawOutput: {
        fileDiff: '@@ -0,0 +1,3000 @@\n' + '+line\n'.repeat(3000),
        toJSON,
      },
    }),
  ];
  const view = render(<TurnCallsPanel turnId="u1" />);
  act(() => view.querySelector<HTMLButtonElement>('li > button')!.click());
  expect(
    view.querySelector('[aria-label="File diff"]')!.textContent!.length,
  ).toBeLessThan(6000);
  expect(view.textContent).toContain('Diff truncated');
  expect(toJSON).not.toHaveBeenCalled();
});

// 【補足】自分が送信したプロンプトについて、暫定ターンの promptId（sender-prompt）を選択に取り込み（onSelectPrompt で通知）、
// 実行中はライブの呼び出しを表示すること。完了してインデックスに記録が載ったら、その recordId で履歴を 1 回だけ読む。
it('adopts the sender prompt identity and retains live calls until one settled history read', async () => {
  connection.sessionId = 'session';
  prompt.status = 'streaming';
  transcript.blocks = [
    userBlock('local-user', 1),
    toolBlock({
      id: 'sender-call',
      toolCallId: 'sender-record-call',
      promptId: 'sender-prompt',
      toolName: 'read_file',
      status: 'in_progress',
      rawInput: { description: 'Live sender call' },
    }),
  ];
  navigation.provisionalTurns = [
    {
      provisionalId: 'admitted',
      blockId: 'local-user',
      promptId: 'sender-prompt',
      label: 'Sender prompt',
    },
  ];
  const selected: {
    turnId: string;
    recordId?: string;
    promptId?: string;
    promptLabel?: string;
  } = { turnId: 'local-user' };
  const panel = () => (
    <TurnCallsPanel {...selected} onSelectPrompt={onSelectPrompt} />
  );
  const onSelectPrompt = vi.fn(
    (
      turnId: string,
      recordId?: string,
      promptId?: string,
      promptLabel?: string,
    ) => {
      Object.assign(selected, { turnId, recordId, promptId, promptLabel });
      root?.render(<I18nProvider language="en">{panel()}</I18nProvider>);
    },
  );
  await act(async () => render(panel()));
  expect(onSelectPrompt).toHaveBeenCalledWith(
    'local-user',
    undefined,
    'sender-prompt',
    undefined,
  );
  expect(container!.textContent).toContain('Live sender call');
  expect(client.getSessionToolCalls).not.toHaveBeenCalled();
  const trigger = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Prompt"]',
  )!;
  await act(async () => trigger.click());
  expect(
    document.querySelector('[role="option"][aria-selected="true"]')
      ?.textContent,
  ).toBe('Sender prompt');
  await act(async () => trigger.click());
  navigation.provisionalTurns = [];
  navigation.indexPages.set(0, {
    snapshot: 'settled',
    turns: [
      {
        ordinal: 0,
        turnId: 'sender-record',
        promptId: 'sender-prompt',
        label: 'Sender prompt',
        kind: 'prompt',
      },
    ],
  });
  prompt.status = 'idle';
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('sender-record', 'Saved sender call'),
  );
  await act(async () =>
    root?.render(<I18nProvider language="en">{panel()}</I18nProvider>),
  );
  expect(client.getSessionToolCalls.mock.calls).toEqual([
    ['session', 'sender-record'],
  ]);
  expect(container!.textContent).toContain('Saved sender call');
});

// 【補足】ナビゲーションの位置情報（locations）で、ライブのユーザーブロックに対応する記録 ID が分かれば、それを選択に取り込むこと。
it('adopts the settled sender record identity from its live navigation location', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [userBlock('local-user', 1)];
  navigation.locations.set('sender-record', {
    turnId: 'sender-record',
    blockId: 'local-user',
    view: 'live',
  });
  const onSelectPrompt = vi.fn();
  await act(async () =>
    render(
      <TurnCallsPanel turnId="local-user" onSelectPrompt={onSelectPrompt} />,
    ),
  );
  expect(onSelectPrompt).toHaveBeenCalledWith(
    'local-user',
    'sender-record',
    undefined,
    undefined,
  );
});

// 【補足】選択に recordId / promptId が明示されている場合はそれを保ち、ナビゲーションの情報で上書きしないこと。
// また、別のセッションが所有するパネル（ownerSessionId が接続中のセッションと異なる）では、現在のセッションの情報を取り込まないこと。
it.each([false, true])(
  'keeps an explicit sender identity or rejects navigation from another owner (foreign owner=%s)',
  async (foreignOwner) => {
    connection.sessionId = 'session';
    prompt.status = 'streaming';
    transcript.blocks = [userBlock('local-user', 1)];
    navigation.provisionalTurns = [
      {
        provisionalId: 'admitted',
        blockId: 'local-user',
        promptId: 'sender-prompt',
        label: 'Sender prompt',
      },
    ];
    navigation.locations.set('sender-record', {
      turnId: 'sender-record',
      blockId: 'local-user',
      view: 'live',
    });
    client.getSessionToolCalls.mockResolvedValue(
      recordedCalls('explicit-record', 'Explicit calls'),
    );
    const onSelectPrompt = vi.fn();
    await act(async () =>
      render(
        <TurnCallsPanel
          turnId="local-user"
          recordId={foreignOwner ? undefined : 'explicit-record'}
          promptId={foreignOwner ? undefined : 'explicit-prompt'}
          ownerSessionId={foreignOwner ? 'another-session' : undefined}
          onSelectPrompt={onSelectPrompt}
        />,
      ),
    );
    expect(onSelectPrompt).not.toHaveBeenCalled();
  },
);

// 【補足】読み込み中（Refresh が無効）にワークスペースのクライアントが無くなったら、読み込み中フラグを解除してアラートを出すこと。
// 後から届いた古い応答は表示しない。
it('clears an in-flight loading flag when the workspace client disappears', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  let finish!: (value: ReturnType<typeof recordedCalls>) => void;
  client.getSessionToolCalls.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () =>
    render(<TurnCallsPanel turnId="historical" recordId="record" />),
  );
  const refresh = () =>
    [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Refresh',
    )!;
  expect(refresh().disabled).toBe(true);
  connection.workspaceCwd = '';
  await act(async () =>
    root?.render(
      <I18nProvider language="en">
        <TurnCallsPanel turnId="historical" recordId="record" />
      </I18nProvider>,
    ),
  );
  await act(async () => finish(recordedCalls('record', 'Stale response')));
  expect(container!.querySelector('[role="alert"]')).not.toBeNull();
  expect(refresh().disabled).toBe(false);
  expect(container!.textContent).not.toContain('Stale response');
});

// 【補足】promptId だけで履歴を探す場合、共通のページサイズ（WEB_SHELL_TURN_INDEX_PAGE_SIZE）でインデックスを末尾から読み、
// 見つからなければ同じ snapshot で前のページを読んで recordId を解決すること。
it('resolves a prompt-only history identity using the shared turn-index page size', async () => {
  connection.sessionId = 'session';
  transcript.blocks = [];
  const size = WEB_SHELL_TURN_INDEX_PAGE_SIZE;
  client.getSessionTurnIndexPage
    .mockResolvedValueOnce({
      snapshot: 'snapshot',
      start: size,
      totalTurns: size * 2,
      turns: [
        {
          ordinal: size,
          turnId: 'later-record',
          promptId: 'later-prompt',
          kind: 'prompt',
          label: 'Later',
        },
      ],
    })
    .mockResolvedValueOnce({
      snapshot: 'snapshot',
      start: 0,
      totalTurns: size * 2,
      turns: [
        {
          ordinal: 0,
          turnId: 'wanted-record',
          promptId: 'wanted-prompt',
          kind: 'prompt',
          label: 'Wanted',
        },
      ],
    });
  client.getSessionToolCalls.mockResolvedValue(
    recordedCalls('wanted-record', 'Resolved calls'),
  );
  await act(async () =>
    render(<TurnCallsPanel turnId="unresolved" promptId="wanted-prompt" />),
  );
  expect(client.getSessionTurnIndexPage.mock.calls).toEqual([
    ['session', { limit: size }],
    ['session', { snapshot: 'snapshot', start: 0, limit: size }],
  ]);
  expect(client.getSessionToolCalls).toHaveBeenCalledWith(
    'session',
    'wanted-record',
  );
});
