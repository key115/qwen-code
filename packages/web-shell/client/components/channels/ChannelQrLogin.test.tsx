/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
} from '@qwen-code/sdk/daemon';

const { I18nProvider } = await import('../../i18n');
const { ChannelQrLogin } = await import('./ChannelQrLogin');

// 【補足】このファイルの役割: ChannelQrLogin.tsx（チャネルの QR コードログイン／バインドパネル）の単体テスト。
// - jsdom 上に React ルートを作って実際に描画し、ボタンをクリックして挙動を確かめる（E2E ではない）。
// - デーモン API はすべて actions（start/state/cancel/release）のモックで差し替える。本番では
//   daemon/workspace/hooks/useDaemonChannels.ts の qrLogin が作るもの。
// - 偽タイマー（vi.useFakeTimers）で 2 秒間隔のポーリングを時間を進めて再現する。
// - 検証の柱は 3 つ: (1) 表示とポーリングの基本動作、(2) アンマウント時のキャンセル
//   （デーモンのログイン枠は 4 つしかないためリーク防止が重要）、(3) pagehide（リロード/タブ閉じ）時の release。
// 【補足】トップレベル await の動的 import は ESM ならではの書き方（Java には無い）。

// 【補足】テスト用の固定データ。VIEW は pending 中のログインセッション、START は start() の応答
// （attached: false = このパネル自身が新規作成したログイン、という意味）。
const VIEW: DaemonChannelQrLoginView = {
  loginId: 'login-1',
  channelType: 'qq',
  channelName: 'qq-bot',
  status: 'pending',
  expiresAt: 9_999_999,
  qrCodeDataUrl: 'data:image/png;base64,AAAA',
};
const START: DaemonChannelQrLoginStartResult = { ...VIEW, attached: false };

let container: HTMLDivElement;
let root: Root;
let unmounted: boolean;

// 【補足】actions のモックを作るファクトリ。overrides で一部の関数だけ差し替えられる。
// 各関数は vi.fn で包まれるので、呼び出し回数・引数・呼び出し順（invocationCallOrder）を検証できる。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
function actions(overrides?: {
  start?: () => Promise<DaemonChannelQrLoginStartResult>;
  state?: (id: string) => Promise<DaemonChannelQrLoginView>;
  cancel?: (id: string) => Promise<DaemonChannelQrLoginView>;
}) {
  return {
    start: vi.fn(overrides?.start ?? (async () => START)),
    state: vi.fn(overrides?.state ?? (async () => VIEW)),
    cancel: vi.fn(
      overrides?.cancel ??
        (async () => ({
          ...VIEW,
          status: 'cancelled' as const,
        })),
    ),
    release: vi.fn(async () => undefined),
  };
}

// 【補足】I18nProvider で包んで ChannelQrLogin を描画するヘルパー。同じ root に再度呼ぶと
// 「親の再描画（props 変更）」を再現できる。act() は React の state 更新・effect を確定させてから戻る。
async function render(
  props: {
    channelName?: string;
    actions?: ReturnType<typeof actions>;
    onBound?: () => void;
    language?: 'en' | 'zh-CN';
  } = {},
) {
  const a = props.actions ?? actions();
  const onBound = props.onBound ?? vi.fn();
  await act(async () => {
    root.render(
      <I18nProvider language={props.language ?? 'en'}>
        <ChannelQrLogin
          channelName={props.channelName ?? 'qq-bot'}
          actions={a}
          onBound={onBound}
        />
      </I18nProvider>,
    );
  });
  return { a, onBound };
}

// 【補足】表示テキストでボタンを探してクリックするヘルパー（ラベルは英語ロケールの文言）。
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes(label),
  ) as HTMLButtonElement | undefined;

async function click(label: string) {
  const b = button(label);
  expect(b, `button ${label}`).toBeDefined();
  await act(async () => {
    b!.click();
  });
}

// 【補足】各テストの前に偽タイマーと新しい DOM コンテナ・React ルートを用意し、後で片付ける。
// unmounted フラグは、テスト内で明示的にアンマウント済みなら afterEach で二重アンマウントしないためのもの。
beforeEach(() => {
  vi.useFakeTimers();
  unmounted = false;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (!unmounted) {
    await act(async () => {
      root.unmount();
    });
  }
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function unmount() {
  unmounted = true;
  await act(async () => {
    root.unmount();
  });
}

// 【補足】基本動作: 開始・ポーリング・成功/キャンセル/失敗/期限切れ・ロケール表示。
describe('ChannelQrLogin', () => {
  // 【補足】開始するとデーモンが返した QR 画像（data URL）がそのまま <img> に表示されること。
  it('renders the image the daemon produced after starting', async () => {
    const { a } = await render();
    await click('Scan to bind');
    expect(a.start).toHaveBeenCalledWith('qq-bot');
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe(VIEW.qrCodeDataUrl);
  });

  it('keeps polling even when the parent passes a fresh actions object', async () => {
    const first = actions();
    const { onBound } = await render({ actions: first });
    await click('Scan to bind');
    expect(first.state).not.toHaveBeenCalled();

    // A parent re-render hands down a new object identity; the interval must
    // survive it rather than being torn down before it ever fires.
    // 親の再描画で新しいオブジェクト（別の参照）が渡されても、インターバルは一度も発火しないうちに
    // 破棄されてはならず、生き残る必要がある。
    // 【補足】2 秒進めた後、新しい actions（second）の state が呼ばれていればポーリングが継続している証拠。
    const second = actions();
    await render({ actions: second, onBound });
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(second.state).toHaveBeenCalledWith('login-1');
  });

  // 【補足】ポーリングで succeeded を受け取ったら「Bot bound」を表示し、onBound（エディタの再読み込み）を
  // 1 回だけ呼ぶこと。同じ成功を何度ポーリングしても二重に呼ばない（boundFor ref の検証）。
  it('reports the bound state once and reloads once', async () => {
    const succeeded: DaemonChannelQrLoginView = {
      ...VIEW,
      status: 'succeeded',
      qrCodeDataUrl: undefined,
    };
    const a = actions({ state: async () => succeeded });
    const { onBound } = await render({ actions: a });
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(onBound).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Bot bound');

    // A further poll of the same terminal session must not reload again.
    // 同じ終了済みセッションをさらにポーリングしても、再読み込みを再度行ってはならない。
    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    expect(onBound).toHaveBeenCalledTimes(1);
  });

  // 【補足】終了状態（ここでは cancelled）になったら loginId が undefined になり、ポーリングが止まること。
  // 呼び出し回数を記録し、さらに 6 秒進めても増えないことで確認する。
  it('stops polling once the session is terminal', async () => {
    const a = actions({
      state: async () => ({ ...VIEW, status: 'cancelled' as const }),
    });
    await render({ actions: a });
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    const calls = a.state.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(6_000);
    });
    expect(a.state.mock.calls.length).toBe(calls);
  });

  // 【補足】Cancel ボタンで pending のログインがキャンセルされ、QR 画像が消えて「Binding cancelled」になること。
  it('cancels the pending session', async () => {
    const { a } = await render();
    await click('Scan to bind');
    await click('Cancel');
    expect(a.cancel).toHaveBeenCalledWith('login-1');
    expect(container.textContent).toContain('Binding cancelled');
    expect(container.querySelector('img')).toBeNull();
  });

  // 【補足】start が例外を投げたらそのメッセージをエラー表示し、QR 画像は出さないこと。
  it('surfaces a start failure without rendering a code', async () => {
    const a = actions({
      start: async () => {
        throw new Error('channel must be saved first');
      },
    });
    await render({ actions: a });
    await click('Scan to bind');
    expect(container.textContent).toContain('channel must be saved first');
    expect(container.querySelector('img')).toBeNull();
  });

  // 【補足】channelName が変わったら前のチャネルの QR コードを破棄すること（別チャネルへの誤バインド防止）。
  it('drops the previous code when the channel changes', async () => {
    const { a } = await render();
    await click('Scan to bind');
    expect(container.querySelector('img')).not.toBeNull();
    await render({ channelName: 'other-bot', actions: a });
    expect(container.querySelector('img')).toBeNull();
  });

  it('cancels the stale session before asking for a new code', async () => {
    // The daemon reattaches a pending login and returns the identical view, so
    // a retry that does not cancel first would leave the old code on screen.
    // デーモンは pending のログインに再接続して同一のビューを返すので、先にキャンセルしない再試行では
    // 古いコードが画面に残ってしまう。
    // 【補足】「New code」ボタン（pending 中の再生成）で cancel → start の順に呼ばれることを検証する。
    const a = actions({ start: async () => ({ ...START, attached: true }) });
    await render({ actions: a });
    await click('Scan to bind');
    expect(a.cancel).not.toHaveBeenCalled();
    await click('New code');
    expect(a.cancel).toHaveBeenCalledWith('login-1');
    expect(a.start).toHaveBeenCalledTimes(2);
    // Cancel must precede the second start, not follow it.
    // キャンセルは 2 回目の start より前でなければならない（後ではない）。
    // 【補足】invocationCallOrder は全モックを通した呼び出しの通し番号なので、前後関係を比較できる。
    const cancelOrder = a.cancel.mock.invocationCallOrder[0]!;
    const secondStart = a.start.mock.invocationCallOrder[1]!;
    expect(cancelOrder).toBeLessThan(secondStart);
  });

  // 【補足】ポーリングがエラーコード channel_qr_login_not_found で失敗したら「期限切れ」として扱うこと。
  it('treats a missing session as expired', async () => {
    const a = actions({
      state: async () => {
        throw Object.assign(new Error('gone'), {
          body: { code: 'channel_qr_login_not_found' },
        });
      },
    });
    await render({ actions: a });
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(container.textContent).toContain('The code expired');
  });

  // 【補足】一時的なネットワーク失敗（エラーコード無し）では期限切れにせず、QR を表示したままポーリングを続けること。
  it('keeps a live session pending through a transient poll failure', async () => {
    const a = actions({
      state: async () => {
        throw new Error('socket hang up');
      },
    });
    await render({ actions: a });
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    // Still scannable, and still polling.
    // まだスキャン可能で、ポーリングも続いている。
    expect(container.querySelector('img')).not.toBeNull();
    expect(container.textContent).not.toContain('The code expired');
    const calls = a.state.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(a.state.mock.calls.length).toBeGreaterThan(calls);
  });

  // 【補足】zh-CN ロケールでは中国語ラベル（扫码绑定 = スキャンしてバインド）が表示されること（i18n の検証）。
  it('renders Chinese labels under the zh locale', async () => {
    await render({ language: 'zh-CN' });
    expect(container.textContent).toContain('扫码绑定');
    expect(container.textContent).not.toContain('Scan to bind');
  });
});

// 【補足】アンマウント時（エディタを閉じたとき）のキャンセル処理の検証群。
// 「自分が作成した」「まだ pending」のログインだけをキャンセルし、それ以外には触れないことが要点。
// 放置すると、デーモン側のワークスペースあたり 4 つのログイン枠が埋まり、本物のバインドが拒否される。
describe('ChannelQrLogin unmount cleanup', () => {
  it('cancels the live login when the editor closes', async () => {
    // The daemon holds one of the workspace's four slots and keeps polling
    // Tencent with no panel on screen, so an abandoned session must be dropped.
    // デーモンはワークスペースの 4 枠のうち 1 つを占有し、パネルが画面に無くても Tencent への
    // ポーリングを続けるので、放棄されたセッションは破棄しなければならない。
    const { a } = await render();
    await click('Scan to bind');
    expect(a.cancel).not.toHaveBeenCalled();
    await unmount();
    expect(a.cancel).toHaveBeenCalledWith('login-1');
  });

  // 【補足】マウントされたままポーリングが何度走っても（effect の再実行があっても）キャンセルしないこと。
  it('does not cancel while the panel stays mounted across polls', async () => {
    const { a } = await render();
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(6_000);
    });
    expect(a.state.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(a.cancel).not.toHaveBeenCalled();
  });

  it('does not cancel when the parent passes a fresh actions object', async () => {
    // The host may rebuild the actions object on re-render. A cleanup keyed on
    // its identity would drop a login the operator is still waiting on.
    // ホストは再描画のたびに actions オブジェクトを作り直すことがある。その同一性をキーにした
    // クリーンアップだと、オペレーターがまだ待っているログインを破棄してしまう。
    // 【補足】実装は actionsRef で最新の actions を保持し、アンマウント時だけキャンセルする。
    const first = actions();
    await render({ actions: first });
    await click('Scan to bind');
    const second = actions();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelQrLogin
            channelName="qq-bot"
            actions={second}
            onBound={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(first.cancel).not.toHaveBeenCalled();
    expect(second.cancel).not.toHaveBeenCalled();
    await unmount();
    // The latest identity is the one that must issue the cancel.
    // キャンセルを発行すべきなのは最新の actions のほう。
    expect(second.cancel).toHaveBeenCalledWith('login-1');
    expect(first.cancel).not.toHaveBeenCalled();
  });

  // 【補足】既に succeeded のログインはアンマウントしてもキャンセルしないこと（確定したバインドを壊さない）。
  it('does not cancel a login that already succeeded', async () => {
    const a = actions({
      state: async () => ({ ...VIEW, status: 'succeeded' as const }),
    });
    await render({ actions: a });
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await unmount();
    expect(a.cancel).not.toHaveBeenCalled();
  });

  // 【補足】ログインを開始していなければアンマウント時に何もキャンセルしないこと。
  it('does not cancel anything when no login was started', async () => {
    const { a } = await render();
    await unmount();
    expect(a.cancel).not.toHaveBeenCalled();
  });

  it('attaches a rejection handler to the unmount cancel', async () => {
    const calls: string[] = [];
    let handlerAttached = false;
    const base = actions();
    // A plain function, not vi.fn: the mock wrapper neutralises the returned
    // rejection. The promise is real and really rejects, but its `catch` is
    // instrumented so the cell owns its oracle — relying on the runner to fail
    // on an unhandled rejection would be vacuous here, because this package
    // ignores unhandled errors off Linux.
    // vi.fn ではなく素の関数にしている: モックのラッパーは返されたリジェクトを無害化してしまうため。
    // Promise は本物で実際にリジェクトするが、その `catch` を計測用に差し替えて、このテスト自身が
    // 判定基準（oracle）を持つようにしている。未処理リジェクトでランナーが失敗することに頼るのは
    // ここでは無意味（vacuous）になる。このパッケージは Linux 以外では未処理エラーを無視する設定だから。
    // 【補足】つまり「アンマウント時の cancel に .catch() が付いているか」を handlerAttached で直接確かめる。
    const plain = {
      start: base.start,
      state: base.state,
      release: base.release,
      cancel: (id: string) => {
        calls.push(id);
        const rejecting: Promise<DaemonChannelQrLoginView> = Promise.reject(
          new Error('daemon went away'),
        );
        const realCatch = rejecting.catch.bind(rejecting);
        rejecting.catch = ((onRejected: (reason: unknown) => unknown) => {
          handlerAttached = true;
          return realCatch(onRejected);
        }) as typeof rejecting.catch;
        return rejecting;
      },
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelQrLogin
            channelName="qq-bot"
            actions={plain}
            onBound={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await click('Scan to bind');
    await unmount();
    expect(calls).toEqual(['login-1']);
    // Nobody is left to show the failure to, so the cleanup must swallow it.
    // 失敗を表示する相手はもういないので、クリーンアップはエラーを握りつぶさなければならない。
    expect(handlerAttached).toBe(true);
  });

  it('cancels a login created after the panel unmounted', async () => {
    // The POST is still in flight at unmount, so `view` is undefined and the
    // cleanup sees no id. The creator is the only place that ever learns it.
    // アンマウント時点では POST がまだ処理中なので `view` は undefined で、クリーンアップは id を知らない。
    // id を知り得るのは作成処理（start）だけ。
    // 【補足】start の Promise を手動で解決できるようにして「アンマウント後に応答が届く」状況を作る。
    // `let x!: T` の `!` は「後で必ず代入される」と型チェッカーに伝える明確代入アサーション。
    let resolveStart!: (value: DaemonChannelQrLoginStartResult) => void;
    const a = actions({
      start: () =>
        new Promise<DaemonChannelQrLoginStartResult>((resolve) => {
          resolveStart = resolve;
        }),
    });
    await render({ actions: a });
    await click('Scan to bind');
    await unmount();
    expect(a.cancel).not.toHaveBeenCalled();
    await act(async () => {
      resolveStart(START);
    });
    expect(a.cancel).toHaveBeenCalledWith('login-1');
  });

  // 【補足】アンマウント後に届いた start 結果に対する cancel にも .catch() が付いていること（上の計測手法と同じ）。
  it('attaches a rejection handler to the late-arrival cancel', async () => {
    let resolveStart!: (value: DaemonChannelQrLoginStartResult) => void;
    let handlerAttached = false;
    const base = actions({
      start: () =>
        new Promise<DaemonChannelQrLoginStartResult>((resolve) => {
          resolveStart = resolve;
        }),
    });
    const plain = {
      start: base.start,
      state: base.state,
      release: base.release,
      cancel: () => {
        const rejecting: Promise<DaemonChannelQrLoginView> = Promise.reject(
          new Error('daemon went away'),
        );
        const realCatch = rejecting.catch.bind(rejecting);
        rejecting.catch = ((onRejected: (reason: unknown) => unknown) => {
          handlerAttached = true;
          return realCatch(onRejected);
        }) as typeof rejecting.catch;
        return rejecting;
      },
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelQrLogin
            channelName="qq-bot"
            actions={plain}
            onBound={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await click('Scan to bind');
    await unmount();
    await act(async () => {
      resolveStart(START);
    });
    expect(handlerAttached).toBe(true);
  });

  // 【補足】アンマウント後に届いた結果が既に succeeded なら、キャンセルしないこと。
  it('does not cancel a late result that already succeeded', async () => {
    let resolveStart!: (value: DaemonChannelQrLoginStartResult) => void;
    const a = actions({
      start: () =>
        new Promise<DaemonChannelQrLoginStartResult>((resolve) => {
          resolveStart = resolve;
        }),
    });
    await render({ actions: a });
    await click('Scan to bind');
    await unmount();
    await act(async () => {
      resolveStart({ ...START, status: 'succeeded' });
    });
    expect(a.cancel).not.toHaveBeenCalled();
  });

  it('does not cancel a login it attached to rather than created', async () => {
    // The web shell sends no client id, so the daemon reattaches across tabs
    // and hands back a peer's loginId. Closing this panel must not pull the
    // code out from under the tab that created it.
    // Web シェルはクライアント id を送らないので、デーモンはタブをまたいで再接続し、他者の loginId を
    // 返してくる。このパネルを閉じても、それを作成したタブから QR コードを奪ってはならない。
    // 【補足】attached: true は「既存ログインへの再接続」を意味し、このパネルは所有者ではない。
    const a = actions({ start: async () => ({ ...START, attached: true }) });
    await render({ actions: a });
    await click('Scan to bind');
    expect(container.querySelector('img')).not.toBeNull();
    await unmount();
    expect(a.cancel).not.toHaveBeenCalled();
  });

  // 【補足】アンマウント後に届いた結果が attached（他者のログイン）なら、キャンセルしないこと。
  it('does not cancel a late result it attached to', async () => {
    let resolveStart!: (value: DaemonChannelQrLoginStartResult) => void;
    const a = actions({
      start: () =>
        new Promise<DaemonChannelQrLoginStartResult>((resolve) => {
          resolveStart = resolve;
        }),
    });
    await render({ actions: a });
    await click('Scan to bind');
    await unmount();
    await act(async () => {
      resolveStart({ ...START, attached: true });
    });
    expect(a.cancel).not.toHaveBeenCalled();
  });
});

// 【補足】pagehide（リロード・タブ閉じ）時の release 検証群。React のクリーンアップが走らない経路なので、
// window の pagehide イベントで release（keepalive 付きリクエスト）を送る実装を確かめる。
describe('ChannelQrLogin pagehide release', () => {
  // 【補足】window に pagehide イベントを発火させるヘルパー（persisted 無し = 本当にページを離れる扱い）。
  const pagehide = async () => {
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
  };

  it('releases the login it created when the page goes away', async () => {
    // A reload or tab close runs no React cleanup, so this is the only release
    // for the abandonment path operators use most.
    // リロードやタブを閉じる操作では React のクリーンアップが走らないので、オペレーターが最もよく使う
    // 放棄経路での解放手段はこれしかない。
    // 【補足】pagehide では cancel ではなく release が呼ばれることも併せて確認している。
    const { a } = await render();
    await click('Scan to bind');
    await pagehide();
    expect(a.release).toHaveBeenCalledWith('login-1');
    expect(a.cancel).not.toHaveBeenCalled();
  });

  it('does not release on a back/forward-cache freeze', async () => {
    // Pressing Back restores this panel with the code still on screen, so a
    // release here would cancel a login the operator never abandoned.
    // 「戻る」を押すとこのパネルは QR コードを表示したまま復元されるので、ここで解放すると
    // オペレーターが放棄していないログインをキャンセルしてしまう。
    // 【補足】persisted: true の pagehide は bfcache（バック/フォワードキャッシュ）への退避を表す。
    const { a } = await render();
    await click('Scan to bind');
    await act(async () => {
      window.dispatchEvent(
        Object.assign(new Event('pagehide'), { persisted: true }),
      );
    });
    expect(a.release).not.toHaveBeenCalled();
    expect(a.cancel).not.toHaveBeenCalled();
  });

  // 【補足】他者のログインに再接続（attached）した場合は pagehide でも解放しないこと。
  it('does not release a login it attached to', async () => {
    const a = actions({ start: async () => ({ ...START, attached: true }) });
    await render({ actions: a });
    await click('Scan to bind');
    await pagehide();
    expect(a.release).not.toHaveBeenCalled();
  });

  // 【補足】既に成功したログインは pagehide でも解放しないこと。
  it('does not release a login that already succeeded', async () => {
    const a = actions({
      state: async () => ({ ...VIEW, status: 'succeeded' as const }),
    });
    await render({ actions: a });
    await click('Scan to bind');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await pagehide();
    expect(a.release).not.toHaveBeenCalled();
  });

  // 【補足】アンマウント後は pagehide リスナーが外れていること（removeEventListener の検証）。
  // mockClear で、アンマウント時の挙動による記録を消してから pagehide だけを観測する。
  it('stops listening once the panel unmounts', async () => {
    const { a } = await render();
    await click('Scan to bind');
    await unmount();
    a.release.mockClear();
    await pagehide();
    expect(a.release).not.toHaveBeenCalled();
  });
});
