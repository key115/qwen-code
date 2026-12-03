// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { TodoItem } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { SessionWorkflowCockpit } from './SessionWorkflowCockpit';

// 【補足】このファイルの役割: セッションのワークフロー（TODO の依存グラフ）を全画面で表示する
// SessionWorkflowCockpit コンポーネント（./SessionWorkflowCockpit.tsx、App.tsx から表示される）の描画テスト。
// 先頭の `@vitest-environment jsdom` 指定により、Node 上で疑似 DOM（jsdom）を使って React を実際に描画する。
// createRoot(container).render() で描画し、act() で React の状態更新・副作用（useEffect）を
// 確定させてから DOM を検査する（act を使わないと更新が反映される前に検証してしまう）。

// 【補足】2 つの TODO からなるテスト用プラン。'deliver' は blockedBy で 'research' に依存しているため、
// 依存グラフでは research → deliver の辺が描かれる。

const todos: TodoItem[] = [
  { id: 'research', content: 'Research', status: 'completed' },
  {
    id: 'deliver',
    content: 'Deliver',
    status: 'in_progress',
    blockedBy: ['research'],
  },
];

describe('SessionWorkflowCockpit', () => {
  // 【補足】グラフが「制御されたコンポーネント（controlled component）」として振る舞うことの検証。
  // 1) 選択状態は props の selectedTodoId で決まり、該当ノードに aria-pressed="true" が付く。
  // 2) ノードのクリックは内部状態を変えず、onSelectedTodoIdChange コールバックで親に通知するだけ。
  // 3) コックピットではステップ詳細パネル（data-plan-step-details）を重複表示しない（詳細は別の Inspector が担当）。
  it('uses the graph as a controlled canvas without duplicating step detail', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectedTodoIdChange = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowCockpit
            sessionId="session-12345678"
            connected
            sessionName="Repository delivery"
            todos={todos}
            tools={[]}
            tasks={[]}
            selectedTodoId="research"
            onSelectedTodoIdChange={onSelectedTodoIdChange}
            onBackToChat={() => undefined}
            onOpenSubagent={() => undefined}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Dependency graph');
    expect(container.textContent).toContain('Repository delivery');
    expect(container.querySelector('[data-plan-step-details]')).toBeNull();
    expect(
      container
        .querySelector('[data-plan-node-id="research"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-plan-node-id="research"]')
        ?.click();
    });
    expect(onSelectedTodoIdChange).toHaveBeenLastCalledWith('research');

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-plan-node-id="deliver"]')
        ?.click();
    });
    expect(onSelectedTodoIdChange).toHaveBeenCalledWith('deliver');

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】マウント直後に「チャットへ戻る」ボタンへフォーカスが移ること（キーボード利用者の戻り導線）。
  // StrictMode は開発時に副作用を 2 回実行してバグを炙り出す React の仕組みで、その下でも
  // フォーカスが正しく残ることを確認している。
  it('keeps a keyboard return path under StrictMode', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <SessionWorkflowCockpit
              sessionId="session-1"
              connected
              todos={todos}
              tools={[]}
              tasks={[]}
              onSelectedTodoIdChange={() => undefined}
              onBackToChat={() => undefined}
              onOpenSubagent={() => undefined}
            />
          </I18nProvider>
        </StrictMode>,
      );
    });

    const backToChat = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-back-to-chat"]',
    );
    expect(document.activeElement).toBe(backToChat);

    act(() => root.unmount());
    container.remove();
  });
});
