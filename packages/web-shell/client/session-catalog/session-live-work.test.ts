import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { hasLiveWork, sessionBlocksDelete } from './session-live-work';

// 【補足】このファイルの役割: session-live-work.ts の 2 つの判定関数を検証するテスト。
// - hasLiveWork(): セッションが「閉じると止まってしまう作業」を実行中か
//   （ターン実行中 / activeWorkState が 'active' / バックグラウンドタスク実行中）。
// - sessionBlocksDelete(): 削除（Delete）を拒否すべきか。
// これらはサイドバー行、削除ダイアログ、アーカイブ確認などの UI が共通で参照する述語で、
// 判定がずれると「作業中のセッションを誤って消せてしまう」または
// 「何もしていないのに永遠に消せない」という不具合になるため、境界ケースを網羅して固定している。

// 【補足】テスト用の DaemonSessionSummary（デーモンが返すセッション一覧の 1 行）を作るヘルパー。
// 必須項目に固定値を入れ、overrides で検証したいフィールドだけ上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」（Java にはない TypeScript の型ユーティリティ）。
function session(
  overrides: Partial<DaemonSessionSummary>,
): DaemonSessionSummary {
  return {
    sessionId: 's',
    workspaceCwd: '/tmp/project',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as DaemonSessionSummary;
}

describe('hasLiveWork', () => {
  // 【補足】「作業中」とみなすべきケース。it.each は表の各行をそれぞれ 1 つのテストとして実行し、
  // タイトルの %s に 1 列目のラベルが入る（JUnit の @ParameterizedTest に相当）。
  it.each([
    ['a turn in flight', { hasActivePrompt: true }],
    ['other active work', { activeWorkState: 'active' as const }],
    // The monitor shape: background work without any active-work category.
    // モニター（監視）タスクの形: active-work のカテゴリには入らないバックグラウンド作業。
    // 【補足】デーモンが 'idle' と評価していてもバックグラウンドタスクが動いていれば作業中とみなす。
    [
      'background work the daemon grades idle',
      { hasRunningBackgroundTasks: true, activeWorkState: 'idle' as const },
    ],
    [
      'background work with no reported grade',
      { hasRunningBackgroundTasks: true },
    ],
  ])('counts %s', (_label, overrides) => {
    expect(hasLiveWork(session(overrides))).toBe(true);
  });

  // 【補足】「作業中」とみなさないケース。'unknown'/'unsupported' は「作業がある」という
  // 確かな情報ではないので false（サイドタスクのアーカイブ判定とは意図的に方針が違う）。
  it.each([
    ['an idle row', {}],
    ['an unknown grade', { activeWorkState: 'unknown' as const }],
    ['an unsupported grade', { activeWorkState: 'unsupported' as const }],
    // A row missing from live-state has the flag cleared to undefined; it must
    // stay actionable rather than being blocked forever.
    // live-state に含まれない行はフラグが undefined にクリアされる。そうした行は
    // 永久にブロックされるのではなく、操作可能なままでなければならない。
    [
      'a row with no live-state coverage',
      { hasRunningBackgroundTasks: undefined },
    ],
    ['finished background work', { hasRunningBackgroundTasks: false }],
  ])('does not count %s', (_label, overrides) => {
    expect(hasLiveWork(session(overrides))).toBe(false);
  });
});

describe('sessionBlocksDelete', () => {
  // 【補足】削除を拒否するケース。3 列目 isCurrent は「このクライアントが接続中の
  // セッションか」。バックグラウンド作業は接続中の行でブロックされ、
  // ターン実行中などその他の作業も接続中の行ならブロックされる。
  // 'background work on another row'（isCurrent=false）もここに入っている点が重要:
  // 削除 API には idle ガードがないため、別セッションでもバックグラウンド作業があれば
  // 削除で作業が殺されてしまう。よって isCurrent に関係なく拒否する。
  it.each([
    [
      'background work on the attached row',
      { hasRunningBackgroundTasks: true },
      true,
    ],
    [
      'background work on another row',
      { hasRunningBackgroundTasks: true },
      false,
    ],
    ['a turn on the attached row', { hasActivePrompt: true }, true],
    [
      'other active work on the attached row',
      { activeWorkState: 'active' as const },
      true,
    ],
  ])('refuses %s', (_label, overrides, isCurrent) => {
    expect(sessionBlocksDelete(session(overrides), isCurrent)).toBe(true);
  });

  // 【補足】削除を許可するケース。別セッションでターンが走っていても、そのセッションの
  // ランタイムをこのクライアントが壊すわけではないので削除可能（サイドバー行と同じ方針）。
  it.each([
    ['a turn on another row', { hasActivePrompt: true }, false],
    [
      'other active work on another row',
      { activeWorkState: 'active' as const },
      false,
    ],
    ['an idle attached row', { activeWorkState: 'idle' as const }, true],
    ['an idle other row', { activeWorkState: 'idle' as const }, false],
    // Cleared to undefined for rows missing from live-state; they stay deletable.
    // live-state にない行は undefined にクリアされ、削除可能なままとする。
    [
      'a row with no live-state coverage',
      { hasRunningBackgroundTasks: undefined },
      false,
    ],
    ['finished background work', { hasRunningBackgroundTasks: false }, false],
  ])('allows %s', (_label, overrides, isCurrent) => {
    expect(sessionBlocksDelete(session(overrides), isCurrent)).toBe(false);
  });
});
