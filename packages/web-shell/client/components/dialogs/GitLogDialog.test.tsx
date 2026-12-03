// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: コミット履歴を表示する GitLogDialog / GitLogContent
// （./GitLogDialog.tsx。GitDialog の「History」タブとしても使われる）の単体テスト。
// デーモン SDK の workspaceGitLog(limit, offset, gitCwd, ref, {all, search, sessionId}) と
// workspaceGitCommitDetail(sha, gitCwd, sessionId) をモックし、一覧描画・i18n・各種
// プレースホルダー・ページング（Load more と重複除去）・コミット詳細の展開・worktree 用
// gitCwd の転送・全ブランチ切替・検索（デバウンス）・マージ履歴のレーン（列）描画を検証する。

// 【補足】React の act() をテスト環境内として扱わせるフラグ（無いと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom には scrollIntoView が無いため空関数で補う（polyfill）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// A STABLE client object: the dialog's fetch effect depends on `client`, so a
// fresh object per render would re-fire it in a loop.
//
// 日本語
// 安定した（毎回同一の）client オブジェクトにする: ダイアログの取得用 effect は `client` に
// 依存しているので、描画ごとに新しいオブジェクトを返すと effect が無限ループで再実行される。
// 【補足】vi.hoisted() は巻き上げられる vi.mock() ファクトリより先に評価されるため、
// ここで作ったモック関数をファクトリ内から参照できる。
const { workspaceGitLog, workspaceGitCommitDetail, workspaceClient } =
  vi.hoisted(() => {
    const workspaceGitLog = vi.fn();
    const workspaceGitCommitDetail = vi.fn();
    const workspaceClient = {
      workspaceByCwd: () => ({ workspaceGitLog, workspaceGitCommitDetail }),
    };
    return { workspaceGitLog, workspaceGitCommitDetail, workspaceClient };
  });

// 【補足】デーモン接続用 React SDK の useWorkspace() を差し替え、上の固定 client を返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済み依存で読み込む。
const { GitLogDialog, GitLogContent } = await import('./GitLogDialog');

let container: HTMLDivElement;
let root: Root;

// 【補足】GitLogDialog を指定言語の I18nProvider で包んで描画する。
function mount(workspaceCwd = '/repo', language: 'en' | 'zh-CN' = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <GitLogDialog workspaceCwd={workspaceCwd} onClose={vi.fn()} />
      </I18nProvider>,
    );
  });
}

// 【補足】setTimeout(0) を act 内で待ち、モック Promise の解決と再描画を反映させる。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

// 【補足】コミット 1 件分のテストデータを作るヘルパー。shaSeq を連番で増やし、
// 40 桁ゼロ埋めの一意な SHA を生成する（重複除去やレーン計算が SHA で判定するため一意性が必要）。
// 既定の親は全ゼロ SHA 1 つ（＝通常の 1 親コミット）。
let shaSeq = 0;
function entry(overrides: Record<string, unknown> = {}) {
  shaSeq += 1;
  const sha = String(shaSeq).padStart(40, '0');
  return {
    sha,
    shortSha: sha.slice(0, 7),
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authorDate: Math.floor(Date.now() / 1000) - 120, // ~2 minutes ago （約 2 分前。単位は Unix 秒）
    subject: `commit ${shaSeq}`,
    refs: '',
    parents: ['0000000000000000000000000000000000000000'],
    ...overrides,
  };
}

// 【補足】React 管理下の <input> に値を入れるヘルパー。input.value = ... と直接代入すると
// React が内部で保持する「前回値」も更新されて変更が検知されないため、
// HTMLInputElement.prototype の value セッターを直接呼んでから input イベントを発火する。
function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】workspaceGitLog() のレスポンスを作る。hasMore=true なら「Load more」ボタンが出る。
// available=false は git が使えない状態。
function logPayload(entries: unknown[], hasMore = false, available = true) {
  return { v: 1 as const, workspaceCwd: '/repo', available, entries, hasMore };
}

describe('GitLogDialog', () => {
  // 【補足】初回取得が (limit=50, offset=0, gitCwd/ref なし, 全ブランチ off・検索なし) で
  // 呼ばれ、件名・作者・相対時刻が描画されることを検証する。
  it('renders the commit list with author and relative time', async () => {
    workspaceGitLog.mockResolvedValue(
      logPayload([entry({ subject: 'first change', authorName: 'Ada' })]),
    );
    mount();
    await flush();

    expect(workspaceGitLog).toHaveBeenCalledWith(50, 0, undefined, undefined, {
      all: false,
      search: undefined,
      sessionId: undefined,
    });
    expect(document.body.textContent).toContain('first change');
    expect(document.body.textContent).toContain('Ada');
    expect(document.body.textContent).toContain('2 minutes ago');
  });

  // 【補足】zh-CN で相対時刻と「コミット（SHA）をコピー」ボタンの aria-label が中国語化されることを検証する。
  it('localizes relative time and the copy action', async () => {
    workspaceGitLog.mockResolvedValue(logPayload([entry()]));
    mount('/repo', 'zh-CN');
    await flush();

    expect(document.body.textContent).toContain('2分钟前');
    expect(
      document.body.querySelector('button[aria-label^="复制提交"]'),
    ).toBeTruthy();
  });

  // 【補足】以下 4 件は状態表示: 読み込み中・取得失敗・git 不可・コミット 0 件。
  it('shows the loading placeholder before the first page resolves', async () => {
    workspaceGitLog.mockReturnValue(new Promise(() => {})); // never resolves （決して解決しない Promise）
    mount();
    // No flush — still pending.
    // （訳）flush しない — まだ保留中（pending）のまま。
    expect(document.body.textContent).toContain('Loading history');
  });

  it('shows the error placeholder when the list fails to load', async () => {
    workspaceGitLog.mockRejectedValue(new Error('boom'));
    mount();
    await flush();
    expect(document.body.textContent).toContain('Failed to load history');
  });

  it('shows the unavailable placeholder when git is unavailable', async () => {
    workspaceGitLog.mockResolvedValue(logPayload([], false, false));
    mount();
    await flush();
    expect(document.body.textContent).toContain('Git is not available');
  });

  it('shows the empty placeholder for a repo with no commits', async () => {
    workspaceGitLog.mockResolvedValue(logPayload([], false, true));
    mount();
    await flush();
    expect(document.body.textContent).toContain('No commits yet');
  });

  // 【補足】ページング: 「Load more」で、読み込み済み件数を offset にして次ページを取得し、
  // 既存の一覧の末尾に追加することを検証する。mockResolvedValueOnce を連結して
  // 1 回目・2 回目の呼び出しで別の結果を返している。
  it('paginates: Load more fetches the next page at the current offset and appends', async () => {
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([entry({ subject: 'newest' })], true))
      .mockResolvedValueOnce(logPayload([entry({ subject: 'older' })], false));
    mount();
    await flush();

    const loadMore = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === 'Load more',
    ) as HTMLButtonElement;
    expect(loadMore).toBeTruthy();
    await act(async () => {
      loadMore.click();
    });
    await flush();

    // Second call uses the accumulated offset (1 entry already loaded).
    // （訳）2 回目の呼び出しは累積した offset（読み込み済み 1 件）を使う。
    expect(workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      50,
      1,
      undefined,
      undefined,
      { all: false, search: undefined, sessionId: undefined },
    );
    expect(document.body.textContent).toContain('newest');
    expect(document.body.textContent).toContain('older');
  });

  // 【補足】ページ取得の合間に新しいコミットが積まれるなどしてページが重なった場合、
  // 表示上は同じ SHA を 1 回だけにする（重複除去）一方、サーバー側の offset は
  // 受け取った生の件数で進める（1 → 1+2=3）ことを検証する。表示件数で offset を
  // 計算すると同じ範囲を取り直し続けてしまうため。
  it('deduplicates overlapping pages while advancing the server offset', async () => {
    const duplicate = entry({ subject: 'duplicate' });
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([duplicate], true))
      .mockResolvedValueOnce(
        logPayload([duplicate, entry({ subject: 'older' })], true),
      )
      .mockResolvedValueOnce(logPayload([], false));
    mount();
    await flush();

    const loadMore = () =>
      Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent === 'Load more',
      ) as HTMLButtonElement;
    await act(async () => {
      loadMore().click();
    });
    await flush();
    await act(async () => {
      loadMore().click();
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      50,
      1,
      undefined,
      undefined,
      { all: false, search: undefined, sessionId: undefined },
    );
    expect(workspaceGitLog).toHaveBeenNthCalledWith(
      3,
      50,
      3,
      undefined,
      undefined,
      { all: false, search: undefined, sessionId: undefined },
    );
    expect(document.body.textContent?.match(/duplicate/g)).toHaveLength(1);
    expect(document.body.textContent).toContain('older');
  });

  // 【補足】2 ページ目の取得失敗を黙殺せず、エラーメッセージとして表示することを検証する。
  it('surfaces a load-more failure instead of failing silently', async () => {
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([entry()], true))
      .mockRejectedValueOnce(new Error('page 2 down'));
    mount();
    await flush();

    const loadMore = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === 'Load more',
    ) as HTMLButtonElement;
    await act(async () => {
      loadMore.click();
    });
    await flush();

    expect(document.body.textContent).toContain('Failed to load history');
  });

  // 【補足】コミット行を展開すると workspaceGitCommitDetail(sha, gitCwd, sessionId) で
  // 詳細（本文と変更ファイルごとの行数）を遅延取得して表示することを検証する。
  it('expands a commit and loads its detail (body + file stats)', async () => {
    const e = entry({ subject: 'expandable' });
    workspaceGitLog.mockResolvedValue(logPayload([e]));
    workspaceGitCommitDetail.mockResolvedValue({
      ...e,
      available: true,
      body: 'the full body',
      files: [{ path: 'src/x.ts', added: 4, removed: 2, isBinary: false }],
      filesCount: 1,
      linesAdded: 4,
      linesRemoved: 2,
      hiddenCount: 0,
    });
    mount();
    await flush();

    const row = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    await act(async () => {
      row.click();
    });
    await flush();

    expect(workspaceGitCommitDetail).toHaveBeenCalledWith(
      e.sha,
      undefined,
      undefined,
    );
    expect(document.body.textContent).toContain('the full body');
    expect(document.body.textContent).toContain('src/x.ts');
  });

  // 【補足】変更ファイルの無い空コミット（git commit --allow-empty 等）でも
  // 「0 files · +0 −0」と統計を表示する（空欄にしない）ことを検証する。
  it('shows zero-file stats when an empty commit expands', async () => {
    const e = entry({ subject: 'empty commit' });
    workspaceGitLog.mockResolvedValue(logPayload([e]));
    workspaceGitCommitDetail.mockResolvedValue({
      ...e,
      available: true,
      body: '',
      files: [],
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });
    mount();
    await flush();

    const row = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    await act(async () => {
      row.click();
    });
    await flush();

    expect(document.body.textContent).toContain('0 files · +0 −0');
  });

  // 【補足】詳細取得が available:false を返したとき（一覧取得後にコミットが消えた等）に
  // エラーを表示することを検証する。
  it('shows an error when an expanded commit reports available:false', async () => {
    const e = entry();
    workspaceGitLog.mockResolvedValue(logPayload([e]));
    // Commit force-pushed away between listing and expanding.
    // （訳）一覧取得から展開までの間に、force-push でコミットが消えたケース。
    workspaceGitCommitDetail.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: false,
    });
    mount();
    await flush();

    const row = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    await act(async () => {
      row.click();
    });
    await flush();

    // Without the !available branch this row would be empty; it must show the
    // error instead.
    // （訳）!available の分岐が無いとこの行は空のままになる。代わりにエラーを表示しなければならない。
    expect(document.body.textContent).toContain(
      'Failed to load commit details',
    );
  });

  // 【補足】詳細取得の Promise が reject した場合も同じエラー表示になることを検証する。
  it('shows an error when the commit-detail fetch rejects', async () => {
    const e = entry();
    workspaceGitLog.mockResolvedValue(logPayload([e]));
    workspaceGitCommitDetail.mockRejectedValue(new Error('detail down'));
    mount();
    await flush();

    const row = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    await act(async () => {
      row.click();
    });
    await flush();

    expect(document.body.textContent).toContain(
      'Failed to load commit details',
    );
  });

  // 【補足】GitLogContent に gitCwd（worktree のパス）と gitSessionId を渡すと、初回取得・
  // Load more・コミット詳細のすべての SDK 呼び出しに転送されることを検証する。
  // セッションが別 worktree で作業している場合に、その worktree の履歴を見るため。
  it('forwards gitCwd to the log list, pagination, and commit-detail SDK calls', async () => {
    const e = entry();
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([e], true))
      .mockResolvedValueOnce(logPayload([entry({ subject: 'older' })], false));
    workspaceGitCommitDetail.mockResolvedValue({
      ...e,
      body: 'body',
      files: [],
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitLogContent
            workspaceCwd="/repo"
            gitCwd="/worktrees/wt"
            gitSessionId="session-worktree"
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenCalledWith(
      50,
      0,
      '/worktrees/wt',
      undefined,
      { all: false, search: undefined, sessionId: 'session-worktree' },
    );

    const loadMore = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === 'Load more',
    ) as HTMLButtonElement;
    expect(loadMore).toBeTruthy();
    await act(async () => {
      loadMore.click();
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      50,
      1,
      '/worktrees/wt',
      undefined,
      { all: false, search: undefined, sessionId: 'session-worktree' },
    );

    const row = document.body.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement;
    expect(row).not.toBeNull();
    await act(async () => {
      row.click();
    });
    await flush();

    expect(workspaceGitCommitDetail).toHaveBeenCalledWith(
      e.sha,
      '/worktrees/wt',
      'session-worktree',
    );
  });

  // 【補足】「All branches」トグル（aria-pressed で押下状態を表すボタン）を押すと、
  // all: true・offset 0 で取り直し、一覧を置き換える（追記ではない）ことを検証する。
  it('refetches every branch when the All branches toggle is pressed', async () => {
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([entry({ subject: 'head only' })]))
      .mockResolvedValueOnce(logPayload([entry({ subject: 'other branch' })]));
    mount();
    await flush();

    const toggle = document.body.querySelector(
      '[data-testid="git-log-all-branches"]',
    ) as HTMLButtonElement;
    expect(toggle.textContent).toBe('All branches');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      50,
      0,
      undefined,
      undefined,
      { all: true, search: undefined, sessionId: undefined },
    );
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('other branch');
    expect(document.body.textContent).not.toContain('head only');
  });

  // 【補足】検索欄の入力はデバウンス（入力が落ち着くまで待つ。ここでは 350ms 待って確認）
  // されてから、前後の空白を除いた語（' typo ' → 'typo'）で再取得されることを検証する。
  // 検索結果は連続した履歴ではないため、ブランチのレーン図（commit-graph）は非表示になる。
  it('searches after the query settles and hides the lane graph for matches', async () => {
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([entry({ subject: 'unrelated' })]))
      .mockResolvedValueOnce(logPayload([entry({ subject: 'fix: typo' })]));
    mount();
    await flush();
    expect(
      document.body.querySelector('[data-testid="commit-graph"]'),
    ).not.toBeNull();

    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(input, ' typo ');
    });
    // Still debouncing: no second fetch yet.
    // （訳）まだデバウンス中: 2 回目の取得はまだ行われていない。
    expect(workspaceGitLog).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      50,
      0,
      undefined,
      undefined,
      { all: false, search: 'typo', sessionId: undefined },
    );
    expect(document.body.textContent).toContain('fix: typo');
    expect(
      document.body.querySelector('[data-testid="commit-graph"]'),
    ).toBeNull();
  });

  // 【補足】検索結果 0 件のときは「コミットなし」ではなく「一致なし」の表示になることを検証する。
  it('shows the no-match placeholder for an empty search result', async () => {
    workspaceGitLog
      .mockResolvedValueOnce(logPayload([entry()]))
      .mockResolvedValueOnce(logPayload([]));
    mount();
    await flush();
    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(input, 'nothing');
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flush();
    expect(document.body.textContent).toContain('No commits match');
  });

  // 【補足】マージを含む履歴のレーン（列）配置を検証する。
  // 履歴: base ← side, base ← mainline, merge(親: mainline, side)。新しい順に
  // [merge, side, mainline, base] と並べると、第 2 親側の side だけが列 1 に、
  // それ以外は列 0 に置かれる（data-column 属性で確認）。
  // 後半では side 行を展開し、詳細ブロックの下でもレーンの線（commit-graph-tail の path 2 本）が
  // 途切れず続くことを確認している。
  it('lays merge history out in lanes: the side branch takes a second column', async () => {
    const base = entry({ subject: 'base', parents: [] });
    const side = entry({ subject: 'side', parents: [base.sha] });
    const mainline = entry({ subject: 'mainline', parents: [base.sha] });
    const merge = entry({
      subject: 'merge',
      parents: [mainline.sha, side.sha],
    });
    workspaceGitLog.mockResolvedValue(
      logPayload([merge, side, mainline, base]),
    );
    mount();
    await flush();

    const columns = Array.from(
      document.body.querySelectorAll('[data-testid="commit-graph"]'),
    ).map((el) => el.getAttribute('data-column'));
    expect(columns).toEqual(['0', '1', '0', '0']);

    // Lanes continue straight through an expanded row's detail block.
    // （訳）レーンは展開された行の詳細ブロックをまっすぐ貫いて続く。
    workspaceGitCommitDetail.mockResolvedValue({
      ...side,
      available: true,
      body: '',
      files: [],
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });
    const rows = document.body.querySelectorAll('button[aria-expanded]');
    await act(async () => {
      (rows[1] as HTMLButtonElement).click();
    });
    await flush();
    // The side row keeps both lanes (its own and the mainline) open below it.
    // （訳）side 行は、その下で 2 本のレーン（自身のものと mainline のもの）を開いたまま保つ。
    expect(
      document.body.querySelectorAll('[data-testid="commit-graph-tail"] path'),
    ).toHaveLength(2);
  });
});
