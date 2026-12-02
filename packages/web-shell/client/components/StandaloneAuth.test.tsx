// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StandaloneAuth } from './StandaloneAuth';
import AppStyles from '../App.module.css';
import { getDaemonToken, persistDaemonToken } from '../config/daemon';
import { confirmDaemonTarget, isKnownDaemonTarget } from '../config/daemon';
import type { WebShellLanguage } from '../i18n';
import type { WebShellTheme } from '../themeContext';

// 【補足】このファイルの役割: StandaloneAuth.tsx（スタンドアロン版 Web Shell の起動時に出る認証ゲート画面）の
// 単体テスト。fetch をスタブして、デーモン（qwen serve）の GET /capabilities への疎通確認（probe）が
// 返すステータス（200 / 401 / 403 / 429 / 5xx / ネットワークエラー / タイムアウト）ごとに、
// 表示文言・トークン入力欄・自動再試行（Retry-After の解釈と上下限）・トークン保存
// （config/daemon.ts。sessionStorage にタブ単位で保存）が正しいかを検証する。
// 併せて、QR ペアリング失敗時・未確認の接続先・不正なアドレス・HTTPS ページからの混在コンテンツ
// （mixed content）など、トークン漏えいや誤誘導を防ぐためのセキュリティ上の挙動も確認する。
// 偽タイマー（vi.useFakeTimers）で再試行の待ち時間を進めて検証するテストが多い。

// 【補足】各テストで新しいコンテナと React ルートを作り、終了時にアンマウント・スタブ解除・
// 偽タイマー解除・ストレージ消去・URL の初期化を行って、テスト間の状態漏れを防ぐ。
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});
// 【補足】StandaloneAuth を描画するヘルパー。引数は順にコンポーネントの props に対応する
// （initialToken=起動時のトークン、invalidTarget=接続先アドレスが不正、initialAddress=入力欄の初期値、
// onChangeTarget=接続先切替のコールバック、pairingFailed=QR ペアリング失敗）。
// 認証成功時は children(token) が呼ばれ「Connected <token>」と表示されるので、それで成功を判定する。
async function mount(
  initialToken?: string,
  language?: WebShellLanguage,
  theme?: WebShellTheme,
  invalidTarget?: boolean,
  initialAddress?: string,
  onChangeTarget?: (
    daemonOrigin: string,
    token?: string,
    options?: {
      continueFlow?: 'workspace' | 'connection';
    },
  ) => boolean | void,
  pairingFailed?: boolean,
) {
  await act(async () =>
    root.render(
      <StandaloneAuth
        baseUrl="http://daemon.test"
        initialToken={initialToken}
        language={language}
        theme={theme}
        invalidTarget={invalidTarget}
        initialAddress={initialAddress}
        onChangeTarget={onChangeTarget}
        pairingFailed={pairingFailed}
      >
        {(token) => <p>Connected {token}</p>}
      </StandaloneAuth>,
    ),
  );
}

// 【補足】QR ペアリングに失敗した状態で開いた場合: 自動では probe せず（fetch 0 回）、
// 「新しい QR コードをスキャンして」という案内とトークン入力欄（フォーカス付き）を出し、
// ボタンは「再試行」ではなく「接続」で押せる状態であること。手動で接続すれば probe して成功すること。
it('shows a recoverable pairing failure without probing or caching the invitation', async () => {
  vi.stubGlobal('fetch', vi.fn());
  await act(async () =>
    root.render(
      <StandaloneAuth
        baseUrl="http://daemon.test"
        pairingFailed
        language="zh-CN"
      >
        {() => <p>Connected</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('请扫描新的二维码');
  expect(fetch).not.toHaveBeenCalled();
  expect(tokenInput()).not.toBeNull();
  // Entering a token is the pending step on the rescan screen: the field owns
  // focus, and the button offers a first Connect — not a Retry of a probe
  // that never ran — and is enabled although no probe is in flight.
  //
  // 日本語
  // 再スキャン画面で次にやるべきことはトークンの入力なので、入力欄がフォーカスを持つ。ボタンは
  // （一度も実行していない probe の）「再試行」ではなく最初の「接続」を示し、probe 実行中でなくても押せる。
  expect(document.activeElement).toBe(tokenInput());
  expect(submitButton().textContent).toBe('连接');
  expect(submitButton().disabled).toBe(false);

  // Recovery is the point of the `attempt === 0` escape hatch: a manual
  // Connect after a failed pairing must issue the probe.
  //
  // 日本語
  // `attempt === 0` という抜け道の目的は復旧にある。ペアリング失敗後に手動で「接続」したら、
  // 必ず probe を発行しなければならない。
  vi.mocked(fetch).mockResolvedValue(stubResponse({ status: 200 }));
  await act(submitForm);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
  expect(container.textContent).toContain('Connected');
});

// 【補足】ペアリング失敗後、トークン空のまま送信して 401 になっても、案内は「QR を再スキャン」のまま
// （スマートフォン利用者には実行できない「端末のトークンを入力」の文言に変えない）こと。
it('keeps the rescan copy when an empty submit is rejected after a failed pairing', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(container.textContent).toContain('Scan a fresh QR code');

  await act(submitForm);

  // The empty submit's 401 must not swap the rescan instruction for the
  // terminal-token copy a phone user cannot act on.
  //
  // 日本語
  // 空送信で返った 401 によって、再スキャンの指示を、スマートフォン利用者には対応できない
  // 「端末のトークンを入力」の文言に差し替えてはならない。
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Scan a fresh QR code');
  expect(container.textContent).not.toContain(
    'Enter the bearer token from the server’s remote connection settings or startup output.',
  );
});

// 【補足】ペアリング失敗後でも、手入力したトークンが 401 で拒否されたら「トークンが無効」と表示し、
// 入力値は消さずに編集可能なまま残すこと。
// 【補足】Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set を直接呼ぶのは、
// React の制御コンポーネントが内部で値の変化を追跡しているため。input.value = ... と書くと React が
// 変化を検知せず onChange が発火しないので、ネイティブの setter で値を入れてから input イベントを送る。
it('keeps the token copy when a hand-typed token is rejected after a failed pairing', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'typo-token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);

  // A rejected hand-typed credential is a token problem, not a QR problem:
  // the rescan copy belongs to the boot credential the screen started with,
  // and the rejected value stays editable.
  //
  // 日本語
  // 手入力した認証情報が拒否されたのはトークンの問題であって QR の問題ではない。再スキャンの文言は
  // 画面が開始時に持っていた起動時の認証情報に対するものであり、拒否された値は編集可能なまま残す。
  expect(container.textContent).toContain('Invalid or expired token');
  expect(container.textContent).not.toContain('Pairing failed');
  expect(tokenInput().value).toBe('typo-token');
});

// The untrusted-target warning is the stronger state: an attacker-supplied
// pairing fragment must not replace it with copy that asks for a token.
//
// 日本語
// 信頼されていない接続先の警告の方が優先度の高い状態である。攻撃者が仕込んだペアリング用の
// URL フラグメントによって、その警告をトークン入力を求める文言に置き換えさせてはならない。
// 【補足】未確認の接続先（unconfirmedTarget）では、利用者が判断するまで fetch もフォーカスもしないことを確認する。
it('warns about an unconfirmed target even when pairing failed', async () => {
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await act(async () =>
    root.render(
      <StandaloneAuth
        baseUrl="http://daemon.test"
        unconfirmedTarget
        pairingFailed
      >
        {(token) => <p>Connected {token}</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('has not connected to before');
  expect(container.textContent).not.toContain('Pairing failed');
  // The trust decision is pending, so no field may pre-commit focus.
  // （信頼するかどうかの判断が保留中なので、どの入力欄も先にフォーカスを取ってはならない。）
  expect(document.activeElement).not.toBe(tokenInput());
  expect(document.activeElement).not.toBe(addressInput());
  expect(fetch).not.toHaveBeenCalled();
});
// 【補足】fetch の戻り値として使う最小限の Response 風オブジェクトを作る。
// retryAfter を渡すと Retry-After ヘッダーを付け、body が無い場合の json() は例外を投げる。
function stubResponse({
  status,
  retryAfter,
  body,
}: {
  status: number;
  retryAfter?: string;
  body?: unknown;
}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}),
    json: async () => {
      if (body === undefined) throw new Error('no body');
      return body;
    },
  };
}
/** A fetch that only ever settles when the probe's own signal aborts it. （probe 自身の AbortSignal で中断されたときにだけ決着する fetch。応答が返ってこないデーモンを再現する） */
function hangingFetch() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('The user aborted a request.')),
        );
      }),
  );
}
// 【補足】画面上の要素を取り出す小さなヘルパー群（送信ボタン・アドレス入力欄・トークン入力欄）。
function submitButton() {
  return container.querySelector('button')!;
}
function addressInput() {
  return container.querySelector<HTMLInputElement>('#daemon-address')!;
}
function tokenInput() {
  return container.querySelector<HTMLInputElement>('#daemon-bearer-token')!;
}
// Rendered outside the form, so it is the button whose label is copy.local.
// （フォームの外に描画されるので、ラベルが copy.local の文言であるボタンとして探す。）
function localButton() {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Return to local workspaces',
  )!;
}
// 【補足】フォームの submit イベントを直接発火して送信を再現する。
async function submitForm() {
  container
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}
// 【補足】起動時トークンが 401 → 入力欄（type=password）に正しいトークンを入れて再送 → 200 で本体を表示。
// トークンは sessionStorage（タブ単位）にだけ保存され、localStorage の「リモート接続一覧」は作らないこと、
// 2 回目の fetch に Authorization: Bearer ヘッダーが付くことを確認する。
it('retries with the typed token, stores it per tab, and creates no connection', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount('wrong');
  expect(container.textContent).toContain('Invalid or expired');
  expect(tokenInput().type).toBe('password');
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'good');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(container.textContent).toContain('Connected good');
  expect(getDaemonToken('http://daemon.test')).toBe('good');
  expect(sessionStorage.getItem('qwen-daemon-token:http://daemon.test')).toBe(
    'good',
  );
  expect(localStorage.getItem('qwen-remote-connections')).toBeNull();
  expect(new Headers(fetch.mock.calls[1][1].headers)).toEqual(
    new Headers({
      Authorization: 'Bearer good',
    }),
  );
});
// 【補足】保存済みトークンが拒否された後、トークン無しで送信して成功した（ループバック等で認証不要）場合、
// 古いトークンを保存から消すこと。
it('clears a rejected stored token after tokenless access succeeds', async () => {
  persistDaemonToken('wrong', 'http://daemon.test');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(stubResponse({ status: 401 }))
      .mockResolvedValueOnce(stubResponse({ status: 200 })),
  );
  await mount('wrong');
  await act(submitForm);
  expect(container.textContent).toContain('Connected');
  expect(getDaemonToken('http://daemon.test')).toBeUndefined();
});
// 【補足】接続先アドレスが不正なときは「Invalid daemon address」を出し、どのデーモンにも fetch しないこと。
// フォームに noValidate が付いていることも確認する（理由は下のコメント）。
it('reports an invalid daemon target without contacting another daemon', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(undefined, undefined, undefined, true, 'not-a-url');
  expect(container.textContent).toContain('Invalid daemon address');
  expect(container.querySelector('form')).not.toBeNull();
  // `type="url"` plus an un-opted-out form would let native constraint
  // validation swallow the submit for a bare `IP:port`, so the copy above is
  // unreachable in a real browser unless noValidate is set.
  //
  // 日本語
  // `type="url"` の入力欄と、ブラウザ標準の検証を無効化していないフォームの組み合わせだと、
  // `IP:port` だけの入力では標準の制約検証が送信を握りつぶしてしまう。そのため noValidate を
  // 付けない限り、実際のブラウザでは上の文言に到達できない。
  expect(container.querySelector('form')!.noValidate).toBe(true);
  expect(addressInput().value).toBe('not-a-url');
  expect(fetch).not.toHaveBeenCalled();
});

// 【補足】アドレス不正とペアリング失敗が同時の場合、修正すべきアドレス欄にフォーカスすること。
it('focuses the address field for an invalid target even when pairing failed', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    undefined,
    undefined,
    undefined,
    true,
    'not-a-url',
    undefined,
    true,
  );
  expect(container.textContent).toContain('Invalid daemon address');
  // The copy asks for a corrected address; the later token-field autoFocus
  // must not win over the address field's.
  // （文言は修正したアドレスを求めているので、後に描画されるトークン欄の autoFocus がアドレス欄に勝ってはならない。）
  expect(document.activeElement).toBe(addressInput());
  expect(fetch).not.toHaveBeenCalled();
});
// 【補足】不正なアドレスをフォームで正しいもの＋トークンに直して送信すると、fetch はせず
// onChangeTarget（末尾スラッシュを除いたオリジン、トークン）で接続先の切替を親に依頼すること。
it('lets an invalid target be replaced from the connection form', async () => {
  const fetch = vi.fn();
  const onChangeTarget = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    undefined,
    undefined,
    undefined,
    true,
    'not-a-url',
    onChangeTarget,
  );
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), 'http://remote.example:4170/');
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(tokenInput(), 'remote-token');
    tokenInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'http://remote.example:4170',
    'remote-token',
  );
  expect(fetch).not.toHaveBeenCalled();
});
// 【補足】URL に ?addRemoteWorkspace=browse（リモートワークスペース追加の途中）が付いている場合、
// キャンセル用の案内を出し、接続先を直したときに continueFlow: 'workspace' を引き継ぐこと。
it('preserves remote-add continuation when correcting the daemon target', async () => {
  window.history.replaceState(null, '', '/?addRemoteWorkspace=browse');
  vi.stubGlobal('fetch', hangingFetch());
  const onChangeTarget = vi.fn();
  await mount(
    undefined,
    undefined,
    undefined,
    false,
    'http://replacement.example:4170',
    onChangeTarget,
  );

  expect(container.textContent).toContain('Cancel adding workspace');
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'http://replacement.example:4170',
    undefined,
    { continueFlow: 'workspace' },
  );
});
// 【補足】同様に ?addRemoteConnection=verify（接続追加の検証中）なら continueFlow: 'connection' を引き継ぐこと。
it('preserves connection-add verification when correcting the daemon target', async () => {
  window.history.replaceState(null, '', '/?addRemoteConnection=verify');
  vi.stubGlobal('fetch', hangingFetch());
  const onChangeTarget = vi.fn();
  await mount(
    undefined,
    undefined,
    undefined,
    false,
    'http://replacement.example:4170',
    onChangeTarget,
  );

  expect(container.textContent).toContain('Cancel adding connection');
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'http://replacement.example:4170',
    undefined,
    { continueFlow: 'connection' },
  );
});
// 【補足】このブラウザが初めて接続するデーモンでは、接続先アドレスと「トークンは上のアドレスに送られる」
// 旨の警告を出し、利用者が「Connect」を押すまで fetch しないこと。押したら probe して成功する。
it('asks before probing a daemon this browser has not connected to', async () => {
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await act(async () =>
    root.render(
      <StandaloneAuth baseUrl="http://daemon.test" unconfirmedTarget>
        {(token) => <p>Connected {token}</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('has not connected to before');
  expect(container.textContent).toContain('http://daemon.test');
  expect(container.textContent).toContain('sent to the address shown above');
  expect(submitButton().textContent).toBe('Connect');
  expect(submitButton().disabled).toBe(false);
  expect(fetch).not.toHaveBeenCalled();

  await act(submitForm);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
  expect(container.textContent).toContain('Connected');
});
// 【補足】起動時 probe がネットワークエラーで失敗した後、アドレス欄を編集したら、旧接続先への
// 自動再試行を中止（AbortSignal が aborted）し、「Connection paused」と新アドレスを表示すること。
// 旧接続先のトークンや確認済みフラグを新しい接続先へ持ち越さず、送信時は onChangeTarget に
// トークン無しで切替を依頼する（fetch は増えない）。
it('retires the old target on address editing after a failed probe', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('Failed to fetch'))
    .mockResolvedValue(stubResponse({ status: 200 }));
  const onChangeTarget = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    'boot-secret',
    undefined,
    undefined,
    undefined,
    undefined,
    onChangeTarget,
  );
  const signal = fetch.mock.calls[0][1].signal as AbortSignal;
  // The rejected first probe reveals the form, so the operator can edit the
  // address before the automatic retry fires.
  // （最初の probe が失敗するとフォームが表示されるので、自動再試行が走る前に操作者がアドレスを編集できる。）
  expect(container.querySelector('form')).not.toBeNull();

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), window.location.origin);
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(12_000);
  });

  expect(signal.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Connection paused');
  expect(container.textContent).toContain(window.location.origin);
  expect(container.textContent).not.toContain('Connected boot-secret');
  expect(tokenInput().value).toBe('');
  expect(
    sessionStorage.getItem('qwen-daemon-token:http://daemon.test'),
  ).toBeNull();
  expect(sessionStorage.getItem('qwen-daemon-target-confirmed')).toBeNull();
  expect(onChangeTarget).not.toHaveBeenCalled();

  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    window.location.origin,
    undefined,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
// "Return to local workspaces" retires the target exactly the way editing the
// address does, so it has to retire the probe loop too: assigning a new URL does
// not stop the JS event loop, and the document stays live until the navigation
// commits. A retry firing inside that window re-probes the daemon being left —
// carrying its stored bearer token — and can mount the whole app on it.
//
// 日本語
// 「ローカルのワークスペースに戻る」は、アドレス編集とまったく同じように接続先を退役させるので、
// probe のループも止めなければならない。新しい URL を代入しても JS のイベントループは止まらず、
// ページ遷移が確定するまで文書は生きている。その間に再試行が走ると、離れようとしているデーモンを
// （保存済みのベアラートークン付きで）再び probe し、アプリ全体をそこにマウントしかねない。
it('retires the probe loop when returning to local workspaces', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('Failed to fetch'))
    .mockResolvedValue(stubResponse({ status: 200 }));
  const onChangeTarget = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    'boot-secret',
    undefined,
    undefined,
    undefined,
    undefined,
    onChangeTarget,
  );
  const signal = fetch.mock.calls[0][1].signal as AbortSignal;
  // The boot probe rejected, so a retry is queued against the target being left.
  // （起動時の probe が失敗したので、離れようとしている接続先に対する再試行が予約されている。）
  expect(fetch).toHaveBeenCalledTimes(1);

  await act(async () => {
    localButton().click();
  });
  await act(async () => {
    vi.advanceTimersByTime(12_000);
  });

  expect(signal.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onChangeTarget).toHaveBeenCalledWith(window.location.origin);
  expect(container.textContent).not.toContain('Connected boot-secret');
});
// 【補足】403 は認証失敗（401）ではなく、ホストのアクセスポリシーによる拒否として案内すること。
it('distinguishes policy rejection from authentication failure', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 403 })),
  );
  await mount();
  expect(container.textContent).toContain('HTTP 403');
  expect(container.textContent).toContain('Host policy');
  expect(addressInput().value).toBe('http://daemon.test');
});
// 【補足】トークン無しで 200 が返る（ループバック接続で認証不要）なら、そのまま本体を表示すること。
it('keeps tokenless loopback access working', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 200 })),
  );
  await mount();
  expect(container.textContent).toBe('Connected ');
});
// 【補足】デスクトップ版（Tauri。window.__TAURI__ がある）で起動時トークンを検証している間は、
// 「Connecting」だけを出し、ログインフォームを一瞬表示しない（ちらつき防止）こと。
it('holds back the credential form while the desktop verifies its boot token', async () => {
  vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount('boot-secret');
  // The desktop hands the gate a fresh token on the URL; painting the form
  // for that first round trip flashes a login screen at startup.
  // （デスクトップ版は URL で新しいトークンを渡してくる。最初の往復の間にフォームを描くと、起動時にログイン画面がちらつく。）
  expect(container.textContent).toContain('Connecting');
  expect(container.querySelector('form')).toBeNull();
  expect(tokenInput()).toBeNull();
  expect(addressInput()).toBeNull();
});

// 【補足】ブラウザ版でも、起動時トークンの probe 中はフォームを出さないこと。
it('holds back the credential form during a browser boot probe', async () => {
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount('boot-secret');
  expect(container.textContent).toContain('Connecting');
  expect(container.querySelector('form')).toBeNull();
  expect(tokenInput()).toBeNull();
  expect(addressInput()).toBeNull();
});

// 【補足】デスクトップ版の起動時トークンが 401 で拒否されたら、フォームを出し、入力欄は空にすること。
it('reveals the credential form when the desktop boot token is rejected', async () => {
  vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('stale');
  expect(container.textContent).toContain('Invalid or expired token');
  expect(container.querySelector('form')).not.toBeNull();
  expect(tokenInput().value).toBe('');
});

// 【補足】応答しない probe は 10 秒（PROBE_TIMEOUT_MS）でタイムアウトし、「デーモンに到達できない」と
// 表示してボタンを押せるようにし、さらに 2 秒（RETRY_DELAY_MS）後に自動で再 probe すること。
it('times out a hung probe and re-probes without a click', async () => {
  vi.useFakeTimers();
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(9_000);
  });
  expect(container.textContent).toContain('Connecting');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(container.textContent).toContain('Cannot reach the daemon');
  expect(submitButton().disabled).toBe(false);
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});
// 【補足】probe 実行中に利用者が再送信したら、前の probe を中断して新しい probe を出すこと。
it('aborts the in-flight probe when the user submits again', async () => {
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount();
  const first = fetch.mock.calls[0]?.[1]?.signal as AbortSignal;
  await act(submitForm);
  expect(first.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  // The superseded probe must not report its own abort as a failure.
  // （置き換えられた probe が、自身の中断を失敗として報告してはならない。）
  expect(container.textContent).toContain('Connecting');
});
// 【補足】503 + Retry-After: 1（デーモンが起動途中のコールドスタート）なら「Daemon is starting」を出し、
// 1 秒ごとに再試行して 200 になったら本体を表示すること。
it('waits out a cold start advertised by Retry-After', async () => {
  vi.useFakeTimers();
  const cold = stubResponse({ status: 503, retryAfter: '1' });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(cold)
    .mockResolvedValueOnce(cold)
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  // Still cold: the scheduled retry keeps going until the daemon answers.
  // （まだ起動中: デーモンが応答するまで、予約された再試行が続く。）
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('Daemon is starting');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe('Connected ');
});
// 【補足】503 でも body.code が daemon_runtime_failed なら恒久的な起動失敗として表示し、再試行しないこと。
it('reports a permanent startup failure and stops probing', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(
    stubResponse({
      status: 503,
      body: { code: 'daemon_runtime_failed', error: 'boom' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon failed to start. boom');
  expect(submitButton().disabled).toBe(false);
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
// 【補足】ネットワークエラーの後は 2 秒後に自動で再 probe すること。
it('re-probes by itself after a network error', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('Failed to fetch'))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Cannot reach the daemon');
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(container.textContent).toBe('Connected ');
});
// 【補足】簡体字中国語（zh-CN）・繁体字中国語（zh-TW）での 401 時の文言と、トークン取扱いの注意文の確認。
it('renders the zh-CN copy for an invalid token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('wrong', 'zh-CN');
  expect(container.textContent).toContain('连接到 Qwen Code');
  expect(container.textContent).toContain('令牌无效或已过期');
  expect(container.textContent).not.toContain('Invalid or expired');
  // The token-safety hint is the only in-UI warning distinguishing the real
  // gate from a look-alike page; pin it per language.
  // （トークンの安全に関する注意書きは、本物のゲートと偽物のページを見分ける UI 上唯一の警告なので、言語ごとに固定して確認する。）
  expect(container.textContent).toContain('完整访问权限');
});

it('renders the zh-TW copy for an invalid token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('wrong', 'zh-TW');
  expect(container.textContent).toContain('連線到 Qwen Code');
  expect(container.textContent).toContain('令牌無效或已過期');
  expect(container.textContent).not.toContain('Invalid or expired');
  expect(container.textContent).toContain('完整訪問權限');
});

// 【補足】probe 先が <baseUrl>/capabilities であること。
it('probes the daemon capabilities endpoint', async () => {
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(fetch.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
});

// 【補足】一般的な 5xx（500）は「準備中、再試行中」として 2 秒後に自動再試行すること。
it('auto-retries a generic 5xx and then mounts', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 500 }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is not ready. Retrying…');
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(container.textContent).toBe('Connected ');
});

// 【補足】429（レート制限）では Retry-After に従うが、「起動中」とは表示しないこと。
it('honors Retry-After on rate limiting without claiming a cold start', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 429, retryAfter: '1' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is not ready. Retrying…');
  expect(container.textContent).not.toContain('Daemon is starting…');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(container.textContent).toBe('Connected ');
});

// 【補足】以下は Retry-After ヘッダーの解釈のテスト群。秒数だけでなく HTTP 日付形式も受け付け、
// 待ち時間は最小 1 秒・最大 30 秒（MAX_RETRY_DELAY_MS）に丸め、解釈できない値なら既定の 2 秒にする。
it('parses an HTTP-date Retry-After', async () => {
  vi.useFakeTimers();
  const when = new Date(Date.now() + 1_000).toUTCString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: when }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting…');
  await act(async () => {
    vi.advanceTimersByTime(1_500);
  });
  expect(container.textContent).toBe('Connected ');
});

// 【補足】Retry-After: 3600（1 時間）は上限 30 秒に丸められ、29 秒時点ではまだ再試行せず 30 秒で再試行すること。
it('clamps an outsized Retry-After to the retry ceiling', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: '3600' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting…');
  await act(async () => {
    vi.advanceTimersByTime(29_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

// 【補足】Retry-After: 0 は最小 1 秒に引き上げられ、999ms では再試行せず 1000ms で再試行すること（即時の連打防止）。
it('floors a zero Retry-After at one second', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: '0' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(999);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

// 【補足】過去の日時を指す Retry-After も最小 1 秒待ってから再試行すること。
it('floors an already-past HTTP-date Retry-After', async () => {
  vi.useFakeTimers();
  const past = new Date(Date.now() - 60_000).toUTCString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: past }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

// 【補足】解釈できない Retry-After（'soon'）は無視し、既定の 2 秒（RETRY_DELAY_MS）で再試行すること。
it('falls back to the fixed delay for an unparsable Retry-After', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: 'soon' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(1_999);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

// 【補足】トークン入力フォームが出たら送信ボタンは押せる状態で、「デーモンへの完全なアクセス権を与える」旨の注意を出すこと。
it('leaves the submit button enabled once the token form is up', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();
  expect(tokenInput()).not.toBeNull();
  expect(submitButton().disabled).toBe(false);
  expect(container.textContent).toContain('grants full access to the daemon');
});

// 【補足】再送信で probe が始まったら、スクリーンリーダー向けのライブリージョン（role=status）を
// 古い 401 の文言から「Connecting」に切り替えること。
it('resets the live region when a retry probe starts', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockImplementation(hangingFetch());
  vi.stubGlobal('fetch', fetch);
  await mount('wrong');
  expect(container.textContent).toContain('Invalid or expired');
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'good');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  // The operator must see the submit accepted, not the stale 401 copy, for
  // the whole in-flight probe.
  // （probe 実行中はずっと、古い 401 の文言ではなく、送信が受け付けられたことが操作者に見えなければならない。）
  const live = container.querySelector('[role="status"]');
  expect(live?.textContent).toContain('Connecting');
  expect(live?.textContent).not.toContain('Invalid or expired');
});

// 【補足】手入力したトークンが拒否されても、入力値は消さずに残すこと（打ち間違いを直せるように）。
it('keeps a manually typed token after a rejected submit', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockResolvedValueOnce(stubResponse({ status: 401 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'typo-token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(container.textContent).toContain('Invalid or expired');
  // Only a rejected initial credential is cleared; a typo the operator just
  // made must stay editable instead of vanishing behind the masked input.
  // （消すのは拒否された初期の認証情報だけ。操作者が今入力した打ち間違いは、伏せ字の入力欄の陰で消えずに編集可能なまま残す。）
  expect(tokenInput().value).toBe('typo-token');
});

// 【補足】503 でも daemon_runtime_failed 以外のコードなら一時的な失敗として再試行すること。
it('treats a bare 503 without the failure code as transient', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, body: { code: 'x' } }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

// 【補足】拒否された保存済みトークンは入力欄に事前入力しない（伏せ字のまま残すと原因が分からないため【推測】）。
it('clears a rejected stored credential instead of pre-filling it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('stale-token');
  expect(container.querySelector('input[type="password"]')?.value).toBe('');
  expect(container.textContent).toContain('Invalid or expired');
});

// 【補足】503 で自動再試行を待っている間に利用者が新しいトークンを入力した場合、自動再試行は
// 起動時のトークン（stale-token）で行われ、その 401 によって入力中の値が消されないこと。
it('keeps a token typed during an automatic retry when that retry is rejected', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503 }))
    .mockResolvedValueOnce(stubResponse({ status: 401 }));
  vi.stubGlobal('fetch', fetch);
  await mount('stale-token');
  // A transient 503 arms a retry and leaves the field editable for the whole
  // window, so the operator can type before the next probe settles.
  // （一時的な 503 は再試行を予約し、その間ずっと入力欄を編集可能にしておくので、次の probe が決着する前に操作者が入力できる。）
  expect(fetch).toHaveBeenCalledTimes(1);
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'fresh-token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  // The retry re-probes the credential the gate started with, so the 401 is a
  // verdict about that one — never about the value just typed.
  // （再試行はゲートが開始時に持っていた認証情報で probe し直すので、401 はその情報に対する判定であり、今入力された値に対するものではない。）
  for (const call of fetch.mock.calls) {
    expect(new Headers((call[1] as RequestInit).headers)).toEqual(
      new Headers({
        Authorization: 'Bearer stale-token',
      }),
    );
  }
  expect(tokenInput().value).toBe('fresh-token');
});

// 【補足】ゲート画面のルート要素にも本体アプリと同じ data-web-shell-root / data-web-shell-shadcn 属性と
// テーマ用クラス（既定はダーク）を付け、CSS のスコープとテーマが効くこと。次のテストはライトテーマ指定時。
it('scopes and themes the gate root like the app root', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();
  const gate = container.querySelector('[data-web-shell-gate]');
  expect(gate).not.toBeNull();
  expect(gate?.hasAttribute('data-web-shell-root')).toBe(true);
  expect(gate?.hasAttribute('data-web-shell-shadcn')).toBe(true);
  expect(gate?.classList.contains('dark')).toBe(true);
  expect(gate?.classList.contains(AppStyles.themeDark)).toBe(true);
});

it('applies the light palette when requested', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(undefined, 'en', 'light');
  const gate = container.querySelector('[data-web-shell-gate]');
  expect(gate?.classList.contains('dark')).toBe(false);
  expect(gate?.classList.contains(AppStyles.themeLight)).toBe(true);
});

// 【補足】自動再試行の probe 実行中も「起動中」の文言とボタンの有効状態を維持すること。
it('keeps the transient status and an enabled button during automatic retries', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: '1' }))
    .mockImplementation(hangingFetch());
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting');
  // Mid-cycle: the automatic probe is in flight, but the transient copy and
  // the button stay put — a manual retry can always jump the queue, and a
  // screen reader is not re-announced once per cycle.
  //
  // 日本語
  // サイクルの途中: 自動 probe は実行中だが、一時的な状態の文言とボタンはそのまま残る。手動の再試行は
  // いつでも割り込めるし、スクリーンリーダーがサイクルごとに読み上げ直すこともない。
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const live = container.querySelector('[role="status"]');
  expect(live?.textContent).toContain('Daemon is starting');
  expect(submitButton().disabled).toBe(false);
});

// 【補足】HTTP 日付形式の Retry-After（1 時間後）も上限 30 秒に丸めること。
it('clamps an HTTP-date Retry-After to the ceiling too', async () => {
  vi.useFakeTimers();
  const when = new Date(Date.now() + 3_600_000).toUTCString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: when }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(29_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

// 【補足】daemon_runtime_failed は Retry-After が付いていても恒久的失敗として扱い、再試行しないこと。
it('treats a failed runtime as permanent even with Retry-After attached', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(
    stubResponse({
      status: 503,
      retryAfter: '5',
      body: { code: 'daemon_runtime_failed', error: 'boom' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon failed to start. boom');
  expect(container.textContent).not.toContain('Connected ');
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

// 【補足】401 / 403 は利用者の対応が必要なので自動再試行しないこと。
it.each([401, 403])('never auto-retries a %i answer', async (status) => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

// 【補足】トークン未指定で初めて開いた場合の 401 は「無効なトークン」ではなく「トークンを入力して」と案内し、
// 送信先アドレスを画面に表示すること。
it('asks a first-visit operator to enter the token, not correct an invalid one', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();
  expect(container.textContent).toContain(
    'Enter the bearer token from the server’s remote connection settings or startup output.',
  );
  expect(container.textContent).not.toContain('Invalid or expired');
  expect(container.textContent).not.toContain('Connected ');
  // The destination is on screen — the only in-UI cue distinguishing this
  // gate from a look-alike page asking for the same credential.
  // （送信先が画面に表示されている。これが、同じ認証情報を求める偽物のページとこのゲートを見分ける UI 上唯一の手がかりである。）
  expect(container.textContent).toContain('http://daemon.test');
});

// 【補足】上と同じ初回案内の zh-CN 版。
it('asks a first-visit zh-CN operator for the bearer token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(undefined, 'zh-CN');
  // The shared prefix appears in both zh messages, so key on the tail.
  // （共通の前半部分は中国語の両メッセージに現れるので、末尾の部分で判定する。）
  expect(container.textContent).toContain('bearer token');
  expect(container.textContent).not.toContain('令牌无效或已过期');
});

// 【補足】前後に空白の付いたトークンは trim してから送信・保存すること（コピー＆ペースト時の混入対策）。
it('trims a whitespace-padded typed token before probing and persisting', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '  padded-token  ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(container.textContent).toContain('Connected padded-token');
  expect(sessionStorage.getItem('qwen-daemon-token:http://daemon.test')).toBe(
    'padded-token',
  );
  expect(new Headers(fetch.mock.calls[1][1].headers)).toEqual(
    new Headers({
      Authorization: 'Bearer padded-token',
    }),
  );
});

// 【補足】自動再試行が予約されている間に手動で送信したら、手動側が優先され、予約済みの自動再試行は
// 取り消されること（合計の probe 回数が 2 回で止まる）。
it('lets a manual retry supersede an armed auto-retry', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('Failed to fetch'))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Cannot reach the daemon');
  // The auto-retry is armed for 2 s; a manual submit inside that window
  // supersedes it, so exactly one more probe fires.
  // （自動再試行は 2 秒後に予約されている。その間に手動送信するとそれが置き換わるので、追加の probe はちょうど 1 回だけ走る。）
  await act(submitForm);
  expect(container.textContent).toBe('Connected ');
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

// 【補足】接続に成功した接続先を「確認済み」として記録し、再読み込み時に再確認を求めないこと
// （サイドバーの接続一覧には登録しない）。
it('remembers the confirmed target for a reload without mounting the sidebar', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 200 })),
  );
  await mount();
  expect(isKnownDaemonTarget('http://daemon.test')).toBe(true);
});

// 【補足】自分自身のオリジン（ローカル）では送信先の注意を出さないが、アドレス欄を別ホストに書き換えたら
// 「トークンは上のアドレスに送られる」注意と新しいアドレスを表示すること。
it('updates the token destination hint when a local address is edited', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await act(async () =>
    root.render(
      <StandaloneAuth baseUrl={window.location.origin}>
        {() => <p>Connected</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).not.toContain(
    'sent to the address shown above',
  );
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), 'https://remote.example');
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).toContain('sent to the address shown above');
  expect(
    container.querySelector('[data-slot="card-description"]')?.textContent,
  ).toBe('https://remote.example');
});

// 【補足】ネットワークエラー（ブラウザでは CORS 拒否とも区別できない）のときは、リモート接続の許可設定などの
// 診断情報を開いた状態で表示しつつ、恒久的なポリシーエラーとはみなさず自動再試行を続けること。
it('offers cross-origin diagnostics without treating network failures as permanent policy errors', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain(
    'advanced remote connection settings',
  );
  expect(container.textContent).toContain('network');
  expect(container.querySelector('details')?.open).toBe(true);
  expect(container.textContent).toContain(window.location.origin);
  expect(container.textContent).toContain('Allow remote connections');
  expect(container.textContent).toContain('cannot distinguish');
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(fetch).toHaveBeenCalledTimes(2);
});

// 【補足】HTTPS のページから HTTP のデーモンへ接続する混在コンテンツ（mixed content）の事前チェック。
// リモートの HTTP は送信前に止めて案内を出し、トークンも保存・送信しない。ループバック（127.0.0.1）は
// ブラウザが許可するので probe してよい。window.location を一時的に差し替えて HTTPS ページを再現している。
it.each([
  ['http://remote.example:4170', false],
  ['http://127.0.0.1:4170', true],
])('checks mixed content before probing %s', async (baseUrl, allowed) => {
  const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: new URL('https://shell.example/'),
  });
  const fetchMock = vi.fn().mockResolvedValue(stubResponse({ status: 401 }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    await act(async () =>
      root.render(
        <StandaloneAuth baseUrl={baseUrl} initialToken="secret">
          {() => <p>Connected</p>}
        </StandaloneAuth>,
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) {
      expect(container.textContent).toContain('HTTPS page cannot connect');
      expect(container.textContent).not.toContain('Connected');
      expect(getDaemonToken(baseUrl)).not.toBe('secret');
      await act(submitForm);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  } finally {
    Object.defineProperty(window, 'location', originalLocation);
  }
});

// 【補足】config/daemon.ts の confirmDaemonTarget / isKnownDaemonTarget の確認: 現在のタブで
// 確認済みとして覚えるのは最後に選んだ 1 つの接続先だけで、別の接続先を確認すると前のものは忘れる。
it('remembers only the selected daemon in the current tab across reload checks', async () => {
  sessionStorage.clear();
  expect(isKnownDaemonTarget('https://remote.example')).toBe(false);
  confirmDaemonTarget('https://remote.example');
  expect(isKnownDaemonTarget('https://remote.example')).toBe(true);
  expect(isKnownDaemonTarget('https://remote.example')).toBe(true);
  expect(isKnownDaemonTarget('https://other.example')).toBe(false);
  confirmDaemonTarget('https://other.example');
  expect(isKnownDaemonTarget('https://remote.example')).toBe(false);
  sessionStorage.clear();
});

// A switch whose credential cannot ride along is refused, and the gate has to
// say so: the screen would otherwise sit unchanged and read as a no-op.
//
// 日本語
// 認証情報を引き継げない接続先切替は拒否され、ゲートはその旨を表示しなければならない。
// そうしないと画面が変わらないままになり、何も起きなかったように見えてしまう。
// 【補足】onChangeTarget が false を返す（切替拒否）と、「引き継げなかった」旨の文言が出ることを確認する。
it('reports a refused target switch', async () => {
  vi.stubGlobal('fetch', hangingFetch());
  const onChangeTarget = vi.fn(() => false);
  await mount(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onChangeTarget,
  );
  act(() => {
    const input = addressInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'https://other.example:4170');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'https://other.example:4170',
    undefined,
  );
  expect(container.textContent).toContain('could not be carried');
});
