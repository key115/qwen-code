// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// 【補足】このファイルの役割: LocalControlSettingsCard（スマホなど同一 LAN 上の端末から
// デーモンを操作できるようにする「ローカル制御（Local Control）」の設定カード、
// ./LocalControlSettingsCard.tsx）の DOM レベルのテスト。中心は Issue #14136/#14140 の回帰防止で、
// 「有効化（enable）の POST に、どの LAN アドレスを `address` として明示的に載せるか」の判定を検証する。
// 用語:
// - 自動候補（automatic candidate / interfaces）: デーモンが自動検出した LAN インターフェースの一覧。
// - CLI 許可（grant / grantedAddress）: デーモン起動時に CLI 引数で明示指定されたアドレス。
//   自動候補には含まれない。カードが別のアドレスを名前付きで POST すると、デーモンはそれを
//   「運用者の新しい選択」とみなし、この許可をデーモンの生存期間中ずっと取り消してしまう。
// - 名前付き（named）POST: body に address を含める。address なし POST はデーモンに自動選択を任せる。
// - フォールバック（fallback）: 許可アドレスが使えないときにデーモンが自動で選んだ候補。
// fetch は vi.stubGlobal でテストごとに差し替え、GET（状態取得）/ disable / enable の各 POST に
// 応答を返す。enable の body を enableBodies に貯め、何が POST されたかを検証する。

// 【補足】useWorkspace だけを固定値（ローカルデーモンの URL とトークン）に差し替え、
// それ以外のエクスポートは importOriginal() で本物を使う（部分モック）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
  warnClipboardWriteFailure: vi.fn(),
}));

const { I18nProvider } = await import('../../i18n');
const { LocalControlSettingsCard } = await import('./LocalControlSettingsCard');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom implements pointer events but not pointer capture; Radix Select's
// trigger checks it on pointerdown.
// jsdom はポインターイベントは実装しているが、ポインターキャプチャ（pointer capture）は未実装。
// Radix の Select はトリガーの pointerdown でそれを確認するので、空の実装を補っておく（polyfill）。
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】fetch の戻り値として使う最小限の Response もどき。カード側は text() で本文を読むので
// それだけ実装し、`as Response` で型を合わせている（TS の型アサーション。実行時の変換はしない）。
function localControlResponse(payload: object, ok = true, status = 200) {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    text: () => Promise.resolve(JSON.stringify(payload)),
  } as Response;
}

// 【補足】setTimeout(0) を 1 回挟み、fetch → state 更新 → 再描画 までの非同期処理を act 内で消化させる。
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <LocalControlSettingsCard />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function buttonWithText(
  container: HTMLElement,
  text: string,
): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === text,
  );
  if (!button) throw new Error(`button "${text}" not found`);
  return button;
}

// 【補足】実際のマウス操作に近い順序（pointerdown → mousedown → pointerup → click）で
// イベントを発火する。Radix のコンポーネントは click だけでは反応しないことがあるため。
function click(element: HTMLElement): void {
  element.dispatchEvent(
    new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('LocalControlSettingsCard', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    for (const { root, container } of mounted.splice(0)) {
      act(() => root.unmount());
      container.remove();
    }
    vi.unstubAllGlobals();
  });

  it('re-posts the daemon-reported active address across a disable/enable round trip (#14136)', async () => {
    // The explicit pick is never an automatic candidate, so the card must
    // retain the committed address itself: reconciling against the (empty)
    // candidate list alone would post `undefined` and the daemon would rebind
    // onto a network the operator explicitly avoided.
    // 明示的に選んだアドレスは自動候補には決して入らないので、カード自身が確定済みアドレスを
    // 保持しておく必要がある。（空の）候補リストだけで突き合わせると `undefined` を POST してしまい、
    // デーモンは運用者がわざと避けたネットワークに再バインドしてしまう。
    const enableBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '203.0.113.10',
          interfaceName: 'en0',
          interfaces: [],
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({ active: false, interfaces: [] });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse({
        active: true,
        address: '203.0.113.10',
        interfaceName: 'en0',
        interfaces: [],
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    const enable = buttonWithText(container, 'Turn on Local Control');
    expect(enable.disabled).toBe(false);
    act(() => {
      enable.click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '203.0.113.10' });
  });

  it('keeps the CLI-granted address when the fresh candidate list omits it (#14140)', async () => {
    // A granted address is never an automatic candidate by construction, so
    // its absence from a fresh list is not evidence of staleness. Dropping it
    // here would enable on a network the operator explicitly avoided and
    // revoke the grant for the daemon's lifetime.
    // 許可済みアドレスは仕組み上、自動候補には決して含まれないので、新しい候補リストに無いことは
    // 「古くなった」証拠にならない。ここで捨てると、運用者が避けたネットワークで有効化してしまい、
    // しかもデーモンの生存期間中その許可を取り消してしまう。
    const enableBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '10.8.0.2',
          interfaceName: 'utun4',
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          explicitCandidate: { interfaceName: 'utun4', address: '10.8.0.2' },
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({
          active: false,
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
        });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse({
        active: true,
        address: '10.8.0.2',
        interfaceName: 'utun4',
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    const enable = buttonWithText(container, 'Turn on Local Control');
    act(() => {
      enable.click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });
  });

  it('keeps the CLI-granted pick when the host stopped holding the address before mount (#14140)', async () => {
    // The grant is provenance, not a liveness probe: a VPN drop while the
    // daemon keeps serving the address must not downgrade the retained pick.
    // A card-side latch cannot cover a mount after the drop, so the daemon
    // reports the recorded grant (`grantedAddress`) beside the liveness-gated
    // `explicitCandidate` — and the pick still drops on the daemon's refusal
    // if the address really cannot be bound.
    // 許可は「由来（provenance）」であって生存確認（liveness probe）ではない。デーモンがアドレスで
    // 待ち受けを続けている間に VPN が切れても、保持中の選択を格下げしてはならない。マウントが
    // 切断後だった場合はカード側のラッチ（latch: 一度立てたら保持するフラグ）ではカバーできないため、
    // デーモンは生存確認付きの `explicitCandidate` と並べて、記録済みの許可（`grantedAddress`）を報告する。
    // それでもアドレスが本当にバインドできなければ、デーモンの拒否で選択は落とされる。
    const enableBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '10.8.0.2',
          interfaceName: 'utun4',
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({
          active: false,
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse({
        active: true,
        address: '10.8.0.2',
        interfaceName: 'utun4',
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
        explicitCandidate: { interfaceName: 'utun4', address: '10.8.0.2' },
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    // The retained row keeps the picker mounted with a lone automatic
    // candidate that would otherwise collapse it.
    // 保持された行があるため、自動候補が 1 つだけ（本来ならピッカーが畳まれる状況）でも
    // ネットワーク選択ピッカーはマウントされたままになる。
    expect(container.querySelector('[aria-label="Local network"]')).not.toBe(
      null,
    );
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });
  });

  it('offers the CLI-granted pick on a cold mount after the host lost the address (#14140)', async () => {
    // Nothing was retained in this card yet: the active branch needs a live
    // listener and the explicitCandidate branch needs the liveness probe. A
    // mount that only reports `grantedAddress` must still offer the grant, or
    // the single automatic candidate auto-fills and one click binds the
    // network the operator explicitly avoided.
    // このカードにはまだ何も保持されていない。active 側の分岐には稼働中のリスナーが、
    // explicitCandidate 側の分岐には生存確認が必要だからだ。`grantedAddress` だけを報告する
    // マウントでも許可を選択肢として提示しなければならない。そうしないと唯一の自動候補が自動入力され、
    // 1 クリックで運用者が避けたネットワークにバインドしてしまう。
    const enableBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: false,
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse({
        active: true,
        address: '10.8.0.2',
        interfaceName: 'en0',
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    expect(container.querySelector('[aria-label="Local network"]')).not.toBe(
      null,
    );
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });
  });

  it('drops the retained pick when the daemon refuses it and recovers from the fresh candidate list', async () => {
    // Stale-DHCP recovery must survive retention: an empty candidate list
    // proves nothing (the pick may live on a filtered tunnel interface), so
    // the card keeps offering it — until the daemon itself refuses the
    // enable, which is the definitive signal that the address is gone.
    // DHCP でアドレスが変わって古くなった場合の回復は、保持機能があっても機能しなければならない。
    // 候補リストが空でも何の証明にもならない（選択はフィルタされたトンネルインターフェース上に
    // あるかもしれない）ので、カードはそれを提示し続ける。ただしデーモン自身が enable を拒否したら
    // それが「アドレスが無くなった」決定的なシグナルなので、そこで手放す。
    const enableBodies: Array<Record<string, unknown>> = [];
    let refuse = true;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '10.8.0.2',
          interfaceName: 'utun4',
          interfaces: [],
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({ active: false, interfaces: [] });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      enableBodies.push(body);
      if (refuse) {
        return localControlResponse(
          {
            error:
              '10.8.0.2 is not an IPv4 address this host can expose right now.',
            code: 'unknown_lan_interface',
            interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          },
          false,
          409,
        );
      }
      return localControlResponse({
        active: true,
        address:
          typeof body['address'] === 'string'
            ? body['address']
            : '192.168.1.10',
        interfaceName: 'en0',
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    // The retained pick is re-posted first — the empty candidate list gave
    // no reason to doubt it.
    // まず保持中の選択が再 POST される。空の候補リストはそれを疑う理由にならないため。
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });
    expect(container.textContent).toContain(
      'is not an IPv4 address this host can expose right now',
    );
    // The refused automatic pick is gone, not retained as an "explicit pick"
    // row the way a refused CLI grant is: its absence from the lone fresh
    // candidate must leave nothing to choose.
    // 拒否された「自動」選択は消える。拒否された CLI 許可のように「明示的な選択」行として
    // 残したりはしない。新しい候補が 1 つだけなら、選ぶものは何も残らない（ピッカーは非表示）。
    expect(container.querySelector('[aria-label="Local network"]')).toBe(null);

    // After the refusal the card follows the fresh candidate list instead of
    // looping on the gone address — but the lone surviving candidate is an
    // auto-fill, not a named choice, so the retry leaves the daemon to pick
    // it (posting it by name would revoke a standing grant, #14140).
    // 拒否の後、カードは無くなったアドレスでループせず新しい候補リストに従う。ただし残った唯一の
    // 候補は自動入力であって名前付きの選択ではないので、再試行ではデーモンに選ばせる
    // （名前付きで POST すると有効な許可を取り消してしまう、#14140）。
    refuse = false;
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(2);
    expect(enableBodies[1]).not.toHaveProperty('address');
  });

  it('does not turn a refused CLI grant into a named fallback choice (#14140)', async () => {
    // Dropping the refused grant leaves one automatic candidate, but the card
    // must not post it as a named address: the daemon reads a named address as
    // the operator's later choice and revokes the daemon-start grant for the
    // rest of its lifetime. The address-less enable auto-picks the fallback
    // without superseding the grant.
    // 拒否された許可を落とすと自動候補が 1 つ残るが、カードはそれを名前付きアドレスとして
    // POST してはならない。デーモンは名前付きアドレスを運用者の後からの選択と解釈し、
    // デーモン起動時の許可をその後ずっと取り消すからだ。address なしの enable なら、
    // 許可を上書きせずにフォールバックを自動選択できる。
    const enableBodies: Array<Record<string, unknown>> = [];
    let refuse = true;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '10.8.0.2',
          interfaceName: 'utun4',
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({
          active: false,
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      enableBodies.push(body);
      if (refuse) {
        return localControlResponse(
          {
            error:
              '10.8.0.2 is not an IPv4 address this host can expose right now.',
            code: 'unknown_lan_interface',
            interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          },
          false,
          409,
        );
      }
      return localControlResponse({
        active: true,
        address: '192.168.1.10',
        interfaceName: 'en0',
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });

    refuse = false;
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(2);
    expect(enableBodies[1]).not.toHaveProperty('address');

    // The daemon kept the grant while the address-less retry bound the
    // fallback. A second ordinary Disable→Enable must keep leaving that
    // fallback unnamed: the card retained the auto-picked address, but it is
    // not a choice the operator made, and naming it would supersede the
    // still-standing grant.
    // デーモンは許可を保持したまま、address なしの再試行でフォールバックにバインドした。
    // 2 回目の通常の Disable→Enable でも、そのフォールバックは名前なしのままでなければならない。
    // カードは自動選択されたアドレスを保持しているが、それは運用者が選んだものではなく、
    // 名前付きにすると今も有効な許可を上書きしてしまう。
    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(3);
    expect(enableBodies[2]).not.toHaveProperty('address');
  });

  it('keeps a refused grant from becoming a named fallback when a second candidate appears (#14140)', async () => {
    // The refusal recovered onto the lone fallback while the grant still
    // stood. A second candidate then makes an address-less enable ambiguous —
    // but naming the fallback would revoke the grant for the daemon's
    // lifetime. The grant is the one address the daemon keeps, so the card
    // must name it and let the daemon refuse it if the host still lacks it.
    // 拒否からの回復で、許可が有効なまま唯一のフォールバックに落ち着いた。その後 2 つ目の候補が現れると
    // address なしの enable は曖昧になる。しかしフォールバックを名前付きにすると、デーモンの生存期間中
    // 許可が取り消される。デーモンが保持し続けるアドレスは許可だけなので、カードは許可を名前付きで送り、
    // ホストがまだそのアドレスを持っていなければデーモンに拒否させるべきである。
    const enableBodies: Array<Record<string, unknown>> = [];
    const fallback = { interfaceName: 'en0', address: '192.168.1.10' };
    const twoCandidates = [
      fallback,
      { interfaceName: 'en1', address: '192.168.1.20' },
    ];
    let refuse = true;
    let disables = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '10.8.0.2',
          interfaceName: 'utun4',
          interfaces: [fallback],
          grantedAddress: '10.8.0.2',
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        disables += 1;
        return localControlResponse({
          active: false,
          interfaces: disables === 1 ? [fallback] : twoCandidates,
          grantedAddress: '10.8.0.2',
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      enableBodies.push(body);
      if (refuse) {
        return localControlResponse(
          {
            error:
              '10.8.0.2 is not an IPv4 address this host can expose right now.',
            code: 'unknown_lan_interface',
            interfaces: disables === 1 ? [fallback] : twoCandidates,
          },
          false,
          409,
        );
      }
      return localControlResponse({
        active: true,
        address: '192.168.1.10',
        interfaceName: 'en0',
        interfaces: [fallback],
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });

    // The refusal drops the grant pick and the address-less retry binds the
    // fallback without superseding the grant.
    // 拒否で許可の選択が落ち、address なしの再試行が許可を上書きせずにフォールバックにバインドする。
    refuse = false;
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(2);
    expect(enableBodies[1]).not.toHaveProperty('address');

    // A second candidate shows up, so address-less is now ambiguous. Naming
    // the fallback would revoke the grant; the card names the grant instead
    // and the daemon refuses it as still-unbindable.
    // 2 つ目の候補が現れたので address なしは曖昧になった。フォールバックを名前付きにすると
    // 許可が取り消されるので、カードは代わりに許可を名前付きで送り、デーモンはまだバインド不可として拒否する。
    refuse = true;
    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(3);
    expect(enableBodies[2]).toMatchObject({ address: '10.8.0.2' });
  });

  it('returns a latched fallback to unnamed when the candidates shrink to one (#14140)', async () => {
    // Mounting active with two candidates names the auto-picked fallback,
    // because an address-less enable would be ambiguous. When the list shrinks
    // back to that one candidate the enable is unambiguous again, so the latch
    // must be recomputed: posting the fallback by name would supersede the
    // standing grant for the daemon's lifetime.
    // 候補 2 つの active 状態でマウントすると、address なしの enable が曖昧になるため、
    // 自動選択されたフォールバックを名前付きにする。リストがその候補 1 つに縮むと enable は再び
    // 曖昧でなくなるので、ラッチは再計算されなければならない。フォールバックを名前付きで POST すると
    // デーモンの生存期間中、有効な許可を上書きしてしまう。
    const enableBodies: Array<Record<string, unknown>> = [];
    const fallback = { interfaceName: 'en0', address: '192.168.1.10' };
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '192.168.1.10',
          interfaceName: 'en0',
          interfaces: [
            fallback,
            { interfaceName: 'en1', address: '192.168.1.20' },
          ],
          grantedAddress: '10.8.0.2',
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({
          active: false,
          interfaces: [fallback],
          grantedAddress: '10.8.0.2',
        });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse({
        active: true,
        address: '192.168.1.10',
        interfaceName: 'en0',
        interfaces: [fallback],
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).not.toHaveProperty('address');
  });

  it('does not name the auto-picked fallback on a cold mount while a grant stands (#14140)', async () => {
    // The daemon rebound to a fallback after losing the granted address; a
    // card mounted now sees only the fallback as a candidate. Disable→Enable
    // must leave it unnamed, or the card would supersede the standing grant
    // with a choice nobody made.
    // デーモンは許可アドレスを失った後、フォールバックに再バインドした。今マウントしたカードには
    // フォールバックしか候補として見えない。Disable→Enable でもそれを名前なしのままにしないと、
    // 誰も選んでいない選択で有効な許可を上書きしてしまう。
    const enableBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '192.168.1.10',
          interfaceName: 'en0',
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({
          active: false,
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
          grantedAddress: '10.8.0.2',
        });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse({
        active: true,
        address: '192.168.1.10',
        interfaceName: 'en0',
        interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).not.toHaveProperty('address');
  });

  it('keeps a granted address from becoming a named fallback on a cold mount with two candidates (#14140)', async () => {
    // Same state as above, but two candidates make an address-less enable
    // ambiguous. The card must name the standing grant — naming the
    // auto-picked fallback would revoke it, and an address-less enable would
    // loop on ambiguity 409s. The host still lacks the grant, so the daemon
    // refuses it and the card recovers to an explicit pick.
    // 上と同じ状態だが、候補が 2 つあるため address なしの enable は曖昧になる。カードは有効な許可を
    // 名前付きで送らなければならない。自動選択されたフォールバックを名前付きにすると許可が取り消され、
    // address なしの enable では曖昧さによる 409 が繰り返される。ホストはまだ許可アドレスを持たないので
    // デーモンはそれを拒否し、カードは明示的な選択（運用者に選ばせる状態）へ回復する。
    const enableBodies: Array<Record<string, unknown>> = [];
    const candidates = [
      { interfaceName: 'en0', address: '192.168.1.10' },
      { interfaceName: 'en1', address: '192.168.1.20' },
    ];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: true,
          address: '192.168.1.10',
          interfaceName: 'en0',
          interfaces: candidates,
          grantedAddress: '10.8.0.2',
        });
      }
      if (url.includes('/workspace/local-control/disable')) {
        return localControlResponse({
          active: false,
          interfaces: candidates,
          grantedAddress: '10.8.0.2',
        });
      }
      enableBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return localControlResponse(
        {
          error:
            '10.8.0.2 is not an IPv4 address this host can expose right now.',
          code: 'unknown_lan_interface',
          interfaces: candidates,
        },
        false,
        409,
      );
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Disconnect phone access').click();
    });
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });
    // The refusal recovers to a visible pick instead of wedging the card on
    // an address-less enable into two candidates.
    // 拒否の後は、候補 2 つへの address なし enable でカードを行き詰まらせるのではなく、目に見える選択
    // （ピッカー）に回復する。未選択なので「Turn on」ボタンは無効になる。
    expect(buttonWithText(container, 'Turn on Local Control').disabled).toBe(
      true,
    );
  });

  it('names the standing grant when a refused pick meets a second candidate (#14140)', async () => {
    // A CLI grant the host does not hold is refused on the first enable. The
    // card recovers onto the lone automatic candidate, but the grant still
    // stands in the daemon. When a second candidate makes an address-less
    // enable ambiguous, naming the auto-fill would revoke that grant — the
    // card must name the grant instead and let the daemon refuse it again.
    // ホストが持っていない CLI 許可は、最初の enable で拒否される。カードは唯一の自動候補に回復するが、
    // 許可はデーモン内で有効なまま。2 つ目の候補で address なしの enable が曖昧になったとき、
    // 自動入力を名前付きにすると許可が取り消されるので、カードは代わりに許可を名前付きで送り、
    // デーモンにもう一度拒否させなければならない。
    const enableBodies: Array<Record<string, unknown>> = [];
    const fallback = { interfaceName: 'en0', address: '192.168.1.10' };
    const twoCandidates = [
      fallback,
      { interfaceName: 'en1', address: '192.168.1.20' },
    ];
    let enables = 0;
    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: false,
          interfaces: [fallback],
          grantedAddress: '10.8.0.2',
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      enableBodies.push(body);
      enables += 1;
      if (enables === 1) {
        return localControlResponse(
          {
            error:
              '10.8.0.2 is not an IPv4 address this host can expose right now.',
            code: 'unknown_lan_interface',
            interfaces: [fallback],
          },
          false,
          409,
        );
      }
      if (enables === 2) {
        return localControlResponse(
          {
            error:
              'Multiple local networks are available; choose which one to expose: en0 (192.168.1.10), en1 (192.168.1.20)',
            code: 'ambiguous_lan_interface',
            interfaces: twoCandidates,
          },
          false,
          409,
        );
      }
      return localControlResponse({
        active: true,
        address: '10.8.0.2',
        interfaceName: 'utun4',
        interfaces: twoCandidates,
        grantedAddress: '10.8.0.2',
      });
    });

    const container = mount();
    await flush();

    // The grant is pre-selected by name; the daemon refuses it because the
    // host does not hold that address.
    // 許可が名前付きで事前選択されている。ホストがそのアドレスを持たないのでデーモンは拒否する。
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '10.8.0.2' });

    // The recovery leaves the lone candidate unnamed, so the next enable
    // reaches the daemon's (now stale) candidate list address-less.
    // 回復後は唯一の候補が名前なしのままなので、次の enable は address なしで
    // デーモンの（今や古くなった）候補リストに届く（ここでは ambiguous_lan_interface の 409 が返る）。
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(2);
    expect(enableBodies[1]).not.toHaveProperty('address');

    // A second candidate makes address-less ambiguous. Naming the auto-fill
    // would revoke the grant, so the card names the grant instead.
    // 2 つ目の候補で address なしが曖昧になった。自動入力を名前付きにすると許可が取り消されるので、
    // カードは代わりに許可を名前付きで送る。
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(3);
    expect(enableBodies[2]).toMatchObject({ address: '10.8.0.2' });
  });

  it('promotes the displayed auto-fill when a 409 makes the choice ambiguous (#14140)', async () => {
    // A lone candidate auto-fills without a picker. If a second interface
    // appears before the click, an address-less enable is ambiguous — and
    // clicking the row the picker now shows fires no change event, so the
    // displayed auto-fill itself must start being posted by name.
    // 候補が 1 つならピッカーなしで自動入力される。クリック前に 2 つ目のインターフェースが現れると
    // address なしの enable は曖昧になる。しかもピッカーが今表示している行をクリックしても
    // change イベントは発火しないので、表示中の自動入力そのものを名前付きで POST し始めなければならない。
    // （この例には CLI 許可が無いので、名前付きにしても取り消される許可は存在しない。）
    const enableBodies: Array<Record<string, unknown>> = [];
    let refuse = true;
    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: false,
          interfaces: [{ interfaceName: 'en0', address: '192.168.1.10' }],
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      enableBodies.push(body);
      if (refuse) {
        return localControlResponse(
          {
            error:
              'Multiple local networks are available; choose which one to expose: en0 (192.168.1.10), en1 (192.168.1.20)',
            code: 'ambiguous_lan_interface',
            interfaces: [
              { interfaceName: 'en0', address: '192.168.1.10' },
              { interfaceName: 'en1', address: '192.168.1.20' },
            ],
          },
          false,
          409,
        );
      }
      return localControlResponse({
        active: true,
        address: '192.168.1.10',
        interfaceName: 'en0',
        interfaces: [
          { interfaceName: 'en0', address: '192.168.1.10' },
          { interfaceName: 'en1', address: '192.168.1.20' },
        ],
      });
    });

    const container = mount();
    await flush();

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).not.toHaveProperty('address');
    expect(container.querySelector('[aria-label="Local network"]')).not.toBe(
      null,
    );

    refuse = false;
    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();
    expect(enableBodies).toHaveLength(2);
    expect(enableBodies[1]).toMatchObject({ address: '192.168.1.10' });
  });

  it('posts the operator-chosen candidate by name (#14140)', async () => {
    // An explicit pick is a named choice, so it must still be posted as
    // `address` even though a lone auto-fill must not be.
    // 明示的な選択は名前付きの選択なので、唯一の自動入力は名前付きにしてはならない場合でも、
    // 運用者が選んだ候補は `address` として POST しなければならない。
    const enableBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return localControlResponse({
          active: false,
          interfaces: [
            { interfaceName: 'en0', address: '192.168.1.10' },
            { interfaceName: 'wlan0', address: '192.168.1.20' },
          ],
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      enableBodies.push(body);
      return localControlResponse({
        active: true,
        address: '192.168.1.20',
        interfaceName: 'wlan0',
        interfaces: [
          { interfaceName: 'en0', address: '192.168.1.10' },
          { interfaceName: 'wlan0', address: '192.168.1.20' },
        ],
      });
    });

    const container = mount();
    await flush();

    const trigger = container.querySelector<HTMLElement>(
      '[aria-label="Local network"]',
    );
    if (!trigger) throw new Error('network picker was not rendered');
    await act(async () => {
      click(trigger);
      await Promise.resolve();
    });
    // 【補足】Radix Select の選択肢はポータル（portal）でカード外の body 直下に描画されるため、
    // container ではなく document.body から探す。
    const option = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((candidate) => candidate.textContent?.includes('192.168.1.20'));
    if (!option) throw new Error('candidate option was not rendered');
    await act(async () => {
      click(option);
      await Promise.resolve();
    });

    act(() => {
      buttonWithText(container, 'Turn on Local Control').click();
    });
    await flush();

    expect(enableBodies).toHaveLength(1);
    expect(enableBodies[0]).toMatchObject({ address: '192.168.1.20' });
  });
});
