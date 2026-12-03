// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DaemonAvailability } from '../daemon/availability';
import { DaemonAvailabilityContext } from '../daemon/availability-context';

// 【補足】このファイルの役割: ヘッダーの「モバイルアクセス」QR ボタン（LocalControlQrButton.tsx）のテスト。
// スマホなど別端末から LAN 経由でこの Web Shell を操作するためのペアリング QR / URL を表示する部品で、
// デーモン API への fetch をモックし、次のような振る舞いを検証する:
//   - POST /web-shell/pairing（一時 QR の発行）と、404 時の旧 API GET /workspace/local-control へのフォールバック
//   - 有効期限前の自動ローテーション、失敗時の再試行間隔、ポップオーバーを閉じた後の通信停止
//   - 期限切れ・失敗時に古い QR（認証情報を含む）を画面から消すこと
//   - 暗号化の有無に応じた注意文、デーモン切断（DaemonAvailability）中は自動再試行しないこと
// タイマーを伴うテストは vi.useFakeTimers() で時間を早送りして検証する。

// 【補足】テストごとに差し替えるデーモン死活監視（DaemonAvailability）。undefined なら監視なしで描画する。
let availability: DaemonAvailability | undefined;

// The real popover shell is Radix, whose focus/scroll-lock effects never
// settle under `act` in jsdom. Render trigger and content inline, wiring the
// trigger click through a context so `open` state can be exercised.
//
// 日本語
// 本物のポップオーバーは Radix 製で、フォーカス制御やスクロールロックの副作用が jsdom 上の `act` では
// いつまでも収束しない。そこでトリガーと中身をその場（inline）に描画するモックに置き換え、
// トリガーのクリックを Context 経由で onOpenChange に伝えて `open` 状態を操作できるようにする。
// 【補足】モックの PopoverTrigger は「クリックで open=true」と、テスト専用の
// 「Close test popover」ボタン（クリックで open=false）を描画する。閉じた後の挙動テストで使う。
vi.mock('./ui/popover', async () => {
  const React = await import('react');
  const OpenContext = React.createContext<(open: boolean) => void>(() => {});
  function Popover({
    children,
    onOpenChange,
  }: {
    children?: ReactNode;
    onOpenChange?: (open: boolean) => void;
  }) {
    return createElement(
      OpenContext.Provider,
      { value: onOpenChange },
      children,
    );
  }
  function PopoverTrigger({ children }: { children?: ReactNode }) {
    const setOpen = useContext(OpenContext);
    return createElement(
      'div',
      null,
      createElement('div', { onClick: () => setOpen(true) }, children),
      createElement(
        'button',
        { onClick: () => setOpen(false) },
        'Close test popover',
      ),
    );
  }
  function PopoverContent({ children }: { children?: ReactNode }) {
    return createElement('div', { 'data-test-popover-content': '' }, children);
  }
  return { Popover, PopoverTrigger, PopoverContent };
});

// 【補足】useWorkspace だけを固定値に差し替え、デーモンの接続先 URL とトークンを決め打ちにする。
// 他のエクスポートは importOriginal() で本物を残す（部分モック）。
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

// 【補足】クリップボード書き込みをスパイに置き換え、「コピー」ボタンで正しい URL が渡るかを検証する。
// vi.hoisted() は巻き上げられる vi.mock() の factory からも参照できる値を作るための仕組み。
const { writeClipboardText } = vi.hoisted(() => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../utils/clipboard', () => ({
  writeClipboardText,
  warnClipboardWriteFailure: vi.fn(),
}));

// 【補足】モック登録後に動的 import（トップレベル await）で対象モジュールを読み込み、確実にモックが効いた状態で使う。
const { I18nProvider } = await import('../i18n');
const { LocalControlQrButton } = await import('./LocalControlQrButton');

// 【補足】React に「テスト環境で act() を使っている」と伝え、act 外の状態更新に警告を出させるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

// 【補足】afterEach で確実にアンマウントするため、マウントした React ルートをすべて記録しておく。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】fetch の戻り値の代役となる最小限の Response を作るヘルパー。コンポーネント側は
// ok / status / text() だけを使うため、それ以外は持たず `as Response` で型を合わせている。
function localControlResponse(payload: object, ok = true, status = 200) {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    text: () => Promise.resolve(JSON.stringify(payload)),
  } as Response;
}

// 【補足】setTimeout(0) を 1 回待って、保留中の Promise（fetch 応答処理）と React の再描画を流し切る。
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】I18nProvider（表示言語）と DaemonAvailabilityContext（死活監視）で包んでボタンを描画する。
// language='zh-CN' を渡すと中国語 UI になり、ボタンのラベルが「手机访问」に変わる。
function mount(
  onOpenSettings: () => void = vi.fn(),
  language: 'en' | 'zh-CN' = 'en',
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <DaemonAvailabilityContext.Provider value={availability}>
          <LocalControlQrButton onOpenSettings={onOpenSettings} />
        </DaemonAvailabilityContext.Provider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
}

// 【補足】aria-label でトリガーボタンを探してクリックし、開いた直後の fetch 応答の反映まで待つ。
async function openPopover(label = 'Mobile access'): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  if (!trigger) throw new Error('trigger button not found');
  act(() => {
    trigger.click();
  });
  await flush();
}

// 【補足】各テスト前: 死活監視なし・グローバル fetch をモックに差し替え（vi.stubGlobal）・スパイ履歴クリア。
// 各テスト後: マウントした全ルートを破棄し、fetch とタイマーを本物に戻す（他テストへの漏れ防止）。
beforeEach(() => {
  availability = undefined;
  vi.stubGlobal('fetch', vi.fn());
  writeClipboardText.mockClear();
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  availability?.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('LocalControlQrButton', () => {
  // 【補足】デーモン切断中は QR の自動更新（POST）を止め、復帰後もユーザーが「重试（再試行）」を
  // 押すまで新たなペアリング POST を出さないことを検証する。手順:
  //   1. 中国語 UI で開き、最初の POST（OLD-QR）を受け取る。
  //   2. availability.reportFailure() で切断を通知 → 60 秒進めても追加 POST なし、古い QR は消え、
  //      「接続が切れたので再試行して QR を更新して」という文言が出る。
  //   3. ヘルスチェック成功（check(true)）で復帰しても、自動では POST しない。
  //   4. 再試行ボタンを押して初めて 2 回目の POST が飛び、NEW-QR が表示される。
  // ペアリング発行は状態を変える（mutation）API なので、無駄に連打させないための仕様。
  it('stops QR retries offline and requires a click before issuing another pairing POST', async () => {
    vi.useFakeTimers();
    const native = vi.fn().mockRejectedValue(new TypeError('offline'));
    availability = new DaemonAvailability(
      'http://127.0.0.1:8080',
      'test-token',
      native,
    );
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=old',
        qrText: 'OLD-QR',
        expiresInMs: 60_000,
      }),
    );
    mount(vi.fn(), 'zh-CN');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="手机访问"]')!
        .click(),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () =>
      availability!.reportFailure(new TypeError('offline')),
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('OLD-QR');
    expect(container.textContent).toContain(
      '连接已中断，请点击重试刷新二维码。',
    );
    native
      .mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockResolvedValueOnce(Response.json({ features: [] }));
    await act(async () => availability!.check(true));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=new',
        qrText: 'NEW-QR',
        expiresInMs: 60_000,
      }),
    );
    await act(async () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === '重试')!
        .click(),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('NEW-QR');
  });

  // 【補足】QR コードはテキスト（ブロック文字）で <pre> に描画される。中国語 UI でも <pre> には lang="en" を
  // 付け、フォントの違いで QR の文字幅が崩れて読み取れなくなるのを防いでいることを確認する。
  it('preserves the QR glyph language within Chinese UI', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=one-time',
        qrText: 'QR-TEXT',
        expiresInMs: 60_000,
      }),
    );
    mount(vi.fn(), 'zh-CN');
    container.lang = 'zh-CN';
    await openPopover('手机访问');
    expect(container.textContent).toContain('一次性二维码');
    expect(container.querySelector('pre')?.lang).toBe('en');
  });

  // 【補足】ブラウザの時計がデーモンより ±2 分ずれていても、QR の更新タイミングは
  // サーバーが返す相対値 expiresInMs（残り 60 秒）だけで決まることを検証する（it.each で 2 通り実行）。
  // 60 秒期限 → 期限の 15 秒前（45 秒後）に 2 回目の POST、閉じた後は 90 秒進めても追加 POST なし。
  it.each([-120_000, 120_000])(
    'rotates with a %i ms browser clock offset and stops requesting on close',
    async (offset) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + offset);
      vi.mocked(fetch).mockImplementation(async () =>
        localControlResponse({
          active: true,
          url: `http://qwen.test/#pairing=${Date.now()}`,
          qrText: 'DYNAMIC-QR',
          expiresInMs: 60_000,
        }),
      );
      mount();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Mobile access"]',
          )!
          .click(),
      );
      expect(container.textContent).toContain('Expires in 60s');
      const firstUrl = container.textContent;
      await act(async () => vi.advanceTimersByTimeAsync(45_000));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toBe(firstUrl);
      const close = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Close test popover',
      )!;
      act(() => close.click());
      await act(async () => vi.advanceTimersByTimeAsync(90_000));
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】更新に失敗したまま期限が来たら、期限切れの QR と URL（#pairing=…）を画面から消し、
  // 「期限切れ」と「Retry」を出すこと。使えない認証情報を見せ続けないための検証。
  it('hides expired QR material when refreshing fails', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=old',
        qrText: 'OLD-QR',
        expiresInMs: 60_000,
      }),
    );
    vi.useFakeTimers();
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    vi.mocked(fetch).mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(container.textContent).not.toContain('OLD-QR');
    expect(container.textContent).not.toContain('#pairing=old');
    expect(container.textContent).toContain('QR code expired');
    expect(container.textContent).toContain('Retry');
  });

  // 【補足】旧バージョンのデーモン（POST /web-shell/pairing が 404）では、旧 API
  // GET /workspace/local-control にフォールバックして状態を取得することを検証する（後方互換）。
  it('falls back to Local Control on older daemons', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        localControlResponse({ error: 'not found' }, false, 404),
      )
      .mockResolvedValueOnce(localControlResponse({ active: false }));
    mount();
    await openPopover();
    expect(fetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8080/workspace/local-control',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(container.textContent).toContain('Local Control is off');
  });

  // 【補足】正常系: 開くと POST /web-shell/pairing が呼ばれ、QR とペアリング URL が表示される。
  it('shows the QR code and pairing URL when Local Control is active', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://192.168.1.2:8080/ws#token=abc',
        qrText: 'QR-TEXT',
      }),
    );
    mount();
    await openPopover();

    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/web-shell/pairing',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(container.textContent).toContain('QR-TEXT');
    expect(container.textContent).toContain(
      'http://192.168.1.2:8080/ws#token=abc',
    );
  });

  it('shows the unencrypted notice for a legacy Local Control QR', async () => {
    // Older daemons answer the POST with {active:false} and serve the
    // long-lived URL from GET /workspace/local-control without expiresInMs.
    // 旧デーモンは POST に {active:false} で答え、長期有効な URL を expiresInMs なしで
    // GET /workspace/local-control から返す。
    // 【補足】encrypted: false（HTTP 平文）なので「通信は暗号化されていない」注意文が出ることを確認する。
    vi.mocked(fetch)
      .mockResolvedValueOnce(localControlResponse({ active: false }))
      .mockResolvedValueOnce(
        localControlResponse({
          active: true,
          url: 'http://192.168.1.2:8080/ws#token=abc',
          qrText: 'QR-TEXT',
          encrypted: false,
        }),
      );
    mount();
    await openPopover();

    expect(container.textContent).toContain('QR-TEXT');
    expect(container.textContent).toContain('Traffic is unencrypted');
  });

  // 【補足】暗号化された一時ペアリング QR では、安全である旨の説明を出し、平文警告は出さない。
  it('shows the secure notice for an encrypted pairing QR', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=one-time',
        qrText: 'QR-TEXT',
        expiresInMs: 60_000,
        encrypted: true,
      }),
    );
    mount();
    await openPopover();

    expect(container.textContent).toContain(
      'Scan to grant access to this daemon.',
    );
    expect(container.textContent).not.toContain('Traffic is unencrypted');
  });

  // 【補足】平文の一時ペアリング QR では、「読み取った端末はデーモン再起動か、その端末のタブを閉じるまで
  // サインイン状態が続く」という有効期間の説明を出すことを検証する。
  it('states the per-tab lifetime for an unencrypted dynamic pairing QR', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=one-time',
        qrText: 'QR-TEXT',
        expiresInMs: 60_000,
        encrypted: false,
      }),
    );
    mount();
    await openPopover();

    expect(container.textContent).toContain(
      "The device that scans stays signed in until the daemon restarts or that device's tab is closed.",
    );
    expect(container.textContent).toContain('Traffic is unencrypted');
    expect(container.textContent).not.toContain(
      'Scan to grant access until this daemon restarts.',
    );
    // The credential lives on the scanning device, not in this popover's tab.
    // 認証情報が保持されるのは読み取った側の端末であり、このポップオーバーを開いているタブではない。
    expect(container.textContent).not.toContain('This browser tab');
  });

  // 【補足】暗号化された旧方式（固定 URL）の QR では、「デーモン再起動までアクセスを許可」という
  // デーモン寿命ベースの文言のままで、タブ単位の文言は出さないことを検証する。
  it('keeps the daemon-lifetime wording on an encrypted legacy Local Control QR', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(localControlResponse({ active: false }))
      .mockResolvedValueOnce(
        localControlResponse({
          active: true,
          url: 'https://192.168.1.2:8080/ws#token=abc',
          qrText: 'QR-TEXT',
          encrypted: true,
        }),
      );
    mount();
    await openPopover();

    expect(container.textContent).toContain(
      'Scan to grant access until this daemon restarts.',
    );
    expect(container.textContent).not.toContain(
      'This browser tab stays signed in',
    );
  });

  // 【補足】デーモンが 0.0.0.0 等のワイルドカードで待ち受けているのに LAN アドレスが 1 つも無い
  // （interfaces: []）場合、「ローカルネットワークアドレスが無い」と表示しつつ再ポーリングする。
  // ただし間隔は徐々に広げ、無駄な POST を抑えることを検証する。
  it('re-polls while a wildcard bind offers no network address', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({ active: true, interfaces: [] }),
    );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    expect(container.textContent).toContain('No local network address');
    expect(fetch).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('No local network address');

    // The cadence widens after the first empty replies: a fixed 5 s loop
    // would spend ~24 more mutation-tier POSTs over the next two minutes on
    // this terminal state; the bounded loop spends four.
    //
    // 日本語
    // 空の応答が続くと再ポーリング間隔は広がっていく。固定 5 秒ループだと、この行き詰まった状態のまま
    // 次の 2 分間に状態変更系（mutation-tier）の POST を約 24 回も消費してしまうが、
    // 上限付きのループなら 4 回で済む（合計 6 回であることを下で確認）。
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  // 【補足】LAN アドレスが複数ある場合はユーザーにネットワーク（en0 / en1 等）を選ばせる画面になる。
  // この選択待ちの間は自動で再ポーリングしないことを検証する。
  it('does not re-poll while the operator is choosing a network', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        interfaces: [
          { interfaceName: 'en0', address: '192.168.1.2' },
          { interfaceName: 'en1', address: '10.0.0.2' },
        ],
      }),
    );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    expect(container.textContent).toContain('en0: 192.168.1.2');
    expect(fetch).toHaveBeenCalledTimes(1);

    // The choice list only advances through `setAddress`, so an idle popover
    // must not keep spending mutation-tier POSTs on an unchanged screen.
    // 選択肢リストの画面は `setAddress`（ユーザーの選択）でしか先に進まないため、放置されたポップオーバーが
    // 変化しない画面のために状態変更系の POST を消費し続けてはならない。
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // 【補足】404 以外の失敗（ここでは 500）では旧 API にフォールバックせず、エラーをそのまま表示する。
  it('does not fall back to Local Control on a non-404 pairing failure', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({ error: 'daemon busy' }, false, 500),
    );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    // Only a 404 means "this daemon predates pairing"; any other failure is
    // an error to show, not a reason to probe the legacy endpoint.
    // 「このデーモンはペアリング API 導入前の版だ」と判断できるのは 404 のときだけ。それ以外の失敗は
    // 表示すべきエラーであって、旧エンドポイントを試す理由にはならない。
    expect(container.textContent).toContain('daemon busy');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8080/web-shell/pairing',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  // 【補足】エラー表示中の「Retry」ボタンを押すとペアリング POST をやり直し、成功すれば
  // エラー表示が消えて新しい QR が出ることを検証する。
  it('re-polls pairing from the error-state Retry button', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        localControlResponse({ error: 'offline' }, false, 500),
      )
      .mockResolvedValue(
        localControlResponse({
          active: true,
          url: 'http://qwen.test/#pairing=recovered',
          qrText: 'RECOVERED-QR',
          expiresInMs: 60_000,
        }),
      );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    expect(container.textContent).toContain('offline');

    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Retry');
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('RECOVERED-QR');
    expect(container.textContent).not.toContain('offline');
  });

  // 【補足】競合状態（race condition）の検証。fetch の Promise を外から解決できるよう settle に resolve を
  // 保存しておき、ポップオーバーを閉じた「後で」応答を返す。遅れて届いた応答は描画されず、
  // その応答に基づく更新タイマーも動かない（POST は 1 回のまま）ことを確認する。
  it('ignores a pairing response that lands after the popover closes', async () => {
    vi.useFakeTimers();
    let settle: ((response: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          settle = resolve;
        }),
    );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    const close = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Close test popover');
    if (!close) throw new Error('close button not found');
    act(() => close.click());

    settle?.(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=late',
        qrText: 'LATE-QR',
        expiresInMs: 60_000,
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(180_000));

    // The late response must not render into the closed popover, and its
    // refresh timer must not outlive it either.
    // 遅れて届いた応答を閉じたポップオーバーに描画してはならず、その更新タイマーが
    // ポップオーバーより長生きしてもならない。
    expect(container.textContent).not.toContain('LATE-QR');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // 【補足】更新リクエストが応答を返さないまま固まった場合でも、リクエスト自身のタイムアウト
  // （AbortSignal の abort）でエラー状態に移り、Retry を出して復帰手段を示すことを検証する。
  it('recovers from a refresh that never settles', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValueOnce(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=old',
        qrText: 'OLD-QR',
        expiresInMs: 60_000,
      }),
    );
    // The refresh settles only when the request's own signal aborts it.
    // 更新リクエストは、そのリクエスト自身の signal が中断（abort）したときにだけ決着する。
    vi.mocked(fetch).mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          (init as RequestInit | undefined)?.signal?.addEventListener(
            'abort',
            () => reject(new Error('The operation timed out.')),
          );
        }),
    );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    expect(container.textContent).toContain('OLD-QR');

    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(container.textContent).not.toContain('OLD-QR');
    // The stall must land in the error branch so a recovery affordance is on
    // screen instead of the expired copy idling forever.
    // 固まった更新はエラー分岐（role="alert"）に入らなければならない。そうすれば期限切れの表示が
    // いつまでも放置されず、復帰用の操作（Retry）が画面に出る。
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('Retry');
  });

  // 【補足】更新リクエストがまだ実行中（永遠に解決しない Promise）のまま QR が期限切れになった場合、
  // エラー表示（alert）ではなく「期限切れ」表示にしつつ、手動 Retry で新しい POST を出せることを検証する。
  it('offers a manual retry while an expired refresh is still in flight', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockResolvedValueOnce(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=old',
        qrText: 'OLD-QR',
        expiresInMs: 60_000,
      }),
    );
    vi.mocked(fetch).mockImplementation(() => new Promise<Response>(() => {}));
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );

    await act(async () => vi.advanceTimersByTimeAsync(61_000));
    expect(container.textContent).toContain('QR code expired');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Retry');
    expect(retry).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      retry!.click();
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  // 【補足】最初の取得が一時的に失敗しても、5 秒後の自動再試行で回復し、エラー表示が消えることを検証する。
  it('recovers from a failed refresh without a manual retry', async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=recovered',
        qrText: 'RECOVERED-QR',
        expiresInMs: 60_000,
      }),
    );
    mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mobile access"]')!
        .click(),
    );
    expect(container.textContent).toContain('offline');

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain('RECOVERED-QR');
    expect(container.textContent).not.toContain('offline');
  });

  // 【補足】ポップオーバーを閉じたら QR と URL を即座に DOM から消すこと（セキュリティ上の配慮）。
  it('clears the QR material when the popover closes', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://qwen.test/#pairing=one-time',
        qrText: 'QR-TEXT',
        expiresInMs: 60_000,
      }),
    );
    mount();
    await openPopover();
    expect(container.textContent).toContain('QR-TEXT');

    const close = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Close test popover');
    if (!close) throw new Error('close button not found');
    act(() => close.click());

    // A stale frame must not outlive the popover: the invitation the daemon
    // issued is single-use and expires within a minute.
    // 古い表示をポップオーバーより長く残してはならない: デーモンが発行した招待（ペアリング）は
    // 1 回限りで、1 分以内に失効する。
    expect(container.textContent).not.toContain('QR-TEXT');
    expect(container.textContent).not.toContain('#pairing=');
  });

  // 【補足】ローカルコントロールが無効なら「オフです」と表示し、「Open Settings」で設定画面を開く
  // コールバック（onOpenSettings）が呼ばれることを検証する。
  it('prompts to open Settings when Local Control is off', async () => {
    vi.mocked(fetch).mockResolvedValue(localControlResponse({ active: false }));
    const onOpenSettings = vi.fn();
    mount(onOpenSettings);
    await openPopover();

    expect(container.textContent).toContain('Local Control is off');
    const button = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((el) => el.textContent?.includes('Open Settings'));
    if (!button) throw new Error('Open Settings button not found');
    act(() => {
      button.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  // 【補足】状態取得が失敗したとき、応答の error メッセージを表示すること。
  it('shows the error when the status request fails', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({ error: 'daemon unreachable' }, false, 500),
    );
    mount();
    await openPopover();

    expect(container.textContent).toContain('daemon unreachable');
  });

  // 【補足】デーモンが URL を伏せて返した（urlRedacted: true）場合、「ここには表示しない」旨のヒントを出す。
  it('shows the redacted hint when the daemon withholds the pairing URL', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({ active: true, urlRedacted: true }),
    );
    mount();
    await openPopover();

    expect(container.textContent).toContain(
      'The pairing URL is not shown here',
    );
  });

  // 【補足】「Copy」ボタンでペアリング URL がクリップボード書き込み関数に渡されることを検証する。
  it('copies the pairing URL from the Copy button', async () => {
    vi.mocked(fetch).mockResolvedValue(
      localControlResponse({
        active: true,
        url: 'http://192.168.1.2:8080/ws#token=abc',
        qrText: 'QR-TEXT',
      }),
    );
    mount();
    await openPopover();

    const button = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((el) => el.textContent?.includes('Copy'));
    if (!button) throw new Error('Copy button not found');
    act(() => {
      button.click();
    });
    expect(writeClipboardText).toHaveBeenCalledWith(
      'http://192.168.1.2:8080/ws#token=abc',
    );
  });
});
