// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BindSessionPrDialog（セッションに GitHub の PR を
// 紐づける（bind）ダイアログ）のテスト。入力は「PR の完全な URL」「番号」「#番号」。
// - URL なら正規化（サブパス・クエリ・認証情報を除去）してそのまま onSubmit。一覧取得はしない。
// - 番号なら daemon の workspaceGitHubPullRequests（gh CLI 経由の open PR 一覧）で URL を解決する。
// 失敗系（一覧に無い、非 git、gh 未導入、cwd なしの旧セッション、取得失敗）のメッセージ、
// 二重送信・アンマウント後の送信抑止、aria-busy、IME 変換確定の Enter 無視なども検証する。
// daemon 通信は useWorkspace() をモックして差し替える。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

// 【補足】React の act() 環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted() は vi.mock() の巻き上げ（ファイル先頭への移動）より前に評価されるため、
// モックファクトリ内から参照する関数をここで用意する。workspaceByCwd(cwd) が
// workspaceGitHubPullRequests を持つオブジェクトを返す、daemon クライアントの最小構造を模している。
const { workspaceGitHubPullRequests, workspaceByCwd, workspaceClient } =
  vi.hoisted(() => {
    const workspaceGitHubPullRequests = vi.fn();
    const workspaceByCwd = vi.fn(() => ({ workspaceGitHubPullRequests }));
    const workspaceClient = { workspaceByCwd };
    return { workspaceGitHubPullRequests, workspaceByCwd, workspaceClient };
  });

// 【補足】daemon-react-sdk の実体を読み込みつつ、useWorkspace だけをモック版に差し替える部分モック。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({ client: workspaceClient }),
  };
});

// 【補足】vi.mock 適用後にコンポーネントを読み込むため、トップレベル await の動的 import を使う。
const { BindSessionPrDialog } = await import('./BindSessionPrDialog');

// 【補足】テスト用の固定データ。OPEN_PR は一覧に載る PR、LIST_RESPONSE は daemon の一覧 API 応答の形。
const OPEN_PR = {
  number: 16865,
  url: 'https://github.com/QwenLM/qwen-code/pull/16865',
  title: 'feat: something',
  state: 'open',
};

const LIST_RESPONSE = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  pullRequests: [OPEN_PR],
};

describe('BindSessionPrDialog', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    workspaceGitHubPullRequests.mockResolvedValue(LIST_RESPONSE);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】render: ダイアログを描画し、onSubmit / onClose のモックを返す。
  // input: aria-label でテキスト入力を取得。type: React 管理下の input に値を入れるため、
  // HTMLInputElement.prototype の value setter を直接呼んでから input イベントを発火する
  // （単に el.value = x と代入すると React が変更を検知しない）。submit: form に submit イベントを送る。
  async function render(
    props: { busy?: boolean; error?: string; workspaceCwd?: string } = {},
  ) {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <BindSessionPrDialog
            workspaceCwd={props.workspaceCwd ?? '/repo'}
            busy={props.busy ?? false}
            error={props.error}
            onSubmit={onSubmit}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    return { onSubmit, onClose };
  }

  function input() {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Bind PR"]',
    )!;
  }

  async function type(value: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input(), value);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function submit() {
    await act(async () => {
      input().form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
  }

  // 【補足】完全な URL はそのまま確定し、state を含めず、一覧取得 API も呼ばないことを確認。
  it('binds a full URL without state and without fetching the list', async () => {
    const { onSubmit } = await render();
    const url = 'https://github.com/QwenLM/qwen-code/pull/16865';
    await type(url);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({ number: 16865, url });
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
  });

  // 【補足】/files やクエリ付き URL を、正規の PR URL（キー）に正規化することを確認。
  it('normalizes a URL with a subpath and query to the canonical key', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/QwenLM/qwen-code/pull/16865/files?x=1');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/QwenLM/qwen-code/pull/16865',
    });
  });

  // 【補足】番号だけの入力は、呼び出し元ワークスペース（cwd=/repo）の一覧から URL と state を解決することを確認。
  it('resolves a bare number against the calling workspace', async () => {
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(workspaceByCwd).toHaveBeenCalledWith('/repo');
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });
  });

  // 【補足】CLI と同様に "#16865" の短縮形も受け付けることを確認。
  it('accepts the #N shorthand like the CLI does', async () => {
    const { onSubmit } = await render();
    await type('#16865');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });
  });

  // 【補足】番号が open 一覧に無ければ送信せず、URL 入力を促すアラートを出すことを確認。
  it('asks for the URL when the number is not in the open list', async () => {
    const { onSubmit } = await render();
    await type('42');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      '#42',
    );
  });

  // 【補足】draft の PR も番号で紐づけられ、state は 'open' として記録されることを確認。
  it('binds a draft PR by number, recording it as open', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      ...LIST_RESPONSE,
      pullRequests: [{ ...OPEN_PR, state: 'draft' }],
    });
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: OPEN_PR.url,
      state: 'open',
    });
  });

  // 【補足】PR 一覧はキャッシュされ、複数回の送信でも取得は 1 回だけであることを確認。
  it('caches the PR list across submissions', async () => {
    const { onSubmit } = await render();
    await type('42');
    await submit();
    await type('43');
    await submit();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】一覧取得が失敗したら送信せず、完全な URL の入力を促すことを確認。
  it('surfaces a list fetch failure and asks for the URL', async () => {
    workspaceGitHubPullRequests.mockRejectedValue(new Error('boom'));
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    // The cwd-less arm shares this message but never fetches; asserting the
    // fetch happened pins that the failure arm (not the cwd-less short-circuit)
    // produced the alert.
    // 日本語
    // cwd を持たない分岐も同じメッセージを出すが、そちらは取得を行わない。取得が行われたことを
    // 検証することで、アラートを出したのが（cwd なしの早期リターンではなく）失敗分岐であることを固定する。
    expect(workspaceGitHubPullRequests).toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'full PR URL',
    );
  });

  // 【補足】失敗時も resolving 状態が解除され、フォームが再び使えることを確認。
  it('resets the resolving state on the failure arm so the form is usable again', async () => {
    workspaceGitHubPullRequests.mockRejectedValue(new Error('boom'));
    await render();
    await type('16865');
    await submit();
    // The finally must clear resolving; otherwise the input stays disabled
    // and the user cannot retry.
    // 日本語
    // finally で resolving を解除しなければならない。そうしないと入力欄が無効のままになり、再試行できない。
    expect(input().disabled).toBe(false);
  });

  // 【補足】成功（一覧取得は成功したが該当なし）の分岐でも resolving が解除されることを確認。
  it('resets the resolving state on the success arm so the form is usable again', async () => {
    await render();
    await type('42'); // resolves, but not in the open list （解決はするが open な PR 一覧に無い番号）
    await submit();
    expect(input().disabled).toBe(false);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      '#42',
    );
  });

  // 【補足】git リポジトリでないワークスペース（available: false）は「番号が無い」ではなく「利用不可」と報告することを確認。
  it('reports a non-git workspace as unavailable, not as a missing number', async () => {
    workspaceGitHubPullRequests.mockResolvedValue({
      ...LIST_RESPONSE,
      available: false,
      pullRequests: [],
    });
    const { onSubmit } = await render();
    await type('42');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'not a git repository',
    );
  });

  // 【補足】cwd を持たない旧（legacy）セッションでは一覧解決をまったく行わない（workspaceByCwd も呼ばない）ことを確認。
  it('skips list resolution entirely for a cwd-less legacy session', async () => {
    const { onSubmit } = await render({ workspaceCwd: '' });
    await type('16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(workspaceByCwd).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'full PR URL',
    );
  });

  // 【補足】PR として解釈できない入力は取得を行わずに拒否することを確認。
  it('rejects invalid input without fetching', async () => {
    const { onSubmit } = await render();
    await type('not-a-pr');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  // 【補足】Number.MAX_SAFE_INTEGER を超える番号の URL を拒否することを確認（精度落ちで別番号になるのを防ぐ）。
  it('rejects a URL whose number is not a safe integer', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/o/r/pull/99999999999999999999');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  // 【補足】セキュリティ: URL に埋め込まれた認証情報（トークン）を送信データから除去することを確認。
  it('strips URL credentials from the submitted payload', async () => {
    const { onSubmit } = await render();
    await type(
      'https://x-access-token:ghs_abc123@github.com/QwenLM/qwen-code/pull/16865',
    );
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/QwenLM/qwen-code/pull/16865',
    });
  });

  // 【補足】core 側の正規化（canonicalizer）と同じく、大文字の /PULL/ を拒否することを確認（クライアントとサーバーで判定を一致させる）。
  it('rejects an uppercase /PULL/ spelling like the core canonicalizer', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/QwenLM/qwen-code/PULL/16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  // 【補足】daemon が gh CLI 未導入（github_cli_unavailable）を返したら、インストール・ログイン手順を案内することを確認。
  it('surfaces install guidance when the daemon reports gh unavailable', async () => {
    workspaceGitHubPullRequests.mockRejectedValue({
      body: { code: 'github_cli_unavailable' },
    });
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'gh auth login',
    );
  });

  // 【補足】busy（親側で書き込み中）のときは daemon のエラーを表示し、入力を無効化して送信を止めることを確認。
  it('shows the daemon error and blocks a typed submission while busy', async () => {
    const { onSubmit } = await render({ busy: true, error: 'daemon says no' });
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    expect(input().disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'daemon says no',
    );
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】入力が空の間は送信ボタンが無効であることを確認。
  it('disables the submit button while the input is empty', async () => {
    // The !value.trim() arm of the disabled computation: an empty input must
    // not offer a submit. Removing that arm reds this test.
    // 日本語
    // disabled 計算のうち !value.trim() の分岐: 空の入力では送信を提示してはならない。この分岐を消すとこのテストが失敗する。
    await render();
    const submitButton = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    expect(submitButton).not.toBeNull();
    expect(submitButton!.disabled).toBe(true);
    await type('16865');
    expect(submitButton!.disabled).toBe(false);
  });

  // 【補足】一覧の解決中はフォームに aria-busy="true" が付くことを確認。Promise を手動解決して途中状態を観測する。
  it('marks the form aria-busy while the list resolves', async () => {
    // The resolving half of aria-busy (the busy half is pinned above): a slow
    // list fetch must convey the in-flight state. Removing resolving from the
    // aria-busy expression reds this test.
    // 日本語
    // aria-busy のうち resolving 側（busy 側は上で固定済み）: 遅い一覧取得の間は処理中であることを伝えなければならない。
    // aria-busy の式から resolving を外すとこのテストが失敗する。
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    await render();
    await type('16865');
    expect(input().form!.getAttribute('aria-busy')).toBe('false');
    await submit();
    expect(input().form!.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(input().form!.getAttribute('aria-busy')).toBe('false');
  });

  // 【補足】親から渡された古いエラーより、新しいローカル検証エラーを優先表示することを確認。
  it('prefers a fresh local validation error over the stale host error', async () => {
    await render({ error: 'daemon says no' });
    await type('not-a-pr');
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Enter a PR number or a full PR URL.',
    );
  });

  // 【補足】入力が変わればローカルエラーが消えることを確認。
  it('clears the local error when the input changes', async () => {
    await render();
    await type('42');
    await submit();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】解決中の二重送信で、取得も onSubmit も 1 回だけになることを確認。
  it('issues one fetch and one submit for a double submit while resolving', async () => {
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    const { onSubmit } = await render();
    await type('16865');
    await submit();
    // The form guard must absorb the second submit while the list is in
    // flight (the cache is still empty at this point).
    // 日本語
    // 一覧取得の最中（この時点ではキャッシュはまだ空）の 2 回目の送信は、フォームのガードが吸収しなければならない。
    await submit();
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  // 【補足】解決中に親がダイアログをアンマウントしたら、後から解決しても onSubmit しないことを確認（アンマウント後の副作用防止）。
  it('does not submit an in-flight resolution after the parent unmounts the dialog', async () => {
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <BindSessionPrDialog
            workspaceCwd="/repo"
            busy={false}
            onSubmit={onSubmit}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    await type('16865');
    await submit();
    // The parent unmounts the dialog while the list request is in flight.
    // 日本語
    // 一覧リクエストの最中に親がダイアログをアンマウントする。
    await act(async () => {
      root.render(<I18nProvider language="en">{null}</I18nProvider>);
    });
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】解決中でも Cancel が押せる（モーダルに閉じ込めない）ことと、閉じた後に解決しても送信しないことを確認。
  it('keeps the dialog dismissible while the list resolves', async () => {
    let resolveList!: (value: typeof LIST_RESPONSE) => void;
    workspaceGitHubPullRequests.mockReturnValue(
      new Promise<typeof LIST_RESPONSE>((resolve) => {
        resolveList = resolve;
      }),
    );
    const { onClose, onSubmit } = await render();
    await type('16865');
    await submit();
    // No modal trap: Cancel stays enabled during a slow list fetch.
    // 日本語
    // モーダルに閉じ込めない: 遅い一覧取得の間も Cancel は有効なまま。
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    expect(cancel).not.toBeUndefined();
    expect(cancel!.disabled).toBe(false);
    act(() => cancel!.click());
    expect(onClose).toHaveBeenCalled();
    // The parent unmounts on close; the in-flight resolution must not submit
    // the cancelled dialog (the aliveRef guard), not merely stay dismissible.
    // 日本語
    // 親は close でアンマウントする。単に閉じられるだけでなく、進行中の解決がキャンセル済みの
    // ダイアログを送信してはならない（aliveRef によるガード）。
    await act(async () => {
      root.render(<I18nProvider language="en">{null}</I18nProvider>);
    });
    await act(async () => {
      resolveList(LIST_RESPONSE);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】紐づけの書き込み中（busy）も aria-busy="true" で、Cancel は有効なままであることを確認。
  it('marks the form busy and keeps Cancel enabled during the bind write', async () => {
    const { onClose } = await render({ busy: true });
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    expect(input().form!.getAttribute('aria-busy')).toBe('true');
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    expect(cancel!.disabled).toBe(false);
    act(() => cancel!.click());
    expect(onClose).toHaveBeenCalled();
  });

  // 【補足】IME（日本語入力など）の変換確定の Enter（isComposing: true）では送信せず、既定動作を抑止することを確認。
  it('does not submit an IME confirmation Enter', async () => {
    const { onSubmit } = await render();
    await type('16865');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      input().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】IME でない通常の Enter は抑止されず、送信へ進むことを確認（IME ガードの反対側）。
  it('lets a plain Enter through to submit (the other side of the IME guard)', async () => {
    const { onSubmit } = await render();
    await type('https://github.com/QwenLM/qwen-code/pull/16865');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      input().dispatchEvent(event);
    });
    // A non-IME Enter must not be prevented, so the form's native submit
    // proceeds; the IME test pins the prevented side, this pins the allowed side.
    // 日本語
    // IME でない Enter は抑止してはならず、フォーム本来の submit が進む。IME のテストが抑止側を、
    // このテストが許可側を固定する。
    expect(event.defaultPrevented).toBe(false);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/QwenLM/qwen-code/pull/16865',
    });
  });

  // 【補足】isComposing ではなく古い keyCode 229 で変換中を示す IME の Enter も送信しないことを確認。
  it('does not submit an Enter reported via the legacy keyCode 229 IME arm', async () => {
    // Some IMEs flag composition with keyCode 229 rather than isComposing;
    // the guard's second disjunct must catch it. Removing that disjunct reds
    // this test.
    // 日本語
    // 一部の IME は isComposing ではなく keyCode 229 で変換中を示す。ガードの 2 つ目の条件（OR の右辺）が
    // それを捕捉しなければならない。その条件を消すとこのテストが失敗する。
    const { onSubmit } = await render();
    await type('16865');
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    await act(async () => {
      input().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
