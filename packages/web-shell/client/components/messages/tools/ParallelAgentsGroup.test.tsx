// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../../i18n';
import type { ACPToolCall, PermissionRequest } from '../../../adapters/types';
import { SubagentDetailsProvider } from '../../../subagentDetailsContext';
import { TranscriptRenderModeProvider } from '../../../transcriptRenderMode';

// 【補足】このファイルの役割: ParallelAgentsGroup.tsx（並列に起動された複数サブエージェントを
// 1 つの折りたたみグループとして表示する UI）の振る舞いを検証する。呼び出し元は
// components/MessageList.tsx（自動展開/折りたたみ制御の props をすべて渡す）と messages/ToolGroup.tsx。
// テストは大きく 3 種類:
// 1. 行の描画（状態・種類・説明・現在のツール・所要時間・トークン数の表示ルール）
// 2. 自動展開・自動折りたたみの状態機械（実行中は自動で開き、全員終了から一定時間後に
//    アニメーション付きで閉じる。ユーザーが手動で開閉したら以後は自動制御しない。承認待ちや
//    保留（defer）の間は閉じない）。偽のタイマー（vi.useFakeTimers）で時間を 1ms 単位で進めて検証する
// 3. 行クリック時の詳細表示（SubagentDetailsProvider があれば別パネル、無ければインライン展開）
// 用語: 「自動展開の通知」= onAutomaticExpansionChange(true/false)。MessageList.tsx はこれで
// 自動展開中のグループのキー集合（automaticallyExpandedAgentKeys）を管理する。
// 【推測】その集合はスクロール位置の追従（ターンの固定 pin）の判断に使われる。
const { ParallelAgentsGroup } = await import('./ParallelAgentsGroup');

// 【補足】React に「act() を使うテスト環境」であることを伝えるフラグ（未設定だと警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テスト用のエージェント（Task ツール呼び出し）を作るファクトリ。既定は完了済みで、
// partial で上書きする。`as ACPToolCall` は上書き結果を必須プロパティそろいの型として扱う型アサーション。
function agent(partial: Partial<ACPToolCall>): ACPToolCall {
  return {
    callId: 'a1',
    toolName: 'Task',
    status: 'completed',
    ...partial,
  } as ACPToolCall;
}

// 【補足】描画したルートとコンテナを記録し、afterEach でまとめてアンマウント・削除する。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// Render the group and expand it (it starts collapsed) so the activity rows
// are in the DOM.
// グループを描画して展開する（初期状態は折りたたみ）。これで各エージェントの行が DOM に入る。
// 【補足】自動制御の props は渡さないので、サマリー（aria-expanded を持つ要素）を 1 回クリックして開く。
function renderExpandedGroup(agents: ACPToolCall[]): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ParallelAgentsGroup agents={agents} />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  const summary = container.querySelector('[aria-expanded]') as HTMLElement;
  act(() => summary.click());
  return container;
}

// 【補足】自動展開/折りたたみの制御 props（MessageList.tsx が渡すもの）を指定して描画するヘルパー。
// 戻り値の render(nextAgents, nextOptions) で同じルートに再描画でき、「エージェントの状態が
// 変わった」「親が渡す props が変わった」という時間経過を再現する。nextOptions を省略すると
// 最初の options を使い回す。strictMode=true なら <StrictMode> で包み、effect の二重実行を再現する。
function renderManagedGroup(
  agents: ACPToolCall[],
  options: {
    autoManageExpansion?: boolean;
    automaticCollapseDelayMs?: number;
    deferAutomaticCollapse?: boolean;
    expandActiveWhenLive?: boolean;
    onAutomaticExpansionChange?: (expanded: boolean) => void;
    pendingApproval?: PermissionRequest | null;
    strictMode?: boolean;
  } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (nextAgents: ACPToolCall[], nextOptions = options) => {
    act(() => {
      const group = (
        <I18nProvider language="en">
          <ParallelAgentsGroup
            agents={nextAgents}
            autoManageExpansion={nextOptions.autoManageExpansion}
            automaticCollapseDelayMs={nextOptions.automaticCollapseDelayMs}
            deferAutomaticCollapse={nextOptions.deferAutomaticCollapse}
            expandActiveWhenLive={nextOptions.expandActiveWhenLive}
            onAutomaticExpansionChange={nextOptions.onAutomaticExpansionChange}
            pendingApproval={nextOptions.pendingApproval}
          />
        </I18nProvider>
      );
      root.render(
        nextOptions.strictMode ? <StrictMode>{group}</StrictMode> : group,
      );
    });
  };
  render(agents);
  mounted.push({ root, container });
  return { container, render };
}

// 【補足】グループのサマリーボタン（開閉トグル）を取得する。aria-expanded が開閉状態を表す。
function groupSummary(container: HTMLElement): HTMLButtonElement {
  return container.querySelector('[aria-expanded]') as HTMLButtonElement;
}

// 【補足】行の描画と自動展開/折りたたみに関するテスト群。
describe('ParallelAgentsGroup activity rendering', () => {
  // 【補足】失敗したバックグラウンドエージェントの結果が未処理（backgroundResultPending）でも、
  // 「Awaiting processing」を出しつつ、行の状態（data-agent-status）は failed のまま保つ。
  it('keeps failure status while showing results awaiting processing', () => {
    const container = renderExpandedGroup([
      agent({ status: 'failed', backgroundResultPending: true }),
    ]);
    expect(container.textContent).toContain('Awaiting processing');
    expect(
      container.querySelector('[data-agent-status="failed"]'),
    ).not.toBeNull();
  });
  // 【補足】document モード（静的トランスクリプト）では、開閉操作なしで全エージェントの詳細
  // （サブツールの title まで）を最初から描画し、閉じた状態のトグル（aria-expanded="false"）を出さない。
  it('renders every agent detail without toggles in document mode', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="document">
            <ParallelAgentsGroup
              agents={[
                agent({
                  callId: 'document-agent',
                  args: { description: 'Document agent' },
                  subTools: [
                    {
                      callId: 'document-read',
                      toolName: 'Read',
                      status: 'completed',
                      title: 'Document subtool detail',
                    },
                  ],
                }),
              ]}
            />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    expect(container.querySelectorAll('[data-agent-status]')).toHaveLength(1);
    expect(container.textContent).toContain('Document subtool detail');
    expect(container.querySelector('[aria-expanded="false"]')).toBeNull();
  });

  // 【補足】各行が入力順のまま、状態に応じた data-agent-status（pending は 'active' に正規化）と
  // トランスクリプト内の位置特定用の data-transcript-tool-call-id を持つこと、
  // 以前あったタイムライン表示（track / ruler）が無いことを確認する。
  it('renders stable active, completed, and failed activity rows without a timeline', () => {
    const container = renderExpandedGroup([
      agent({ callId: 'active', status: 'pending' }),
      agent({ callId: 'done', status: 'completed' }),
      agent({ callId: 'failed', status: 'failed' }),
    ]);

    expect(
      Array.from(container.querySelectorAll('[data-agent-status]')).map((row) =>
        row.getAttribute('data-agent-status'),
      ),
    ).toEqual(['active', 'completed', 'failed']);
    expect(
      Array.from(
        container.querySelectorAll('[data-transcript-tool-call-id]'),
      ).map((row) => row.getAttribute('data-transcript-tool-call-id')),
    ).toEqual(['active', 'done', 'failed']);
    expect(container.querySelector('[class*="track"]')).toBeNull();
    expect(container.querySelector('[class*="ruler"]')).toBeNull();
  });

  // 【補足】実行中の行で、説明（rowTask）・種類（rowType、"reviewer:"）・現在のツール（rowActivity、
  // 読んでいるファイル名）・経過時間（rowStats）がそれぞれ別の欄に表示されること、
  // 時間を 2 秒進めると経過時間が 8s → 10s に更新されることを確認する。
  it('keeps task, current activity, and metrics in compact stable fields', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:08Z'));
      const container = renderExpandedGroup([
        agent({
          callId: 'active',
          status: 'in_progress',
          startTime: Date.now() - 8_000,
          args: {
            description: 'Inspect the message list',
            subagent_type: 'reviewer',
          },
          subTools: [
            {
              callId: 'read',
              toolName: 'Read',
              status: 'in_progress',
              args: { file_path: 'src/MessageList.tsx' },
            },
          ],
        }),
      ]);

      expect(container.querySelector('[class*="rowTask"]')?.textContent).toBe(
        'Inspect the message list',
      );
      expect(container.querySelector('[class*="rowType"]')?.textContent).toBe(
        'reviewer:',
      );
      expect(
        container.querySelector('[class*="rowActivity"]')?.textContent,
      ).toContain('MessageList.tsx');
      expect(container.querySelector('[class*="rowStats"]')?.textContent).toBe(
        '8s',
      );
      expect(container.querySelector('[class*="rowAction"]')).not.toBeNull();
      act(() => vi.advanceTimersByTime(2_000));
      expect(container.querySelector('[class*="rowStats"]')?.textContent).toBe(
        '10s',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】種類の指定が無い（既定の汎用エージェント）場合は種類欄を出さず説明だけを出す。
  // 完了済みで統計も現在のツールも無いので、それらの欄も出さない。
  it('omits the default agent type while keeping its task description', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'default-type',
        args: { description: 'Inspect the message list' },
      }),
    ]);

    expect(container.querySelector('[class*="rowType"]')).toBeNull();
    expect(container.querySelector('[class*="rowTask"]')?.textContent).toBe(
      'Inspect the message list',
    );
    expect(container.querySelector('[class*="rowActivity"]')).toBeNull();
    expect(container.querySelector('[class*="rowStats"]')).toBeNull();
  });

  // 【補足】説明が無い場合は種類名（'reviewer'）を説明欄に表示し、種類欄には重複して出さない。
  it('does not duplicate a non-default type when the task has no description', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'type-only',
        args: { subagent_type: 'reviewer' },
      }),
    ]);

    expect(container.querySelector('[class*="rowType"]')).toBeNull();
    expect(container.querySelector('[class*="rowTask"]')?.textContent).toBe(
      'reviewer',
    );
  });

  // 【補足】既定の種類名は大文字小文字違い（'General-Purpose'）でも既定とみなし、種類欄を出さない。
  it('omits a case-variant default agent type', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'case-variant-default',
        args: {
          description: 'Inspect the message list',
          subagent_type: 'General-Purpose',
        },
      }),
    ]);

    expect(container.querySelector('[class*="rowType"]')).toBeNull();
    expect(container.querySelector('[class*="rowTask"]')?.textContent).toBe(
      'Inspect the message list',
    );
  });

  // 【補足】ツール名 'task'（種類指定なし）の場合も、ツール名を種類として表示しない。
  it('omits the untyped task fallback while keeping its task description', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'untyped-task',
        toolName: 'task',
        args: { description: 'Inspect the message list' },
      }),
    ]);

    expect(container.querySelector('[class*="rowType"]')).toBeNull();
    expect(container.querySelector('[class*="rowTask"]')?.textContent).toBe(
      'Inspect the message list',
    );
  });

  // 【補足】長い種類名は 50 文字で切り詰め、末尾に "..." を付けて表示する。
  it('caps a long agent type label at the row width limit', () => {
    const longType = 'reviewer-' + 'x'.repeat(90);
    const container = renderExpandedGroup([
      agent({
        callId: 'long-type',
        args: {
          description: 'Inspect the message list',
          subagent_type: longType,
        },
      }),
    ]);

    expect(container.querySelector('[class*="rowType"]')?.textContent).toBe(
      `${longType.slice(0, 50)}...:`,
    );
  });

  // 【補足】完了時の所要時間（executionSummary.totalDurationMs）とトークン数（tokenCount）は
  // 「8s · 214 tokens」として統計欄に出し、説明欄には混ぜない。
  it('keeps completed duration and tokens separate from the task text', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'completed',
        status: 'completed',
        args: { description: 'Audit the session route' },
        rawOutput: {
          type: 'task_execution',
          tokenCount: 214,
          executionSummary: { totalDurationMs: 8_000 },
        },
      }),
    ]);

    expect(container.querySelector('[class*="rowStats"]')?.textContent).toBe(
      '8s · 214 tokens',
    );
    expect(container.querySelector('[class*="rowTask"]')?.textContent).toBe(
      'Audit the session route',
    );
  });

  // 【補足】所要時間の情報が無ければ、トークン数だけを統計欄に出す。
  it('shows tokens when completed output has no duration', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'tokens-only',
        status: 'completed',
        rawOutput: {
          type: 'task_execution',
          tokenCount: 214,
        },
      }),
    ]);

    expect(container.querySelector('[class*="rowStats"]')?.textContent).toBe(
      '214 tokens',
    );
  });

  // 【補足】キャンセルされたエージェントは、キャンセル理由を括弧付きで現在のツール欄（rowActivity）に出す。
  it('keeps a cancellation reason in the activity field', () => {
    const container = renderExpandedGroup([
      agent({
        callId: 'cancelled',
        status: 'completed',
        args: { description: 'Audit the session route' },
        rawOutput: {
          type: 'task_execution',
          status: 'cancelled',
          reason: 'Cancelled by user',
          tokenCount: 214,
          executionSummary: { totalDurationMs: 8_000 },
        },
      }),
    ]);

    expect(container.querySelector('[class*="rowActivity"]')?.textContent).toBe(
      '(Cancelled by user)',
    );
    expect(container.querySelector('[class*="rowStats"]')?.textContent).toBe(
      '8s · 214 tokens',
    );
  });

  // 【補足】自動展開/折りたたみの基本サイクルの検証:
  // 1. 実行中エージェントがいる状態で描画 → 自動展開し、親へ true を通知
  // 2. 全員完了 → 1499ms 時点ではまだ開いており、1500ms で閉じる（既定の待ち時間 1.5 秒）
  // 3. 閉じた直後はアニメーション中なので通知は true のまま。180ms 後に false を通知
  // 4. 同じグループに第 2 波のエージェントが追加されたら再び自動展開し、完了後に同じ流れで閉じる
  it('auto-expands active agents and collapses 1.5s after completion', () => {
    vi.useFakeTimers();
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        onAutomaticExpansionChange,
      });

      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      render(active.map((item) => ({ ...item, status: 'completed' as const })));
      act(() => vi.advanceTimersByTime(1_499));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(1));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);

      // A second wave into the same group re-expands it and re-pins the turn.
      // 同じグループに第 2 波が来たら、グループを再展開し、そのターンを再び固定（pin）する。
      render([
        ...active.map((item) => ({ ...item, status: 'completed' as const })),
        agent({ callId: 'a3', status: 'pending' }),
      ]);
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);

      // The second wave's completion runs the release half of the cycle again.
      // 第 2 波が完了すると、サイクルの後半（解放＝自動折りたたみ）がもう一度実行される。
      render([
        ...active.map((item) => ({ ...item, status: 'completed' as const })),
        agent({ callId: 'a3', status: 'completed' }),
      ]);
      act(() => vi.advanceTimersByTime(1_500));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】自動折りたたみの退場アニメーション（180ms）の間の状態を検証する:
  // - aria-expanded は既に false だが、行は DOM に残り（data-agent-collapse-exit="true"）、
  //   操作できないよう inert 属性が付き、サマリーボタンも aria-disabled になる
  // - 179ms ではまだ残り、180ms で行が DOM から消え、親へ false を通知する
  it('keeps automatically collapsed details mounted during their exit animation', () => {
    vi.useFakeTimers();
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(active.map((item) => ({ ...item, status: 'completed' as const })));
      act(() => vi.advanceTimersByTime(400));

      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();
      expect(
        container
          .querySelector('[data-agent-collapse-exit="true"]')
          ?.hasAttribute('inert'),
      ).toBe(true);
      expect(groupSummary(container).getAttribute('aria-disabled')).toBe(
        'true',
      );
      expect(container.querySelectorAll('[data-agent-status]')).toHaveLength(2);
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);

      act(() => vi.advanceTimersByTime(179));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(container.querySelectorAll('[data-agent-status]')).toHaveLength(0);
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】OS の「視差効果を減らす（prefers-reduced-motion: reduce）」設定が有効なら、
  // 退場アニメーションを省略して即座に閉じ、すぐに false を通知する。
  // vi.spyOn(window, 'matchMedia') でメディアクエリの判定結果を差し替えている。
  it('skips the exit animation when reduced motion is requested', () => {
    vi.useFakeTimers();
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === '(prefers-reduced-motion: reduce)',
        }) as MediaQueryList,
    );
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(active.map((item) => ({ ...item, status: 'completed' as const })));
      act(() => vi.advanceTimersByTime(400));

      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      matchMedia.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】退場アニメーション中にエージェントが再び実行中になったら、アニメーションを取り消して
  // 展開状態に戻し、自動展開の通知は true のまま維持する。
  it('cancels the exit animation when agent activity resumes', () => {
    vi.useFakeTimers();
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(completed);
      act(() => vi.advanceTimersByTime(400));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();

      render(active);
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】退場アニメーション中に親が deferAutomaticCollapse=true（折りたたみ保留）を渡したら、
  // アニメーションを取り消して展開状態に戻す。
  it('cancels the exit animation when a collapse deferral starts mid-animation', () => {
    vi.useFakeTimers();
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(400));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        deferAutomaticCollapse: true,
        onAutomaticExpansionChange,
      });
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】退場アニメーション中に自動制御が無効化（autoManageExpansion=false）されたら、
  // アニメーションを取り消して展開状態に戻す（閉じかけのまま固まらないようにする）。
  it('cancels the exit animation when auto-management is disabled mid-animation', () => {
    vi.useFakeTimers();
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(400));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();

      render(completed, {
        autoManageExpansion: false,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】折りたたみ待ちの途中で待ち時間が変わったら（1500ms → 400ms）、タイマーを
  // 新しい待ち時間で最初からやり直す（変更から 400ms 後に閉じる）。
  it('restarts a pending automatic collapse when its delay changes', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
      });

      render(completed, { autoManageExpansion: true });
      act(() => vi.advanceTimersByTime(500));
      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
      });
      act(() => vi.advanceTimersByTime(399));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(1));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】折りたたみ待ちの間に第 2 波が始まって終わった場合、第 1 波の古いタイマーは発火させず、
  // 第 2 波の完了時点から改めて 400ms 待って閉じる。
  it('cancels the pending collapse timer when agent activity resumes', () => {
    vi.useFakeTimers();
    try {
      const active = [agent({ callId: 'a1', status: 'pending' })];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
      });

      render(completed);
      act(() => vi.advanceTimersByTime(300));
      // A second wave starts inside the pending collapse window...
      // 折りたたみ待ちの時間内に第 2 波が始まる……
      render([...completed, agent({ callId: 'a2', status: 'pending' })]);
      render([...completed, agent({ callId: 'a2', status: 'completed' })]);
      // ...so the stale timer from the first completion must not fire.
      // ……ので、最初の完了時に予約した古いタイマーは発火してはならない。
      act(() => vi.advanceTimersByTime(100));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(300));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】退場アニメーションが既に始まった後で待ち時間が変わっても、折りたたみをやり直さず、
  // そのままアニメーションを完了させる。
  it('does not restart a collapse whose exit animation has begun', () => {
    vi.useFakeTimers();
    try {
      const onAutomaticExpansionChange = vi.fn();
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(400));
      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 1_500,
        onAutomaticExpansionChange,
      });

      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();
      act(() => vi.advanceTimersByTime(180));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】React の StrictMode（開発時に effect を「実行→後始末→再実行」と二重に走らせる）でも、
  // 自動展開状態と親への true 通知が最終的に残ることを確認する。後始末での false 通知だけが残る不具合を防ぐ。
  it('keeps automatic expansion registered through StrictMode replay', () => {
    const onAutomaticExpansionChange = vi.fn();
    const { container } = renderManagedGroup(
      [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ],
      {
        autoManageExpansion: true,
        onAutomaticExpansionChange,
        strictMode: true,
      },
    );

    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('true');
    expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
  });

  // 【補足】自動展開中のグループがアンマウントされたら、親へ false を通知する。
  // これが無いと MessageList 側に「自動展開中」のキーが残り続けてしまう。
  it('releases automatic expansion when the group unmounts', () => {
    const onAutomaticExpansionChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ParallelAgentsGroup
            agents={[agent({ callId: 'a1', status: 'pending' })]}
            autoManageExpansion
            onAutomaticExpansionChange={onAutomaticExpansionChange}
          />
        </I18nProvider>,
      );
    });

    expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);
    act(() => root.unmount());
    container.remove();
    expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】ユーザーがサマリーをクリックして開閉したら所有権が 'manual' になり、以後は自動制御しない:
  // 1. クリックで閉じると false を 1 回だけ通知する
  // 2. その後エージェントが完了→再実行しても自動展開しない
  // 3. ユーザーが再度開いても通知は増えず、完了から 1.5 秒経っても自動で閉じない
  it('stops auto-managing expansion after the user toggles the summary', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const onAutomaticExpansionChange = vi.fn();
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        onAutomaticExpansionChange,
      });

      const emissionsAfterMount = onAutomaticExpansionChange.mock.calls.length;
      act(() => groupSummary(container).click());
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
      expect(onAutomaticExpansionChange).toHaveBeenCalledTimes(
        emissionsAfterMount + 1,
      );
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      render(active.map((item) => ({ ...item, status: 'completed' as const })));
      render(active);
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      act(() => groupSummary(container).click());
      expect(onAutomaticExpansionChange).toHaveBeenCalledTimes(
        emissionsAfterMount + 1,
      );
      render(active.map((item) => ({ ...item, status: 'completed' as const })));
      act(() => vi.advanceTimersByTime(1_500));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】自動制御が無効な間（履歴の追いつき中など）のクリックは 'manual' として固定しない。
  // 追いつきが終わって自動制御が有効になれば、通常どおり自動展開・自動折りたたみが行われる。
  it('does not latch manual ownership for clicks made while auto-management is disabled', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const onAutomaticExpansionChange = vi.fn();
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: false,
        onAutomaticExpansionChange,
      });

      act(() => groupSummary(container).click());
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(onAutomaticExpansionChange).not.toHaveBeenCalled();

      // Catch-up ends: live auto-management takes over despite the click.
      // 追いつき（catch-up）が終わる: クリックがあっても、ライブの自動制御が引き継ぐ。
      render(active, {
        autoManageExpansion: true,
        expandActiveWhenLive: true,
        onAutomaticExpansionChange,
      });
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);

      render(
        active.map((item) => ({ ...item, status: 'completed' as const })),
        {
          autoManageExpansion: true,
          expandActiveWhenLive: true,
          onAutomaticExpansionChange,
        },
      );
      act(() => vi.advanceTimersByTime(1_500));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】自動制御の一時停止中にユーザーが閉じたグループについては、自動制御が再開して
  // 折りたたみ時刻になっても退場アニメーションを再生せず（閉じた状態のまま再マウントしない・
  // サマリーを無効化しない）、所有権の解除と false の通知だけを行う。
  it('skips the exit sequence when the user collapsed the group while auto-management was disabled', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const onAutomaticExpansionChange = vi.fn();
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        onAutomaticExpansionChange,
      });
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );

      // Catch-up suspends auto-management; the user collapses the group.
      // 追いつきで自動制御が一時停止し、その間にユーザーがグループを折りたたむ。
      render(active, {
        autoManageExpansion: false,
        onAutomaticExpansionChange,
      });
      act(() => groupSummary(container).click());
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );

      render(completed, {
        autoManageExpansion: false,
        onAutomaticExpansionChange,
      });
      render(completed, {
        autoManageExpansion: true,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(1_500));

      // Finalizing ownership must not remount the viewport in its closing
      // state or disable the summary button.
      // 所有権の確定処理が、ビューポートを「閉じかけ」の状態で再マウントしたり、
      // サマリーボタンを無効化したりしてはならない。
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(groupSummary(container).hasAttribute('aria-disabled')).toBe(false);
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(container.querySelectorAll('[data-agent-status]')).toHaveLength(0);

      act(() => vi.advanceTimersByTime(180));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(groupSummary(container).hasAttribute('aria-disabled')).toBe(false);
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】自動制御が無効な間に既に実行中だったエージェントは「基準状態（baseline）」とみなし、
  // 自動制御が有効になっただけでは展開しない。いったん完了して再び実行中になった（false→true の変化）
  // ときに初めて自動展開する。
  it('treats active agents seen while auto-management is disabled as baseline', () => {
    const active = [
      agent({ callId: 'a1', status: 'pending' }),
      agent({ callId: 'a2', status: 'pending' }),
    ];
    const { container, render } = renderManagedGroup(active, {
      autoManageExpansion: false,
    });

    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('false');
    render(active, { autoManageExpansion: true });
    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('false');
    render(
      active.map((item) => ({ ...item, status: 'completed' as const })),
      { autoManageExpansion: true },
    );
    render(active, { autoManageExpansion: true });
    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】自動制御が有効になった後、expandActiveWhenLive（応答中の最新ターンのグループ）が
  // true になった時点で、実行中のグループを展開する。
  it('expands an active group when it becomes live after auto-management is enabled', () => {
    const active = [
      agent({ callId: 'a1', status: 'pending' }),
      agent({ callId: 'a2', status: 'pending' }),
    ];
    const { container, render } = renderManagedGroup(active, {
      autoManageExpansion: false,
      expandActiveWhenLive: false,
    });

    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('false');
    render(active, {
      autoManageExpansion: true,
      expandActiveWhenLive: false,
    });
    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('false');
    render(active, {
      autoManageExpansion: true,
      expandActiveWhenLive: true,
    });
    expect(groupSummary(container).getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】自動制御が無効な間に全員完了しても閉じないが、再び有効になった時点から
  // 1.5 秒後に自動で閉じる（折りたたみが取りこぼされない）。
  it('resumes automatic collapse after auto-management is re-enabled', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
      });

      render(active, { autoManageExpansion: false });
      render(completed, { autoManageExpansion: false });
      act(() => vi.advanceTimersByTime(1_500));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      render(completed, { autoManageExpansion: true });
      act(() => vi.advanceTimersByTime(1_499));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(1));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】折りたたみ保留（deferAutomaticCollapse=true）の間は何秒経っても閉じず、
  // 保留が解除された時点から 1.5 秒後に閉じる。
  it('resumes automatic collapse when a collapse deferral lifts', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        deferAutomaticCollapse: true,
      });

      render(completed, {
        autoManageExpansion: true,
        deferAutomaticCollapse: true,
      });
      act(() => vi.advanceTimersByTime(3_000));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );

      render(completed, {
        autoManageExpansion: true,
        deferAutomaticCollapse: false,
      });
      act(() => vi.advanceTimersByTime(1_499));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(1));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】グループ内のエージェント（a1）に承認待ち（pendingApproval）がある間は、完了しても閉じない
  // （内部でタイマーを再試行し続ける）。承認が解決（null）されたら、そこから 1.5 秒後に通常どおり
  // 退場アニメーション付きで閉じ、180ms 後に false を通知する。
  // 承認 UI がグループ内に表示されるため、承認待ちのまま閉じるとユーザーが承認できなくなる。
  it('defers automatic collapse while the group approval stays pending', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const approval: PermissionRequest = {
        id: 'approval',
        toolCallId: 'a1',
        content: [],
        options: [],
      };
      const onAutomaticExpansionChange = vi.fn();
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        pendingApproval: approval,
        onAutomaticExpansionChange,
      });
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));

      render(completed, {
        autoManageExpansion: true,
        pendingApproval: approval,
        onAutomaticExpansionChange,
      });
      // The collapse keeps retrying while the approval holds the group open;
      // while the approval is pending, nothing may drop the panel without its
      // exit animation.
      // 承認がグループを開いたままにしている間、折りたたみは再試行され続ける。承認待ちの間は、
      // 退場アニメーション無しでパネルを消すような処理があってはならない。
      act(() => vi.advanceTimersByTime(4_500));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(true);

      render(completed, {
        autoManageExpansion: true,
        pendingApproval: null,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(1_499));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(1));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();
      act(() => vi.advanceTimersByTime(180));
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】折りたたみ待ちの間に保留（defer）が再び指定されたら予約を取り消し、
  // 保留が解除されてから改めて 1.5 秒待って閉じる。
  it('cancels a pending automatic collapse when a deferral is re-asserted', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
      });

      render(completed, { autoManageExpansion: true });
      render(completed, {
        autoManageExpansion: true,
        deferAutomaticCollapse: true,
      });
      act(() => vi.advanceTimersByTime(3_000));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();

      render(completed, {
        autoManageExpansion: true,
        deferAutomaticCollapse: false,
      });
      act(() => vi.advanceTimersByTime(1_499));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      act(() => vi.advanceTimersByTime(1));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】退場アニメーション中に承認待ちが届いたら、アニメーションを取り消してグループを開き直し、
  // 操作可能な状態（aria-disabled / aria-hidden / inert なし）にする。このとき表示の責任は承認が
  // 引き継ぐので、自動展開としては解除済み（false を通知）になる。
  it('reveals a pending approval that arrives during the exit animation', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const approval: PermissionRequest = {
        id: 'approval',
        toolCallId: 'a1',
        content: [],
        options: [],
      };
      const onAutomaticExpansionChange = vi.fn();
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(400));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        pendingApproval: approval,
        onAutomaticExpansionChange,
      });
      const viewport = container.querySelector('[class*="groupViewport"]');
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(groupSummary(container).hasAttribute('aria-disabled')).toBe(false);
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(viewport?.hasAttribute('aria-hidden')).toBe(false);
      expect(viewport?.hasAttribute('inert')).toBe(false);
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】上のテストの続き: 退場を中断させた承認が解決したら、退場アニメーション無しで
  // 即座にパネルを閉じる（自動展開は既に解除済みで、アニメーションさせる対象が無いため）。
  it('removes the panel outright when the approval that interrupted the exit resolves', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'pending' }),
      ];
      const completed = active.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      const approval: PermissionRequest = {
        id: 'approval',
        toolCallId: 'a1',
        content: [],
        options: [],
      };
      const onAutomaticExpansionChange = vi.fn();
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        onAutomaticExpansionChange,
      });
      act(() => vi.advanceTimersByTime(400));
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).not.toBeNull();

      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        pendingApproval: approval,
        onAutomaticExpansionChange,
      });
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);

      // The takeover handed visibility to the approval and already released
      // automatic expansion, so resolving it drops the panel without an exit
      // animation — there is no automatic expansion left to animate out.
      // 引き継ぎ時点で表示の責任は承認に渡され、自動展開も既に解除されている。そのため承認が
      // 解決されるとパネルは退場アニメーション無しで消える（アニメーションさせる自動展開が残っていない）。
      render(completed, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
        pendingApproval: null,
        onAutomaticExpansionChange,
      });
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(container.querySelectorAll('[data-agent-status]')).toHaveLength(0);
      expect(
        container.querySelector('[data-agent-collapse-exit="true"]'),
      ).toBeNull();
      expect(onAutomaticExpansionChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】承認待ちのエージェント（a1）の行は、クリックできないプレースホルダー（div、aria-disabled）
  // として描画し、状態ドットの色は active のまま、読み上げラベルは 'pending'（実行中と名乗らない）にする。
  // 承認待ちでない兄弟エージェント（a2）の行は通常のボタンとして操作可能なまま残ることを確認する。
  it('keeps the pending-approval row inert while siblings stay clickable', () => {
    const approval: PermissionRequest = {
      id: 'approval',
      toolCallId: 'a1',
      content: [],
      options: [],
    };
    const { container } = renderManagedGroup(
      [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'completed' }),
      ],
      { autoManageExpansion: true, pendingApproval: approval },
    );

    const pendingRow = container.querySelector(
      'div[aria-disabled="true"]',
    ) as HTMLElement;
    // R2-5: the inert placeholder keeps the status so the dot keeps its
    // active color instead of falling back to the muted default.
    // R2-5（レビュー指摘番号）: 操作不可のプレースホルダーも状態を保持し、状態ドットが既定の
    // くすんだ色に戻らず、実行中の色を保つようにする。
    expect(pendingRow).not.toBeNull();
    expect(pendingRow.getAttribute('data-agent-status')).toBe('active');
    // R2-6: the pending row must not advertise a running agent.
    // R2-6: 承認待ちの行は「実行中のエージェント」であるかのように表示（読み上げ）してはならない。
    expect(
      pendingRow
        .querySelector('[class*="rowStatus"]')
        ?.getAttribute('aria-label'),
    ).toBe('pending');
    // The pending row is a plain div: no button, no click affordance.
    // 承認待ちの行はただの div: ボタンではなく、クリックできそうな見た目も持たない。
    expect(
      container.querySelector('button[data-agent-status="active"]'),
    ).toBeNull();
    expect(pendingRow.tagName).toBe('DIV');

    // The sibling whose approval is not pending stays fully interactive.
    // 承認待ちでない兄弟の行は、完全に操作可能なまま残る。
    const sibling = container.querySelector(
      'button[data-agent-status="completed"]',
    ) as HTMLButtonElement;
    expect(sibling).not.toBeNull();
    expect(sibling.hasAttribute('aria-disabled')).toBe(false);
  });

  // 【補足】フォーカスがグループ内の行にある状態で自動折りたたみが始まったら、フォーカスを
  // サマリーボタンへ移す。退場中は行が inert（操作不可）になるため、移さないとキーボード操作の
  // フォーカスが行き場を失う（アクセシビリティ上の問題）。
  it('hands focus to the summary when the automatic exit starts under a focused row', () => {
    vi.useFakeTimers();
    try {
      const active = [
        agent({ callId: 'a1', status: 'pending' }),
        agent({ callId: 'a2', status: 'in_progress' }),
      ];
      const { container, render } = renderManagedGroup(active, {
        autoManageExpansion: true,
        automaticCollapseDelayMs: 400,
      });

      const row = container.querySelector(
        '[data-agent-status="active"]',
      ) as HTMLButtonElement;
      row.focus();
      expect(document.activeElement).toBe(row);

      render(active.map((item) => ({ ...item, status: 'completed' as const })));
      act(() => vi.advanceTimersByTime(400));

      expect(document.activeElement).toBe(groupSummary(container));
      expect(groupSummary(container).getAttribute('aria-expanded')).toBe(
        'false',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ヘッダーの実行時間は「実行中エージェントのうち最も早い開始時刻」を起点に数える。
  // 現在 10 秒・実行中の開始が 2 秒と 4 秒 → 8s。完了済み 1 件なので「1/3 done」。
  it('shows live progress while background agents are pending', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const agents = [
        agent({ callId: 'done', startTime: 1_000, endTime: 5_000 }),
        agent({
          callId: 'pending-early',
          status: 'pending',
          startTime: 2_000,
        }),
        agent({
          callId: 'pending-late',
          status: 'pending',
          startTime: 4_000,
        }),
      ];
      const container = renderExpandedGroup(agents);

      // The header clock anchors at the earliest ACTIVE agent's start (2s),
      // not the latest (4s) nor mount time.
      // ヘッダーの時計は、実行中（ACTIVE）のエージェントのうち最も早い開始時刻（2 秒）を起点にする。
      // 最も遅い開始時刻（4 秒）でも、マウントした時刻でもない。
      expect(container.textContent).toContain('Parallel agents 8s·1/3 done');
      expect(
        container.querySelectorAll('[data-agent-status="active"]'),
      ).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】サマリーに失敗数（「1 failed」）を出し、「Failed」という文字やエラーアイコンは出さない。
  // 失敗数は「2/2 done」より前に置く（下の英語コメント参照）。
  it('shows a failed count in the collapsed summary', () => {
    const container = renderExpandedGroup([
      agent({ callId: 'done', status: 'completed' }),
      agent({ callId: 'failed', status: 'failed' }),
    ]);

    expect(container.textContent).toContain('2/2 done');
    expect(container.textContent).toContain('1 failed');
    expect(container.textContent).not.toContain('Failed');
    expect(
      groupSummary(container).querySelector('[class*="iconError"]'),
    ).toBeNull();
    // The failed count must precede the done counter: summaryText truncates
    // from the tail, so this order keeps failure evidence visible when the
    // row is narrow.
    // 失敗数は完了数カウンターより前に置かなければならない: summaryText は末尾から切り詰められる
    // ため、この順序にしておくと、行の幅が狭いときにも失敗の痕跡が見え続ける。
    const summaryText = groupSummary(container).textContent ?? '';
    expect(summaryText.indexOf('1 failed')).toBeGreaterThanOrEqual(0);
    expect(summaryText.indexOf('1 failed')).toBeLessThan(
      summaryText.indexOf('2/2 done'),
    );
  });

  // 【補足】ツールとしては completed でも、実行記録の status が cancelled なら失敗数に含める。
  it('counts a cancelled agent in the failed count', () => {
    const container = renderExpandedGroup([
      agent({ callId: 'done', status: 'completed' }),
      agent({
        callId: 'cancelled',
        status: 'completed',
        rawOutput: {
          type: 'task_execution',
          status: 'cancelled',
          reason: 'Cancelled by user',
        },
      }),
    ]);

    expect(container.textContent).toContain('1 failed');
  });

  // 【補足】実行中のエージェントがいるときも、実行時間（10s - 3s = 7s）・完了数（2/3、失敗も
  // 終了扱い）・失敗数を同時に表示する。
  it('shows the failed count alongside live progress', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const container = renderExpandedGroup([
        agent({
          callId: 'done',
          status: 'completed',
          startTime: 1_000,
          endTime: 5_000,
        }),
        agent({
          callId: 'failed',
          status: 'failed',
          startTime: 2_000,
          endTime: 6_000,
        }),
        agent({ callId: 'running', status: 'pending', startTime: 3_000 }),
      ]);

      expect(container.textContent).toContain('7s');
      expect(container.textContent).toContain('2/3 done');
      expect(container.textContent).toContain('1 failed');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ヘッダーの時計は単調増加でなければならない。最も早く始まったエージェント（開始 0 秒）が
  // 先に終わっても、起点を残りのエージェントの開始時刻（100 秒）に取り直さず、0 秒起点のまま
  // 2m 31s → 2m 32s と進むことを確認する（起点は実行中になった瞬間に固定される）。
  it('keeps the header clock monotonic when the earliest agent finishes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(150_000);
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const early = agent({
        callId: 'early',
        status: 'pending',
        startTime: 0,
      });
      const late = agent({
        callId: 'late',
        status: 'pending',
        startTime: 100_000,
      });
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ParallelAgentsGroup agents={[early, late]} />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });
      // A live tick surfaces the anchored elapsed time.
      // ライブ更新の 1 tick で、固定した起点からの経過時間が表示される。
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(container.textContent).toContain(
        'Parallel agents 2m 31s·0/2 done',
      );

      act(() => {
        root.render(
          <I18nProvider language="en">
            <ParallelAgentsGroup
              agents={[
                { ...early, status: 'completed', endTime: 151_000 },
                late,
              ]}
            />
          </I18nProvider>,
        );
      });
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      // The earliest agent finishing must not rewind the header clock to the
      // later sibling's start time.
      // 最も早いエージェントが終わっても、ヘッダーの時計を後から始まった兄弟の開始時刻まで巻き戻してはならない。
      expect(container.textContent).toContain(
        'Parallel agents 2m 32s·1/2 done',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】第 1 波が全員終わると実行時間の表示は消え（「Parallel agents·2/2 done」）、
  // ずっと後に第 2 波が始まったら、起点を第 2 波の開始時刻（55 秒）に取り直す（61 - 55 = 6s）。
  // 第 1 波の起点から数え続けると、待機していた時間まで実行時間に含まれてしまう。
  it('re-anchors the header clock when a second wave of agents starts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const first = agent({
        callId: 'first',
        status: 'pending',
        startTime: 10_000,
      });
      const second = agent({
        callId: 'second',
        status: 'pending',
        startTime: 15_000,
      });
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ParallelAgentsGroup agents={[first, second]} />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(container.textContent).toContain('Parallel agents 11s·0/2 done');

      // The first wave finishes entirely and the live clock disappears.
      // 第 1 波が全員終わり、ライブの時計表示が消える。
      const finished = [
        { ...first, status: 'completed' as const, endTime: 21_000 },
        { ...second, status: 'completed' as const, endTime: 21_500 },
      ];
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ParallelAgentsGroup agents={finished} />
          </I18nProvider>,
        );
      });
      expect(container.textContent).toContain('Parallel agents·2/2 done');

      // A second wave starts much later: the clock must re-anchor to the new
      // agent's start, not keep accumulating from the first wave's anchor.
      // ずっと後に第 2 波が始まる: 時計は新しいエージェントの開始時刻に起点を取り直さなければならず、
      // 第 1 波の起点から加算し続けてはならない。
      vi.setSystemTime(60_000);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ParallelAgentsGroup
              agents={[
                ...finished,
                agent({
                  callId: 'third',
                  status: 'pending',
                  startTime: 55_000,
                }),
              ]}
            />
          </I18nProvider>,
        );
      });
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(container.textContent).toContain('Parallel agents 6s·2/3 done');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】詳細パネルの提供者（SubagentDetailsProvider）が無い場合、行は「インライン展開」モード
  // （data-detail-mode="inline"）になり、クリックするたびに行の下でエージェントの出力を開閉できる。
  it('keeps nested agents inspectable without a details provider', () => {
    const container = renderExpandedGroup([
      agent({ callId: 'nested', subContent: 'nested agent output' }),
    ]);
    const row = container.querySelector('[class*="row"]') as HTMLButtonElement;

    expect(container.textContent).not.toContain('nested agent output');
    expect(row.getAttribute('data-detail-mode')).toBe('inline');
    expect(row.title).toBe('Toggle agent stream details');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    act(() => row.click());
    expect(container.textContent).toContain('nested agent output');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    act(() => row.click());
    expect(container.textContent).not.toContain('nested agent output');
    expect(row.getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】詳細パネルの提供者がある場合、子エージェントのセッションがまだ準備できていない
  // （subagentSessionReady=false）間は行を無効化（aria-disabled、title は「作成中」）してクリックしても
  // onOpen を呼ばない。準備ができたら有効化され、クリックで最新のツール呼び出しを渡して onOpen を呼ぶ。
  // ここでは中国語 UI（zh-CN）で描画し、'通用' は既定の種類名「汎用（general-purpose）」、
  // '创建中' は「作成中」の訳文。
  it('enables a titleless nested agent only when its session becomes ready', () => {
    const onOpen = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const render = (subagentSessionReady: boolean) => {
      const nested = agent({
        callId: 'nested',
        toolName: 'agent',
        status: 'in_progress',
        subagentSessionReady,
      });
      act(() =>
        root.render(
          <I18nProvider language="zh-CN">
            <SubagentDetailsProvider onOpen={onOpen}>
              <ParallelAgentsGroup agents={[nested]} />
            </SubagentDetailsProvider>
          </I18nProvider>,
        ),
      );
      return nested;
    };
    render(false);
    act(() =>
      (container.querySelector('[aria-expanded]') as HTMLElement).click(),
    );
    const row = container.querySelector<HTMLButtonElement>(
      'button[data-detail-mode="panel"]',
    )!;
    expect(row.textContent).toContain('通用');
    expect(row.title).toBe('创建中');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    act(() => row.click());
    expect(onOpen).not.toHaveBeenCalled();
    const ready = render(true);
    expect(row.hasAttribute('aria-disabled')).toBe(false);
    act(() => row.click());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(ready);
  });

  // 【補足】詳細パネルの提供者がある場合、行は「パネル」モード（data-detail-mode="panel"）になり、
  // インライン展開用の aria-expanded は持たず、クリックで onOpen にエージェントを渡して別パネルを開く。
  it('opens nested agents through the details provider when available', () => {
    const onOpen = vi.fn();
    const nested = agent({ callId: 'nested' });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ParallelAgentsGroup agents={[nested]} />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });
    act(() =>
      (container.querySelector('[aria-expanded]') as HTMLElement).click(),
    );
    const row = container.querySelector('[class*="row"]') as HTMLElement;
    expect(row.getAttribute('data-detail-mode')).toBe('panel');
    expect(row.getAttribute('title')).toBe('Open subagent details');
    expect(row.querySelector('[class*="rowAction"]')).not.toBeNull();
    expect(row.hasAttribute('aria-expanded')).toBe(false);
    act(() => row.click());

    expect(onOpen).toHaveBeenCalledWith(nested);
  });
});
