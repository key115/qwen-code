// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionGoalInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { SessionGoalMarker } from './SessionGoalMarker';

// 【補足】このファイルの役割: SessionGoalMarker（サイドバーのセッション行に表示する
// 「ゴール（goal）」状態の小さなアイコン）の単体テスト。
// 検証内容:
//   1. ゴールの status（active / paused / blocked / usage_limited）を表示トーン
//      （running / attention）へ正しく対応付けること
//   2. 完了済み（complete）のゴールでは何も描画しないこと
//   3. aria-label / title にローカライズ済みの状態名と目的（objective）を入れること
//   4. onOpen の有無で <span role="img">（表示専用）と <button>（クリック可能）を切り替えること
//   5. クリック・Enter・ダブルクリックが親の行要素へ伝播（バブリング）しないこと
// 本番での呼び出し元: client/components/sidebar/WebShellSidebar.tsx。

// 【補足】React に「act() 環境で動いている」と知らせるグローバルフラグ。これが無いと
// act() 使用時に警告が出る。globalThis は Node.js/ブラウザ共通のグローバルオブジェクト。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

// 【補足】テストごとに新しい描画先 <div> と React ルートを用意し、終了後に破棄する。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】テスト用のゴール情報を作るファクトリ関数。既定値（active, 'all tests pass'）に
// 引数 over の項目だけを上書きする。Partial<T> は「T の全プロパティを省略可能にした型」、
// `...over` はスプレッド構文で、後に書いたプロパティが前の値を上書きする。
const goal = (
  over: Partial<DaemonSessionGoalInfo> = {},
): DaemonSessionGoalInfo => ({
  status: 'active',
  objective: 'all tests pass',
  updatedAt: '2026-11-17T00:00:00.000Z',
  ...over,
});

// 【補足】英語ロケールでマーカーを描画するヘルパー。onOpen が渡されたときだけ props に含める
// （`{...(cond ? { onOpen } : {})}` は条件付きでプロパティを展開する書き方）。
// onOpen を undefined として明示的に渡すのと「渡さない」のを区別するための書き方【推測】。
function render(
  props: {
    goal?: DaemonSessionGoalInfo;
    onOpen?: () => void;
  } = {},
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <SessionGoalMarker
          goal={props.goal ?? goal()}
          {...(props.onOpen ? { onOpen: props.onOpen } : {})}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】data-testid でマーカー要素を取得する。見つからなければ null。
const marker = () =>
  container.querySelector<HTMLElement>('[data-testid="session-goal-marker"]');

describe('SessionGoalMarker', () => {
  // active なゴールは running（実行中）トーンの SVG アイコンで描画されることを確認する。
  // data-status 属性は CSS で色を切り替えるためのフック。
  it('renders the goal glyph with the running tone for an active goal', () => {
    render();
    expect(marker()).not.toBeNull();
    expect(marker()?.querySelector('svg')?.getAttribute('data-status')).toBe(
      'running',
    );
    expect(marker()?.querySelector('svg')).not.toBeNull();
  });

  // 【補足】it.each は同じテストを表形式のパラメータで繰り返す仕組み（JUnit の
  // @ParameterizedTest に相当）。`as const` でタプルをリテラル型として固定し、
  // status に正しいユニオン型が推論されるようにしている。
  // 停止系の状態（paused / blocked / usage_limited）はすべて attention（要注意）トーンになる。
  it.each([
    ['paused', 'attention'],
    ['blocked', 'attention'],
    ['usage_limited', 'attention'],
  ] as const)('maps %s onto the %s tone', (status, tone) => {
    render({ goal: goal({ status }) });
    expect(marker()?.querySelector('svg')?.getAttribute('data-status')).toBe(
      tone,
    );
  });

  // 完了したゴールは表示しない（Goals 一覧側も complete を除外しているので方針を揃える）。
  it('renders nothing for a completed goal (Goals listings filter it)', () => {
    render({ goal: goal({ status: 'complete' }) });
    expect(marker()).toBeNull();
  });

  // スクリーンリーダー向けの aria-label とホバー時の title に「Goal: 状態 — 目的」が入ることを確認する。
  it('names the marker with the localized status and the objective', () => {
    render({ goal: goal({ status: 'paused', objective: 'ship it' }) });
    expect(marker()?.getAttribute('aria-label')).toBe('Goal: Paused — ship it');
    expect(marker()?.getAttribute('title')).toBe('Goal: Paused — ship it');
  });

  // onOpen が無い場合（アーカイブ済みの行など）は操作できない表示専用の <span> になる。
  it('is a pure indicator without onOpen (archived rows)', () => {
    render();
    expect(marker()?.tagName).toBe('SPAN');
    // A bare span with aria-label is role=generic and the name is not
    // exposed; role=img makes the indicator's label reachable.
    // aria-label だけを付けた素の span は role=generic 扱いで名前が支援技術に公開されない。
    // role=img を付けることでインジケーターのラベルが読み上げ可能になる。
    expect(marker()?.getAttribute('role')).toBe('img');
  });

  // クリックで onOpen が呼ばれ、親（サイドバーの行）の onClick には届かないことを確認する。
  // 伝播すると「行の選択」と「ゴールを開く」が二重に発火してしまうため。
  it('opens the session on click without bubbling to the row', () => {
    const onOpen = vi.fn();
    const rowClick = vi.fn();
    // The row handler is a React onClick on an ancestor — the same shape
    // the sidebar row uses — so synthetic stopPropagation must reach it.
    // 行のハンドラーは祖先要素に付けた React の onClick（サイドバーの行と同じ構造）なので、
    // React の合成イベント（synthetic event）での stopPropagation() が効くことを確かめられる。
    act(() => {
      root.render(
        <I18nProvider language="en">
          <div onClick={rowClick}>
            <SessionGoalMarker goal={goal()} onOpen={onOpen} />
          </div>
        </I18nProvider>,
      );
    });
    expect(marker()?.tagName).toBe('BUTTON');

    act(() => {
      marker()!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });

    expect(onOpen).toHaveBeenCalledOnce();
    expect(rowClick).not.toHaveBeenCalled();
  });

  // Enter キーは親の onKeyDown に伝播させない（行側のキー操作と二重に処理されるのを防ぐ）一方、
  // それ以外のキー（ここではスペース）は通常どおり親まで届くことを確認する。
  it('stops Enter from bubbling to the row but lets other keys through', () => {
    const onOpen = vi.fn();
    const rowKeyDown = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <div onKeyDown={rowKeyDown}>
            <SessionGoalMarker goal={goal()} onOpen={onOpen} />
          </div>
        </I18nProvider>,
      );
    });

    act(() => {
      marker()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(rowKeyDown).not.toHaveBeenCalled();

    act(() => {
      marker()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: ' ',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(rowKeyDown).toHaveBeenCalledOnce();
  });

  // ダブルクリックが親行の名前変更ハンドラー（onDoubleClick）に届かないことを確認する。
  it('stops a double-click from reaching the row rename handler', () => {
    const onOpen = vi.fn();
    const rowDoubleClick = vi.fn();
    // The sidebar row's onDoubleClick starts a rename. Without the marker's
    // own guard a double-click would both open the session and rename it.
    // サイドバー行の onDoubleClick は名前変更（rename）を開始する。マーカー自身で
    // 伝播を止めないと、ダブルクリックでセッションを開くと同時に名前変更まで始まってしまう。
    act(() => {
      root.render(
        <I18nProvider language="en">
          <div onDoubleClick={rowDoubleClick}>
            <SessionGoalMarker goal={goal()} onOpen={onOpen} />
          </div>
        </I18nProvider>,
      );
    });

    act(() => {
      marker()!.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true, cancelable: true }),
      );
    });

    expect(rowDoubleClick).not.toHaveBeenCalled();
  });
});
