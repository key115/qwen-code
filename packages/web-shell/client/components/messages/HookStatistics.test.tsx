// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  summarizeHookExecutions,
  type HookExecutionEntry,
  type HookTurnPage,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { createDaemonTurnNavigationStore } from '../../daemon/session/turn-navigation-store';
import {
  HookStatisticsContext,
  type HookStatisticsSource,
  type HookStatisticsTurn,
} from './hook-statistics-context';
import { HookStatistics } from './HookStatistics';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import {
  createTrajectoryLiveStore,
  type TrajectoryLiveStore,
} from '../../trajectory/trajectory-live-store';

// 【補足】このファイルの役割: HookStatistics.tsx（アシスタントの 1 ターン中に実行されたフック（hooks:
// ツール実行前後などに走るユーザー定義スクリプト）の実行統計をアイコン + ツールチップ + ダイアログで表示する部品）のテスト。
// データ取得は HookStatisticsContext の readPage() をモック（vi.fn）に差し替えて検証する。本番では
// daemon/session/DaemonSessionProvider.tsx がデーモンの API を呼ぶ readPage を供給する。
// 主な検証点: ターン ID から「履歴上の promptId」への解決、要約と詳細ページの取得、ページング、
// エラー時の再試行、セッション切り替え時の古い応答の破棄、ライブイベントによる対象ターンだけの再取得。

// 【補足】テスト間で共有する描画先。render() は container が未作成のときだけ作るので、
// 同じテスト内で render() を複数回呼ぶと同じルートへの再描画（props 更新）になる。
// afterEach で container を undefined に戻すため、次のテストでは新しいルートが作られる
// （一部のテストが冒頭で container = undefined! としているのは、それを明示する念押し）。
let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portal?.remove();
  container = undefined!;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 【補足】51 件のフック実行記録（成功・各 100ms）。51 件にしているのは、ダイアログの
// 1 ページ（50 件）に収まらず「Load 50 more」でのページングが発生するようにするため。
// 先頭のフック名は '<script>...' にして、HTML として解釈されず文字列として表示される（XSS 対策）ことを確認する。
const entries: HookExecutionEntry[] = Array.from(
  { length: 51 },
  (_, index) => ({
    event: {
      v: 1,
      kind: 'hook',
      executionId: String(index),
      runtimeId: 'runtime',
      sessionId: 'session',
      promptId: 'history',
      agentId: null,
      name: index === 0 ? '<script>safe text</script>' : `Hook ${index}`,
      source: 'user',
      hookType: 'command',
      eventName: 'UserPromptSubmit',
      startedAt: 1000,
      phase: 'ended',
      endedAt: 1100,
      durationMs: 100,
      outcome: 'success',
    },
    status: 'success',
    conflicted: false,
  }),
);
// 【補足】readPage() の応答（HookTurnPage）を作る。start/limit で entries を切り出し、
// summary は常に 51 件全体の集計、snapshot は 'frozen'（取得開始時点で固定されたスナップショット ID）。
// nextStart は続きがあるときだけ設定される。
function page(start = 0, limit = 1): HookTurnPage {
  return {
    sessionId: 'session',
    promptId: 'history',
    snapshot: 'frozen',
    start,
    totalExecutions: 51,
    executions: entries.slice(start, start + limit),
    summary: summarizeHookExecutions(entries),
    nextStart: start + limit < 51 ? start + limit : undefined,
    coverage: 'recorded',
  };
}
// 【補足】HookStatisticsSource（Context に渡す値）を作る。ターンナビゲーションストアの
// スナップショットを差し替え、「recordId='record' / promptId='admission' のターンの履歴上の promptId は 'history'」
// という索引を持たせる。これによりコンポーネントは readPage('history', ...) を呼ぶはず、という前提が作られる。
function source(
  readPage: HookStatisticsSource['readPage'],
): HookStatisticsSource {
  const navigation = createDaemonTurnNavigationStore();
  const state = {
    ...navigation.getSnapshot(),
    sessionId: 'session',
    indexPages: new Map([
      [
        0,
        {
          start: 0,
          end: 1,
          snapshot: 'index',
          retainedBytes: 100,
          turns: [
            {
              ordinal: 0,
              turnId: 'record',
              promptId: 'admission',
              historyPromptId: 'history',
              kind: 'prompt' as const,
              label: 'Question',
            },
          ],
        },
      ],
    ]),
  };
  vi.spyOn(navigation, 'getSnapshot').mockReturnValue(state);
  return { sessionId: 'session', navigation, readPage };
}
// 【補足】表示対象のターン。promptId は 'admission'（受付時の ID）だが、索引経由で 'history' に解決される。
const turn: HookStatisticsTurn = {
  sessionId: 'session',
  recordId: 'record',
  promptId: 'admission',
};
// 【補足】I18n・ポータルルート・フック統計 Context・ライブストア Context で包んで HookStatistics を描画する。
// selected に配列を渡すと複数ターン分を並べて描画する。readPage が非同期なので act(async) で完了を待つ。
async function render(
  value: HookStatisticsSource,
  selected: HookStatisticsTurn | HookStatisticsTurn[] = turn,
  liveStore: TrajectoryLiveStore | null = null,
) {
  if (!container) {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  }
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <HookStatisticsContext.Provider value={value}>
            <TrajectoryLiveContext.Provider value={liveStore}>
              {(Array.isArray(selected) ? selected : [selected]).map((item) => (
                <HookStatistics
                  key={`${item.sessionId}:${item.recordId}`}
                  turn={item}
                />
              ))}
            </TrajectoryLiveContext.Provider>
          </HookStatisticsContext.Provider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}
// 【補足】aria-label か表示テキストでボタンを探す。見つからなければ例外で即失敗させる。
function button(label: string, parent: ParentNode = document) {
  const found = [...parent.querySelectorAll('button')].find(
    (node) =>
      node.getAttribute('aria-label') === label || node.textContent === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
async function click(label: string, parent?: ParentNode) {
  await act(async () => button(label, parent).click());
}

// 【補足】中心となる正常系テスト。次を確認する:
// 1. readPage は受付 ID 'admission' ではなく索引で解決した正規の ID 'history' で、要約用に limit: 1 で呼ばれる。
// 2. フォーカスで出るツールチップには件数・ブロック数・失敗数・合計時間の要約だけが出て、詳細（dl）は出ない。
//    ツールチップ表示のために追加の取得はしない（呼び出しは 1 回のまま）。
// 3. クリックで開くダイアログに総数 51 と最初の 50 件が出る。<script> を含む名前は文字列として表示され、
//    script 要素は生成されない（エスケープされている）。
// 4. 「Load 50 more」で、同じ snapshot（'frozen'）を指定して start: 50 から続きを取得し、51 件になる。
it('uses canonical identity, complete totals and frozen detail pages, escaping names', async () => {
  const read = vi.fn<HookStatisticsSource['readPage']>(async (_id, options) =>
    page(options.start, options.limit),
  );
  await render(source(read));
  expect(read).toHaveBeenCalledWith('history', { limit: 1 });
  await act(async () => button('Hook statistics').focus());
  const tooltip = portal.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toContain('Hook statistics');
  expect(tooltip?.textContent).toContain(
    '51 runs · 0 blocked · 0 failed · 5.10 s',
  );
  expect(tooltip?.querySelector('dl')).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  await click('Hook statistics');
  const dialog = portal.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.querySelector('dd')?.textContent).toBe('51');
  expect(dialog.textContent).toContain('5.10 s');
  expect(dialog.textContent).not.toContain('Succeeded:');
  expect(dialog.textContent).not.toContain('Parallel durations overlap');
  expect(dialog.textContent).not.toContain(
    'Some execution durations are unavailable.',
  );
  expect(dialog.textContent).not.toContain('Refresh');
  expect(dialog.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(50);
  expect(dialog.textContent).toContain('<script>safe text</script>');
  expect(dialog.querySelector('script')).toBeNull();
  await click('Load 50 more', dialog);
  expect(read).toHaveBeenLastCalledWith('history', {
    snapshot: 'frozen',
    start: 50,
    limit: 50,
  });
  expect(dialog.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(51);
});

// 【補足】記録が無い（unrecorded）/ 非対応（unsupported）でフック実行が 0 件のターンでは、
// アイコン自体を表示しないことを確認する（無意味なアイコンで画面を散らかさないため）。
it.each(['unrecorded', 'unsupported'] as const)(
  'hides an empty %s turn',
  async (coverage) => {
    container = undefined!;
    await render(
      source(async () => ({
        ...page(),
        coverage,
        totalExecutions: 0,
        executions: [],
        summary: null,
      })),
    );
    expect(
      container.querySelector('[aria-label="Hook statistics"]'),
    ).toBeNull();
  },
);

// 【補足】2 ページ目の取得が 1 回失敗しても、既に表示している 1 ページ目（50 件）は消えず、
// エラー（role="alert"）と Retry ボタンが出て、再試行で 51 件になりエラーが消えることを確認する。
it('keeps pagination failures retryable without losing the first page', async () => {
  container = undefined!;
  let fail = true;
  const read = vi.fn<HookStatisticsSource['readPage']>(async (_id, options) => {
    if (options.start && fail) {
      fail = false;
      throw new Error('unavailable');
    }
    return page(options.start, options.limit);
  });
  await render(source(read));
  await click('Hook statistics');
  await click('Load 50 more');
  expect(portal.querySelector('[role="alert"]')).not.toBeNull();
  expect(portal.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(50);
  await click('Retry');
  expect(portal.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(51);
  expect(portal.querySelector('[role="alert"]')).toBeNull();
});

// 【補足】取得中に別セッションのターンへ切り替わった場合、遅れて届いた古い応答で
// 何も表示しない（ボタンもダイアログも出ない）ことを確認する。古い応答を反映するとセッションが混ざってしまう。
it('does not display a late response after switching session', async () => {
  container = undefined!;
  let resolve!: (value: HookTurnPage) => void;
  const pending = new Promise<HookTurnPage>((done) => {
    resolve = done;
  });
  const original = source(() => pending);
  await render(original);
  await render(original, { sessionId: 'other', recordId: 'record' });
  await act(async () => resolve(page()));
  expect(container.querySelector('button')).toBeNull();
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
});

// 【補足】初回の要約取得が失敗してもアイコンは表示され、ツールチップで「読み込めなかった」旨を伝え、
// クリックでダイアログを開くと再取得（limit: 50）が行われて結果が表示されることを確認する。
// mockRejectedValueOnce で 1 回目だけ失敗させ、以降は mockImplementation の正常応答を返している。
it('keeps an initial summary failure reachable and retries through the dialog', async () => {
  const read = vi
    .fn<HookStatisticsSource['readPage']>()
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockImplementation(async (_id, options) =>
      page(options.start, options.limit),
    );
  await render(source(read));
  expect(read).toHaveBeenCalledTimes(1);
  expect(
    container.querySelector('[aria-label="Hook statistics"]'),
  ).not.toBeNull();
  await act(async () => button('Hook statistics').focus());
  const tooltip = portal.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toContain('Hook statistics');
  expect(tooltip?.textContent).toContain('Could not load hook records.');
  expect(portal.querySelector('dl')).toBeNull();
  await click('Hook statistics');
  expect(portal.querySelector('[role="dialog"] dd')?.textContent).toBe('51');
  expect(read).toHaveBeenLastCalledWith('history', { limit: 50 });
});

// 【補足】2 つのターンを並べて表示し、2 つ目のターン（history-2）宛てのライブなフックイベントだけを
// ライブストアに流したとき、再取得されるのはそのターンだけで、1 つ目（history）は再取得されないことを確認する。
// コンポーネントは 250ms 間隔でポーリングし、エントリに変化があったターンだけ readPage を呼ぶので、
// fake timer で 300ms 進めて 1 回分の周期を発生させている。無関係なターンまで再取得すると無駄な API 呼び出しが増える。
it('refreshes only the affected turn when another turn receives live hook events', async () => {
  vi.useFakeTimers();
  const read = vi.fn<HookStatisticsSource['readPage']>(async (promptId) => ({
    ...page(),
    promptId,
  }));
  const value = source(read);
  const initial = value.navigation.getSnapshot();
  const index = initial.indexPages.get(0)!;
  vi.spyOn(value.navigation, 'getSnapshot').mockReturnValue({
    ...initial,
    indexPages: new Map([
      [
        0,
        {
          ...index,
          end: 2,
          turns: [
            ...index.turns,
            {
              ordinal: 1,
              turnId: 'record-2',
              promptId: 'admission-2',
              historyPromptId: 'history-2',
              kind: 'prompt',
              label: 'Second question',
            },
          ],
        },
      ],
    ]),
  });
  // 【補足】ライブストアを作り、リプレイ（過去イベントの再送）完了まで進めて「ライブ」状態にする。
  const store = createTrajectoryLiveStore();
  const owner = {};
  store.begin(owner, {
    sessionId: 'session',
    scope: 'test',
    events: [],
    incomplete: false,
  });
  store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
  await render(
    value,
    [
      turn,
      { sessionId: 'session', recordId: 'record-2', promptId: 'admission-2' },
    ],
    store,
  );
  expect(read.mock.calls.map(([promptId]) => promptId)).toEqual([
    'history',
    'history-2',
  ]);
  // 【補足】2 つ目のターンに対応するフックのライフサイクル情報（hookLifecycle）を _meta に載せた
  // session_update イベント。デーモンからストリーミングで届くイベントを模している。
  const event: DaemonEvent = {
    v: 1,
    id: 1,
    type: 'session_update',
    promptId: 'admission-2',
    data: {
      sessionId: 'session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          hookLifecycle: {
            ...entries[0].event,
            promptId: 'history-2',
            executionId: 'second-hook',
          },
        },
      },
    },
  };
  await act(async () => store.ingest(owner, event));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(
    read.mock.calls.filter(([promptId]) => promptId === 'history'),
  ).toHaveLength(1);
  expect(
    read.mock.calls.filter(([promptId]) => promptId === 'history-2'),
  ).toHaveLength(2);
});
