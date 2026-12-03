// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitHubPullRequest } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

// 【補足】このファイルの役割: GitDialog（./GitDialog.tsx）の「Pull requests」タブ本体である
// GitHubPrsContent（./GitHubPrsDialog.tsx）の単体テスト。
// デーモン SDK の workspaceGitHubPullRequests() をモックし、PR 一覧の描画（レビュー状態バッジ、
// CI チェックアイコン、相対時刻）、行クリックでの外部ブラウザ起動（デスクトップ版 Tauri と
// 通常ブラウザの違い）、空・非リポジトリ・gh 未インストール・汎用エラーの各状態、i18n、
// そして AutofixPrContext と連携した「Autofix / Watching」ボタンの挙動を検証する。

// 【補足】React の act() をテスト環境内として扱わせるフラグ（無いと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】デスクトップ版（Tauri アプリ）では window.__TAURI__.core.invoke が存在する。
// utils/externalOpen.ts はその有無で「Tauri の opener プラグインで開く」か
// 「普通の <a target=_blank> に任せる」かを切り替えるので、テストで差し替えるための型。
type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

// 【補足】jsdom には scrollIntoView が実装されていないため、空関数で補う（polyfill）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// A STABLE client object: the dialog's fetch effect depends on `client`, so a
// fresh object per render would re-fire it in a loop.
//
// 日本語
// 安定した（毎回同一の）client オブジェクトにする: ダイアログの取得用 effect は `client` に
// 依存しているので、描画ごとに新しいオブジェクトを返すと effect が無限ループで再実行される。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるため、モック関数を
// ファクトリ内から参照できる（vi.mock はファイル先頭へ巻き上げられるので、通常の const は
// まだ初期化されていない）。
const { workspaceGitHubPullRequests, workspaceClient } = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({ workspaceGitHubPullRequests }),
  };
  return { workspaceGitHubPullRequests, workspaceClient };
});

// 【補足】デーモン接続用 React SDK の useWorkspace() を差し替え、上の固定 client を返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済みの依存で読み込ませる。
const { GitHubPrsContent } = await import('./GitHubPrsDialog');

let container: HTMLDivElement;
let root: Root;

// 【補足】GitHubPrsContent を I18nProvider で包んで描画する。options.autofixCtx を渡すと
// AutofixPrContext.Provider でも包み、Autofix ボタンが出る状態を再現する。
function mount(
  language: 'en' | 'zh-CN' = 'en',
  onSubtitleChange?: (subtitle: string | undefined) => void,
  options?: {
    autofixCtx?: AutofixPrContextValue;
    onActionTriggered?: () => void;
  },
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const content = (
    <GitHubPrsContent
      workspaceCwd="/repo"
      onSubtitleChange={onSubtitleChange}
      onActionTriggered={options?.onActionTriggered}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language={language}>
        {options?.autofixCtx ? (
          <AutofixPrContext.Provider value={options.autofixCtx}>
            {content}
          </AutofixPrContext.Provider>
        ) : (
          content
        )}
      </I18nProvider>,
    );
  });
}

// 【補足】setTimeout(0) を act 内で待ち、モックの Promise 解決とそれに伴う再描画を反映させる。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】テスト間の汚染を防ぐため、アンマウント・Tauri 擬似オブジェクトの削除・
// モック呼び出し履歴のクリア・stubGlobal の解除を毎回行う。
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as TauriWindow).__TAURI__;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】テスト用 PR データの生成ヘルパー。既定値（#42、approved、passing、2 分前更新）に
// overrides をスプレッド構文で上書きする。`as const` はリテラル型に固定して
// DaemonGitHubPullRequest のユニオン型（'open' | 'draft' など）に適合させるため。
// updatedAt は Unix 秒（ミリ秒ではない）。
function pr(overrides: Partial<DaemonGitHubPullRequest> = {}) {
  return {
    number: 42,
    title: 'Fix the flaky test',
    url: 'https://github.com/o/r/pull/42',
    author: 'octocat',
    headRefName: 'fix/flaky-test',
    state: 'open' as const,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    updatedAt: Math.floor(Date.now() / 1000) - 120,
    ...overrides,
  };
}

// 【補足】デーモン API のレスポンス形（v=1 のバージョン付きペイロード）を作る。
// available=false は「git リポジトリではない」状態を表す。
function listPayload(
  pullRequests: DaemonGitHubPullRequest[],
  available = true,
) {
  return { v: 1 as const, workspaceCwd: '/repo', available, pullRequests };
}

describe('GitHubPrsContent', () => {
  // 【補足】基本描画: タイトル・番号・ブランチ名・作成者・相対時刻（2 minutes ago）・
  // レビュー状態バッジ（Approved）が表示されることを検証する。
  it('renders pull requests with review badge, checks icon, and relative time', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('Fix the flaky test');
    expect(text).toContain('#42');
    expect(text).toContain('fix/flaky-test');
    expect(text).toContain('octocat');
    expect(text).toContain('2 minutes ago');
    expect(text).toContain('Approved');
  });

  // 【補足】デスクトップ版（__TAURI__ あり）では、行（<a>）のクリックで既定のリンク遷移を
  // preventDefault し、Tauri の 'plugin:opener|open_url' コマンドで OS 既定ブラウザを開くことを検証する。
  // Tauri の WebView 内で target=_blank が期待どおり動かないための分岐。
  it('opens the pull request through the desktop opener when a row is clicked', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    mount();
    await flush();

    const row = document.body.querySelector(
      'a[aria-label*="pull request #42"]',
    );
    expect(row).toBeTruthy();
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      row?.dispatchEvent(event);
    });

    expect(event?.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/o/r/pull/42',
    });
  });

  // 【補足】通常のブラウザ（__TAURI__ なし）では、行は href と target=_blank を持つ普通のリンクで、
  // クリックを preventDefault しない（ブラウザ本来の新規タブ遷移に任せる）ことを検証する。
  it('keeps pull request rows as native links in plain browsers', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount();
    await flush();

    const row = document.body.querySelector<HTMLAnchorElement>(
      'a[aria-label*="pull request #42"]',
    );
    expect(row?.href).toBe('https://github.com/o/r/pull/42');
    expect(row?.target).toBe('_blank');
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      row?.dispatchEvent(event);
    });

    expect(event?.defaultPrevented).toBe(false);
  });

  // 【補足】下書き（draft）PR と「変更要求（changes_requested）」のレビュー状態も描画できることを検証する。
  it('renders draft and changes-requested pull requests', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({
          number: 7,
          title: 'WIP: rewrite the parser',
          state: 'draft',
          reviewDecision: 'changes_requested',
          checks: 'failing',
        }),
      ]),
    );
    mount();
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('WIP: rewrite the parser');
    expect(text).toContain('Changes requested');
  });

  // 【補足】review_required のとき専用スタイル（CSS Module のクラス名に badgeReviewRequired を含む）の
  // バッジが出ることを検証する。CSS Module はクラス名にハッシュが付くため `[class*=...]` で部分一致させている。
  it('renders the review-required badge', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr({ number: 9, reviewDecision: 'review_required' })]),
    );
    mount();
    await flush();

    const badge = document.body.querySelector('[class*="badgeReviewRequired"]');
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toBe('Review required');
  });

  // 【補足】CI チェックが実行中（pending）のときのインジケーターが描画されることを検証する。
  it('renders the pending checks indicator', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr({ checks: 'pending' })]),
    );
    mount();
    await flush();

    const pending = document.body.querySelector('[class*="checksPending"]');
    expect(pending).toBeTruthy();
  });

  // 【補足】親（GitDialog）のサブタイトル表示用に、件数（"2 open"）を onSubtitleChange
  // コールバックで通知することを検証する。
  it('reports the open count through onSubtitleChange', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr(), pr({ number: 43 })]),
    );
    const onSubtitleChange = vi.fn();
    mount('en', onSubtitleChange);
    await flush();

    expect(onSubtitleChange).toHaveBeenCalledWith('2 open');
  });

  // 【補足】以下 4 件は状態表示のテスト: 0 件（空状態）、available=false（非 git リポジトリ）、
  // デーモンが github_cli_unavailable エラーを返したとき（gh のインストール・`gh auth login` 案内）、
  // その他の例外（汎用エラーメッセージ）。エラーは body.code で種類を判別している。
  it('shows the empty state', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([]));
    mount();
    await flush();

    expect(document.body.textContent).toContain('No open pull requests');
  });

  it('shows the not-a-repository state', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([], false));
    mount();
    await flush();

    expect(document.body.textContent).toContain(
      'This workspace is not a git repository',
    );
  });

  it('shows gh install guidance when the daemon reports github_cli_unavailable', async () => {
    workspaceGitHubPullRequests.mockRejectedValue({
      body: { code: 'github_cli_unavailable' },
    });
    mount();
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('GitHub CLI (gh) is not installed');
    expect(text).toContain('gh auth login');
  });

  it('shows the generic error state for other failures', async () => {
    workspaceGitHubPullRequests.mockRejectedValue(new Error('network down'));
    mount();
    await flush();

    expect(document.body.textContent).toContain('Failed to load pull requests');
  });

  // 【補足】言語を zh-CN にするとバッジと相対時刻が中国語化されることを検証する（i18n）。
  it('localizes the interface', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([pr()]));
    mount('zh-CN');
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('已批准');
    expect(text).toContain('2分钟前');
  });

  // 【補足】Autofix（PR の CI 失敗やレビュー指摘を自動修正するエージェント機能）連携のテスト。
  // 手順:
  //   1. PR #42 には既存の監視（watch）がある AutofixPrContext を用意する。
  //   2. #42（成功）と #43（CI 失敗・変更要求）を返し、行ごとのアクションボタンを取得する。
  //   3. #42 は "Watching"、#43 は "Autofix" かつ失敗中なので prominent（強調）表示であること。
  //   4. "Autofix" クリックで startInNewSession に `/autofix-pr <URL>` プロンプトの新規セッション
  //      開始を依頼し、"Watching" クリックで openWatch に既存監視を開かせることを確認する。
  //   どちらでも onActionTriggered（親がダイアログを閉じる等に使う）が呼ばれる。
  it('shows autofix action buttons, highlights failing PRs, and launches or opens watches', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const onActionTriggered = vi.fn();
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 42,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/42',
              headRefName: 'fix/flaky-test',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'watch-session',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      openWatch,
    };

    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({ number: 42, checks: 'passing', reviewDecision: 'approved' }),
        pr({
          number: 43,
          url: 'https://github.com/o/r/pull/43',
          checks: 'failing',
          reviewDecision: 'changes_requested',
        }),
      ]),
    );
    mount('en', undefined, { autofixCtx, onActionTriggered });
    await flush();

    const buttons = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      ),
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toBe('Watching');
    expect(buttons[1]?.textContent).toBe('Autofix');
    expect(buttons[1]?.className).toContain('prominent');

    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(1);
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/43',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #43',
    });

    await act(async () => {
      buttons[0]!.click();
      await Promise.resolve();
    });
    expect(onActionTriggered).toHaveBeenCalledTimes(2);
    expect(openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );
  });
});
