// @vitest-environment jsdom

import {
  act,
  startTransition,
  Suspense,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ManagedAgentWebShell.tsx（Java 製 managed-agent-server と通信する
// 「Managed 専用」Web Shell の公開コンポーネント）のテスト。jsdom 上で React を描画して検証する。
// 主な検証対象:
//   1. 設定ガード: Provider も baseUrl も無いときはエラー境界（ErrorBoundary）で失敗を表示し、
//      設定が届いたら自動復旧する（resetKeys）
//   2. Provider の生成・安定性: コールバックが変わっても Provider を作り直さない／スコープ（テナント）が
//      変わったら作り直し、前のスコープのセッション ID を持ち越さない
//   3. 選択中セッションの管理: ホストが制御する（controlled / hostSessionOnly）場合と内部管理の場合
//   4. ホスト DOM へのナビゲーション portal と、テーマ・言語・CSS 変数の同期
//   5. トースト通知がシェルごとに分離されること
// 子の ManagedSessionsPage はモックにして、受け取った props を captured に記録して検証する。
//
// 【補足】captured はテスト間で共有する記録用オブジェクト。vi.hoisted() で作るのは、
// ファイル先頭へ巻き上げられる vi.mock() の工場関数から参照できるようにするため。
//   props / renders: ManagedSessionsPage が最後に受け取った props / 全描画分の props
//   probeRequests: true のとき、Provider が変わるたびにモック内から listSessions を発行する
//   requests: その発行した Promise（完了待ちに使う）
//   committed: 実際にコミット（画面反映）された描画の Provider だけを記録
//   navigation / archived: renderNavigation 系の描画結果
const captured = vi.hoisted(() => ({
  props: undefined as unknown,
  renders: [] as unknown[],
  probeRequests: false,
  requests: [] as Array<Promise<unknown>>,
  // Providers from commits only — a discarded render never fires an effect.
  // コミットされた描画の Provider だけ。破棄された描画では effect が実行されないため含まれない。
  committed: [] as unknown[],
  navigation: null as unknown,
  archived: null as unknown,
}));

// 【補足】ManagedSessionsPage のモック。本物はセッション一覧や会話画面を描画する大きなコンポーネントだが、
// ここでは「ManagedAgentWebShell が子に何を渡したか」だけを見たいので、props を記録し、
// ナビゲーション描画関数があれば仮の <nav> を渡して呼び出すだけにしている。
// vi.mock の工場関数は async にして react を動的 import している（巻き上げ後でも import できるように）。
vi.mock('./components/managed/ManagedSessionsPage', async () => {
  const { useEffect } = await import('react');
  return {
    ManagedSessionsPage: (props: unknown) => {
      captured.props = props;
      captured.renders.push(props);
      const {
        managedAgentProvider,
        renderNavigation,
        renderArchivedNavigation,
      } = props as {
        managedAgentProvider: ManagedAgentProvider;
        renderNavigation?: (navigation: unknown) => unknown;
        renderArchivedNavigation?: (archived: unknown) => unknown;
      };
      captured.navigation = renderNavigation
        ? renderNavigation(<nav>host list</nav>)
        : null;
      captured.archived = renderArchivedNavigation
        ? renderArchivedNavigation(<nav>archived list</nav>)
        : null;
      // Issues a request from a child effect whenever the provider identity
      // changes — the same trigger ManagedSessionsContent's list effect has.
      // Provider の同一性（オブジェクト参照）が変わるたびに、子の effect からリクエストを発行する。
      // 本物の ManagedSessionsContent が一覧取得を行う effect と同じきっかけを再現している。
      // 【補足】useEffect の依存配列 [managedAgentProvider] は、その値が前回と別オブジェクトになったときだけ再実行させる。
      useEffect(() => {
        captured.committed.push(managedAgentProvider);
        if (captured.probeRequests)
          captured.requests.push(
            managedAgentProvider.listSessions({ clientId: 'probe', limit: 1 }),
          );
      }, [managedAgentProvider]);
      return (
        <div>
          managed-only
          {captured.navigation as ReactNode}
          {captured.archived as ReactNode}
        </div>
      );
    },
  };
});

// 【補足】createJavaManagedAgentProvider は本物の実装のまま vi.fn で包む（スパイ化）。
// 動作は変えずに「呼ばれたか／何回呼ばれたか」を検証できる。Provider を外から注入した場合に
// Java Provider を作らないことの確認などに使う。
vi.mock('./components/managed/java-managed-agent-provider', async () => {
  const actual = await import(
    './components/managed/java-managed-agent-provider'
  );
  return {
    ...actual,
    createJavaManagedAgentProvider: vi.fn(
      actual.createJavaManagedAgentProvider,
    ),
  };
});

import { ManagedAgentWebShell } from './ManagedAgentWebShell';
import { requestToast } from './components/ToastHost';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import shellStyles from './App.module.css';
import { artifact } from './components/managed/managed-tool-result.test-fixtures';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';

describe('ManagedAgentWebShell', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】毎テストで記録をリセットし、新しい描画先 div と React ルートを用意する。
  beforeEach(() => {
    captured.renders = [];
    captured.probeRequests = false;
    captured.requests = [];
    captured.committed = [];
    captured.navigation = null;
    vi.mocked(createJavaManagedAgentProvider).mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // 【補足】Provider も baseUrl も無い＝設定ミス。黙って壊れたリクエストを送るのではなく、
  // エラー境界のフォールバック表示（'Something went wrong'）を出し、エラーメッセージもログに残すことを確認する。
  // console.error はテストの出力を汚さないよう一時的に差し替えて、内容だけ集めている。
  it('fails loudly when neither a provider nor a base URL is supplied', async () => {
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(...args);
    });
    try {
      await act(async () => {
        root.render(<ManagedAgentWebShell />);
      });
    } catch (error) {
      errors.push(error);
    } finally {
      spy.mockRestore();
    }
    // The built-in Java provider must not silently resolve requests against
    // `<origin>/undefined`. The guard throws inside the shell, so its own
    // boundary reports that through the fallback instead of a blank container
    // and still logs the guard's message.
    // 日本語
    // 組み込みの Java Provider が `<origin>/undefined` に対して黙ってリクエストを解決してはならない。
    // ガードはシェルの内側で例外を投げるので、シェル自身のエラー境界が空の画面ではなくフォールバック表示で
    // それを伝え、かつガードのメッセージもログに出す。
    expect(container.textContent).toContain('Something went wrong');
    expect(
      errors.some(
        (error) =>
          error instanceof Error &&
          error.message.includes('requires `baseUrl`'),
      ),
    ).toBe(true);
  });

  // 【補足】baseUrl="" は「未指定」ではなく「同一オリジン」を意味する正しい値として受け付けることを確認する。
  it('accepts an empty base URL as the supported same-origin value', async () => {
    // `new URL('', origin)` resolves to the page origin, which is what the
    // client and its storage key already assume, so `''` is a present prop.
    // `new URL('', origin)` はページのオリジンに解決され、クライアントとその保存キーもそれを前提にしている。
    // だから `''` は「値あり」の prop として扱う。
    await act(async () => {
      root.render(<ManagedAgentWebShell baseUrl="" />);
    });
    expect(container.querySelector('[data-web-shell-root]')).not.toBeNull();
    // Rendering the root alone would also pass with `<origin>/undefined` in the
    // storage key, which is the failure mode this prop's guard exists to stop.
    // ルート要素が描画されたことだけを見るのでは、保存キーが `<origin>/undefined` になっていても通ってしまう。
    // それこそがこの prop のガードが防ぐ失敗なので、storageKey の値まで確認する。
    expect(
      (captured.props as { managedAgentProvider: ManagedAgentProvider })
        .managedAgentProvider.storageKey,
    ).toBe(`${window.location.origin}:managed:default`);
  });

  // 【補足】最初は設定なしでエラー表示 → 後から baseUrl が渡されると、再マウントなしで正常表示に戻ることを確認する。
  it('clears the fallback once the config arrives (resetKeys)', async () => {
    // The boundary clears through `resetKeys`, which is the whole recovery
    // path for a host that mounts before its config resolves: without it the
    // shell stays on the fallback until the host remounts the component.
    // エラー境界は `resetKeys`（値が変わったらエラー状態を解除するキー）で復帰する。これは設定が確定する前に
    // マウントするホストにとって唯一の復旧経路で、これが無いとホストがコンポーネントを再マウントするまで
    // シェルはフォールバック表示のままになる。
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(async () => {
        root.render(<ManagedAgentWebShell />);
      });
      expect(container.textContent).toContain('Something went wrong');

      await act(async () => {
        root.render(<ManagedAgentWebShell baseUrl="https://product.example" />);
      });
    } finally {
      spy.mockRestore();
    }
    expect(container.textContent).not.toContain('Something went wrong');
    expect(container.querySelector('[data-web-shell-root]')).not.toBeNull();
  });

  // 【補足】上と同様だが、後から届くのが baseUrl ではなく Provider の場合。resetKeys に Provider も含まれていることの確認。
  it('clears the fallback when only the provider arrives (resetKeys)', async () => {
    // A host whose async config is a provider re-renders with that provider and
    // still no `baseUrl`; if the boundary keyed only on `baseUrl` it would keep
    // the error until the host remounted.
    // 非同期の設定として Provider を渡すホストは、その Provider 付き・`baseUrl` 無しで再描画する。
    // エラー境界が `baseUrl` だけをキーにしていると、ホストが再マウントするまでエラーが残ってしまう。
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = { storageKey: 'tenant-a:actor-a' } as ManagedAgentProvider;
    try {
      await act(async () => {
        root.render(<ManagedAgentWebShell />);
      });
      expect(container.textContent).toContain('Something went wrong');

      await act(async () => {
        root.render(<ManagedAgentWebShell managedAgentProvider={provider} />);
      });
    } finally {
      spy.mockRestore();
    }
    expect(container.textContent).not.toContain('Something went wrong');
    expect(container.querySelector('[data-web-shell-root]')).not.toBeNull();
  });

  // 【補足】(R3-2) 等はレビュー指摘の番号【推測】。Managed 専用シェル内でもトースト（画面端の通知）の受け口を持ち、
  // 入れ子のコントロールから requestToast() で送った通知が表示されることを確認する。
  it('hosts the window toast channel so nested notices are not dropped (R3-2)', async () => {
    // The managed-only shell has no App toast state: without a host here,
    // requestToast from a nested control (e.g. the local-files Change
    // directory failure) dispatches into a document with no listener. No
    // element holds focus, so this also pins the unfocused delivery path.
    // Managed 専用シェルには App 側のトースト状態が無い。ここに受け口（host）が無いと、入れ子のコントロール
    // （例: ローカルファイルの「ディレクトリ変更」の失敗）からの requestToast は、リスナーのいない document へ
    // 送られて消えてしまう。どの要素にもフォーカスが無い状態なので、フォーカス無しでの配送経路も固定して検証している。
    const provider = { storageKey: 'tenant-a:actor-a' } as ManagedAgentProvider;
    await act(async () => {
      root.render(<ManagedAgentWebShell managedAgentProvider={provider} />);
    });
    expect(container.querySelector('[data-web-shell-toast]')).toBeNull();
    await act(async () => {
      requestToast('error', 'Could not change the directory.');
    });
    const toast = container.querySelector('[data-web-shell-toast]');
    expect(toast).not.toBeNull();
    expect(toast!.textContent).toContain('Could not change the directory.');
    expect(toast!.getAttribute('data-tone')).toBe('error');
  });

  // 【補足】同じページに 2 つのシェルを同時にマウントしたとき、それぞれのトーストが相手側に表示されないことを確認する。
  it('keeps co-mounted shells from showing each other’s notices (R4-4)', async () => {
    // Mount-level isolation: the host must be scoped to its own shell root.
    // An unscoped host listens on window, where a shell-root dispatch also
    // arrives via bubbling — both shells would then render the notice.
    // マウント単位での分離: 受け口は自分のシェルのルート要素にスコープされなければならない。
    // スコープしない受け口は window で待ち受けるが、シェルのルートで発行したイベントもバブリング（親要素への伝播）で
    // window に届くため、両方のシェルが通知を表示してしまう。
    const providerA = {
      storageKey: 'tenant-a:actor-a',
    } as ManagedAgentProvider;
    const providerB = {
      storageKey: 'tenant-b:actor-b',
    } as ManagedAgentProvider;
    const containerB = document.createElement('div');
    document.body.appendChild(containerB);
    const rootB = createRoot(containerB);
    try {
      await act(async () => {
        root.render(<ManagedAgentWebShell managedAgentProvider={providerA} />);
      });
      await act(async () => {
        rootB.render(<ManagedAgentWebShell managedAgentProvider={providerB} />);
      });
      const shellA = container.querySelector('[data-web-shell-root]')!;
      const shellB = containerB.querySelector('[data-web-shell-root]');
      // Non-vacuity: "B shows nothing" must not pass for a B that never
      // mounted a root or a live toast host. Prove B's host delivers its own
      // scoped notice first, then prove neither host shows the other's.
      // 空振りでないことの確認: 「B に何も出ない」が、B がルートやトースト受け口を一度もマウントしていない
      // せいで通ってしまってはいけない。まず B の受け口が自分宛ての通知を届けることを示し、その後で
      // どちらの受け口も相手の通知を表示しないことを示す。
      expect(shellB).not.toBeNull();
      await act(async () => {
        requestToast('error', 'shell-b failure', shellB!);
      });
      expect(
        containerB.querySelectorAll('[data-web-shell-toast]'),
      ).toHaveLength(1);
      expect(container.querySelectorAll('[data-web-shell-toast]')).toHaveLength(
        0,
      );
      await act(async () => {
        requestToast('error', 'shell-a failure', shellA);
      });
      const toastsA = container.querySelectorAll('[data-web-shell-toast]');
      expect(toastsA).toHaveLength(1);
      expect(toastsA[0]!.textContent).toContain('shell-a failure');
      const toastsB = containerB.querySelectorAll('[data-web-shell-toast]');
      expect(toastsB).toHaveLength(1);
      expect(toastsB[0]!.textContent).toContain('shell-b failure');
    } finally {
      await act(async () => rootB.unmount());
      containerB.remove();
    }
  });

  // 【補足】baseUrl が null の場合も undefined と同じく設定エラーとして扱うことを確認する。
  it('rejects a null base URL, not just an absent one', async () => {
    // A plain-JS host erases the prop type at runtime: an unresolved config
    // value arrives as `null`, which would otherwise resolve every request
    // against `<origin>/null`.
    // 素の JavaScript のホストでは実行時に prop の型は消える。未確定の設定値は `null` として届くことがあり、
    // そのままだと全リクエストが `<origin>/null` に対して解決されてしまう。
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(...args);
    });
    try {
      await act(async () => {
        root.render(
          <ManagedAgentWebShell baseUrl={null as unknown as string} />,
        );
      });
    } catch (error) {
      errors.push(error);
    } finally {
      spy.mockRestore();
    }
    expect(container.textContent).toContain('Something went wrong');
    expect(
      errors.some(
        (error) =>
          error instanceof Error &&
          error.message.includes('requires `baseUrl`'),
      ),
    ).toBe(true);
  });

  // 【補足】外から注入した Provider がそのまま子に渡ること、そして Provider の storageKey（テナント/ユーザーの識別範囲）が
  // 変わったら、ホストが同じ sessionId を渡し続けていても前のスコープのセッション 'old' を引き継がないことを確認する。
  // 手順: first+'old' → second+'old'（undefined にリセット）→ second+'new'（反映）→ 子からの勝手な選択は無視
  // （hostSessionOnly ではホストだけが選択を決める）→ sessionId 無しで undefined。
  // 注入 Provider の場合は fetch も Java Provider の生成も呼ばれないことも確認する。
  it('uses the injected provider and resets host selection when its identity scope changes', async () => {
    const fetchImpl = vi.fn();
    const first = { storageKey: 'tenant-a:actor-a' } as ManagedAgentProvider;
    const second = { storageKey: 'tenant-b:actor-b' } as ManagedAgentProvider;
    const render = async (
      provider: ManagedAgentProvider,
      sessionId?: string,
    ) => {
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            hostSessionOnly
            sessionId={sessionId}
            fetch={fetchImpl}
          />,
        ),
      );
    };
    await render(first, 'old');
    expect(captured.props).toMatchObject({
      managedAgentProvider: first,
      hostSessionOnly: true,
      sessionId: 'old',
    });
    await render(second, 'old');
    expect(captured.props).toMatchObject({
      managedAgentProvider: second,
      sessionId: undefined,
    });
    await render(second, 'new');
    expect(captured.props).toMatchObject({ sessionId: 'new' });
    await act(async () => {
      (
        captured.props as { onSelectSession: (id?: string) => void }
      ).onSelectSession('unrequested');
    });
    expect(captured.props).toMatchObject({ sessionId: 'new' });
    await render(second);
    expect(captured.props).toMatchObject({ sessionId: undefined });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(createJavaManagedAgentProvider).not.toHaveBeenCalled();
  });

  // 【補足】ホスト側の DOM 要素（navigationTarget）にセッション一覧を portal 描画するとき、
  // 包むラッパー要素に portal ルート属性・shadcn 用属性・dark クラス・lang が付き、テーマや言語、
  // CSS 変数（--background）の変更にも追従することを確認する。ラッパーはシェルの外にあるため、
  // コピーしないとテーマが効かない。
  it('wraps a host navigation slot in the portal scope and syncs theme variables', async () => {
    const provider = { storageKey: 'slot-scope' } as ManagedAgentProvider;
    const navigationTarget = document.createElement('div');
    document.body.appendChild(navigationTarget);
    try {
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={navigationTarget}
            language="zh-CN"
          />,
        ),
      );
      const slot = navigationTarget.firstElementChild as HTMLElement;
      expect(slot.hasAttribute('data-web-shell-portal-root')).toBe(true);
      expect(slot.hasAttribute('data-web-shell-shadcn')).toBe(true);
      // The wrapper must not generate a box, or it becomes the host sidebar's
      // flex item and its min-height:auto blocks the nav from scrolling (R1-4).
      // ラッパーはボックスを生成してはならない。生成するとホストのサイドバーの flex アイテムになり、
      // その min-height:auto のせいでナビゲーションがスクロールできなくなる（R1-4）。
      // 【補足】display: contents は要素自身の箱を作らず、子要素を親の直下にあるかのように配置させる CSS 指定。
      expect(slot.style.display).toBe('contents');
      expect(slot.classList.contains('dark')).toBe(true);
      expect(slot.lang).toBe('zh-CN');
      expect(slot.textContent).toBe('host list');
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={navigationTarget}
            theme="light"
            language="en"
            style={{ ['--background' as string]: 'oklch(0.9 0 0)' }}
          />,
        ),
      );
      expect(slot.classList.contains('dark')).toBe(false);
      expect(slot.lang).toBe('en');
      // The host slot lives outside the shell, so it only inherits theme tokens
      // if the entry copies them across.
      // ホスト側のスロットはシェルの外にあるので、入口コンポーネントがテーマ用トークン（CSS 変数）を
      // コピーしない限り継承されない。
      expect(slot.style.getPropertyValue('--background')).toBe(
        'oklch(0.9 0 0)',
      );
    } finally {
      navigationTarget.remove();
    }
  });

  // 【補足】ホストのスロットに既にホスト自身の要素がある場合、それには手を触れず、自分のラッパーだけにスタイルを当てることを確認する。
  it('styles only its own wrapper when the host slot already has children', async () => {
    const provider = { storageKey: 'slot-shared' } as ManagedAgentProvider;
    const target = document.createElement('div');
    const hostChrome = document.createElement('span');
    hostChrome.textContent = 'host chrome';
    hostChrome.lang = 'fr';
    target.appendChild(hostChrome);
    document.body.appendChild(target);
    try {
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={target}
            language="zh-CN"
            style={{ ['--background' as string]: 'oklch(0.2 0 0)' }}
          />,
        ),
      );
      const wrapper = target.querySelector<HTMLElement>(
        '[data-web-shell-portal-root]',
      )!;
      // The host's own node must stay untouched: it is not ours to theme, and
      // styling the slot's first child would both mutate it and miss the list.
      // ホスト自身の要素はそのままでなければならない。それはこちらがテーマを当てる対象ではないし、
      // スロットの最初の子要素にスタイルを当てる実装だと、ホストの要素を書き換えたうえに一覧のラッパーを取り逃す。
      expect(hostChrome.lang).toBe('fr');
      expect(hostChrome.classList.contains('dark')).toBe(false);
      expect(hostChrome.style.getPropertyValue('--background')).toBe('');
      expect(wrapper.lang).toBe('zh-CN');
      expect(wrapper.classList.contains('dark')).toBe(true);
      expect(wrapper.style.getPropertyValue('--background')).toBe(
        'oklch(0.2 0 0)',
      );
    } finally {
      target.remove();
    }
  });

  // 【補足】ラッパーが後のコミットで初めてマウントされる場合（最初は Provider が無くページ自体が無い）でも、
  // マウント時にテーマが当たり、さらにテーマ・言語が変わらず CSS 変数だけ変わったときも追従することを確認する。
  it('themes a wrapper that mounts after a commit the sync effect does not watch', async () => {
    const provider = { storageKey: 'slot-late' } as ManagedAgentProvider;
    const target = document.createElement('div');
    // One identity for both renders: a fresh literal per render would re-run
    // the sync effect and hide a root ref a child's ref callback cannot see.
    // 2 回の描画で同じオブジェクトを使う。描画ごとに新しいリテラルを作ると同期用 effect が再実行されてしまい、
    // 子の ref コールバックからは見えないルートの ref の問題を隠してしまう。
    const tokenStyle = { ['--background' as string]: 'oklch(0.2 0 0)' };
    document.body.appendChild(target);
    try {
      // No provider: the page — and with it the slot wrapper — does not exist
      // yet, so the wrapper mounts in a later commit.
      // Provider 無し: ページも、それに伴うスロットのラッパーもまだ存在しないので、ラッパーは後のコミットでマウントされる。
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            navigationTarget={target}
            language="zh-CN"
            style={tokenStyle}
          />,
        ),
      );
      expect(target.querySelector('[data-web-shell-portal-root]')).toBeNull();
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={target}
            language="zh-CN"
            style={tokenStyle}
          />,
        ),
      );
      const wrapper = target.querySelector<HTMLElement>(
        '[data-web-shell-portal-root]',
      )!;
      expect(wrapper.classList.contains('dark')).toBe(true);
      expect(wrapper.lang).toBe('zh-CN');
      expect(wrapper.style.getPropertyValue('--background')).toBe(
        'oklch(0.2 0 0)',
      );
      // A host token that changes without a theme or language change must
      // still reach the wrapper.
      // テーマや言語の変化を伴わずにホストのトークンだけが変わっても、ラッパーに反映されなければならない。
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={target}
            language="zh-CN"
            style={{ ['--background' as string]: 'oklch(0.9 0 0)' }}
          />,
        ),
      );
      expect(wrapper.style.getPropertyValue('--background')).toBe(
        'oklch(0.9 0 0)',
      );
    } finally {
      target.remove();
    }
  });

  // 【補足】Provider が後から届いた場合、それは「スコープの変更」ではないので、ホストが明示した sessionId を維持することを確認する。
  it('keeps an explicit host sessionId when the provider arrives later', async () => {
    const provider = { storageKey: 'late-provider' } as ManagedAgentProvider;
    // The host mounts before its config resolves (the boundary shows the
    // fallback), then supplies the provider with an explicit selection.
    // ホストは設定が確定する前にマウントし（エラー境界はフォールバックを表示）、その後で明示的な選択と共に Provider を渡す。
    await act(async () =>
      root.render(<ManagedAgentWebShell hostSessionOnly sessionId="s1" />),
    );
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
          sessionId="s1"
        />,
      ),
    );
    expect(captured.props).toMatchObject({
      managedAgentProvider: provider,
      sessionId: 's1',
    });
  });

  // 【補足】Provider あり → なし → 別の Provider、と変えたとき、途中の「なし」の描画はコミットされないので、
  // 最終的に sessionId 's1' が維持されることを確認する（設定ガードの位置を固定するためのテスト）。
  it('shows the config fallback and renders no provider-less page when the guard fires', async () => {
    const first = { storageKey: 'tenant-a:actor-a' } as ManagedAgentProvider;
    const third = { storageKey: 'tenant-c:actor-c' } as ManagedAgentProvider;
    // No provider and no baseUrl is a configuration error the baseUrl guard
    // raises inside the boundary: that render commits nothing, which is what
    // makes the identity-switch arm on a provider-less render unreachable.
    // Relaxing or moving the guard lets a provider-less render commit and
    // carry `s1` past the switch, so this test is the pin for the guard.
    // Provider も baseUrl も無いのは設定エラーで、baseUrl のガードがエラー境界の内側で例外を投げる。その描画は
    // 何もコミットしないので、「Provider 無しの描画で識別スコープが切り替わる」分岐には到達しない。
    // ガードを緩めたり移動したりすると Provider 無しの描画がコミットされ、`s1` が切り替えをまたいで運ばれてしまう。
    // このテストはそのガードを固定するためのもの。
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const render = (provider?: ManagedAgentProvider) =>
      act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            hostSessionOnly
            sessionId="s1"
          />,
        ),
      );
    try {
      await render(first);
      const committed = captured.props;
      await render(undefined);
      // The guard throws inside the boundary: the fallback is shown and the
      // page never renders without a provider, so no selection state is
      // committed for the intermediate step.
      // ガードはエラー境界の内側で例外を投げる: フォールバックが表示され、ページが Provider 無しで描画されることはないので、
      // 途中段階の選択状態はコミットされない。
      expect(container.textContent).toContain('Something went wrong');
      expect(captured.props).toBe(committed);
      await render(third);
    } finally {
      spy.mockRestore();
    }
    expect(captured.props).toMatchObject({
      managedAgentProvider: third,
      sessionId: 's1',
    });
  });

  // 【補足】通常一覧とアーカイブ一覧が同じホスト要素に portal される場合でも、2 つのラッパー両方にテーマが当たることを確認する。
  it('styles both wrappers when the host reuses one slot element', async () => {
    const provider = { storageKey: 'slot-reused' } as ManagedAgentProvider;
    const target = document.createElement('div');
    document.body.appendChild(target);
    try {
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={target}
            archivedNavigationTarget={target}
            language="zh-CN"
          />,
        ),
      );
      const wrappers = [
        ...target.querySelectorAll<HTMLElement>('[data-web-shell-portal-root]'),
      ];
      // Both lists portal into the same host element, so a per-target lookup
      // would theme only one of the two wrappers.
      // 両方の一覧が同じホスト要素に portal されるので、ターゲットごとに 1 つ探す実装では 2 つのうち片方しかテーマが当たらない。
      expect(wrappers).toHaveLength(2);
      for (const wrapper of wrappers) {
        expect(wrapper.lang).toBe('zh-CN');
        expect(wrapper.classList.contains('dark')).toBe(true);
      }
    } finally {
      target.remove();
    }
  });

  // 【補足】通常一覧とアーカイブ一覧が別々のホスト要素に portal される場合に、それぞれにラッパーが 1 つずつあることを確認する。
  it('styles both wrappers when the host uses distinct slot elements', async () => {
    const provider = { storageKey: 'slot-distinct' } as ManagedAgentProvider;
    const navigation = document.createElement('div');
    const archived = document.createElement('div');
    document.body.append(navigation, archived);
    try {
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={navigation}
            archivedNavigationTarget={archived}
            language="zh-CN"
          />,
        ),
      );
      // A single shared target cannot tell the two branches apart: deleting the
      // archived branch would still leave one wrapper inside it.
      // 共有ターゲット 1 つだけのテストでは 2 つの分岐を区別できない。アーカイブ側の分岐を削除しても、
      // ターゲット内にラッパーが 1 つ残ってしまうため、別要素のケースも必要。
      for (const target of [navigation, archived]) {
        const wrappers = [
          ...target.querySelectorAll<HTMLElement>(
            '[data-web-shell-portal-root]',
          ),
        ];
        expect(wrappers).toHaveLength(1);
        expect(wrappers[0]?.lang).toBe('zh-CN');
        expect(wrappers[0]?.classList.contains('dark')).toBe(true);
      }
    } finally {
      navigation.remove();
      archived.remove();
    }
  });

  // 【補足】内部管理モードで選ばれていたセッションは、ホストが選択の管理を引き取った（hostSessionOnly に切り替えた）時点で、
  // ホストが ID を渡していなければ捨てられることを確認する。
  it('discards internal selection when a host takes ownership without an ID', async () => {
    const provider = { storageKey: 'host-mode-switch' } as ManagedAgentProvider;
    await act(async () =>
      root.render(<ManagedAgentWebShell managedAgentProvider={provider} />),
    );
    await act(async () => {
      (
        captured.props as { onSelectSession: (id?: string) => void }
      ).onSelectSession('internal-session');
    });
    expect(captured.props).toMatchObject({ sessionId: 'internal-session' });
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
        />,
      ),
    );
    expect(captured.props).toMatchObject({
      sessionId: undefined,
      hostSessionOnly: true,
    });
  });

  // 【補足】hostSessionOnly でホストが onSessionChange（選択変更を受け取って sessionId を返す「エコー」経路）を
  // 渡していない場合: 新しい選択は無視するが、削除・アーカイブによる選択解除（undefined）だけは反映することを確認する。
  // そうしないと消えたセッションを表示し続けてしまう。
  it('lets a delete/archive clear through when the host has no echo channel', async () => {
    const provider = { storageKey: 'host-no-echo' } as ManagedAgentProvider;
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
          sessionId="s1"
        />,
      ),
    );
    expect(captured.props).toMatchObject({ sessionId: 's1' });
    // New selections stay host-owned even without an echo channel…
    // エコー経路が無くても、新しい選択はホストの管理下のまま（反映しない）…
    await act(async () => {
      (
        captured.props as { onSelectSession: (id?: string) => void }
      ).onSelectSession('unrequested');
    });
    expect(captured.props).toMatchObject({ sessionId: 's1' });
    // …but clearing the deleted/archived session must reach the page.
    // …しかし、削除・アーカイブされたセッションの選択解除はページに届かなければならない。
    await act(async () => {
      (
        captured.props as { onSelectSession: (id?: string) => void }
      ).onSelectSession(undefined);
    });
    expect(captured.props).toMatchObject({ sessionId: undefined });
  });

  // 【補足】ホストがエコー経路（onSessionChange）を持つ場合、選択解除はまずホストに通知され、
  // ホストが sessionId を外して再描画するまでは子の表示は変えないことを確認する。
  it('routes the clear through the echo channel when the host provides one', async () => {
    const provider = { storageKey: 'host-echo' } as ManagedAgentProvider;
    const onSessionChange = vi.fn();
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
          sessionId="s1"
          onSessionChange={onSessionChange}
        />,
      ),
    );
    await act(async () => {
      (
        captured.props as { onSelectSession: (id?: string) => void }
      ).onSelectSession(undefined);
    });
    expect(onSessionChange).toHaveBeenCalledWith(undefined);
    // The host owns the selection: no internal write before the echo.
    // 選択の所有者はホスト: エコーが返るまで内部状態には書き込まない。
    expect(captured.props).toMatchObject({ sessionId: 's1' });
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
          onSessionChange={onSessionChange}
        />,
      ),
    );
    expect(captured.props).toMatchObject({ sessionId: undefined });
  });

  // 【補足】baseUrl を渡すと Java Provider が作られ、ローカル daemon 用の workspaceCwd は子に渡さないこと、
  // 言語がルート要素の lang 属性に反映されることを確認する。
  it('constructs a Java provider without daemon workspace props', async () => {
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          language="zh-CN"
          sessionId="session-1"
        />,
      );
    });

    const props = captured.props as {
      managedAgentProvider: ManagedAgentProvider;
      workspaceCwd?: string;
      sessionId?: string;
    };
    expect(container.textContent).toBe('managed-only');
    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('zh-CN');
    expect(props.workspaceCwd).toBeUndefined();
    expect(props.sessionId).toBe('session-1');
  });

  // 【補足】ルート要素に CSS Modules のシェル用クラス（app）とテーマ用クラス（themeDark / themeLight）が付くことを確認する。
  // shellStyles.app が truthy であることも確かめ、CSS Modules の読み込みが空振りしていないことを担保している。
  it('scopes the standalone root with the shell frame and theme classes', async () => {
    for (const [theme, themeClass] of [
      ['dark', shellStyles.themeDark],
      ['light', shellStyles.themeLight],
    ] as const) {
      await act(async () => {
        root.render(
          <ManagedAgentWebShell
            baseUrl="https://product.example"
            theme={theme}
          />,
        );
      });
      const classes = container.querySelector(
        '[data-web-shell-root]',
      )!.classList;
      expect(shellStyles.app).toBeTruthy();
      expect(classes.contains(shellStyles.app)).toBe(true);
      expect(classes.contains(themeClass)).toBe(true);
    }
  });

  // 【補足】productScope（テナント:ユーザー）が変わって Provider が作り直されたとき、新しいスコープの描画には
  // 一度も前のスコープの sessionId（'old-session'）が渡らないこと（途中の描画も含めて）を確認する。
  // 別テナントで同じ ID のセッションを開こうとしてしまうのを防ぐため。一方、新しい sessionId を明示した場合は
  // 新スコープの全描画でその ID が使われる。modelPresets が Provider に渡ることも確認している。
  it('does not pass the previous identity Session ID to a new provider', async () => {
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-a:actor-a"
          enableWorkspaceBinding
          modelPresets={[{ agentId: 'agent-a', label: 'Model A' }]}
          sessionId="old-session"
        />,
      );
    });
    expect(
      (captured.props as { managedAgentProvider: ManagedAgentProvider })
        .managedAgentProvider.workspaceBinding?.modelPresets,
    ).toEqual([{ agentId: 'agent-a', label: 'Model A' }]);
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-b:actor-b"
          enableWorkspaceBinding
          sessionId="old-session"
        />,
      );
    });

    const newIdentityRenders = captured.renders.filter((render) =>
      (
        render as { managedAgentProvider: ManagedAgentProvider }
      ).managedAgentProvider.storageKey.includes('tenant-b:actor-b'),
    ) as Array<{ sessionId?: string }>;
    expect(newIdentityRenders.length).toBeGreaterThan(0);
    expect(
      newIdentityRenders.every((render) => render.sessionId === undefined),
    ).toBe(true);

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-c:actor-c"
          enableWorkspaceBinding
          sessionId="new-session"
        />,
      );
    });
    const explicitSelectionRenders = captured.renders.filter((render) =>
      (
        render as { managedAgentProvider: ManagedAgentProvider }
      ).managedAgentProvider.storageKey.includes('tenant-c:actor-c'),
    ) as Array<{ sessionId?: string }>;
    expect(explicitSelectionRenders.length).toBeGreaterThan(0);
    expect(
      explicitSelectionRenders.every(
        (render) => render.sessionId === 'new-session',
      ),
    ).toBe(true);
  });
  // 【補足】saveArtifact のようなコールバックが描画ごとに別関数になっても Provider は作り直さず、
  // 呼び出しは常に最新のコールバックへ届くことを確認する。
  it('keeps the provider stable across callback identity churn and routes calls to the latest callback', async () => {
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);
    const provider = () =>
      (captured.props as { managedAgentProvider: ManagedAgentProvider })
        .managedAgentProvider;
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          saveArtifact={first}
        />,
      ),
    );
    const before = provider();
    expect(before.toolResults?.canDownload).toBe(true);
    await before.toolResults!.downloadArtifact(artifact, {
      clientId: 'client',
    });
    expect(first).toHaveBeenCalledWith(
      artifact,
      expect.objectContaining({ openStream: expect.any(Function) }),
    );
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          saveArtifact={second}
        />,
      ),
    );
    // A callback identity change must not rebuild the provider (that would
    // abort the list fetch, reload the summary and restart the SSE) — the
    // latest callback is read through a ref instead.
    // コールバックの同一性が変わっても Provider を作り直してはならない（作り直すと一覧取得が中断され、
    // サマリーが再読み込みされ、SSE（サーバー送信イベントの接続）が張り直される）。代わりに ref 経由で最新の
    // コールバックを読む。
    // 【補足】ref（useRef）は再描画をまたいで値を保持する入れ物で、中身を書き換えても再描画を起こさない。
    expect(provider()).toBe(before);
    expect(provider().storageKey).toBe(before.storageKey);
    await provider().toolResults!.downloadArtifact(artifact, {
      clientId: 'client',
    });
    expect(second).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledOnce();
  });

  // 【補足】テナントを切り替えた同じコミットの中で、子の effect が発行する最初のリクエストに、
  // 新しいテナントの getHeaders（認証・テナントヘッダー）が使われることを確認する。
  // 古いヘッダーで送ると、新テナントの画面に旧テナントのデータが混ざる恐れがある。
  it('sends the latest getHeaders on requests issued in the scope-switch commit', async () => {
    captured.probeRequests = true;
    const tenants: Array<string | null> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      tenants.push(new Headers(init?.headers).get('x-qwen-tenant-id'));
      return new Response(JSON.stringify({ data: [], hasMore: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-a"
          getHeaders={() => ({ 'X-Qwen-Tenant-Id': 'tenant-a' })}
          fetch={fetchImpl}
        />,
      );
    });
    await act(async () => {
      await Promise.all(captured.requests);
    });

    // The scope switch rebuilds the provider and the child effect of that
    // same commit issues the first tenant-B request: it must already read
    // the new getHeaders, not the previous render's.
    // スコープの切り替えで Provider が作り直され、その同じコミットでの子の effect がテナント B の最初の
    // リクエストを発行する。そのリクエストは前回の描画の getHeaders ではなく、新しい getHeaders を既に読んでいなければならない。
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-b"
          getHeaders={() => ({ 'X-Qwen-Tenant-Id': 'tenant-b' })}
          fetch={fetchImpl}
        />,
      );
    });
    await act(async () => {
      await Promise.all(captured.requests);
    });

    expect(tenants).toEqual(['tenant-a', 'tenant-b']);
  });

  // 【補足】React の並行描画（startTransition + Suspense）で、テナント B への切り替え描画が
  // コミット前に中断・破棄された場合でも、画面に表示中（コミット済み）の Provider は
  // テナント A のヘッダーで送り続けることを確認する。描画中に ref を書き換える実装だと、破棄された描画の値が漏れてしまう。
  // 仕組み: Gate コンポーネントは gateOpen が false の間 Promise を throw して Suspense で描画を保留させる。
  // releaseGate() で Promise を解決すると保留が解け、遷移がコミットされる。
  it('keeps the committed callbacks when a scope-switch render is discarded', async () => {
    captured.probeRequests = true;
    const tenants: Array<string | null> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      tenants.push(new Headers(init?.headers).get('x-qwen-tenant-id'));
      return new Response(JSON.stringify({ data: [], hasMore: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    let gateOpen = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = () => {
        gateOpen = true;
        resolve();
      };
    });
    function Gate() {
      if (!gateOpen) throw gate;
      return null;
    }
    const shell = (scope: string, withGate: boolean) => (
      <Suspense fallback={null}>
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope={scope}
          getHeaders={() => ({ 'X-Qwen-Tenant-Id': scope })}
          fetch={fetchImpl}
        />
        {withGate ? <Gate /> : null}
      </Suspense>
    );

    await act(async () => {
      root.render(shell('tenant-a', false));
    });
    await act(async () => {
      await Promise.all(captured.requests);
    });
    expect(tenants).toEqual(['tenant-a']);

    // The transition renders tenant-b's shell but suspends before commit,
    // so React throws the render away and the committed tree keeps showing.
    // この遷移（transition）はテナント B のシェルを描画するが、コミット前にサスペンドするので、
    // React はその描画を捨て、コミット済みのツリーが表示され続ける。
    await act(async () => {
      startTransition(() => root.render(shell('tenant-b', true)));
    });
    // The discarded render must not repoint the committed provider's
    // callbacks: the committed tree's next request still signs tenant-a.
    // 破棄された描画が、コミット済み Provider のコールバックの向き先を変えてはならない:
    // コミット済みツリーの次のリクエストは引き続きテナント A のヘッダーで送られる。
    const committed = captured.committed.at(-1) as ManagedAgentProvider;
    await act(async () => {
      await committed.listSessions({ clientId: 'probe', limit: 1 });
    });
    expect(tenants).toEqual(['tenant-a', 'tenant-a']);

    // Once the gate releases, the transition commits and takes over.
    // ゲートが開くと遷移がコミットされ、テナント B に切り替わる。
    await act(async () => {
      releaseGate();
      await gate;
    });
    await act(async () => {
      await Promise.all(captured.requests);
    });
    expect(tenants).toEqual(['tenant-a', 'tenant-a', 'tenant-b']);
  });

  // 【補足】制御モード（sessionId と onSessionChange をホストが渡す）では、子での選択はホストに通知されるだけで、
  // ホストが新しい sessionId を返さない限り表示は変わらないことを確認する（React の controlled component と同じ考え方）。
  it('suppresses the internal selection write while a controlled host declines to echo', async () => {
    const onSessionChange = vi.fn();
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          sessionId="a"
          onSessionChange={onSessionChange}
        />,
      );
    });
    const childProps = () =>
      captured.props as {
        sessionId?: string;
        onSelectSession: (next: string | undefined) => void;
      };
    expect(childProps().sessionId).toBe('a');

    await act(async () => childProps().onSelectSession('c'));

    // The host owns the selection: the pick is reported, but until the host
    // echoes it the child keeps the host-driven value.
    // 選択の所有者はホスト: 選択は通知されるが、ホストがエコーして返すまで子はホストが指定した値を保つ。
    expect(onSessionChange).toHaveBeenCalledWith('c');
    expect(childProps().sessionId).toBe('a');
  });

  // 【補足】制御モードで、選択 → ホストがエコー → 選択解除（新規タスク） → ホストが undefined をエコー、
  // の流れで、子が古い選択を保持し続けず「未選択」に戻れることを確認する。
  it('lets a controlled host return to no selection', async () => {
    let hostSelection: string | undefined;
    const onSessionChange = vi.fn((next: string | undefined) => {
      hostSelection = next;
    });
    const renderShell = async (sessionId: string | undefined) => {
      await act(async () => {
        root.render(
          <ManagedAgentWebShell
            baseUrl="https://product.example"
            sessionId={sessionId}
            onSessionChange={onSessionChange}
          />,
        );
      });
    };
    const childProps = () =>
      captured.props as {
        sessionId?: string;
        onSelectSession: (next: string | undefined) => void;
      };

    await renderShell(undefined);
    // The user picks a session internally; the host echoes it back.
    // ユーザーが内部でセッションを選び、ホストがそれをエコーして返す。
    await act(async () => childProps().onSelectSession('c'));
    await renderShell(hostSelection);
    expect(childProps().sessionId).toBe('c');

    // The shell's own "new task" asks the host to clear the selection; once
    // the host echoes undefined, the child must not keep the frozen pick.
    // シェル自身の「新規タスク」がホストに選択解除を求める。ホストが undefined をエコーしたら、
    // 子は固定された以前の選択を持ち続けてはならない。
    await act(async () => childProps().onSelectSession(undefined));
    await renderShell(hostSelection);
    expect(childProps().sessionId).toBeUndefined();
  });

  // 【補足】制御モードでも、スコープが変わった後の描画には、ホストから持ち越された古い sessionId を渡さないことを確認する。
  it('does not forward a carried-over sessionId to a new scope in controlled mode', async () => {
    const onSessionChange = vi.fn();
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-a:actor-a"
          sessionId="old-session"
          onSessionChange={onSessionChange}
        />,
      );
    });
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="https://product.example"
          productScope="tenant-b:actor-b"
          sessionId="old-session"
          onSessionChange={onSessionChange}
        />,
      );
    });

    const newScopeRenders = captured.renders.filter((render) =>
      (
        render as { managedAgentProvider: ManagedAgentProvider }
      ).managedAgentProvider.storageKey.includes('tenant-b:actor-b'),
    ) as Array<{ sessionId?: string }>;
    expect(newScopeRenders.length).toBeGreaterThan(0);
    expect(
      newScopeRenders.every((render) => render.sessionId === undefined),
    ).toBe(true);
  });

  // 【補足】ナビゲーション関連の props がそのまま子に渡されること、そして onArchivedSessionsStatusChange
  // （アーカイブ一覧の件数・読み込み状態の通知）は子へは同一の関数を渡し続け（安定化）、
  // 実際の呼び出しはホストの最新のコールバックへ転送されることを確認する。
  it('forwards navigation slots and stabilizes archived status callbacks', async () => {
    const provider = { storageKey: 'navigation-props' } as ManagedAgentProvider;
    const navigationTarget = document.createElement('nav');
    const archivedNavigationTarget = document.createElement('section');
    const onArchivedSessionsStatusChange = vi.fn();
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          navigationTarget={navigationTarget}
          archivedNavigationTarget={archivedNavigationTarget}
          onArchivedSessionsStatusChange={onArchivedSessionsStatusChange}
          navigationActive={false}
          navigationSearch="release"
        />,
      );
    });
    expect(captured.props).toMatchObject({
      navigationTarget,
      archivedNavigationTarget,
      navigationActive: false,
      navigationSearch: 'release',
    });
    const forwardedStatus = (
      captured.props as {
        onArchivedSessionsStatusChange: NonNullable<
          ComponentProps<
            typeof ManagedAgentWebShell
          >['onArchivedSessionsStatusChange']
        >;
      }
    ).onArchivedSessionsStatusChange;
    const status = { count: 2, loading: false, error: false };
    await act(async () => forwardedStatus(status));
    expect(onArchivedSessionsStatusChange).toHaveBeenCalledWith(status);
    const nextStatusChange = vi.fn();
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          navigationTarget={navigationTarget}
          archivedNavigationTarget={archivedNavigationTarget}
          onArchivedSessionsStatusChange={nextStatusChange}
          navigationActive={false}
          navigationSearch="release"
        />,
      ),
    );
    expect(captured.props).toMatchObject({
      onArchivedSessionsStatusChange: forwardedStatus,
    });
    const nextStatus = { count: 3, loading: false, error: false };
    await act(async () => forwardedStatus(nextStatus));
    expect(nextStatusChange).toHaveBeenCalledWith(nextStatus);
    expect(onArchivedSessionsStatusChange).toHaveBeenCalledTimes(1);
  });

  // 【補足】ホストが通知先コールバックを差し替えたとき、子は再通知しないので、シェル自身が直近の状態を
  // 新しいコールバックへ 1 回渡すことを確認する（そうしないと新しい通知先は状態を知らないままになる）。
  it('delivers the current archived status when the host swaps stable handlers', async () => {
    const provider = { storageKey: 'status-swap' } as ManagedAgentProvider;
    const archivedNavigationTarget = document.createElement('section');
    const first = vi.fn();
    const second = vi.fn();
    const shellProps = {
      managedAgentProvider: provider,
      archivedNavigationTarget,
    };
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          {...shellProps}
          onArchivedSessionsStatusChange={first}
        />,
      ),
    );
    const forwardedStatus = (
      captured.props as {
        onArchivedSessionsStatusChange: NonNullable<
          ComponentProps<
            typeof ManagedAgentWebShell
          >['onArchivedSessionsStatusChange']
        >;
      }
    ).onArchivedSessionsStatusChange;
    const status = { count: 2, loading: false, error: false };
    await act(async () => forwardedStatus(status));
    expect(first).toHaveBeenCalledWith(status);
    // The archive page is unchanged, so the child's identity-keyed reporting
    // effect does not re-run: the shell must hand the current status to the
    // new handler itself while keeping the forwarded identity frozen.
    // アーカイブページは変わっていないので、子の「同一性をキーにした通知 effect」は再実行されない。
    // そのためシェル自身が現在の状態を新しいハンドラに渡し、子へ渡している関数の同一性は固定したままにする。
    await act(async () =>
      root.render(
        <ManagedAgentWebShell
          {...shellProps}
          onArchivedSessionsStatusChange={second}
        />,
      ),
    );
    expect(second).toHaveBeenCalledWith(status);
    expect(first).toHaveBeenCalledTimes(1);
    expect(captured.props).toMatchObject({
      onArchivedSessionsStatusChange: forwardedStatus,
    });
  });

  // 【補足】ホストがインライン関数（描画ごとに新しい関数）を渡す場合は、差し替えのたびに状態を再通知しないことを確認する。
  // 再通知するとホストの state 更新 → 再描画 → 新しい関数 → 再通知…の無限ループになりうるため。
  it('does not replay archived status into churning inline callbacks', async () => {
    const provider = { storageKey: 'status-inline' } as ManagedAgentProvider;
    const archivedNavigationTarget = document.createElement('section');
    const calls: Array<{ count: number; loading: boolean; error: boolean }> =
      [];
    const renderWithInline = () =>
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          archivedNavigationTarget={archivedNavigationTarget}
          onArchivedSessionsStatusChange={(status) => calls.push(status)}
        />,
      );
    await act(async () => renderWithInline());
    // One identity churn before any status exists, then a report: from here
    // on, every host re-render brings a fresh inline identity and none of
    // them may trigger a replay, or delivery would feed the render loop the
    // frozen wrapper exists to stop.
    // 状態がまだ無い段階で 1 回同一性が変わり、その後に通知が来る。そこから先はホストが再描画するたびに
    // 新しいインライン関数が来るが、どれも再通知を引き起こしてはならない。引き起こすと、固定ラッパーが
    // 防ぐために存在する描画ループに通知を流し込むことになる。
    await act(async () => renderWithInline());
    const forwardedStatus = (
      captured.props as {
        onArchivedSessionsStatusChange: NonNullable<
          ComponentProps<
            typeof ManagedAgentWebShell
          >['onArchivedSessionsStatusChange']
        >;
      }
    ).onArchivedSessionsStatusChange;
    const status = { count: 1, loading: false, error: false };
    await act(async () => forwardedStatus(status));
    expect(calls).toEqual([status]);
    for (let index = 0; index < 3; index += 1)
      await act(async () => renderWithInline());
    expect(calls).toEqual([status]);
  });

  // 【補足】ホストが渡していた CSS 変数（--brand-accent）を外したら、スロットのラッパーからもその値が消え、
  // display: contents は維持されることを確認する。
  it('drops a host token from the slot when the shell root stops defining it', async () => {
    const provider = { storageKey: 'slot-token-drop' } as ManagedAgentProvider;
    const target = document.createElement('div');
    document.body.appendChild(target);
    try {
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={target}
            style={{ ['--brand-accent' as string]: 'oklch(0.6 0.2 20)' }}
          />,
        ),
      );
      const slot = target.querySelector<HTMLElement>(
        '[data-web-shell-portal-root]',
      )!;
      expect(slot.style.getPropertyValue('--brand-accent')).toBe(
        'oklch(0.6 0.2 20)',
      );
      // A tenant switch withdraws the token and flips the theme, so the sync
      // runs again: the stale inline value must not outlive its source and
      // override the host's cascade, and the wrapper's box suppression stays.
      // テナントの切り替えでトークンが取り下げられ、テーマも反転するので同期処理が再実行される:
      // 古いインライン値が元の定義より長く残ってホスト側の CSS カスケードを上書きしてはならず、
      // ラッパーのボックス抑止（display: contents）は維持される。
      await act(async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            navigationTarget={target}
            theme="light"
            style={{}}
          />,
        ),
      );
      expect(slot.style.getPropertyValue('--brand-accent')).toBe('');
      expect(slot.style.display).toBe('contents');
    } finally {
      target.remove();
    }
  });

  // 【補足】Provider を注入すれば baseUrl が無くても正常に描画されること（設定ガードに引っかからないこと）を確認する。
  it('accepts an injected provider without a Java base URL', async () => {
    const provider = { storageKey: 'injected' } as ManagedAgentProvider;
    const props: ComponentProps<typeof ManagedAgentWebShell> = {
      managedAgentProvider: provider,
      hostSessionOnly: true,
      sessionId: 'existing',
    };
    await act(async () => root.render(<ManagedAgentWebShell {...props} />));
    expect(captured.props).toMatchObject({
      managedAgentProvider: provider,
      sessionId: 'existing',
    });
  });

  // 【補足】ナビゲーション関連の props を指定しない場合は undefined のまま子に渡し、既定値の決定を
  // ManagedSessionsPage 側に任せていることを確認する（シェル側で勝手な既定値を入れない）。
  it('leaves the navigation defaults to the sessions page when unset', async () => {
    const provider = {
      storageKey: 'navigation-defaults',
    } as ManagedAgentProvider;
    await act(async () => {
      root.render(<ManagedAgentWebShell managedAgentProvider={provider} />);
    });
    expect(captured.props).toMatchObject({
      navigationTarget: undefined,
      archivedNavigationTarget: undefined,
      onArchivedSessionsStatusChange: undefined,
      navigationActive: undefined,
      navigationSearch: undefined,
    });
  });
});
