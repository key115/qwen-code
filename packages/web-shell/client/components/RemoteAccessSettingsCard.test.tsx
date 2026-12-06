// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { RemoteAccessSettingsCard } from './RemoteAccessSettingsCard';

// 【補足】このファイルの役割: RemoteAccessSettingsCard（デーモン状態ダイアログ内で、LAN 上の別端末から
// デーモンへ接続するためのリモートアクセスを ON/OFF し、接続 URL・トークン・許可オリジンを管理するカード）
// の単体テスト。デーモンの REST 呼び出し（GET/POST /remote-access*）はモック関数 request に差し替え、
// 応答（Response.json(...)）を 1 回ずつ仕込んで UI の状態遷移を検証する。
// 検証内容: 有効化 → アドレス/トークン表示 → 無効化の一連の流れ / 有効化の応答が失われた場合の再照会 /
// 管理権限のないクライアントでの表示 / ポーリングエラーの解消 / インターフェース 0 件時の表示 /
// デーモン可用性の一時的な揺らぎで入力中の下書きが消えないこと。
// R1-7 などの番号はレビュー指摘（review round 1 の 7 番目）の回帰テストであることを示す【推測】。

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリから参照できる（vi.mock はファイル先頭に
// 巻き上げられて import より先に実行されるため、通常の const は参照できない）。
// - request: createDaemonRestRequest() が返す REST 呼び出し関数のモック。引数は (パス, RequestInit)。
// - availability: useDaemonAvailability() の戻り値。テスト中に書き換えて可用性の変化を再現する。
// - useWorkspace: 接続先（baseUrl とトークン）を固定値で返す。
const request = vi.hoisted(() => vi.fn());
const availability = vi.hoisted(() => ({ value: 'available' as string }));
vi.mock('../daemon/rest-request.js', () => ({
  createDaemonRestRequest: () => request,
}));
vi.mock('../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => availability.value,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: 'http://localhost:4173', token: 'operator' }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;
// 【補足】サーバー応答の雛形。off は「リモートアクセス無効・管理可能」、on はそれを
// スプレッド構文（...off）でコピーして有効状態のフィールドを上書きしたもの。
const off = {
  active: false,
  canManage: true,
  externallyConfigured: false,
  interfaces: [{ address: '11.1.2.3', interfaceName: 'eth0' }],
  defaultPort: 4173,
};
const on = {
  ...off,
  active: true,
  generation: 'first',
  url: 'http://11.1.2.3:4173',
  address: '11.1.2.3',
  port: 4173,
};

beforeEach(() => {
  request.mockReset();
  availability.value = 'available';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
// 【補足】カードを描画する。async な act() で包むことで、マウント直後のポーリング（初回 GET）の
// Promise 解決と再描画まで待ってから戻る。同じ root に再 render するとアンマウントせず props 更新扱いになる。
const mount = () =>
  act(async () =>
    root.render(
      <I18nProvider language="en">
        <RemoteAccessSettingsCard />
      </I18nProvider>,
    ),
  );
const toggle = () =>
  container.querySelector<HTMLButtonElement>('[role="switch"]')!;

// 一連の正常系: 初期状態は OFF（GET 1 回だけ）→ スイッチで有効化すると POST /remote-access/enable に
// 選択中のアドレスと空の origins が送られ、ON になって接続アドレス欄に URL が出る →
// 「Show token」で reveal してトークンが表示される → 再度スイッチで無効化するとトークン欄が消える。
// 勝手に ON にならないこと（セキュリティ上の既定値）と、無効化時に秘密情報が画面から消えることが重要。
it('stays off until the user enables access and then exposes address and token controls', async () => {
  request.mockResolvedValueOnce(Response.json(off));
  await mount();
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(Response.json(on));
  await act(async () => toggle().click());
  expect(request.mock.calls[1][0]).toBe('/remote-access/enable');
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    address: '11.1.2.3',
    origins: [],
  });
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(
    container.querySelector<HTMLInputElement>(
      '[aria-label="Connection address"]',
    )?.value,
  ).toBe(on.url);
  request.mockResolvedValueOnce(Response.json({ ...on, token: 'secret' }));
  const reveal = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Show token',
  )!;
  await act(async () => reveal.click());
  expect(
    container.querySelector<HTMLInputElement>('#remote-access-token')?.value,
  ).toBe('secret');
  request.mockResolvedValueOnce(Response.json(off));
  await act(async () => toggle().click());
  expect(container.querySelector('#remote-access-token')).toBeNull();
  expect(toggle().getAttribute('aria-checked')).toBe('false');
});

// 有効化リクエストが通信エラー（応答喪失）になっても、すぐに「OFF」と表示しない。
// サーバー側では有効化が成立している可能性があるため、GET /remote-access で取り直して実際の状態
// （ここでは ON）を表示し、エラーメッセージも併せて出すことを確認する。
// 呼び出し順: calls[0]=初回 GET、calls[1]=enable（失敗）、calls[2]=再照会の GET。
it('reconciles a lost enable response rather than reporting a false off state', async () => {
  request.mockResolvedValueOnce(Response.json(off));
  await mount();
  request.mockRejectedValueOnce(new TypeError('connection lost'));
  request.mockResolvedValueOnce(Response.json(on));
  await act(async () => toggle().click());
  expect(request.mock.calls[2][0]).toBe('/remote-access');
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'connection lost',
  );
});

// canManage=false（リモート端末から開いた画面）ではスイッチを出さず操作させない。
// また externallyConfigured=true（起動設定で外部公開中）を「OFF」と誤って見せず、その旨を表示する。
it('does not let a remote client manage access or disguise an external primary as off', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      active: false,
      canManage: false,
      externallyConfigured: true,
    }),
  );
  await mount();
  expect(container.querySelector('[role="switch"]')).toBeNull();
  expect(container.textContent).toContain('externally configured');
  expect(request).toHaveBeenCalledTimes(1);
});

// ポーリングが一度失敗してエラー表示になっても、次の取得（ここではウィンドウ focus イベントで発火）が
// 成功したら古いエラー表示が消えることを確認する。
it('clears a stale poll error once a later refresh succeeds (R1-7)', async () => {
  request.mockRejectedValueOnce(new Error('poll failed'));
  await mount();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'poll failed',
  );
  request.mockResolvedValueOnce(Response.json(off));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

// インターフェースが 0 件なら選択用 Select（role=combobox）を描画せず、
// 後の取得で候補が増えたら Select が現れることを確認する。
it('renders no interface Select when the server reports zero interfaces (R1-11)', async () => {
  request.mockResolvedValueOnce(Response.json({ ...off, interfaces: [] }));
  await mount();
  expect(container.querySelector('[role="combobox"]')).toBeNull();
  request.mockResolvedValueOnce(
    Response.json({
      ...off,
      interfaces: [
        { address: '11.1.2.3', interfaceName: 'eth0' },
        { address: '192.168.1.5', interfaceName: 'wlan0' },
      ],
    }),
  );
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(container.querySelector('[role="combobox"]')).not.toBeNull();
});

// 許可オリジン欄に入力中の下書きが、デーモン可用性の一時的な揺らぎ（unavailable → available）で
// 消えないことを確認する。リセットは接続先（baseUrl/token）が変わったときだけ行う設計。
// 【補足】React の制御コンポーネントに値を入れるため、HTMLTextAreaElement.prototype の value
// セッターを直接呼んでから input イベントを発火している（textarea.value = ... と直接代入すると
// React が値の変化を検知できず onChange が呼ばれないため、テストでよく使う定石）。
it('preserves the operator origins draft across an availability blip (R1-9)', async () => {
  request.mockResolvedValue(Response.json(off));
  await mount();
  const textarea = () =>
    container.querySelector<HTMLTextAreaElement>('#remote-access-origins')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    setter.call(textarea(), 'https://draft.example');
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(textarea().value).toBe('https://draft.example');
  // A transient daemon-availability blip re-runs the polling effect but must
  // not reset the identity-scoped draft.
  // デーモン可用性の一時的な揺らぎはポーリングの effect を再実行させるが、
  // 接続先ごとに保持している下書きをリセットしてはならない。
  availability.value = 'unavailable';
  await mount();
  availability.value = 'available';
  await mount();
  expect(textarea().value).toBe('https://draft.example');
});
