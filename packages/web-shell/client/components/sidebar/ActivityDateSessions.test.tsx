// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '../../constants/sessions';
import {
  ActivityDateSessions,
  groupActivityDateSessions,
} from './ActivityDateSessions';
import type { ActivityEntry } from './activity-model';
import type { SessionSort } from './SessionSortMenu';

// 【補足】このファイルの役割: ActivityDateSessions.tsx のテスト。2 つの対象を検証する:
// 1. groupActivityDateSessions（純粋関数）: セッションを「今日 / 今週（月曜始まり）/ 過去 30 日 / それ以前」に
//    振り分け、各グループ内を指定の並び順で整列するロジック
// 2. ActivityDateSessions（React コンポーネント）: グループ見出しの描画、折りたたみ、「さらに表示」、
//    日付が変わったときの再グループ化（夏時間 DST の日も含む）、読み込み中・空・エラー表示
// 呼び出し元は WebShellSidebar.tsx（サイドバーの「アクティビティ日付でグループ化」表示）。

// 【補足】i18n をモックし、t(key) が翻訳キーをそのまま返すようにする。
// これで画面に出る文字列が 'activity.today' のようなキーになり、言語に依存せずに表示内容を検証できる。
// vi.hoisted() は vi.mock より先に評価される値を作るための仕組み（vi.mock はファイル先頭に巻き上げられるため）。
const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
// 【補足】React に act() を使うテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テストの基準時刻: 2026-01-15（木曜）12 時（ローカル時刻）。月は 0 始まりなので 0 = 1 月。
// この場合「今週」は 1/12（月）から、「過去 30 日」は 12/17 から始まる。
const NOW = new Date(2026, 0, 15, 12);

// 【補足】NOW から dayOffset 日ずらした日の hour 時（ローカル時刻）を ISO 文字列で返すヘルパー。
// 例: on(-2) は 2 日前の 12 時、on(0, 9) は今日の 9 時。
function on(dayOffset: number, hour = 12): string {
  const date = new Date(NOW);
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
}

// 【補足】ActivityEntry のテストデータを作るファクトリ。key は [ワークスペース, セッション ID] の JSON 文字列で、
// 実装と同じく「同じセッション ID でもワークスペースが違えば別エントリ」として扱える形にしている。
// extra で createdAt / lastUserPromptAt / parentSessionId などを追加できる。
function entry(
  sessionId: string,
  workspaceCwd: string,
  updatedAt: string,
  extra: Partial<DaemonSessionSummary> = {},
): ActivityEntry {
  return {
    key: JSON.stringify([workspaceCwd, sessionId]),
    session: {
      sessionId,
      workspaceCwd,
      displayName: sessionId,
      updatedAt,
      ...extra,
    },
  };
}

describe('groupActivityDateSessions', () => {
  // 【補足】各グループの境界と表示順を検証する:
  // - 今日の 2 件は新しい順（10 時 → 9 時）で 'today' に入る
  // - 2 日前（火曜）は 'thisWeek'。4 日前（前の日曜）は週が月曜始まりなので 'thisWeek' ではなく 'last30Days'
  // - 29 日前は 'last30Days' の境界内、30 日前は 'older'
  // - グループの順序は入力順に関係なく today → thisWeek → last30Days → older に固定
  // - 'older' に件数制限は無く 27 件すべてが入る（件数を絞るのは表示側の責務）
  it('partitions exclusive rolling ranges in a fixed order', () => {
    const groups = groupActivityDateSessions(
      [
        entry('older', '/two', on(-40)),
        entry('today', '/one', on(0, 9)),
        entry('this-week', '/two', on(-2)),
        entry('previous-sunday', '/three', on(-4)),
        entry('last-30-boundary', '/four', on(-29)),
        entry('today-other', '/two', on(0, 10)),
        entry('older-boundary', '/five', on(-30)),
        ...Array.from({ length: 25 }, (_, index) =>
          entry(`extra-${index}`, '/three', on(-40)),
        ),
      ],
      'updatedAt',
      NOW.getTime(),
    );
    expect(groups.map((group) => group.id)).toEqual([
      'today',
      'thisWeek',
      'last30Days',
      'older',
    ]);
    expect(groups[0]!.entries.map((item) => item.session.sessionId)).toEqual([
      'today-other',
      'today',
    ]);
    expect(groups[1]!.entries.map((item) => item.session.sessionId)).toEqual([
      'this-week',
    ]);
    expect(groups[2]!.entries.map((item) => item.session.sessionId)).toEqual([
      'previous-sunday',
      'last-30-boundary',
    ]);
    expect(groups[3]!.entries).toHaveLength(27);
  });

  // 【補足】時計のずれ等で未来の時刻を持つセッションも「今日」に入れること（どのグループにも入らず消えるのを防ぐ）。
  it('keeps future activity timestamps in Today', () => {
    const groups = groupActivityDateSessions(
      [entry('future', '/one', on(2))],
      'updatedAt',
      NOW.getTime(),
    );
    expect(groups.map((group) => group.id)).toEqual(['today']);
  });

  // 【補足】作成時刻（createdAt）が更新時刻より新しい場合は作成時刻をアクティビティ時刻として扱うこと。
  it('uses creation time when it is newer than the update time', () => {
    const groups = groupActivityDateSessions(
      [entry('created', '/one', on(-40), { createdAt: on(0) })],
      'updatedAt',
      NOW.getTime(),
    );
    expect(groups.map((group) => group.id)).toEqual(['today']);
  });

  // 【補足】並び順を「最後の質問（lastUserPromptAt）」にしても、どのグループに入るかはアクティビティ時刻で決まること。
  // 質問時刻が今日でも、アクティビティが 40 日前なら 'older' に入る（並び順とグループ分けの基準は別）。
  it('keeps bucket order independent of prompt order', () => {
    const groups = groupActivityDateSessions(
      [
        entry('older-activity', '/one', on(-40), {
          lastUserPromptAt: on(0, 11),
        }),
        entry('today', '/two', on(0), { lastUserPromptAt: on(-40) }),
      ],
      'lastUserPromptAt',
      NOW.getTime(),
    );
    expect(groups.map((group) => group.id)).toEqual(['today', 'older']);
    expect(groups[0]!.entries[0]!.session.sessionId).toBe('today');
  });

  // 【補足】「最後の質問」順の整列規則: 新しい順、質問時刻が無いものは最後、同時刻ならキー文字列順で安定させる。
  // ここでは '/one' と '/two' の 'a' が同時刻なので、キーの辞書順で '/one' が先になる。
  it('sorts by last question with missing values last and stable key ties', () => {
    const groups = groupActivityDateSessions(
      [
        entry('a', '/two', on(0, 9), { lastUserPromptAt: on(0, 8) }),
        entry('b', '/two', on(0, 10), { lastUserPromptAt: on(0, 11) }),
        entry('missing', '/three', on(0, 12)),
        entry('a', '/one', on(0, 9), { lastUserPromptAt: on(0, 8) }),
      ],
      'lastUserPromptAt',
      NOW.getTime(),
    );
    expect(groups[0]!.entries.map((item) => item.key)).toEqual([
      JSON.stringify(['/two', 'b']),
      JSON.stringify(['/one', 'a']),
      JSON.stringify(['/two', 'a']),
      JSON.stringify(['/three', 'missing']),
    ]);
  });
});

describe('ActivityDateSessions', () => {
  let root: Root;
  let container: HTMLDivElement;
  let onRetry: () => void;

  // 【補足】偽のタイマー（fake timers）を使い、システム時刻を NOW に固定する。
  // コンポーネントは「次の 0 時」にタイマーで再グループ化するので、時間を任意に進めて日付変更を再現できる。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    t.mockClear();
    onRetry = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  // 【補足】コンポーネントを描画するヘルパー。sessionIdentity は「ワークスペース + \0 + セッション ID」で
  // セッションを一意に識別する関数（編集中の行を特定するのに使う）。renderSession を省略すると名前だけの行を描く。
  async function render({
    entries = [entry('today', '/one', on(0))],
    sortBy = 'updatedAt',
    loading = false,
    unavailable = false,
    hasMore = false,
    editingSessionIdentity = null,
    renderSession,
  }: {
    entries?: ActivityEntry[];
    sortBy?: SessionSort;
    loading?: boolean;
    unavailable?: boolean;
    hasMore?: boolean;
    editingSessionIdentity?: string | null;
    renderSession?: (entry: ActivityEntry) => ReactNode;
  } = {}) {
    await act(async () =>
      root.render(
        <ActivityDateSessions
          entries={entries}
          sortBy={sortBy}
          loading={loading}
          unavailable={unavailable}
          hasMore={hasMore}
          onRetry={onRetry}
          editingSessionIdentity={editingSessionIdentity}
          sessionIdentity={(session) =>
            `${session.workspaceCwd ?? ''}\0${session.sessionId}`
          }
          renderSession={
            renderSession ??
            ((item) => (
              <div data-testid="activity-date-row">
                {item.session.displayName}
              </div>
            ))
          }
        />,
      ),
    );
  }

  function visibleRows(): HTMLElement[] {
    return Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="activity-date-row"]',
      ),
    );
  }

  // 【補足】今日 6 件 + 他グループ各 1 件の場合:
  // 1. 今日は先頭 5 件（SIDEBAR_SESSION_PREVIEW_LIMIT）だけ表示され、合計 8 行、4 つの見出しが出る
  // 2. 今日を折りたたむと他の 3 行だけになる（aria-expanded が false）
  // 3. 再度開いて「さらに表示」を押すと今日の 6 件すべてが表示され、合計 9 行になる
  it('renders all bucket labels, collapses groups, and previews five rows', async () => {
    const entries = [
      ...Array.from({ length: SIDEBAR_SESSION_PREVIEW_LIMIT + 1 }, (_, i) =>
        entry(`today-${i}`, '/one', on(0, 12 - i)),
      ),
      entry('this-week', '/two', on(-1)),
      entry('last-30', '/three', on(-20)),
      entry('older', '/four', on(-40)),
    ];
    await render({ entries });
    expect(visibleRows()).toHaveLength(SIDEBAR_SESSION_PREVIEW_LIMIT + 3);
    for (const label of [
      'activity.today',
      'sidebar.groupThisWeek',
      'sidebar.groupLast30Days',
      'sidebar.groupOlder',
    ])
      expect(container.textContent).toContain(label);
    const todayToggle = container.querySelector<HTMLButtonElement>(
      'section[aria-label="activity.today"] button[aria-expanded]',
    )!;
    await act(async () => todayToggle.click());
    expect(todayToggle.getAttribute('aria-expanded')).toBe('false');
    expect(visibleRows()).toHaveLength(3);
    await act(async () => todayToggle.click());
    const showMore = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'sidebar.showMoreSessions')!;
    await act(async () => showMore.click());
    expect(visibleRows()).toHaveLength(SIDEBAR_SESSION_PREVIEW_LIMIT + 4);
  });

  // 【補足】データが変わらなくても、時間が 24 時間進んで日付が変わったら「今日」だったセッションが「今週」に移ること。
  // 画面を開きっぱなしで日付をまたいでも、グループ分けが古いままにならないことの確認。
  it('re-buckets the same entries when the local day rolls over', async () => {
    await render({ entries: [entry('today', '/one', on(0))] });
    expect(
      container.querySelector('section[aria-label="activity.today"]'),
    ).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000));
    expect(
      container.querySelector('section[aria-label="activity.today"]'),
    ).toBeNull();
    expect(
      container.querySelector('section[aria-label="sidebar.groupThisWeek"]'),
    ).not.toBeNull();
  });

  // 【補足】夏時間（DST）の切り替えが 0 時に起こるタイムゾーン（チリのサンティアゴ。2024-09-08 の 0 時が 1 時に飛ぶ）で、
  // 1. 切り替え直後の 0:30（実際は存在しない時刻を補正したもの）が「今日」に入ること
  // 2. 1 日の長さが 23 時間の日でも、翌日になった時点で正しく再グループ化されること
  // を確認する。process.env.TZ を一時的に変更し、finally で必ず元に戻す（他のテストへの影響を防ぐ）。
  it('keeps buckets and rollover correct across a DST midnight', async () => {
    const previousTimeZone = process.env.TZ;
    process.env.TZ = 'America/Santiago';
    try {
      const atDstMidnight = entry(
        'dst',
        '/one',
        new Date(2024, 8, 8, 0, 30).toISOString(),
      );
      expect(
        groupActivityDateSessions(
          [atDstMidnight],
          'updatedAt',
          new Date(2024, 8, 8, 12).getTime(),
        ).map((group) => group.id),
      ).toEqual(['today']);

      vi.setSystemTime(new Date(2024, 8, 8, 1, 30));
      await render({ entries: [atDstMidnight] });
      await act(async () => vi.advanceTimersByTimeAsync(22.5 * 60 * 60 * 1000));
      expect(
        container.querySelector('section[aria-label="activity.today"]'),
      ).toBeNull();
      expect(
        container.querySelector(
          'section[aria-label="sidebar.groupLast30Days"]',
        ),
      ).not.toBeNull();
    } finally {
      if (previousTimeZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimeZone;
    }
  });

  // 【補足】性能の検証: renderSession は「表示される行」に対してだけ呼ばれること（大量のセッションで全行を描画しない）。
  // 初回は 5 件だけ描画され、「さらに表示」を 3 回押すと全 26 件（親子関係のあるセッションを含む）が描画される。
  // 子セッション（parentSessionId 付き）も最終的に漏れなく描画されることを確認する。
  it('builds only visible rows until every parent, child, and older session is revealed', async () => {
    const entries = [
      ...Array.from({ length: 24 }, (_, index) =>
        entry(`session-${index}`, '/one', on(-40 - index)),
      ),
      entry('parent', '/two', on(-35)),
      entry('child', '/two', on(-36), { parentSessionId: 'parent' }),
    ];
    const rendered = new Set<string>();
    await render({
      entries,
      renderSession: (item) => {
        rendered.add(item.key);
        return (
          <div data-testid="activity-date-row">{item.session.sessionId}</div>
        );
      },
    });
    expect(rendered.size).toBe(SIDEBAR_SESSION_PREVIEW_LIMIT);
    for (let index = 0; index < 3; index++) {
      const showMore = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent === 'sidebar.showMoreSessions')!;
      await act(async () => showMore.click());
    }
    expect(rendered.size).toBe(26);
    expect(
      entries
        .filter((item) => item.session.parentSessionId === 'parent')
        .every((item) => rendered.has(item.key)),
    ).toBe(true);
    expect(container.textContent).toContain('sidebar.groupOlder');
  });

  // 【補足】sortBy='lastUserPromptAt' のとき、グループ内は更新時刻ではなく質問時刻の新しい順に並ぶこと。
  it('uses the selected sort prop inside a group', async () => {
    await render({
      sortBy: 'lastUserPromptAt',
      entries: [
        entry('newer-update', '/one', on(0, 11), {
          lastUserPromptAt: on(0, 8),
        }),
        entry('newer-question', '/two', on(0, 10), {
          lastUserPromptAt: on(0, 12),
        }),
      ],
    });
    expect(visibleRows().map((row) => row.textContent)).toEqual([
      'newer-question',
      'newer-update',
    ]);
  });

  // 【補足】名前変更中の行（editingSessionIdentity）が表示件数の上限より後ろにある場合だけ、上限を外して全件表示すること。
  // 編集中の行が見えなくなると入力中の内容を失ったように見えるため。上限内にあるなら通常どおり 5 件表示のまま。
  it('lifts the preview only when the editing row is beyond the bound', async () => {
    const entries = Array.from(
      { length: SIDEBAR_SESSION_PREVIEW_LIMIT + 1 },
      (_, index) => entry(`session-${index}`, '/one', on(0, 12 - index)),
    );
    await render({ entries, editingSessionIdentity: '/one\0session-0' });
    expect(visibleRows()).toHaveLength(SIDEBAR_SESSION_PREVIEW_LIMIT);
    await render({
      entries: [...entries, entry('this-week', '/two', on(-1))],
      editingSessionIdentity: `/one\0session-${SIDEBAR_SESSION_PREVIEW_LIMIT}`,
    });
    expect(visibleRows()).toHaveLength(SIDEBAR_SESSION_PREVIEW_LIMIT + 2);
    expect(visibleRows().at(-1)?.textContent).toBe('this-week');
  });

  // 【補足】読み込み中（loading）や続きがある（hasMore）間は「読み込み中」を表示し、「セッションなし」を早まって出さないこと。
  // 読み込みが終わって 0 件のときだけ「セッションなし」を表示する。
  it('shows loading and progress without prematurely showing an empty state', async () => {
    await render({ entries: [], loading: true });
    expect(container.textContent).toContain('common.loading');
    expect(container.textContent).not.toContain('sidebar.noSessions');
    await render({ entries: [], hasMore: true });
    expect(container.textContent).toContain('common.loading');
    expect(container.textContent).not.toContain('sidebar.noSessions');
    await render({ entries: [] });
    expect(container.textContent).toContain('sidebar.noSessions');
    await render({ hasMore: true });
    expect(container.textContent).toContain('common.loading');
  });

  // 【補足】取得失敗（unavailable）時は、既存の行は残しつつ「読み込み失敗（再試行）」ボタンを表示し、
  // 「読み込み中」や「セッションなし」を同時に出さないこと。ボタンを押すと onRetry が呼ばれる。
  it('shows retry without a stale loading or empty indicator', async () => {
    await render({ unavailable: true });
    expect(visibleRows()).toHaveLength(1);
    expect(container.textContent).toContain('sidebar.loadFailed');
    expect(container.textContent).not.toContain('sidebar.noSessions');
    await render({ unavailable: true, hasMore: true });
    expect(container.textContent).not.toContain('common.loading');
    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'sidebar.loadFailed')!;
    await act(async () => retry.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
