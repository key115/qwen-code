// @vitest-environment jsdom

import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WorkspaceDetailsTooltip } from './WorkspaceDetailsTooltip';
import type { WorkspaceOverviewSnapshot } from './workspaceOverviewModel';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';

// 【補足】このファイルの役割: WorkspaceDetailsTooltip.tsx（サイドバーのワークスペース見出しにホバー/フォーカス
// したとき出る詳細カード。Radix の Popover ベースで role="dialog"）の単体テスト。主な検証内容:
// - 300ms の遅延で開き、開閉・アンマウントを onOpenChange で親へ通知すること
// - パス・ブランチ・セッション数・概要ファセット（MCP/Skills/Hooks 等の件数行）の表示内容とアクセシブル名
// - 「フォルダーを開く」「ターミナルを開く」ボタンの動作（成功表示・失敗時・連打防止・ライブリージョン通知）
// - メニュー表示中のホバー抑止（SidebarHoverSuppressionContext）、git ブランチ行とブランチピッカーの連携
// - タッチ操作では開かず、キーボード/ペンでは開くこと
// 呼び出し元は WorkspaceSection.tsx（ワークスペースの見出し行をこのコンポーネントで包む）。
//
// 【補足】以下は vi.mock による BranchPickerPopover のモック。vi.mock はファイル先頭へ巻き上げ（hoist）られ、
// import より前に評価される。実物の代わりに、開閉状態を data-open 属性に出し、子要素のクリックで開き、
// 専用の閉じるボタン（branch-picker-close）で閉じるだけの簡易版を返す。
// The real picker reads the daemon workspace context and portals its own
// layer; the branch row only needs to prove it wires the trigger and the
// pin/close handshake, so the picker stands in for itself here.
//
// 日本語
// 本物のピッカーはデーモンのワークスペースコンテキストを読み、自前のレイヤーにポータル描画する。
// ブランチ行のテストで証明したいのは「トリガーの接続」と「ピン留め/閉じるのやり取り（handshake）」だけなので、
// ここではピッカーを最小限の代役に置き換える。
vi.mock('../BranchPickerPopover', async () => {
  const { cloneElement, createElement } = await import('react');
  return {
    BranchPickerPopover: ({
      children,
      open,
      onOpenChange,
      onBranchChanged,
    }: {
      children: ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
      onBranchChanged?: () => void;
    }) =>
      createElement(
        'div',
        {
          'data-testid': 'branch-picker',
          'data-open': String(open),
          'data-has-branch-changed': String(Boolean(onBranchChanged)),
        },
        cloneElement(children as ReactElement, {
          onClick: () => onOpenChange(true),
        }),
        createElement('button', {
          type: 'button',
          'data-testid': 'branch-picker-close',
          onClick: () => onOpenChange(false),
        }),
      ),
  };
});

// 【補足】act() 環境であることを React に伝えるフラグ（act 使用時の警告を抑える）。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

// 【補足】各テストごとに新しい描画先を用意し、終了時に偽タイマーを戻し、ポータルで body に出た要素も含めて片付ける。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  container.remove();
  document.body.replaceChildren();
});

// 【補足】テスト用のワークスペース概要（overview）スナップショット。MCP は 3 件設定・1 件接続・1 件失敗・1 件無効、
// Skills は 2 件中 1 件有効、その他は 0 件。
const snapshot: WorkspaceOverviewSnapshot = {
  mcp: {
    initialized: true,
    discoveryState: 'completed',
    configured: 3,
    connected: 1,
    failed: 1,
    disabled: 1,
  },
  skills: { initialized: true, total: 2, enabled: 1 },
  extensions: { total: 0, active: 0 },
  channels: { configured: 0, connected: 0, failed: 0 },
  context: { initialized: true, fileCount: 0, ruleCount: 0 },
  fetchedAt: 1,
};

// 【補足】詳細カードを開くヘルパー。偽タイマー（vi.useFakeTimers）に切り替えて描画し、
// 1) トリガーボタンに pointerover を発火 2) 開く遅延 300ms 分だけ時間を進める 3) マイクロタスクを 1 回進める、
// の手順で開き、role="dialog" の要素を返す。実時間を待たずに遅延付きの UI を検証できる。
async function openDetails(node: ReactNode): Promise<HTMLElement> {
  vi.useFakeTimers();
  await act(async () => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
  const trigger = container.querySelector('button');
  if (!trigger) throw new Error('trigger was not rendered');
  await act(async () => {
    trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  const details = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(details).not.toBeNull();
  return details!;
}

// 【補足】概要ファセット（MCP や Skills などの件数行）を data 属性で取り出すヘルパー。
function facetRow(details: HTMLElement, item: string): HTMLElement | null {
  return details.querySelector<HTMLElement>(
    `[data-web-shell-workspace-overview="${item}"]`,
  );
}

describe('WorkspaceDetailsTooltip', () => {
  // 【補足】開く・閉じる（ポインターが離れて 100ms 後）・再度開く・アンマウントのたびに、
  // onOpenChange で親（WorkspaceSection 側の「どのカードが開いているか」の状態）へ通知されることを確認する。
  it('reports opening, closing, and unmounting to its consumer', async () => {
    const onOpenChange = vi.fn();
    await openDetails(
      <WorkspaceDetailsTooltip
        label="workspace"
        cwd="/workspace"
        overview={undefined}
        items={[]}
        onOpenChange={onOpenChange}
      >
        <button>Workspace</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    await act(async () => {
      container
        .querySelector('button')!
        .dispatchEvent(new Event('pointerover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    act(() => root.render(null));
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】ホバーでパス・ブランチ・ファセットが表示されること、MCP は「接続数/有効数」と内訳の
  // title/aria-label を持つことを確認する（'MCP1/2' はラベルと件数の textContent が連結したもの）。
  it('shows the path, branch and non-zero facets on hover', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        overview={snapshot}
        items={['mcp', 'skills', 'extensions', 'channels', 'context']}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );

    expect(details.textContent).toContain('qwen-code');
    expect(
      details.querySelector('[data-web-shell-workspace-path]')?.textContent,
    ).toBe('/work/qwen-code');
    expect(details.textContent).toContain('main');
    expect(facetRow(details, 'mcp')?.textContent).toBe('MCP1/2');
    expect(facetRow(details, 'mcp')?.getAttribute('title')).toBe(
      'MCP: 1 of 3 connected, 1 failed, 1 disabled',
    );
    expect(facetRow(details, 'mcp')?.getAttribute('aria-label')).toBe(
      'MCP: 1 of 3 connected, 1 failed, 1 disabled',
    );
    expect(facetRow(details, 'skills')?.textContent).toBe('Skills1');
    // The popover takes no persistent space, so known zeros show too.
    // （ポップオーバーは常時表示の場所を取らないので、既知の 0 件も表示する。）
    expect(facetRow(details, 'extensions')?.textContent).toBe('Extensions0');
    expect(facetRow(details, 'channels')?.textContent).toBe('Channels0');
    expect(facetRow(details, 'context')?.textContent).toBe('Context0');
  });

  // 【補足】フォルダーが未信頼のためフック（hooks）が読み込まれていない場合、その旨と解決方法
  // （設定 security.folderTrust.enabled）が title に含まれることを確認する。
  it('names trust-withheld hooks and the remedy in the hooks facet', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={{
          ...snapshot,
          hooks: { initialized: true, count: 2, disabled: false, untrusted: 1 },
        }}
        items={['hooks']}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );

    expect(facetRow(details, 'hooks')?.textContent).toBe('Hooks2');
    expect(facetRow(details, 'hooks')?.getAttribute('title')).toContain(
      'not loaded (folder not trusted)',
    );
    expect(facetRow(details, 'hooks')?.getAttribute('title')).toContain(
      'security.folderTrust.enabled',
    );
  });

  // 【補足】問題のあるファセット（失敗した MCP がある）だけに警告色のクラス（sessionDetailsRowIssue）が付くことを確認する。
  // CSS Modules のクラス名はハッシュが付くため、正規表現で部分一致を見ている。
  it('marks a facet with an issue in the warning tone', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={snapshot}
        items={['mcp', 'skills']}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(facetRow(details, 'mcp')?.className).toMatch(
      /sessionDetailsRowIssue/,
    );
    expect(facetRow(details, 'skills')?.className).not.toMatch(
      /sessionDetailsRowIssue/,
    );
  });

  // 【補足】cwd も概要も無いときは、パス行とファセットを一切出さず、ラベルだけを表示することを確認する。
  it('omits the path row and every facet when there is nothing to show', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="My Project"
        overview={undefined}
        items={['mcp']}
      >
        <button type="button">My Project</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(details.textContent).toContain('My Project');
    expect(details.querySelector('[data-web-shell-workspace-path]')).toBeNull();
    expect(facetRow(details, 'mcp')).toBeNull();
  });

  // 【補足】まだ初期化されていない（不明な）ファセットは「0」などの仮表示を出さず、行ごと省略することを確認する。
  it('skips unknown facets instead of rendering placeholders', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={{
          skills: { initialized: false, total: 0, enabled: 0 },
          fetchedAt: 1,
        }}
        items={['skills', 'extensions']}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(facetRow(details, 'skills')).toBeNull();
    expect(facetRow(details, 'extensions')).toBeNull();
  });

  // 【補足】onOpenPathLocally（ローカルでフォルダーを開く処理）が渡されない場合、フォルダーを開くボタンは出さない。
  it('hides the open-folder button unless the handler is wired', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(
      details.querySelector('[data-web-shell-open-workspace-folder]'),
    ).toBeNull();
  });

  // 【補足】フォルダーを開くボタンを押すとハンドラーが呼ばれ、成功したらフォルダーアイコンがチェックアイコンに変わることを確認する。
  // lucide のアイコンは svg に 'lucide-<名前>' クラスが付くので、それで判別している。
  it('dispatches the open-folder handler and confirms with a check', async () => {
    const onOpenPathLocally = vi.fn().mockResolvedValue(undefined);
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
        onOpenPathLocally={onOpenPathLocally}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const openButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-open-workspace-folder]',
    );
    expect(openButton).not.toBeNull();
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenPathLocally).toHaveBeenCalledTimes(1);
    // Success swaps the folder icon for the check.
    // （成功するとフォルダーアイコンがチェックに置き換わる。）
    expect(openButton!.querySelector('svg.lucide-check')).not.toBeNull();
    expect(openButton!.querySelector('svg.lucide-folder-open')).toBeNull();
  });

  // 【補足】mockRejectedValue で失敗（Promise の reject）を模倣し、失敗時はアイコンが変わらないことを確認する。
  it('keeps the idle icon when opening fails', async () => {
    const onOpenPathLocally = vi
      .fn()
      .mockRejectedValue(new Error('no display'));
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
        onOpenPathLocally={onOpenPathLocally}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const openButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-open-workspace-folder]',
    );
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenPathLocally).toHaveBeenCalledTimes(1);
    // A rejection is swallowed (the sidebar toasts): no false check appears
    // and the folder icon stays.
    //
    // 日本語
    // reject は握りつぶされる（エラー通知はサイドバー側がトーストで出す）: 誤ったチェックは表示されず、
    // フォルダーアイコンのまま残る。
    expect(openButton!.querySelector('svg.lucide-check')).toBeNull();
    expect(openButton!.querySelector('svg.lucide-folder-open')).not.toBeNull();
  });

  // 【補足】セッション数の行: 要対応 2・実行中 1・合計 4+（truncated = 一覧が打ち切られていて実数はそれ以上）を表示し、
  // 内訳を読み上げ用の aria-label に持ち、実行中/要対応の件数にそれぞれ専用のクラスが付くことを確認する。
  it('shows session counts with a breakdown tooltip', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        sessions={{ total: 4, running: 1, attention: 2, truncated: true }}
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const row = details.querySelector<HTMLElement>(
      '[data-web-shell-workspace-sessions]',
    );
    expect(row?.textContent).toBe('Sessions214+');
    expect(row?.getAttribute('aria-label')).toBe(
      '2 sessions waiting for you · 1 running session · 4+ sessions',
    );
    expect(row?.querySelector('[class*="CountRunning"]')?.className).toMatch(
      /CountRunning/,
    );
    expect(row?.querySelector('[class*="CountAttention"]')?.className).toMatch(
      /CountAttention/,
    );
  });

  // 【補足】数えるセッションが 0 件ならセッション行自体を出さないことを確認する。
  it('omits the sessions row when there is nothing to count', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        sessions={{ total: 0, running: 0, attention: 0, truncated: false }}
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(
      details.querySelector('[data-web-shell-workspace-sessions]'),
    ).toBeNull();
  });

  // 【補足】パス行の「ターミナルを開く」ボタンがハンドラーを呼ぶことを確認する。
  it('dispatches the open-terminal handler from the path row', async () => {
    const onOpenTerminalLocally = vi.fn().mockResolvedValue(undefined);
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
        onOpenTerminalLocally={onOpenTerminalLocally}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const openButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-open-workspace-terminal]',
    );
    expect(openButton).not.toBeNull();
    // The folder button stays hidden without its own handler.
    // （フォルダーボタンは、自分用のハンドラーが無ければ非表示のまま。）
    expect(
      details.querySelector('[data-web-shell-open-workspace-folder]'),
    ).toBeNull();
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenTerminalLocally).toHaveBeenCalledTimes(1);
  });

  // 【補足】キーボード操作（Tab で focusin）でもホバーと同じ 300ms 遅延で開くことを確認する（アクセシビリティ対応）。
  it('opens on keyboard focus with the same delay as hover', async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceDetailsTooltip
            label="qwen-code"
            cwd="/work/qwen-code"
            overview={undefined}
            items={[]}
          >
            <button type="button">qwen-code</button>
          </WorkspaceDetailsTooltip>
        </I18nProvider>,
      );
    });
    const trigger = container.querySelector('button');
    await act(async () => {
      trigger!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    const details = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain('/work/qwen-code');
  });

  // 【補足】フォルダーを開くのに成功したことが、aria-live="polite" のライブリージョン経由で
  // スクリーンリーダーへ通知されることを確認する（アイコンの変化だけでは視覚障害のある利用者に伝わらないため）。
  it('announces a successful open through a live region', async () => {
    const onOpenPathLocally = vi.fn().mockResolvedValue(undefined);
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
        onOpenPathLocally={onOpenPathLocally}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const openButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-open-workspace-folder]',
    );
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(details.querySelector('[aria-live="polite"]')?.textContent).toBe(
      'Opened the workspace folder',
    );
  });

  // 【補足】フォルダーを開く要求の処理中（Promise が未解決の間）は追加のクリックを無視し、二重実行しないことを確認する。
  // resolveOpen に Promise の resolve 関数を取っておき、テスト側の好きなタイミングで完了させている。
  it('ignores clicks while an open request is in flight', async () => {
    let resolveOpen: () => void = () => {};
    const onOpenPathLocally = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
        onOpenPathLocally={onOpenPathLocally}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const openButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-open-workspace-folder]',
    );
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenPathLocally).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveOpen();
      await Promise.resolve();
    });
    // Released after the request settles: a follow-up click fires again.
    // （要求が完了すると解除され、次のクリックで再び実行される。）
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenPathLocally).toHaveBeenCalledTimes(2);
  });

  // 【補足】開く遅延（300ms）が経過する前にポインターが離れたら開かないことを確認する（通りすがりのホバーで出ないように）。
  it('does not open when the pointer leaves before the open delay elapses', async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceDetailsTooltip
            label="qwen-code"
            cwd="/work/qwen-code"
            overview={undefined}
            items={[]}
          >
            <button type="button">qwen-code</button>
          </WorkspaceDetailsTooltip>
        </I18nProvider>,
      );
    });
    const trigger = container.querySelector('button');
    await act(async () => {
      trigger!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    await act(async () => {
      trigger!.dispatchEvent(new Event('pointerout', { bubbles: true }));
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】299ms の時点ではまだ開かない（遅延がちょうど 300ms であることの境界確認）。
  it('does not open before the 300ms hover delay', async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceDetailsTooltip
            label="qwen-code"
            cwd="/work/qwen-code"
            overview={undefined}
            items={[]}
          >
            <button type="button">qwen-code</button>
          </WorkspaceDetailsTooltip>
        </I18nProvider>,
      );
    });
    const trigger = container.querySelector('button');
    await act(async () => {
      trigger!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(299);
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】開いてもフォーカスはトリガー（アンカー）に残ることを確認する。
  it('keeps focus on the anchor when the popover opens', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(details).not.toBeNull();
    // onOpenAutoFocus is prevented: opening must not steal focus.
    // （onOpenAutoFocus を無効化している: 開いたときにフォーカスを奪ってはいけない。）
    expect(document.activeElement).not.toBe(details);
  });

  // 【補足】成功時のチェックアイコンは 2 秒後にフォルダーアイコンへ戻り、ライブリージョンの文言も空に戻ることを確認する。
  it('resets the check icon two seconds after a successful open', async () => {
    const onOpenPathLocally = vi.fn().mockResolvedValue(undefined);
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={undefined}
        items={[]}
        onOpenPathLocally={onOpenPathLocally}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    const openButton = details.querySelector<HTMLButtonElement>(
      '[data-web-shell-open-workspace-folder]',
    );
    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(openButton!.querySelector('svg.lucide-check')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(openButton!.querySelector('svg.lucide-check')).toBeNull();
    expect(openButton!.querySelector('svg.lucide-folder-open')).not.toBeNull();
    expect(details.querySelector('[aria-live="polite"]')?.textContent).toBe('');
  });
});

// 【補足】git ステータス（DaemonWorkspaceGitStatus）のテスト用ファクトリ。既定は「変更なし」で、over で上書きする。
function gitStatus(
  over: Partial<DaemonWorkspaceGitStatus> = {},
): DaemonWorkspaceGitStatus {
  return {
    v: 2,
    workspaceCwd: '/work/qwen-code',
    branch: 'main',
    computedAt: 1,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ...over,
  };
}

// 【補足】git 操作のハンドラー一式（中身は空）。これを渡すとブランチ行がボタンになり、ブランチピッカーを開ける。
const gitActions = {
  workspaceCwd: '/work/qwen-code',
  onOpenDiff: () => {},
  onOpenCommit: () => {},
  onStatusRefreshed: () => {},
  onBranchChanged: () => {},
};

// 【補足】ブランチ行・変更状態のドット・モックのピッカーを取り出すヘルパー群。
function gitRow(details: HTMLElement): HTMLElement | null {
  return details.querySelector<HTMLElement>('[data-web-shell-workspace-git]');
}

function gitDot(details: HTMLElement): HTMLElement | null {
  return details.querySelector<HTMLElement>('[class*="sessionDetailsGitDot"]');
}

function picker(details: HTMLElement): HTMLElement | null {
  return details.querySelector<HTMLElement>('[data-testid="branch-picker"]');
}

// 【補足】ホバー抑止（SidebarHoverSuppressionContext）のテスト。サイドバーでメニュー等が開いている間は、
// 詳細カードがメニューに重なったりフォーカスを奪ったりしないよう、カードの表示を抑止する仕組み。
describe('WorkspaceDetailsTooltip menu suppression', () => {
  // 【補足】手順:
  // 1. 抑止中はホバーしても開かない
  // 2. 抑止が解除されるとホバーで開き、フォーカスはトリガーのまま
  // 3. メニュー（data-slot="popover-content" の疑似レイヤー）にフォーカスが移った状態で抑止されるとカードは閉じ、
  //    フォーカスはメニュー側に残る（トリガーへ戻されない）
  // 4. 抑止解除後はキーボードフォーカス（focusin）で再び開ける
  it('closes and cancels hover without stealing focus, then restores hover and focus opening', async () => {
    let suppressed = true;
    const content = (suppressed: boolean) => (
      <SidebarHoverSuppressionContext.Provider value={suppressed}>
        <I18nProvider language="en">
          <WorkspaceDetailsTooltip
            label="workspace"
            cwd="/workspace"
            overview={undefined}
            items={[]}
          >
            <button type="button">Workspace</button>
          </WorkspaceDetailsTooltip>
        </I18nProvider>
      </SidebarHoverSuppressionContext.Provider>
    );
    vi.useFakeTimers();
    await act(async () => {
      root.render(content(suppressed));
    });
    const trigger = () => container.querySelector<HTMLButtonElement>('button')!;
    const hover = async () => {
      await act(async () => {
        trigger().dispatchEvent(new Event('pointerover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(300);
        await Promise.resolve();
      });
    };
    await hover();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      suppressed = false;
      root.render(content(suppressed));
      trigger().focus();
    });
    await hover();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(trigger());

    const menuLayer = document.createElement('div');
    menuLayer.dataset.slot = 'popover-content';
    document.body.appendChild(menuLayer);
    const menuFocus = document.createElement('button');
    menuLayer.appendChild(menuFocus);
    await act(async () => {
      menuFocus.focus();
      suppressed = true;
      root.render(content(suppressed));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(menuFocus);

    await act(async () => {
      suppressed = false;
      root.render(content(suppressed));
    });
    await act(async () => {
      expect(trigger().isConnected).toBe(true);
      trigger().dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  // 【補足】カード内のファセットボタンにフォーカスがある状態で抑止によりカードが閉じても、
  // フォーカスを見出し行へ戻さない（メニュー側の操作を邪魔しない）ことを確認する。
  it('does not hand focus back to the row when suppression closes the card under a focused facet', async () => {
    const content = (suppressed: boolean) => (
      <SidebarHoverSuppressionContext.Provider value={suppressed}>
        <I18nProvider language="en">
          <WorkspaceDetailsTooltip
            label="qwen-code"
            cwd="/work/qwen-code"
            overview={snapshot}
            items={['mcp']}
            onOpenOverviewItem={() => {}}
            manageableItems={new Set(['mcp'])}
          >
            <div>
              <button type="button">qwen-code</button>
            </div>
          </WorkspaceDetailsTooltip>
        </I18nProvider>
      </SidebarHoverSuppressionContext.Provider>
    );
    vi.useFakeTimers();
    await act(async () => {
      root.render(content(false));
    });
    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
      await Promise.resolve();
    });
    const facet = facetRow(
      document.querySelector<HTMLElement>('[role="dialog"]')!,
      'mcp',
    )!;
    await act(async () => {
      facet.focus();
    });
    expect(document.activeElement).toBe(facet);

    await act(async () => {
      root.render(content(true));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // The focused facet unmounts with the card. Suppression owns the close,
    // so it must not pull focus onto the row beneath the menu that took over.
    //
    // 日本語
    // フォーカスのあったファセットはカードと一緒にアンマウントされる。閉じたのは抑止の責任なので、
    // 代わりに表示されたメニューの下にある行へフォーカスを引き戻してはならない。
    expect(document.activeElement).not.toBe(trigger);
    expect(document.activeElement).toBe(document.body);
  });
});

// 【補足】git ブランチ行と、そこから開くブランチピッカー（BranchPickerPopover、上でモック化）の連携を検証する。
describe('WorkspaceDetailsTooltip git branch row', () => {
  // 【補足】git 操作のハンドラーが無ければブランチ行はボタンにならず（ピッカーも無し）、要約文と状態ドットだけを表示する。
  it('stays a plain summary when no git actions are wired', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        gitStatus={gitStatus({ unstaged: 2 })}
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );

    expect(gitRow(details)).toBeNull();
    expect(details.querySelector('svg.lucide-chevron-right')).toBeNull();
    expect(picker(details)).toBeNull();
    // The summary and its severity dot do not depend on the picker.
    // （要約文と重要度を示すドットはピッカーの有無に依存しない。）
    expect(details.textContent).toContain('2 modified');
    expect(gitDot(details)).not.toBeNull();
  });

  // 【補足】ハンドラーがあるとブランチ行全体がボタンになり（aria-label にブランチ名と状態）、クリックでピッカーが開くことを確認する。
  it('opens the workspace git picker from the whole branch row', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        gitStatus={gitStatus()}
        overview={undefined}
        items={[]}
        gitActions={gitActions}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );

    const row = gitRow(details);
    expect(row).not.toBeNull();
    expect(row?.tagName).toBe('BUTTON');
    expect(row?.getAttribute('aria-label')).toBe(
      'Current Git branch: main — Working tree clean',
    );
    expect(row?.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    expect(picker(details)?.getAttribute('data-open')).toBe('false');
    // A checkout emits no SSE event, so the row depends on this callback.
    // （チェックアウトでは SSE イベントが発行されないので、ブランチ行の更新はこのコールバックに頼っている。）
    // 【補足】SSE（Server-Sent Events）はデーモンからブラウザへの一方向のイベント通知。ブランチ切り替えは通知されないため、
    // onBranchChanged が渡っていないと表示が古いブランチのまま残ってしまう。
    expect(picker(details)?.getAttribute('data-has-branch-changed')).toBe(
      'true',
    );

    await act(async () => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(picker(details)?.getAttribute('data-open')).toBe('true');
  });

  // 【補足】ピッカーが開いている間は詳細カードが「ピン留め」され、ポインターが離れても閉じないこと、
  // ピッカーを閉じるとカードも同期的に閉じることを確認する。
  it('stays pinned while the picker is open and closes after it', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        gitStatus={gitStatus()}
        overview={undefined}
        items={[]}
        gitActions={gitActions}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );

    const row = gitRow(details)!;
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('pointerover', {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    // The faithful crossing: the browser names the picker node as the
    // relatedTarget when the pointer leaves the row for the picker layer.
    //
    // 日本語
    // 実際のブラウザと同じ境界越え: ポインターがブランチ行からピッカーのレイヤーへ移るとき、
    // ブラウザは relatedTarget（移動先の要素）としてピッカーのノードを指定する。
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('pointerout', {
          bubbles: true,
          relatedTarget: picker(details)!,
        }),
      );
      await Promise.resolve();
    });

    // The details must survive the crossing, and the pointer leaving them
    // must not tear them down while the picker lives.
    //
    // 日本語
    // 詳細カードはこの境界越えを生き延びなければならず、ピッカーが存在する間は、
    // ポインターがカードから離れてもカードを閉じてはならない。
    await act(async () => {
      details.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Closing the picker collapses them, synchronously: Radix returns focus
    // to the row as the picker unmounts, and a deferred close would be
    // cancelled by that focus event.
    //
    // 日本語
    // ピッカーを閉じるとカードも同期的に閉じる: ピッカーのアンマウント時に Radix はフォーカスを行へ戻すため、
    // 閉じる処理を遅延させると、そのフォーカスイベントで閉じる処理が取り消されてしまう。
    await act(async () => {
      picker(details)!
        .querySelector<HTMLButtonElement>(
          '[data-testid="branch-picker-close"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】ポインターがブランチ行の上にあるままピッカーを閉じた場合は、詳細カードは開いたまま残ることを確認する。
  it('keeps the details when the picker closes with the pointer on the row', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        gitStatus={gitStatus()}
        overview={undefined}
        items={[]}
        gitActions={gitActions}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );

    const row = gitRow(details)!;
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('pointerover', {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    // The pointer never left the row, so the details stay behind the picker.
    // （ポインターは一度も行から離れていないので、詳細カードはピッカーの背後に残る。）
    await act(async () => {
      picker(details)!
        .querySelector<HTMLButtonElement>(
          '[data-testid="branch-picker-close"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  // 【補足】ピッカーが開いたまま（閉じる通知なしに）アンマウントされた場合でも、ピン留めが解除されることを確認する。
  // render は引数でブランチの有無を切り替えて描画内容を作る関数（ブランチが無くなるとピッカーも消える）。
  it('releases the pin when the picker unmounts while open', async () => {
    const render = (branch: string | undefined) => (
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch={branch}
        gitStatus={gitStatus()}
        overview={undefined}
        items={[]}
        gitActions={gitActions}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>
    );
    const details = await openDetails(render('main'));
    await act(async () => {
      gitRow(details)!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(picker(details)?.getAttribute('data-open')).toBe('true');

    // The workspace stops reporting a branch (trust revoked, repo gone): the
    // controlled picker unmounts without ever reporting a close.
    //
    // 日本語
    // ワークスペースがブランチを報告しなくなる（信頼の取り消し、リポジトリの消失など）と、
    // 制御されたピッカー（controlled、開閉状態を親が持つ）は閉じたことを通知しないままアンマウントされる。
    await act(async () => {
      root.render(
        <I18nProvider language="en">{render(undefined)}</I18nProvider>,
      );
      await Promise.resolve();
    });
    expect(picker(details)).toBeNull();
    expect(details.isConnected).toBe(true);

    // The stale pin would skip every pointer close and prevent every outside
    // interaction, stranding the details on screen.
    //
    // 日本語
    // 古いピン留めが残ると、ポインターによる閉じる処理がすべてスキップされ、外側の操作もすべて阻止されて、
    // 詳細カードが画面に取り残されてしまう。
    await act(async () => {
      details.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】作業ツリーに変更があるとアクセント色のドットが付き、変更数とスタッシュ数が要約文に出ることを確認する。
  it('shows the accent dot when the tree is dirty', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        gitStatus={gitStatus({ unstaged: 2, stashCount: 11 })}
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(gitDot(details)?.getAttribute('data-tone')).toBe('accent');
    expect(details.textContent).toContain('2 modified · 11 stashed');
  });

  // 【補足】変更が無いときはドットを出さず「Working tree clean」と表示することを確認する。
  it('omits the dot on a clean tree', async () => {
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        branch="main"
        gitStatus={gitStatus()}
        overview={undefined}
        items={[]}
      >
        <button type="button">qwen-code</button>
      </WorkspaceDetailsTooltip>,
    );
    expect(gitDot(details)).toBeNull();
    expect(details.textContent).toContain('Working tree clean');
  });
});

// 【補足】概要ファセットを「管理画面を開くボタン」として扱う場合の挙動を検証する。
describe('WorkspaceDetailsTooltip interactive overview facets', () => {
  // 【補足】manageableItems に含まれるファセット（mcp, context）はボタン、含まれないもの（skills）は読み取り専用の div になること、
  // ボタンを押すと onOpenOverviewItem に項目名が渡り、カードはフォーカスを奪わずに閉じることを確認する。
  it('renders manageable facets as buttons, closes without stealing focus, and keeps non-manageable facets read-only', async () => {
    const onOpenOverviewItem = vi.fn();
    const details = await openDetails(
      <WorkspaceDetailsTooltip
        label="qwen-code"
        cwd="/work/qwen-code"
        overview={snapshot}
        items={['mcp', 'skills', 'context']}
        onOpenOverviewItem={onOpenOverviewItem}
        manageableItems={new Set(['mcp', 'context'])}
      >
        <div>
          <button type="button">qwen-code</button>
        </div>
      </WorkspaceDetailsTooltip>,
    );

    const mcpRow = facetRow(details, 'mcp')!;
    const skillsRow = facetRow(details, 'skills')!;
    const contextRow = facetRow(details, 'context')!;
    expect(mcpRow.tagName).toBe('BUTTON');
    expect(mcpRow.getAttribute('aria-label')).toBe(
      'Manage MCP for qwen-code: 1 of 3 connected, 1 failed, 1 disabled',
    );
    expect(skillsRow.tagName).toBe('DIV');
    expect(contextRow.tagName).toBe('BUTTON');

    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    mcpRow.focus();
    await act(async () => {
      mcpRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenOverviewItem).toHaveBeenCalledWith('mcp');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // The production anchor contains a button. This distinguishes
    // close(false) from close(), which restores focus to that button.
    //
    // 日本語
    // 本番のアンカーはボタンを含んでいる。この検証で close(false) と close()
    // （後者はそのボタンへフォーカスを戻す）を区別している。
    expect(trigger).toBe(container.querySelector<HTMLElement>('button'));
    expect(document.activeElement).toBe(document.body);
    expect(document.activeElement).not.toBe(trigger);
  });

  // 【補足】タッチ操作（pointerType: 'touch'）の pointerover や、タップに伴うフォーカスではカードを開かない
  // （タップ = クリックの意図なのに詳細カードが出ると邪魔になるため）一方、キーボードフォーカスやペンのホバーでは開くことを確認する。
  // jsdom の MouseEvent には pointerType が無いので Object.defineProperty で後付けしている。
  // このテストだけは独自の container/root を作り、最後に自分で片付けている。
  it('ignores touch pointerenter and touch-initiated focus while keeping keyboard focus working', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceDetailsTooltip
            label="qwen-code"
            cwd="/work/qwen-code"
            branch="main"
            overview={undefined}
            items={[]}
          >
            <button type="button">qwen-code</button>
          </WorkspaceDetailsTooltip>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector('button')!;
    const touchEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(touchEnter, 'pointerType', { value: 'touch' });
    await act(async () => {
      trigger.dispatchEvent(touchEnter);
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const touchDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    await act(async () => {
      trigger.dispatchEvent(touchDown);
      trigger.focus();
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Subsequent keyboard focus opens the details popover normally.
    // （その後のキーボードフォーカスでは、詳細ポップオーバーが通常どおり開く。）
    await act(async () => {
      trigger.blur();
      trigger.focus();
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Pen hover also opens the details popover normally.
    // （ペンのホバーでも、詳細ポップオーバーは通常どおり開く。）
    await act(async () => {
      trigger.blur();
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const penEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(penEnter, 'pointerType', { value: 'pen' });
    await act(async () => {
      trigger.dispatchEvent(penEnter);
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => root.unmount());
    container.remove();
  });
});
