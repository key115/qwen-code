// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  ToastHost,
  WindowToastHost,
  requestToast,
  TOAST_REQUEST_EVENT,
  MAX_TOASTS,
  TOAST_AUTO_DISMISS_MS,
  createWebShellToast,
  appendToastDeduped,
  type WebShellToast,
} from './ToastHost';

// 【補足】このファイルの役割: ToastHost.tsx（トースト通知）の単体テスト。次の 3 つを検証する:
// 1. ToastHost の「elevated（前面化）」表示: 全画面ドロワー等の上に出すため portal root へ移すこと
// 2. WindowToastHost: requestToast() の CustomEvent を受けて表示し、重複排除・上限・自動消去、
//    複数シェル同時マウント時や shadow DOM 内での配送先（R4-4 / R4-6 / F2 はレビュー指摘の番号【推測】）
// 3. App（client/App.tsx）と WindowToastHost が共有するキュー操作 createWebShellToast /
//    appendToastDeduped の契約

// 【補足】React に act() 対応のテスト環境であることを知らせるグローバルフラグ。
// globalThis を型アサーション（as）で拡張した型として扱い、プロパティを代入している。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】描画したルートと、後片付けで DOM から外す要素（コンテナ・portal root など）の記録。
const mounted: Array<{ root: Root; containers: HTMLElement[] }> = [];

// 【補足】ToastHost を描画するヘルパー。portalRoot を渡すと WebShellPortalRootContext 経由で
// portal の描画先として提供される（本番では useWebShellPortalRoot() が返す要素）。
// toasts 省略時は 5 秒後に消える info トースト「Saved」1 件を表示する。
function renderToastHost(
  props: { elevated?: boolean; toasts?: readonly WebShellToast[] },
  portalRoot: HTMLElement | null = null,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const containers = [container];
  if (portalRoot) containers.push(portalRoot);
  const root = createRoot(container);
  mounted.push({ root, containers });
  const toasts: readonly WebShellToast[] = props.toasts ?? [
    {
      id: 'toast-1',
      tone: 'info',
      message: 'Saved',
      dismissAt: Date.now() + 5000,
    },
  ];
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <ToastHost
            toasts={toasts}
            onDismiss={() => {}}
            elevated={props.elevated}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return container;
}

afterEach(() => {
  for (const { root, containers } of mounted) {
    act(() => root.unmount());
    for (const container of containers) container.remove();
  }
  mounted.length = 0;
});

// 【補足】トーストホスト要素（data-web-shell-toast-host 属性付き）を探す。
function findHost(root: ParentNode): HTMLElement | null {
  return root.querySelector('[data-web-shell-toast-host]');
}

// 【補足】elevated（前面化）プロップによる表示位置・スタイルの切替テスト群。
describe('ToastHost elevation', () => {
  // 【補足】elevated のときだけ CSS Modules のクラス hostElevated が付くこと。
  it('applies the elevated class only while elevated', () => {
    const container = renderToastHost({ elevated: false });
    const host = findHost(container);
    expect(host).not.toBeNull();
    expect(host?.className).not.toContain('hostElevated');

    const elevatedContainer = renderToastHost({ elevated: true });
    const elevatedHost = findHost(elevatedContainer);
    expect(elevatedHost).not.toBeNull();
    expect(elevatedHost?.className).toContain('hostElevated');
  });

  // 【補足】elevated でなければ、portal root があってもアプリのツリー内に描画されること。
  it('stays in the app tree when not elevated, even with a portal root', () => {
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    const container = renderToastHost({ elevated: false }, portalRoot);
    expect(findHost(container)).not.toBeNull();
    expect(findHost(portalRoot)).toBeNull();
  });

  // 【補足】elevated のときは createPortal で portal root 側へ描画され、元のコンテナには無いこと。
  it('portals into the portal root while elevated', () => {
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    const container = renderToastHost({ elevated: true }, portalRoot);
    // The host leaves the app tree so it shares the portal root's stacking
    // context — in shadow-DOM portal mode that is the only place it can
    // paint above the fullscreen drawer surface.
    //
    // 日本語
    // ホストはアプリのツリーを離れ、portal root と同じ重ね合わせコンテキスト（stacking context）に入る。
    // shadow DOM の portal モードでは、全画面ドロワーの面より上に描画できる場所はそこしかない。
    expect(findHost(container)).toBeNull();
    const host = findHost(portalRoot);
    expect(host).not.toBeNull();
    expect(host?.className).toContain('hostElevated');
  });

  // 【補足】トーストが 0 件ならホスト要素自体を描画しないこと。
  it('renders nothing without toasts', () => {
    const container = renderToastHost({ elevated: true, toasts: [] });
    expect(findHost(container)).toBeNull();
  });

  // 【補足】自動消去は「表示からの経過時間」ではなく締切時刻 dismissAt 基準であること。
  // 2.5 秒後に elevated へ切り替える（portal 移動で ToastItem が再マウントされる）と、
  // そこからさらに 2.5 秒（合計 5 秒）で onDismiss が 1 回だけ呼ばれ、再マウントで
  // タイマーが 5 秒から再始動して二重に消去されないことを確認する。
  it('keeps the auto-dismiss countdown across an elevation remount', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const toast: WebShellToast = {
      id: 'toast-1',
      tone: 'info',
      message: 'Saved',
      dismissAt: Date.now() + 5000,
    };
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, containers: [container, portalRoot] });
    const render = (elevated: boolean) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <ToastHost
                toasts={[toast]}
                onDismiss={onDismiss}
                elevated={elevated}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    try {
      render(false);
      act(() => {
        vi.advanceTimersByTime(2500);
      });
      // Elevating portals the host out of the app tree, remounting the item;
      // the countdown must continue from the original deadline, not restart.
      //
      // 日本語
      // 前面化するとホストが portal でアプリのツリーの外へ移り、項目が再マウントされる。
      // カウントダウンは再スタートせず、元の締切から継続しなければならない。
      render(true);
      expect(findHost(portalRoot)).not.toBeNull();
      expect(onDismiss).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(2500);
      });
      expect(onDismiss).toHaveBeenCalledWith('toast-1');
      // A re-armed full timer on the remount would dismiss again at 7500ms.
      // （再マウント時にタイマーを満額で張り直していたら、7500ms でもう一度消去されてしまう。）
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】WindowToastHost（App の状態を持たないシェル向けの自己完結ホスト）のテスト群。
// requestToast() が発火するイベントを受け取り、自前の状態でトーストを管理する。
describe('WindowToastHost', () => {
  // 【補足】scope を指定せずに WindowToastHost を描画する（window でイベントを受ける）。
  function renderWindowHost(): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, containers: [container] });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WindowToastHost />
        </I18nProvider>,
      );
    });
    return container;
  }

  // 【補足】表示中のトースト要素（data-web-shell-toast 属性付き）を配列で取り出す。
  function toasts(container: HTMLElement): HTMLElement[] {
    return Array.from(container.querySelectorAll('[data-web-shell-toast]'));
  }

  // 【補足】requestToast で要求したトーストが、メッセージと data-tone 属性付きで表示されること。
  it('renders a requested toast with its tone and message', () => {
    const container = renderWindowHost();
    expect(toasts(container)).toHaveLength(0);
    act(() => {
      requestToast('error', 'Could not change the directory.');
    });
    const list = toasts(container);
    expect(list).toHaveLength(1);
    expect(list[0]!.textContent).toContain('Could not change the directory.');
    expect(list[0]!.getAttribute('data-tone')).toBe('error');
  });

  // 【補足】tone とメッセージの組が同じものは 1 件にまとめ、tone が違えば別扱い、空メッセージは無視。
  it('deduplicates by tone+message and ignores empty messages', () => {
    const container = renderWindowHost();
    act(() => {
      requestToast('error', 'same');
      requestToast('error', 'same');
      requestToast('warning', 'same');
      requestToast('error', '');
    });
    const list = toasts(container);
    expect(list).toHaveLength(2);
    expect(
      list.filter((n) => n.getAttribute('data-tone') === 'error'),
    ).toHaveLength(1);
  });

  // 【補足】上限 MAX_TOASTS を超えたら古いものから捨て、最新が末尾に残ること。
  it('caps the stack at MAX_TOASTS, keeping the newest', () => {
    const container = renderWindowHost();
    act(() => {
      for (let i = 0; i < MAX_TOASTS + 2; i++) {
        requestToast('info', `message-${i}`);
      }
    });
    const list = toasts(container);
    expect(list).toHaveLength(MAX_TOASTS);
    expect(list[list.length - 1]!.textContent).toContain(
      `message-${MAX_TOASTS + 1}`,
    );
  });

  // 【補足】TOAST_AUTO_DISMISS_MS（5 秒）経過で自動的に消えること。
  it('auto-dismisses after the shared deadline (R4-4)', () => {
    vi.useFakeTimers();
    try {
      const container = renderWindowHost();
      act(() => {
        requestToast('info', 'transient');
      });
      expect(toasts(container)).toHaveLength(1);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      // A mutated dismissAt far in the future would keep the toast here.
      // （dismissAt が遠い未来に書き換えられていたら、ここでトーストが残ってしまう。）
      expect(toasts(container)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】data-web-shell-root 属性を持つ疑似シェル（ボタン 1 つ + ホスト用 div）を作り、
  // その中に scope=shell の WindowToastHost を描画する。inShadow=true なら shadow DOM
  // （attachShadow）の中にシェルを置き、Web Component として埋め込まれた状況を再現する。
  // 戻り値の button はフォーカスやイベント発火元として使う。
  function mountShell(inShadow = false): {
    shell: HTMLElement;
    host: HTMLElement;
    button: HTMLButtonElement;
  } {
    const shell = document.createElement('div');
    shell.setAttribute('data-web-shell-root', '');
    const button = document.createElement('button');
    shell.appendChild(button);
    const host = document.createElement('div');
    shell.appendChild(host);
    let outer: HTMLElement = shell;
    if (inShadow) {
      const shadowHost = document.createElement('div');
      document.body.appendChild(shadowHost);
      const shadow = shadowHost.attachShadow({ mode: 'open' });
      shadow.appendChild(shell);
      outer = shadowHost;
    } else {
      document.body.appendChild(shell);
    }
    const root = createRoot(host);
    mounted.push({ root, containers: [outer] });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WindowToastHost scope={shell} />
        </I18nProvider>,
      );
    });
    return { shell, host, button };
  }

  // 【補足】同一ページに 2 つのシェルがあるとき、フォーカスのあるシェル A の通知が B に届かないこと。
  it('scopes notices to the acting shell when co-mounted (R4-6)', () => {
    const a = mountShell();
    const b = mountShell();
    // The acting control lives in shell A; its notice must not reach B.
    // （操作したコントロールはシェル A にあるので、その通知が B に届いてはならない。）
    a.button.focus();
    act(() => {
      requestToast('error', 'shell-a notice');
    });
    expect(toasts(a.host)).toHaveLength(1);
    expect(toasts(b.host)).toHaveLength(0);
  });

  // 【補足】どこにもフォーカスが無くても、シェルが 1 つだけなら通知がそこに届くこと。
  it('delivers an unfocused notice to the single mounted shell (R4-6)', () => {
    const a = mountShell();
    // document.activeElement stays on body: an effect-driven call must not
    // vanish just because nothing inside the shell holds focus.
    //
    // 日本語
    // document.activeElement は body のまま。シェル内で何もフォーカスを持っていないという
    // だけで、effect 起点の呼び出しが消えてはならない。
    act(() => {
      requestToast('error', 'unfocused notice');
    });
    expect(toasts(a.host)).toHaveLength(1);
  });

  // 【補足】shadow DOM 内のシェルでも、フォーカス要素を shadowRoot.activeElement で辿って届くこと。
  it('delivers a notice from a shell mounted in a shadow root (R4-6)', () => {
    const a = mountShell(true);
    a.button.focus();
    // document.activeElement is the shadow host; the walk must descend.
    // （document.activeElement は shadow host を指すので、探索は内側へ降りていく必要がある。）
    act(() => {
      requestToast('error', 'shadow notice');
    });
    expect(toasts(a.host)).toHaveLength(1);
  });

  // 【補足】requestToast の第 3 引数 scope が、別シェルにあるフォーカスより優先されること。
  it('an explicit scope wins over focus in another shell (R4-6)', () => {
    const a = mountShell();
    const b = mountShell();
    b.button.focus();
    act(() => {
      requestToast('error', 'owned by a', a.shell);
    });
    expect(toasts(a.host)).toHaveLength(1);
    expect(toasts(b.host)).toHaveLength(0);
  });

  // 【補足】シェル内の子孫要素で発火したイベントが、バブリング（bubbles: true）でシェルルートの
  // リスナーまで届くこと。
  it('bubbles from a scoped descendant to the shell host (R4-4)', () => {
    const a = mountShell();
    act(() => {
      // Dispatch on a descendant: the host on the shell root only receives
      // it while the event bubbles.
      // （子孫要素で発火する。シェルルート上のホストは、イベントがバブリングする場合にだけ受け取れる。）
      requestToast('info', 'bubbling notice', a.button);
    });
    expect(toasts(a.host)).toHaveLength(1);
  });

  // 【補足】シェルルートで発火したイベントが、シェルのホストと window のリスナー（App 側）の両方に
  // 届くこと。WindowToastHost がイベントの伝播を止めていないことの確認でもある。
  it('still reaches a window listener from a shell-root dispatch (R4-4)', () => {
    const a = mountShell();
    const windowListener = vi.fn();
    window.addEventListener(TOAST_REQUEST_EVENT, windowListener);
    try {
      act(() => {
        requestToast('info', 'for app', a.shell);
      });
      // App's daemon-shell host listens on window; dropping bubbles would
      // cut it off from shell-root dispatches.
      //
      // 日本語
      // App のデーモンシェル用ホストは window で待ち受けている。bubbles を外すと、
      // シェルルートで発火したイベントがそこに届かなくなる。
      expect(windowListener).toHaveBeenCalledOnce();
      expect(toasts(a.host)).toHaveLength(1);
    } finally {
      window.removeEventListener(TOAST_REQUEST_EVENT, windowListener);
    }
  });

  // 【補足】shadow DOM 内の要素で発火したイベントも composed: true により shadow 境界を越え、
  // window のリスナーに届くこと。
  it('composed lets a shadow-root dispatch reach a window listener (F2)', () => {
    const a = mountShell(true);
    const windowListener = vi.fn();
    window.addEventListener(TOAST_REQUEST_EVENT, windowListener);
    try {
      act(() => {
        // Dispatch on an element INSIDE the shadow tree: only a composed
        // event crosses the shadow boundary to reach window.
        // （shadow ツリーの内側の要素で発火する。composed なイベントだけが shadow 境界を越えて window に届く。）
        requestToast('info', 'crossing the boundary', a.button);
      });
      expect(windowListener).toHaveBeenCalledOnce();
      expect(toasts(a.host)).toHaveLength(1);
    } finally {
      window.removeEventListener(TOAST_REQUEST_EVENT, windowListener);
    }
  });
});

// 【補足】App.tsx と WindowToastHost が共通で使うキュー操作関数の契約テスト。
// どちらのホストでも同じ挙動（締切方式・重複の扱い・上限）になることを保証する。
describe('shared toast queue contract (App + WindowToastHost)', () => {
  // 【補足】createWebShellToast が「表示時間」ではなく締切時刻 dismissAt = 現在時刻 + 5 秒を持ち、
  // id が時刻と連番から作られることを、Date.now を固定して確認する。
  it('creates a deadline-based toast, not a fresh duration', () => {
    const now = 1_700_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const toast = createWebShellToast('error', 'boom', 7);
      expect(toast.dismissAt).toBe(now + TOAST_AUTO_DISMISS_MS);
      expect(toast.id).toBe(`web-shell-toast-${now}-7`);
      expect(toast.tone).toBe('error');
      expect(toast.message).toBe('boom');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】同じ tone+message のトーストが再度来たら、古い方を取り除き新しい方を末尾（最新）に置く。
  it('moves a tone+message repeat to the top instead of stacking twice', () => {
    const a = createWebShellToast('error', 'same', 1);
    const b = createWebShellToast('info', 'other', 2);
    const repeat = createWebShellToast('error', 'same', 3);
    const stack = appendToastDeduped(appendToastDeduped([a], b), repeat);
    expect(stack.map((toast) => toast.message)).toEqual(['other', 'same']);
    expect(stack[1]).toBe(repeat);
  });

  // 【補足】メッセージが同じでも tone が違えば別のトーストとして両方残る。
  it('does not dedupe the same message under a different tone', () => {
    const a = createWebShellToast('error', 'same', 1);
    const b = createWebShellToast('warning', 'same', 2);
    const stack = appendToastDeduped([a], b);
    expect(stack).toEqual([a, b]);
  });

  // 【補足】MAX_TOASTS + 2 件追加すると、最古の 2 件（m0, m1）が捨てられること。
  it('caps the stack at MAX_TOASTS, dropping the oldest', () => {
    let stack: WebShellToast[] = [];
    for (let i = 0; i < MAX_TOASTS + 2; i += 1) {
      stack = appendToastDeduped(
        stack,
        createWebShellToast('info', `m${i}`, i),
      );
    }
    expect(stack).toHaveLength(MAX_TOASTS);
    expect(stack.map((toast) => toast.message)).toEqual(
      Array.from({ length: MAX_TOASTS }, (_, i) => `m${i + 2}`),
    );
  });
});
