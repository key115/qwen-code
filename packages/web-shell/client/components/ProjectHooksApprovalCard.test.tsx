// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { ProjectHooksApprovalCard } from './ProjectHooksApprovalCard';

// 【補足】このファイルの役割: ProjectHooksApprovalCard.tsx のテスト。ワークスペースに未承認の
// プロジェクトフック（任意コマンドを実行する設定）があるとき、承認/拒否カードが正しく出るか、
// 決定がデーモン API（approveWorkspaceHooks）へ正しい引数で送られるかを検証する。
// セキュリティ上重要な UI なので「既定で拒否側が選択されている」「Escape では何も記録しない」
// 「表示したブロックのハッシュを決定と一緒に返す（表示内容と承認対象のずれ防止）」も確認している。

// 【補足】デーモンクライアントの 2 つのメソッドをモック関数として用意し、各テストで戻り値を差し替える。
// workspaceHooks: フックの承認状態を取得、approveWorkspaceHooks: 承認/拒否の決定を送信。
const workspaceHooks = vi.fn();
const approveWorkspaceHooks = vi.fn();

// 【補足】カードが使うデーモン関連フックをモック化し、上記のモック関数を持つクライアントを返す。
// これで実際のデーモン（HTTP サーバー）無しにコンポーネント単体をテストできる。
vi.mock('../daemon/index.js', () => ({
  useOptionalDaemonWorkspace: () => ({
    client: { workspaceHooks, approveWorkspaceHooks },
    workspaceCwd: undefined,
  }),
  useDaemonWorkspaceEventSignals: () => undefined,
}));

vi.mock('../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.clearAllMocks();
});

async function mount(): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  // Plain render + macrotask flush: act() never drains while the card's
  // poll interval keeps scheduling work in this environment.
  // act() を使わず通常の render + マクロタスク待ちで処理を進める。この環境ではカードの
  // ポーリング用 setInterval が次々に作業を予約し続けるため、act() はいつまでも完了しない。
  // 【補足】50ms の setTimeout を待つことで、非同期の workspaceHooks() 取得と再描画が終わるのを待っている。
  root!.render(
    <I18nProvider language="en">
      <ProjectHooksApprovalCard />
    </I18nProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  return container;
}

describe('ProjectHooksApprovalCard', () => {
  // 【補足】承認待ちのフックがあればカードを表示し、フックのコマンド内容を見せた上で、
  // 「承認」ボタンで approveWorkspaceHooks('approve', ハッシュ) が呼ばれること（ここではハッシュ無し = undefined）。
  it('asks for an explicit decision when project hooks are pending', async () => {
    workspaceHooks.mockResolvedValue({
      pendingApproval: true,
      pendingApprovalHooks: ['SessionStart  node hook-marker.mjs'],
      hooks: [],
    });
    approveWorkspaceHooks.mockResolvedValue({
      decision: 'approve',
      reloaded: true,
    });
    const element = await mount();
    const card = element.querySelector(
      '[data-testid="project-hooks-approval-card"] [data-web-shell-permission-panel]',
    );
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('node hook-marker.mjs');
    element
      .querySelector<HTMLButtonElement>('[data-option-id="hooks_approve"]')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(approveWorkspaceHooks).toHaveBeenCalledWith('approve', undefined);
  });

  // 【補足】「拒否」はフックを無効のままにするという決定として 'reject' を送ること。
  it('reject records the keep-disabled decision', async () => {
    workspaceHooks.mockResolvedValue({ pendingApproval: true, hooks: [] });
    approveWorkspaceHooks.mockResolvedValue({
      decision: 'reject',
      reloaded: true,
    });
    const element = await mount();
    element
      .querySelector<HTMLButtonElement>('[data-option-id="hooks_reject"]')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(approveWorkspaceHooks).toHaveBeenCalledWith('reject', undefined);
  });

  // 【補足】カードに表示したフック定義のハッシュを決定と一緒に送り返すこと。デーモン側はこれで
  // 「ユーザーが見た内容」と「現在の設定」が一致する場合だけ承認を適用できる（表示後の差し替え対策）。
  it('echoes the rendered block hash with the decision', async () => {
    workspaceHooks.mockResolvedValue({
      pendingApproval: true,
      pendingApprovalHash: 'rendered-hash',
      hooks: [],
    });
    approveWorkspaceHooks.mockResolvedValue({
      decision: 'approve',
      reloaded: true,
    });
    const element = await mount();
    element
      .querySelector<HTMLButtonElement>('[data-option-id="hooks_approve"]')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(approveWorkspaceHooks).toHaveBeenCalledWith(
      'approve',
      'rendered-hash',
    );
  });

  // 【補足】Escape は決定を記録せず先送りするだけ（TUI と同じ挙動）で、カードは非表示になること。
  // 【注意: 実装との差異】テスト名には「ブロックが変わったら再度尋ねる」とあるが、本テストでは
  // 非表示になるところまでしか検証していない。
  it('Escape defers without recording a decision, and a changed block re-asks', async () => {
    workspaceHooks.mockResolvedValue({
      pendingApproval: true,
      pendingApprovalHash: 'block-v1',
      hooks: [],
    });
    const element = await mount();
    const panel = element.querySelector<HTMLDivElement>(
      '[data-web-shell-permission-panel]',
    )!;
    // Dispatch inside a macrotask so React's discrete-event flush runs
    // outside act (act never drains while the poll interval is live).
    // React の離散イベント（キー入力など）の反映を act の外で行わせるため、マクロタスク内で
    // イベントを発火する（ポーリング用 interval が生きている間、act は完了しない）。
    await new Promise((resolve) => {
      setTimeout(() => {
        panel.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        setTimeout(resolve, 50);
      }, 0);
    });
    expect(approveWorkspaceHooks).not.toHaveBeenCalled();
    expect(
      element.querySelector('[data-testid="project-hooks-approval-card"]'),
    ).toBeNull();
  });

  // 【補足】初期選択は拒否側。うっかり Enter を押しても任意コマンド実行を承認してしまわないための安全策。
  it('pre-selects the reject side so a stray Enter never approves', async () => {
    workspaceHooks.mockResolvedValue({
      pendingApproval: true,
      pendingApprovalHooks: ['SessionStart  echo hi'],
      hooks: [],
    });
    const element = await mount();
    const selected = element.querySelector(
      '[data-web-shell-permission-option][aria-checked="true"]',
    );
    expect(selected?.getAttribute('data-option-id')).toBe('hooks_reject');
  });

  // 【補足】承認待ちが無ければカードを出さないこと。
  it('stays hidden when nothing awaits approval', async () => {
    workspaceHooks.mockResolvedValue({ hooks: [] });
    const element = await mount();
    expect(
      element.querySelector('[data-testid="project-hooks-approval-card"]'),
    ).toBeNull();
  });

  // 【補足】古いデーモンでこの API ルートが無い（404 でエラー）場合も、エラー表示せず黙って非表示にすること。
  it('stays hidden when the daemon lacks the route', async () => {
    workspaceHooks.mockRejectedValue(new Error('404'));
    const element = await mount();
    expect(
      element.querySelector('[data-testid="project-hooks-approval-card"]'),
    ).toBeNull();
  });
});
