// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { EnvironmentAgentTask } from '../panels/EnvironmentPanel';
import { AgentWorkflow } from './AgentWorkflow';

// 【補足】このファイルの役割: AgentWorkflow.tsx（サブエージェントの親子関係を木構造の
// ワークフロー図として描くコンポーネント。ArtifactPanel.tsx の workflow タブで使われる）の描画テスト。
// 1 行目の `@vitest-environment jsdom` で、このファイルだけ jsdom（Node 上の疑似ブラウザ DOM）を使う。
// テスト方針: react-dom/client の createRoot で実 DOM 要素に描画し、textContent や querySelector で検証する。
// 文言は i18n 経由なので、I18nProvider で英語（language="en"）に固定してから描画している。
// 検証内容:
//   1. 親子の系譜（lineage）が描かれ、ノードのクリックで onOpenAgent が呼ばれること
//   2. 読み込み中スケルトンはデータが来る前だけ表示されること
//   3. タスクがあってもエラーメッセージが優先表示されること
//   4. fork 型でないエージェントのラベルから "fork:" が剥がされないこと

// 【補足】React に「act() を使うテスト環境である」と知らせるグローバルフラグ。
// これが無いと act() 使用時に React が警告を出す。act() は中の状態更新・エフェクトを
// 同期的に確定させてから戻るので、直後の expect が最新の DOM を検証できる。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用のタスク 2 件。'parent'（完了済み）と、その子 'child'（parentAgentId: 'parent'、実行中）。
// parent には parentAgentId が無いので、図ではメインエージェントの直下に置かれる。
// child の startTime を Date.now() 基準にしているのは、実行中タスクの経過時間計算に現在時刻を使うため。
// `1_000` の `_` は数値区切り文字（Java の 1_000 と同じ）。
const tasks: EnvironmentAgentTask[] = [
  {
    kind: 'agent',
    id: 'parent',
    label: 'Parent',
    description: 'Parent task',
    status: 'completed',
    startTime: 1_000,
    endTime: 2_000,
    runtimeMs: 1_000,
    isBackgrounded: true,
  },
  {
    kind: 'agent',
    id: 'child',
    parentAgentId: 'parent',
    label: 'Child',
    description: 'Child task',
    status: 'running',
    startTime: Date.now() - 2_000,
    runtimeMs: 2_000,
    isBackgrounded: true,
  },
];

describe('AgentWorkflow', () => {
  // 【補足】系譜の描画とノード選択の検証。
  //   - 根となる "Main agent" ノードが表示される
  //   - 辺の SVG（data-testid="agent-workflow-edges"）にタスク数ぶん 2 本の path がある
  //     （メイン → parent、parent → child）
  //   - "Child" を含むボタンをクリックすると onOpenAgent がそのタスク（tasks[1]）を引数に呼ばれる
  // vi.fn() は呼び出し履歴を記録するモック関数。最後に unmount して DOM・タイマーを後始末する
  // （child が実行中なので、コンポーネント内の 1 秒間隔タイマーが動いている）。
  it('renders lineage and opens a selected agent', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const onOpenAgent = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgentWorkflow tasks={tasks} onOpenAgent={onOpenAgent} />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Main agent');
    expect(
      container.querySelector('[data-testid="agent-workflow-edges"]')?.children,
    ).toHaveLength(2);
    const child = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Child'),
    );
    act(() => child?.click());
    expect(onOpenAgent).toHaveBeenCalledWith(tasks[1]);
    act(() => root.unmount());
  });

  // 【補足】読み込み中表示の検証。loading 指定時は role="status" のスケルトンが出て、
  // 同じ root に loading 無し・タスクありで再描画（root.render の再呼び出し＝props 更新）すると
  // スケルトンが消えて実データ（"Parent"）が表示されることを確認する。
  it('shows a skeleton only before the first trace is available', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgentWorkflow tasks={[]} loading />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgentWorkflow tasks={tasks} />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain('Parent');
    act(() => root.unmount());
  });

  // 【補足】エラー優先の検証。ライブのタスク一覧があっても、error prop が渡されれば
  // 図ではなくエラーメッセージを表示する（コンポーネントは loading → error → 空 → 図 の順に分岐する）。
  // 古い／不完全な図を出してエラーを隠さないための仕様。
  it('shows trace errors even when live agent tasks are available', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgentWorkflow tasks={tasks} error="Workflow failed to load" />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('Workflow failed to load');
    act(() => root.unmount());
  });

  // 【補足】表示名の加工の検証。"fork:" 接頭辞を取り除くのは subagentType が 'fork' のときだけで、
  // 'general-purpose' など他種別のエージェントでは、ラベルがたまたま "fork:" で始まっていてもそのまま表示する。
  // `{ ...tasks[0], ... }` はスプレッド構文で、tasks[0] を浅くコピーして一部プロパティだけ上書きした新オブジェクトを作る。
  it('keeps a fork-prefixed label for non-fork agents', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const nonForkTask: EnvironmentAgentTask = {
      ...tasks[0],
      label: 'fork: investigate',
      subagentType: 'general-purpose',
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgentWorkflow tasks={[nonForkTask]} />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('fork: investigate');
    act(() => root.unmount());
  });
});
