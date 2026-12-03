// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の「Autofix PR を開始」ダイアログ（StartAutofixPrDialog.tsx）の
// コンポーネントテスト。jsdom 上で実際に React をレンダリングし、DOM 操作（クリック・入力・submit）を通して
// 次を検証する:
//   - ワークスペースの open な PR 一覧の取得と選択、`/autofix-pr` スラッシュコマンド文字列の組み立て
//   - `--every`（監視間隔）/`--no-reply`/`--once`/追加指示などのオプション反映と入力バリデーション
//   - 既に監視中（watch 中）の PR を選んだ場合は新規開始ではなく既存 watch を開く分岐
// 本体は AutofixPrWatchesDialog.tsx などから開かれる。`onStart` が受け取る prompt は新規セッションに
// 送られるスラッシュコマンドになる。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';

// 【補足】React 18+ の act() を使うテストであることを React に知らせるフラグ。未設定だと
// 「act 環境ではない」という警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるため、モック関数をここで作って
// ファクトリ内から参照できるようにする（vi.mock は import より前に巻き上げられるので、通常の const は使えない）。
// workspaceByCwd(cwd).workspaceGitHubPullRequests() が GitHub の open PR 一覧を返す daemon API の代役。
const { workspaceGitHubPullRequests, workspaceClient } = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceClient = {
    workspaceByCwd: vi.fn(() => ({ workspaceGitHubPullRequests })),
  };
  return { workspaceGitHubPullRequests, workspaceClient };
});

// 【補足】ダイアログが useWorkspace() から取得する daemon クライアントをモックに差し替える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

// 【補足】モック登録後に動的 import（トップレベル await）することで、コンポーネントがモック版の SDK を読み込む。
const { StartAutofixPrDialog } = await import('./StartAutofixPrDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】各テスト後に React ルートをアンマウントし DOM とモック呼び出し履歴を片付け、テスト間の干渉を防ぐ。
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

// 【補足】PR 一覧取得などの非同期処理（Promise のマイクロタスク）を数回分進め、state 更新を反映させるヘルパー。
async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

// 【補足】React の制御コンポーネントは input.value への直接代入を検知しないため、
// HTMLInputElement.prototype のネイティブ setter で値を設定してから input イベントを発火させる定番テクニック。
function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】テスト用のプライマリワークスペース（daemon が管理する作業ディレクトリ）の定義。
const primaryWs: DaemonWorkspaceCapability = {
  id: 'main',
  cwd: '/w/main',
  primary: true,
  trusted: true,
  kind: 'ordinary',
};

describe('StartAutofixPrDialog', () => {
  // 【補足】正常系: PR 一覧から #42 を選び、間隔 5 分・返信なし・追加指示を設定して submit したとき、
  // `/autofix-pr <URL> --every 5 --no-reply <指示>` が組み立てられ onStart に渡り、ダイアログが閉じることを検証。
  // あわせて既に watch 中の #43 には「Watching」表示が付くことも確認する。
  it('loads open PRs, lets the user pick one, and builds the /autofix-pr command with options', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/w/main',
      available: true,
      pullRequests: [
        {
          number: 42,
          title: 'Fix CI flake',
          url: 'https://github.com/o/r/pull/42',
          author: 'alice',
          headRefName: 'fix/ci',
          state: 'open',
          reviewDecision: 'changes_requested',
          checks: 'failing',
          updatedAt: 1_700_000_000,
        },
        {
          number: 43,
          title: 'Already watched PR',
          url: 'https://github.com/o/r/pull/43',
          author: 'bob',
          headRefName: 'feat/x',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_700_000_000,
        },
      ],
    });
    // 【補足】PR #43 を監視中とする watch 一覧を索引化したもの。ダイアログはこれで「監視中」バッジを判定する。
    const watchIndex = indexAutofixPrWatches(
      new Map([
        [
          '',
          {
            available: true,
            watches: [
              {
                pr: 43,
                repo: 'o/r',
                host: 'github.com',
                url: 'https://github.com/o/r/pull/43',
                headRefName: 'feat/x',
                headSha: 'a'.repeat(40),
                pushes: 0,
                maxPushes: 10,
                session: 's1',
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
      ]),
    );
    const onStart = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StartAutofixPrDialog
            workspaces={[primaryWs]}
            defaultWorkspaceCwd="/w/main"
            watchIndex={watchIndex}
            onStart={onStart}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const options = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    );
    expect(options).toHaveLength(2);
    expect(options[1]?.textContent).toContain('Watching');

    // Click PR #42 to fill the input.
    // PR #42 をクリックして入力欄に反映させる。
    // 【補足】options[0] が #42（未監視）、options[1] が #43（監視中）。
    act(() => {
      options[0]!.click();
    });

    // Customize interval, uncheck reply, add instructions.
    // 間隔を変更し、reply のチェックを外し、追加指示を入力する。
    const everyInput = document.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    const replyCheckbox = document.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    const instructionsInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="public API"]',
    )!;
    act(() => {
      setInputValue(everyInput, '5');
      replyCheckbox.click();
      setInputValue(instructionsInput, 'keep API stable');
    });

    const form = document.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(onStart).toHaveBeenCalledWith({
      prompt:
        '/autofix-pr https://github.com/o/r/pull/42 --every 5 --no-reply keep API stable',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #42',
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  // 【補足】不正な PR 入力（URL でも #番号でもない）ではエラー表示されて onStart が呼ばれないこと、
  // および `--once`（1 回だけ修正して監視しない）モードで `#99` が番号 99 として扱われることを検証。
  it('supports one-shot mode and validates invalid PR input', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/w/main',
      available: true,
      pullRequests: [],
    });
    const onStart = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StartAutofixPrDialog
            workspaces={[primaryWs]}
            defaultWorkspaceCwd="/w/main"
            onStart={onStart}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const prInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="PR URL"]',
    )!;
    const form = document.querySelector('form')!;

    act(() => {
      setInputValue(prInput, 'not-a-pr');
    });
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Enter a GitHub pull request URL',
    );
    expect(onStart).not.toHaveBeenCalled();

    const onceRadio = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ).find((el) => el.textContent?.includes('--once'))!;
    act(() => {
      onceRadio.click();
      setInputValue(prInput, '#99');
    });
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onStart).toHaveBeenCalledWith({
      prompt: '/autofix-pr 99 --once',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #99',
    });
  });

  // 【補足】(1) ワークスペース切替で PR 入力がクリアされる、(2) 許可リスト外の間隔 3 は拒否、
  // (3) 既定値 2 のときは `--every` を省略、(4) onStart 実行中（未解決 Promise）は Escape で閉じられない、
  // の 4 点を一連の操作で検証する。
  it('rejects unsupported --every intervals such as 3, omits --every on default 2, clears PR input on workspace switch, and blocks dismiss while submitting', async () => {
    const secondaryWs: DaemonWorkspaceCapability = {
      id: 'second',
      cwd: '/w/second',
      primary: false,
      trusted: true,
      kind: 'ordinary',
    };
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/w/main',
      available: true,
      pullRequests: [],
    });
    // 【補足】onStart を手動で解決できる Promise にして「送信中」状態を作り出す。`!:` は確定代入アサーション
    // （後で必ず代入されることを TypeScript に伝える）。
    let resolveStart!: () => void;
    const onStart = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const onClose = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StartAutofixPrDialog
            workspaces={[primaryWs, secondaryWs]}
            defaultWorkspaceCwd="/w/main"
            onStart={onStart}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const prInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="PR URL"]',
    )!;
    const everyInput = document.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    const wsSelect = document.querySelector<HTMLSelectElement>('select')!;
    const form = document.querySelector('form')!;

    // Typing bare #42 then switching workspace clears PR input so it cannot cross repos.
    // 番号だけの #42 を入力した後にワークスペースを切り替えると PR 入力がクリアされ、別リポジトリの PR を誤って指さないようにする。
    act(() => {
      setInputValue(prInput, '#42');
    });
    expect(prInput.value).toBe('#42');
    act(() => {
      wsSelect.value = '/w/second';
      wsSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(prInput.value).toBe('');

    // Non-member interval `3` is rejected with everyInvalid alert.
    // 許可リストにない間隔 `3` は everyInvalid のアラートで拒否される。
    act(() => {
      setInputValue(prInput, '#77');
      setInputValue(everyInput, '3');
    });
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onStart).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Choose one of 1, 2, 5, 10, 15, 30, or 60 minutes.',
    );

    // Default interval 2 omits --every, and Escape cannot dismiss while submitting.
    // 既定の間隔 2 では --every を省略し、送信中は Escape でダイアログを閉じられない。
    act(() => {
      setInputValue(everyInput, '2');
    });
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onStart).toHaveBeenCalledWith({
      prompt: '/autofix-pr 77',
      workspaceCwd: '/w/second',
      sessionTitle: 'Autofix PR #77',
    });
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveStart();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  // 【補足】同じディレクトリ名（basename）のワークスペースの区別、アクセシビリティ用ラベル、
  // `#N` の open PR URL への解決、監視中 PR の「Open watch」分岐、onStart 失敗時のエラー表示を検証する。
  // "R2-xx" はレビューラウンドでの指摘番号を指すと思われる【推測】。
  it('disambiguates duplicate-basename workspaces, labels listbox/radiogroup, resolves bare #N to open PR URL, opens active watches, and shows onStart errors', async () => {
    const workRepo: DaemonWorkspaceCapability = {
      id: 'w1',
      cwd: '/work/qwen-code',
      primary: true,
      trusted: true,
      kind: 'ordinary',
    };
    const tmpRepo: DaemonWorkspaceCapability = {
      id: 'w2',
      cwd: '/tmp/qwen-code',
      primary: false,
      trusted: true,
      kind: 'ordinary',
    };
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/qwen-code',
      available: true,
      pullRequests: [
        {
          number: 42,
          title: 'Unwatched PR',
          url: 'https://github.com/o/r/pull/42',
          author: 'alice',
          headRefName: 'feat/a',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_700_000_000,
        },
        {
          number: 43,
          title: 'Actively watched PR',
          url: 'https://github.com/o/r/pull/43',
          author: 'bob',
          headRefName: 'feat/b',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_700_000_000,
        },
      ],
    });
    const watchIndex = indexAutofixPrWatches(
      new Map([
        [
          '',
          {
            available: true,
            watches: [
              {
                pr: 43,
                repo: 'o/r',
                host: 'github.com',
                url: 'https://github.com/o/r/pull/43',
                headRefName: 'feat/b',
                headSha: 'a'.repeat(40),
                pushes: 0,
                maxPushes: 10,
                session: 's-watch',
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
      ]),
    );
    const onStart = vi
      .fn()
      // 【補足】1 回目の onStart は失敗（daemon busy）させ、エラーがアラート表示されることを確認する。
      .mockRejectedValueOnce(new Error('daemon busy'))
      .mockResolvedValueOnce(undefined);
    const onOpenWatch = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StartAutofixPrDialog
            workspaces={[workRepo, tmpRepo]}
            defaultWorkspaceCwd="/work/qwen-code"
            watchIndex={watchIndex}
            onStart={onStart}
            onOpenWatch={onOpenWatch}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // R2-15: duplicate-basename workspaces carry distinct option labels while keeping raw cwd values.
    // R2-15: 同じ basename のワークスペースは、value には生の cwd を保ったまま、表示ラベルを区別できるものにする。
    const wsOptions = Array.from(
      document.querySelectorAll<HTMLOptionElement>('select option'),
    );
    expect(wsOptions.map((o) => o.value)).toEqual([
      '/work/qwen-code',
      '/tmp/qwen-code',
    ]);
    expect(wsOptions[0]?.textContent).not.toBe(wsOptions[1]?.textContent);

    // R2-16: listbox and radiogroup carry accessible names via aria-labelledby.
    // R2-16: listbox と radiogroup は aria-labelledby 経由でアクセシブルな名前（スクリーンリーダー向けラベル）を持つ。
    const listbox = document.querySelector('[role="listbox"]')!;
    const radiogroup = document.querySelector('[role="radiogroup"]')!;
    const lbLabelId = listbox.getAttribute('aria-labelledby');
    const rgLabelId = radiogroup.getAttribute('aria-labelledby');
    expect(lbLabelId).toBeTruthy();
    expect(rgLabelId).toBeTruthy();
    expect(document.getElementById(lbLabelId!)?.textContent).toBe(
      'Open pull requests',
    );
    expect(document.getElementById(rgLabelId!)?.textContent).toBe('Mode');

    const prInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="PR URL"]',
    )!;
    const form = document.querySelector('form')!;
    const submitBtn = () =>
      document.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    // R2-17: selecting actively watched PR #43 switches submit to Open watch and skips onStart.
    // R2-17: 監視中の PR #43 を選ぶと送信ボタンが「Open watch」に変わり、onStart は呼ばれない（既存 watch を開くだけ）。
    const prOptions = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    );
    act(() => {
      prOptions[1]!.click();
    });
    expect(submitBtn().textContent).toBe('Open watch');
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onStart).not.toHaveBeenCalled();
    expect(onOpenWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );
    expect(onClose).toHaveBeenCalledOnce();
    onClose.mockClear();

    // R2-4: bare #42 resolves to the matching open PR URL; onStart rejection shows alert and keeps modal open.
    // R2-4: 番号だけの #42 は一致する open PR の URL に解決される。onStart が reject されたらアラートを出し、モーダルは開いたまま。
    act(() => {
      setInputValue(prInput, '#42');
    });
    expect(submitBtn().textContent).toBe('Start autofix');
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onStart).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/42',
      workspaceCwd: '/work/qwen-code',
      sessionTitle: 'Autofix PR #42',
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'daemon busy',
    );
    expect(onClose).not.toHaveBeenCalled();
  });
});
