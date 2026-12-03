import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  activityNeedsAttention,
  activityState,
  clearReadActivitySnapshot,
  DEFAULT_ACTIVITY_PREFERENCES as defaults,
  isActivityEligible,
  isActivityUnread,
  openActivitySnapshot,
  selectActivitySections,
  updateActivitySnapshot,
  type ActivityEntry,
} from './activity-model';

// 【補足】このファイルの役割: activity-model.ts（サイドバーの「アクティビティ」ビュー ActivityView.tsx の
// 表示ロジックを React から切り離した純粋関数群）の単体テスト。主に次を検証する:
// - セッション状態（入力待ち・承認待ち・エラー・未読・実行中・待機）の判定と優先度順
// - 優先（priority）/ピン留め（pinned）/最近（recent）の 3 セクションへの振り分けと重複排除
// - ビューを開いた時点の並びをスナップショットとして固定し、更新で行が飛び回らないこと
// - 表示対象外のセッション（スケジュール実行・子セッション・アーカイブ・音声）の除外
//
// 【補足】基準時刻を固定して、テスト結果が実行日時に依存しないようにする。
// `new Date(2026, 9, 31, 12)` の月は 0 始まりなので 10 月 31 日 12:00（ローカル時刻）。
const now = new Date(2026, 9, 31, 12).getTime();
const stamp = new Date(now).toISOString();
// 【補足】テスト用の ActivityEntry を作るファクトリ。patch で必要なフィールドだけ上書きできる。
// `Partial<T>` は T の全フィールドを省略可能にした型。`...patch` はスプレッド構文で、既定値の後に上書きする。
const entry = (
  key: string,
  patch: Partial<DaemonSessionSummary> = {},
  unread = false,
): ActivityEntry => ({
  key,
  unread,
  session: {
    sessionId: key,
    workspaceCwd: '/project',
    updatedAt: stamp,
    ...patch,
  },
});

describe('activity model', () => {
  // 【補足】ピン留めセクションは通常サイドバーと同じ順序（古いピンが先）で並ぶこと、
  // pinnedAt が無い/不正な日付のものは先頭に来て、同順位はセッション ID で並ぶことを確認する。
  it('uses the normal sidebar pin order: older pins first, invalid dates then session ID ties', () => {
    const entries = [
      entry('new', { isPinned: true, pinnedAt: '2026-10-31T12:00:00Z' }),
      entry('old', { isPinned: true, pinnedAt: '2026-10-01T12:00:00Z' }),
      entry('b', { isPinned: true, pinnedAt: 'invalid' }),
      entry('a', { isPinned: true }),
    ];
    const preferences = { ...defaults, pinned: true };
    const sections = selectActivitySections(
      openActivitySnapshot(entries, preferences, now),
      entries,
      preferences,
    );
    expect(sections.pinned.map((item) => item.key)).toEqual([
      'a',
      'b',
      'old',
      'new',
    ]);
  });

  // 【補足】要対応の状態（承認待ち）が、より新しい未読や実行中より先に並ぶこと、
  // 既読で何も動いていないセッション（'read'）は優先セクションに入らないことを確認する。
  // あわせて activityNeedsAttention()（要注意かどうか）と activityState()（状態判定）の境界を確認する。
  it('ranks actionable states before newer unread and read running work', () => {
    const entries = [
      entry('running', { hasActivePrompt: true }),
      entry('unread', {}, true),
      entry('approval', {
        isWaitingForPermission: true,
        updatedAt: new Date(now - 86400000).toISOString(),
      }),
      entry('read'),
    ];
    expect(openActivitySnapshot(entries, defaults, now).priorityKeys).toEqual([
      'approval',
      'unread',
      'running',
    ]);
    expect(activityNeedsAttention(entries[0])).toBe(false);
    expect(activityNeedsAttention(entries[1])).toBe(true);
    expect(activityState(entry('both', { hasActivePrompt: true }, true))).toBe(
      'unread',
    );
    expect(activityState(entry('error', { hasTurnError: true }))).toBe('error');
    // The monitor shape: background work the daemon grades idle is still
    // active, and the Activity archive confirmation reads this same predicate.
    //
    // 日本語
    // 「モニター」型の状態: デーモンが idle と判定していても、バックグラウンド処理が動いていれば
    // まだ実行中（active）とみなす。アクティビティのアーカイブ確認ダイアログも、この同じ判定関数を使っている。
    // 【補足】判定がずれると、作業中のセッションを確認なしにアーカイブしてしまう恐れがある。
    expect(
      activityState(
        entry('monitor', {
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        }),
      ),
    ).toBe('active');
    expect(
      activityState(
        entry('finished', {
          hasRunningBackgroundTasks: false,
          activeWorkState: 'idle',
        }),
      ),
    ).toBe('idle');
  });

  // 【補足】未読かどうかは、共有のメモリ上の「完了フラグ」（entry の第 3 引数 unread）だけで決まり、
  // updatedAt などの過去のタイムスタンプからは推測しないことを確認する（リロード後に古い履歴が未読扱いされない）。
  it('uses only the shared in-memory completion flag, not historical timestamps', () => {
    expect(isActivityUnread(entry('history'))).toBe(false);
    expect(
      isActivityUnread(
        entry('newer', {
          updatedAt: new Date(now + 1).toISOString(),
        }),
      ),
    ).toBe(false);
    expect(isActivityUnread(entry('completed', {}, true))).toBe(true);
    expect(
      isActivityUnread(
        entry(
          'old-completed',
          {
            updatedAt: '2020-01-01T00:00:00Z',
          },
          true,
        ),
      ),
    ).toBe(true);
  });

  // 【補足】スナップショット（ビューを開いた時点の並び）の挙動を検証する:
  // 1. 更新（updateActivitySnapshot）では既読になった項目も順序ごと残り、新規項目は末尾に追加される
  // 2. 内容が変わらなければ同じオブジェクトを返す（React の再描画を避けるため参照の同一性を保つ）
  // 3. 「既読をクリア」（clearReadActivitySnapshot）や開き直し（openActivitySnapshot）で既読項目が消える
  // 4. セッション自体が一覧から消えた項目は更新時に取り除かれる
  it('retains read entries and order until clearing or reopening', () => {
    const initial = [entry('a', {}, true), entry('b', {}, true)];
    const snapshot = openActivitySnapshot(initial, defaults, now);
    const changed = [
      entry('b', { isWaitingForPermission: true }),
      entry('a'),
      entry('new', { isWaitingForUserQuestion: true }),
    ];
    const next = updateActivitySnapshot(snapshot, changed, defaults);
    expect(next.priorityKeys).toEqual(['a', 'b', 'new']);
    expect(updateActivitySnapshot(next, changed, defaults)).toBe(next);
    expect(
      clearReadActivitySnapshot(next, changed, defaults).priorityKeys,
    ).toEqual(['b', 'new']);
    expect(openActivitySnapshot(changed, defaults, now).priorityKeys).toEqual([
      'b',
      'new',
    ]);
    expect(
      updateActivitySnapshot(next, changed.slice(0, 2), defaults).priorityKeys,
    ).toEqual(['a', 'b']);
    expect(
      clearReadActivitySnapshot(snapshot, [initial[0], changed[0]], defaults)
        .priorityKeys,
    ).toEqual(['a', 'b']);
  });

  // 【補足】スケジュール実行由来・子セッション・アーカイブ済み・音声（qwen-live / realtime_voice）の
  // セッションは既定で表示対象外になることを確認する。ただしピン留めされた子セッションや、
  // scheduled 設定を有効にしたときのスケジュールタスクは表示対象になる。
  it('filters scheduled sources, children, archived and voice sessions', () => {
    for (const patch of [
      { sourceType: 'scheduled_task' },
      { sourceType: 'default', sourceId: 'scheduled_task_run:job' },
      { parentSessionId: 'parent' },
      { isArchived: true },
      { sourceType: 'qwen-live' },
      { sourceId: 'realtime_voice:call' },
    ])
      expect(isActivityEligible(entry('hidden', patch), defaults)).toBe(false);
    expect(
      isActivityEligible(
        entry('child', { parentSessionId: 'parent', isPinned: true }),
        defaults,
      ),
    ).toBe(true);
    expect(
      isActivityEligible(entry('scheduled', { sourceType: 'scheduled_task' }), {
        ...defaults,
        scheduled: true,
      }),
    ).toBe(true);
  });

  // 【補足】第 3 引数で子セッションを含めても、スケジュール実行や音声などの他の除外条件は緩まないことを確認する。
  it('can include child sessions without relaxing other eligibility rules', () => {
    expect(
      isActivityEligible(
        entry('child', { parentSessionId: 'parent' }),
        defaults,
        true,
      ),
    ).toBe(true);
    expect(
      isActivityEligible(
        entry('scheduled-child', {
          parentSessionId: 'parent',
          sourceType: 'scheduled_task',
        }),
        defaults,
        true,
      ),
    ).toBe(false);
    expect(
      isActivityEligible(
        entry('voice-child', {
          parentSessionId: 'parent',
          sourceId: 'realtime_voice:call',
        }),
        defaults,
        true,
      ),
    ).toBe(false);
  });

  // 【補足】「最近」セクションは 7 暦日（境界の 0 時ちょうどを含む）に限定され、古い未読は優先セクション、
  // ピン留めはピン留めセクションにだけ出る（同じセッションが複数セクションに重複しない）ことを確認する。
  it('uses seven calendar days only for recent and deduplicates sections', () => {
    const cutoff = new Date(2026, 9, 25).getTime();
    const entries = [
      entry('old-unread', { updatedAt: '2025-01-01T00:00:00Z' }, true),
      entry('pinned', { isPinned: true }),
      entry('boundary', {
        updatedAt: new Date(cutoff).toISOString(),
      }),
      entry('too-old', {
        updatedAt: new Date(cutoff - 1).toISOString(),
      }),
    ];
    const preferences = { ...defaults, pinned: true };
    const snapshot = openActivitySnapshot(entries, preferences, now);
    const sections = selectActivitySections(snapshot, entries, preferences);
    expect(sections.priority.map((item) => item.key)).toEqual(['old-unread']);
    expect(sections.pinned.map((item) => item.key)).toEqual(['pinned']);
    expect(
      sections.recent.flatMap((group) => group.entries.map((item) => item.key)),
    ).toEqual(['boundary']);
  });

  // 【補足】ビューを開いている間は「最近」の並びが固定され、更新時刻が変わっても並び替わらないこと、
  // 優先セクションを無効にした場合、開いた時点で優先扱いだった古い未読も「最近」側に残ることを確認する。
  it('freezes recent ordering and preserves old priority with priority disabled', () => {
    const initial = [
      entry('older', {
        updatedAt: new Date(now - 1000).toISOString(),
      }),
      entry('newer'),
      entry('old-unread', { updatedAt: '2020-01-01T00:00:00Z' }, true),
    ];
    const snapshot = openActivitySnapshot(initial, defaults, now);
    const changed = [
      entry('older', {
        updatedAt: new Date(now + 1000).toISOString(),
      }),
      initial[1],
      initial[2],
    ];
    const next = updateActivitySnapshot(snapshot, changed, defaults);
    expect(
      selectActivitySections(next, changed, defaults).recent[0].entries.map(
        (item) => item.key,
      ),
    ).toEqual(['newer', 'older']);
    expect(
      selectActivitySections(next, changed, {
        ...defaults,
        priority: false,
      }).recent.flatMap((group) => group.entries.map((item) => item.key)),
    ).toEqual(['newer', 'older', 'old-unread']);
  });
});
