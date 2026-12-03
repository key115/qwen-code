/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SessionHistoryDropdown } from './SessionHistoryDropdown.js';
import { createChromeStrings } from '../strings.js';

// 【補足】このファイルの役割: SessionHistoryDropdown（過去のチャットセッション一覧を出すドロップダウン型ダイアログ。
// 親は EmbeddedApp）の React コンポーネントテスト。jsdom（Node 上でブラウザの DOM を模倣する環境。
// 先頭の @vitest-environment 指定で有効化）に実際にレンダリングし、次の 3 点を検証する:
//   1. フォーカス管理（名前変更後のフォーカス復帰、Escape で閉じる、Tab でダイアログ内にフォーカスを戻す）
//   2. ページング（「さらに読み込む」ボタンで onLoadMore が呼ばれる）
//   3. 「今週」「それ以前」などのグループ分けが、直近 7 日間ではなくカレンダー上の週で行われる
// 【補足】IS_REACT_ACT_ENVIRONMENT=true は「act() でテストしている環境だ」と React に知らせる設定。
// 無いと act() 使用時に React が警告を出す。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】t は UI 文字列の翻訳関数（英語版）。期待値の文字列をハードコードせず t('キー') で取り出すために使う。
const t = createChromeStrings('en');

// 【補足】テスト用のセッション概要（DaemonSessionSummary: デーモンが返すセッション一覧の 1 件）を作る。更新日時は現在時刻。
function makeSession(
  sessionId: string,
  displayName: string,
): DaemonSessionSummary {
  const stamp = new Date().toISOString();
  return {
    sessionId,
    workspaceCwd: '/workspace',
    displayName,
    createdAt: stamp,
    updatedAt: stamp,
  };
}

// 【補足】レンダリングしたコンポーネントを記録しておき、afterEach でまとめてアンマウント・DOM から除去する。
const mounted: Array<{ container: HTMLElement; root: Root }> = [];

// 【補足】セッション 2 件（s1 が現在のセッション）でドロップダウンを描画し、検査に使うコールバックの spy を返す。
// 描画は act() の中で行い、React の再描画や effect を確実に反映させてから検証に進む。
// `await Promise.resolve()` はマイクロタスクを 1 回進め、非同期で走る処理（フォーカス移動など）を待つため。
// hasMore=true にすると「まだ古いセッションがある」状態になり、読み込みボタンが表示される。
async function renderDropdown(hasMore = false) {
  const onClose = vi.fn();
  const onLoadMore = vi.fn();
  const onSelect = vi.fn();
  const onRename = vi.fn(async () => {});
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SessionHistoryDropdown
        t={t}
        sessions={[makeSession('s1', 'First'), makeSession('s2', 'Second')]}
        currentSessionId="s1"
        searchQuery=""
        loading={false}
        hasMore={hasMore}
        onSearchChange={() => {}}
        onSelect={onSelect}
        onRename={onRename}
        onDelete={async () => {}}
        onLoadMore={onLoadMore}
        onClose={onClose}
      />,
    );
    await Promise.resolve();
  });
  mounted.push({ container, root });
  return { container, onClose, onLoadMore };
}

afterEach(() => {
  for (const { container, root } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】フォーカス管理のテスト群。このダイアログはキーボード操作（アクセシビリティ）のために
// フォーカスを内側に閉じ込める「フォーカストラップ」と Escape で閉じる処理を持つ。それらが壊れないかを見る。
describe('SessionHistoryDropdown focus management', () => {
  // 【補足】手順:
  //   1. s2 の行の最初のボタン（名前変更）をクリック → 名前入力欄が出てフォーカスされる
  //   2. Enter で名前変更を確定 → 入力欄が blur してアンマウントされる
  //   3. フォーカスがダイアログ（#qwen-session-history）内に戻っていることを確認
  //   4. その要素で Escape を押すと onClose が呼ばれることを確認
  // 入力欄と一緒にフォーカスが消える（body に落ちる）と、Escape やフォーカストラップが効かなくなるため。
  it('restores focus inside the dialog when a rename ends, keeping Escape working', async () => {
    const { container, onClose } = await renderDropdown();

    const row = container.querySelector(
      '[data-session-id="s2"]',
    ) as HTMLElement;
    const renameButton = row.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      renameButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const input = row.querySelector('input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    // Commit the rename with Enter (the input blurs and unmounts).
    // Enter で名前変更を確定する（入力欄は blur してアンマウントされる）。
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });

    // Focus must be back inside the dialog — otherwise Escape and the Tab
    // trap die with the unmounted input.
    // フォーカスはダイアログ内に戻っていなければならない。さもないと Escape と Tab のフォーカストラップが、
    // アンマウントされた入力欄と一緒に機能しなくなる。
    const dialog = document.getElementById('qwen-session-history');
    expect(dialog).not.toBeNull();
    expect(dialog?.contains(document.activeElement)).toBe(true);

    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】フォーカスが <body> に落ちてしまった状態（ダイアログ外）でも、Escape で閉じられることを検証する。
  // キーイベントの監視がダイアログ要素だけでなく document 全体に付いていることの確認。
  it('still closes on Escape when focus has fallen to <body>', async () => {
    const { onClose } = await renderDropdown();

    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】ダイアログ外のボタンにフォーカスがある状態で Tab を押すと、フォーカスがダイアログ内に引き戻されることを検証する
  // （フォーカストラップ）。テスト用に追加したボタンは最後に削除する。
  it('pulls focus back into the dialog when Tab is pressed with focus outside', async () => {
    await renderDropdown();

    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);

    await act(async () => {
      outside.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });

    const dialog = document.getElementById('qwen-session-history');
    expect(dialog?.contains(document.activeElement)).toBe(true);
    outside.remove();
  });
});

// 【補足】ページング（追加読み込み）のテスト。
describe('SessionHistoryDropdown pagination', () => {
  // 【補足】一覧の末尾までスクロールすると自動で追加読み込みする（無限スクロール）仕組みもあるが、
  // 件数が少なくスクロールが発生しない場合やキーボード操作のために、フォーカス可能な「さらに読み込む」ボタンも
  // 出していることを検証する。ボタンにフォーカスでき、クリックで onLoadMore が 1 回呼ばれること。
  // 冒頭の [data-session-source] が無いことの確認は、【推測】以前あったセッション取得元の表示（現在の実装には
  // この属性は存在しない）が復活していないことを念のため確かめるもの。
  it('offers a focusable load-more control without requiring scroll overflow', async () => {
    const { container, onLoadMore } = await renderDropdown(true);
    expect(container.querySelector('[data-session-source]')).toBeNull();
    const loadMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === t('session.loadMore'),
    );
    expect(loadMore).toBeDefined();
    loadMore!.focus();
    expect(document.activeElement).toBe(loadMore);
    await act(async () => loadMore!.click());
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });
});

// 【補足】セッションを更新日時で「今週」「それ以前」などにグループ分けする処理のテスト。
// 「今週」は直近 168 時間（7 日間）ではなく、カレンダー上の週（月曜始まり）で判定することを確認する。
// vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽物にし、setSystemTime で「今」を固定する
// （setTimeout 等は本物のままなので React の描画は普通に動く）。afterEach で本物の時計に戻す。
describe('SessionHistoryDropdown calendar-week grouping', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】指定した更新日時を持つセッションを作るヘルパー。
  function sessionAt(sessionId: string, updatedAt: Date): DaemonSessionSummary {
    const stamp = updatedAt.toISOString();
    return {
      sessionId,
      workspaceCwd: '/workspace',
      displayName: sessionId,
      createdAt: stamp,
      updatedAt: stamp,
    };
  }

  // 【補足】任意のセッション一覧でドロップダウンを描画するヘルパー（コールバックは使わないので空関数）。
  async function renderWithSessions(sessions: DaemonSessionSummary[]) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <SessionHistoryDropdown
          t={t}
          sessions={sessions}
          searchQuery=""
          loading={false}
          hasMore={false}
          onSearchChange={() => {}}
          onSelect={() => {}}
          onRename={async () => {}}
          onDelete={async () => {}}
          onLoadMore={() => {}}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
    });
    mounted.push({ container, root });
    return container;
  }

  // 【補足】描画されたグループ（role="group" の要素）の aria-label、つまりグループ見出しの一覧を取り出す。
  function groupLabels(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('[role="group"]')).map(
      (group) => group.getAttribute('aria-label') ?? '',
    );
  }

  it('buckets a Saturday session as older on the following Monday', async () => {
    // Monday 2026-11-02: a rolling 168h window would still call last Saturday
    // "this week", but the calendar week started today.
    // 2026-11-02（月曜日）: 168 時間の移動窓（rolling window）なら先週土曜もまだ「今週」になるが、
    // カレンダー上の週は今日から始まっている。
    // 【補足】new Date(2026, 10, 2, 12) の月は 0 始まり（10 = 11 月）。先週土曜 10/31 のセッションが
    // 「今週」ではなく「それ以前」グループに入ることを検証する。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 2, 12));

    const container = await renderWithSessions([
      sessionAt('last-saturday', new Date(2026, 9, 31, 12)),
    ]);

    const labels = groupLabels(container);
    expect(labels).not.toContain(t('group.thisWeek'));
    expect(labels).toContain(t('group.older'));
    const row = container.querySelector('[data-session-id="last-saturday"]');
    expect(row?.closest('[role="group"]')?.getAttribute('aria-label')).toBe(
      t('group.older'),
    );
  });

  it('keeps a Wednesday session in this week on the following Friday', async () => {
    // Positive control: the This Week bucket still exists mid-week, so the
    // Monday assertion above cannot pass merely because the group never shows.
    // 対照実験（positive control）: 週の半ばには「今週」グループが存在することを確かめる。これにより、上の月曜日の
    // テストが「そもそも『今週』グループが一度も表示されない」せいで通ってしまっている、という可能性を排除する。
    // 【補足】11/6（金曜）時点で、同じ週の 11/4（水曜）のセッションが「今週」に入ること。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 6, 12));

    const container = await renderWithSessions([
      sessionAt('wednesday', new Date(2026, 10, 4, 12)),
    ]);

    const labels = groupLabels(container);
    expect(labels).toContain(t('group.thisWeek'));
    const row = container.querySelector('[data-session-id="wednesday"]');
    expect(row?.closest('[role="group"]')?.getAttribute('aria-label')).toBe(
      t('group.thisWeek'),
    );
  });
});
