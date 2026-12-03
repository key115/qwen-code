// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellBrand } from '../../brandContext';
import canonicalLightSvg from '../../public/assets/icon.svg?raw';
import {
  DAEMON_APPROVAL_MODES,
  clickSidebarElement,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: WebShellSidebar（./WebShellSidebar.tsx）のブランド表示と、
// サイドバー上部（ヘッダー）まわりの構成を検証するテスト。主な観点:
//   1. ホワイトラベル（white-label: 製品名・ロゴを埋め込み先が差し替える）機能。BrandProvider で渡す
//      name / logoDataUri / logo と、branding prop（false で非表示、render で行全体を差し替え）の扱い
//   2. 既定ロゴ（Qwen のマーク）がダーク/ライトテーマで正しい SVG になること、ロゴ読み込み失敗時の代替表示
//   3. 悪意ある SVG ロゴを <img src> としてしか DOM に入れない（スクリプトを実行させない）セキュリティ不変条件
//   4. 並び替え（Display options）ボタンの配置、ホストが独自のセッション一覧（sessionContent）を渡したときに
//      デーモンのセッションカタログを読み込まないこと
// 【補足】`?raw` 付き import（6 行目）はビルドツール（Vite）の機能で、ファイル内容を文字列として読み込む。

// 【補足】ダークテーマ用のコンパクトなマーク SVG の path データ（期待値）。
// 実装の SVG がこれと完全一致することで、アートワークの意図しない変更を検出する。
const expectedDarkPath =
  'M12.604 1.34c.393.69.784 1.382 1.174 2.075a.18.18 0 00.157.091h5.552c.174 0 .322.11.446.327l1.454 2.57c.19.337.24.478.024.837-.26.43-.513.864-.76 1.3l-.367.658c-.106.196-.223.28-.04.512l2.652 4.637c.172.301.111.494-.043.77-.437.785-.882 1.564-1.335 2.34-.159.272-.352.375-.68.37-.777-.016-1.552-.01-2.327.016a.099.099 0 00-.081.05 575.097 575.097 0 01-2.705 4.74c-.169.293-.38.363-.725.364-.997.003-2.002.004-3.017.002a.537.537 0 01-.465-.271l-1.335-2.323a.09.09 0 00-.083-.049H4.982c-.285.03-.553-.001-.805-.092l-1.603-2.77a.543.543 0 01-.002-.54l1.207-2.12a.198.198 0 000-.197 550.951 550.951 0 01-1.875-3.272l-.79-1.395c-.16-.31-.173-.496.095-.965.465-.813.927-1.625 1.387-2.436.132-.234.304-.334.584-.335a338.3 338.3 0 012.589-.001.124.124 0 00.107-.063l2.806-4.895a.488.488 0 01.422-.246c.524-.001 1.053 0 1.583-.006L11.704 1c.341-.003.724.032.9.34zm-3.432.403a.06.06 0 00-.052.03L6.254 6.788a.157.157 0 01-.135.078H3.253c-.056 0-.07.025-.041.074l5.81 10.156c.025.042.013.062-.034.063l-2.795.015a.218.218 0 00-.2.116l-1.32 2.31c-.044.078-.021.118.068.118l5.716.008c.046 0 .08.02.104.061l1.403 2.454c.046.081.092.082.139 0l5.006-8.76.783-1.382a.055.055 0 01.096 0l1.424 2.53a.122.122 0 00.107.062l2.763-.02a.04.04 0 00.035-.02.041.041 0 000-.04l-2.9-5.086a.108.108 0 010-.113l.293-.507 1.12-1.977c.024-.041.012-.062-.035-.062H9.2c-.059 0-.073-.026-.043-.077l1.434-2.505a.107.107 0 000-.114L9.225 1.774a.06.06 0 00-.053-.031zm6.29 8.02c.046 0 .058.02.034.06l-.832 1.465-2.613 4.585a.056.056 0 01-.05.029.058.058 0 01-.05-.029L8.498 9.841c-.02-.034-.01-.052.028-.054l.216-.012 6.722-.012z';

// 【補足】vi.hoisted で vi.mock より先に作るスパイ。
// catalogOptions: useWebShellSessions に渡された options（enabled / autoLoad / sortBy など）を記録し、
//   セッションカタログを読み込もうとしたか・どの並び順を要求したかを検証する。
// catalogRefresh: ワークスペースのカタログ再取得（refreshWorkspace）が呼ばれたかを検証する。
const catalogOptions = vi.hoisted(() => vi.fn());
const catalogRefresh = vi.hoisted(() => vi.fn());

const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '1.2.3', features: [] },
});

// 【補足】デーモン接続用フックとセッションカタログ用フックをハーネスのモックに差し替える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    autoLoad?: boolean;
    archiveState?: string;
    group?: string;
  }) => {
    catalogOptions(options);
    return sidebarSessionPage(mocks, options);
  },
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: catalogRefresh,
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

// 【補足】モック登録後に対象モジュールを読み込むため、トップレベル await の動的 import を使う。
const { I18nProvider } = await import('../../i18n');
const { BrandProvider } = await import('../../brandContext');
const { WebShellSidebar, DEFAULT_PRIMARY_NAV_ITEMS } = await import(
  './WebShellSidebar'
);

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

// 【補足】サイドバーを描画するヘルパー。
// - brand: BrandProvider に渡すブランド設定（name / logoDataUri / logo）
// - branding: false で上部のブランド行を非表示、{ render } で行全体を独自描画に差し替え
// - sessionProps: Pick<...> で WebShellSidebar の props から一部だけを選んだ型（TypeScript の
//   ユーティリティ型。Java にはない「既存型から一部のフィールドだけ抜き出す」仕組み）
// 既定はダークテーマ・フッターにバージョン表示。
function renderSidebar(
  brand?: WebShellBrand,
  branding?: false | { render?: () => ReactNode },
  sessionProps?: Pick<
    ComponentProps<typeof WebShellSidebar>,
    | 'sessionContent'
    | 'sessionHeader'
    | 'onNewSession'
    | 'onOpenArtifacts'
    | 'primaryNav'
    | 'hideProjectHeader'
    | 'collapsed'
    | 'theme'
  >,
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BrandProvider value={brand ?? {}}>
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenWorkflows={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            theme="dark"
            onThemeChange={() => {}}
            footer={{ items: ['version'] }}
            branding={branding}
            {...sessionProps}
          />
        </BrandProvider>
      </I18nProvider>,
    );
  });
}

// 【補足】設定されたロゴ（data URI の SVG）を表示している <img> を探す。
function brandLogoImage(): HTMLImageElement | null {
  return container.querySelector('img[src^="data:image/svg+xml,"]');
}

/** The built-in inline mark — the one every unconfigured deployment sees. （組み込みのインライン SVG マーク。ブランド未設定のすべての環境で表示されるもの） */
function builtInMark(): Element | null {
  return container.querySelector('svg[data-testid="qwen-brand-mark"]');
}

// 【補足】要素の属性を [名前, 値] の配列にして名前順に並べる。属性の順序に依存せず比較するための正規化。
function normalizedSvgAttributes(
  element: Element | null | undefined,
): Array<[string, string]> | undefined {
  if (!element) return undefined;
  return Array.from(
    element.attributes,
    ({ name, value }) => [name, value] as [string, string],
  ).sort(([a], [b]) => a.localeCompare(b));
}

// 【補足】描画されたマークの子要素が、正本の SVG ファイル（public/assets/icon.svg）の子要素と
// タグ名・名前空間・属性・孫要素数まで一致することを確認する。
function expectCanonicalSvgChildren(
  mark: Element | null,
  canonicalRoot: Element,
): void {
  const expectedChildren = Array.from(canonicalRoot.children);
  expect(expectedChildren).toHaveLength(3);
  const actualChildren = Array.from(mark?.children ?? []);
  expect(actualChildren).toHaveLength(expectedChildren.length);
  actualChildren.forEach((child, index) => {
    const expected = expectedChildren[index];
    expect(child.localName).toBe(expected.localName);
    expect(child.namespaceURI).toBe(expected.namespaceURI);
    expect(normalizedSvgAttributes(child)).toEqual(
      normalizedSvgAttributes(expected),
    );
    expect(child.children).toHaveLength(expected.children.length);
  });
}

// 【補足】ダークテーマ用マークの検証。単一の path で fill="currentColor"（文字色を継承＝テーマに追従）、
// viewBox 0 0 24 24、aria-hidden（装飾なのでスクリーンリーダーに読ませない）であること。
function expectCompactDarkMark(): void {
  const mark = builtInMark();
  expect(mark?.parentElement?.children).toHaveLength(1);
  expect(mark?.namespaceURI).toBe('http://www.w3.org/2000/svg');
  expect(normalizedSvgAttributes(mark)).toEqual([
    ['aria-hidden', 'true'],
    ['data-testid', 'qwen-brand-mark'],
    ['fill', 'currentColor'],
    ['fill-rule', 'evenodd'],
    ['viewBox', '0 0 24 24'],
  ]);
  expect(mark?.children).toHaveLength(1);
  const path = mark?.children[0];
  expect(path?.localName).toBe('path');
  expect(path?.namespaceURI).toBe('http://www.w3.org/2000/svg');
  expect(normalizedSvgAttributes(path)).toEqual([['d', expectedDarkPath]]);
  expect(path?.children).toHaveLength(0);
}

// 【補足】ライトテーマ用マークの検証。正本の icon.svg を DOMParser で解析し、描画結果と
// 構造が一致する（元の青いロゴがそのまま使われる）ことを確認する。
function expectOriginalLightMark(): void {
  const canonical = new DOMParser().parseFromString(
    canonicalLightSvg,
    'image/svg+xml',
  );
  const mark = builtInMark();
  expect(mark?.parentElement?.children).toHaveLength(1);
  expect(mark?.namespaceURI).toBe(canonical.documentElement.namespaceURI);
  expect(normalizedSvgAttributes(mark)).toEqual([
    ['aria-hidden', 'true'],
    ['data-testid', 'qwen-brand-mark'],
    ['viewBox', '17.5 27.7 135.6 135.6'],
  ]);
  expectCanonicalSvgChildren(mark, canonical.documentElement);
}

beforeEach(() => {
  catalogOptions.mockClear();
  catalogRefresh.mockClear();
  mocks.connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: [],
  };
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('sidebar brand', () => {
  // 【補足】ホストが独自のセッション一覧（sessionContent、例: マネージド環境の履歴）を渡した場合:
  //   1. その内容と sessionHeader を表示する
  //   2. デーモンのセッションカタログは enabled=false / autoLoad=false で読み込まない（無駄な通信を避ける）
  //   3. 新規セッションボタンはホストの onNewSession を呼び、カタログ再取得はしない
  // sessionContent を外すと、ローカルのカタログ読み込み（enabled=true / autoLoad=true）が復活することも確認する。
  it('uses external history without loading or invalidating daemon catalogs, and restores local catalogs when removed', async () => {
    const onNewSession = vi.fn(() => true);
    renderSidebar(undefined, undefined, {
      sessionHeader: <div data-testid="session-modes">Local / Managed</div>,
      sessionContent: (
        <nav aria-label="Managed sessions">Managed history navigation</nav>
      ),
      onNewSession,
    });
    expect(
      container.querySelector('nav[aria-label="Managed sessions"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="session-modes"]'),
    ).not.toBeNull();
    expect(
      catalogOptions.mock.calls.every(
        ([options]) => options.enabled === false && options.autoLoad === false,
      ),
    ).toBe(true);
    const create = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(create).not.toBeNull();
    await act(async () => {
      create!.click();
      await Promise.resolve();
    });
    expect(onNewSession).toHaveBeenCalledOnce();
    expect(catalogRefresh).not.toHaveBeenCalled();
    catalogOptions.mockClear();
    renderSidebar(undefined, undefined, {
      sessionHeader: <div data-testid="session-modes">Local / Managed</div>,
    });
    expect(
      container.querySelector('nav[aria-label="Managed sessions"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="session-modes"]'),
    ).not.toBeNull();
    expect(
      catalogOptions.mock.calls.some(
        ([options]) => options.enabled === true && options.autoLoad === true,
      ),
    ).toBe(true);
  });

  // 【補足】ブランド行の有無（branding=undefined / false）にかかわらず、「Display options」（並び替え等）
  // ボタンがワークスペース見出し側に 1 つだけあり、「Collapse all workspaces」と並ぶこと、
  // 「Select sessions」は New session ボタンと同じ行にあることを検証する。
  // さらに、メニューの「Sort by」でサブメニューを開き（ArrowRight キー）、「Last question」を選ぶと
  // カタログに sortBy='lastUserPromptAt'（最後のユーザー発言日時順）が渡ることを確認する。
  // capability 'session_last_user_prompt_sort' はデーモンがこの並び順に対応していることを示す。
  it.each([undefined, false] as const)(
    'places display options in the workspace header with branding=%s',
    async (branding) => {
      mocks.connection.capabilities = {
        qwenCodeVersion: '1.2.3',
        features: ['session_last_user_prompt_sort'],
      };
      renderSidebar(undefined, branding);

      if (branding === false) {
        expect(container.textContent).not.toContain('Qwen Code');
      }
      const sort = container.querySelector<HTMLElement>(
        'button[aria-label="Display options"]',
      );
      expect(sort).not.toBeNull();
      const select = container.querySelector<HTMLElement>(
        'button[aria-label="Select sessions"]',
      );
      expect(select).not.toBeNull();
      expect(
        sort!.parentElement!.querySelector(
          'button[aria-label="Collapse all workspaces"]',
        ),
      ).not.toBeNull();
      expect(sort!.closest('[class*="newTaskNav"]')).toBeNull();
      expect(select!.parentElement!.parentElement).toBe(
        container.querySelector('button[aria-label="New session"]')!
          .parentElement,
      );
      expect(
        container.querySelectorAll('button[aria-label="Display options"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-testid="manage-workspaces"]'),
      ).toBeNull();
      await act(async () => clickSidebarElement(sort!, true));
      const sortBy = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent?.startsWith('Sort by'));
      expect(sortBy).toBeDefined();
      await act(async () => {
        sortBy!.focus();
        sortBy!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      const choice = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((item) => item.textContent === 'Last question');
      expect(choice).toBeDefined();
      await act(async () => clickSidebarElement(choice!));
      expect(
        catalogOptions.mock.calls.some(
          ([options]) => options.sortBy === 'lastUserPromptAt',
        ),
      ).toBe(true);
    },
  );

  it.each([
    { branding: undefined, hideProjectHeader: false },
    { branding: false, hideProjectHeader: false },
    { branding: undefined, hideProjectHeader: true },
    { branding: false, hideProjectHeader: true },
  ] as const)(
    // 【補足】主要ナビ項目が空（primaryNav.items=[]、つまり New session なし）でも、並び替えボタンは
    // 1 つ表示され続けることを検証する。hideProjectHeader=true のときは「すべて折りたたむ」ボタンは出ない。
    // %j はパラメータを JSON 形式でテスト名に埋め込む書式。
    'keeps sorting visible without newTask: %j',
    ({ branding, hideProjectHeader }) => {
      mocks.connection.capabilities = {
        qwenCodeVersion: '1.2.3',
        features: ['session_last_user_prompt_sort'],
      };
      renderSidebar(undefined, branding, {
        primaryNav: { items: [] },
        hideProjectHeader,
      });

      expect(
        container.querySelector('button[aria-label="Select sessions"]'),
      ).toBeNull();
      const sorts = container.querySelectorAll(
        'button[aria-label="Display options"]',
      );
      expect(sorts).toHaveLength(1);
      expect(
        sorts[0].parentElement!.parentElement!.querySelector(
          'button[aria-label="New session"]',
        ),
      ).toBeNull();
      if (hideProjectHeader) {
        expect(
          sorts[0].parentElement!.querySelector(
            'button[aria-label="Collapse all workspaces"]',
          ),
        ).toBeNull();
      } else {
        expect(
          sorts[0].parentElement!.querySelector(
            'button[aria-label="Collapse all workspaces"]',
          ),
        ).not.toBeNull();
      }
    },
  );

  // 【補足】ホストが独自のセッション一覧を出すときは、ローカルの並び替えボタンは意味がないので出さない。
  it('omits the local sort control when the host provides session content', () => {
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_last_user_prompt_sort'],
    };
    renderSidebar(undefined, undefined, {
      sessionContent: (
        <nav aria-label="Managed sessions">Managed history navigation</nav>
      ),
    });

    expect(
      container.querySelector('button[aria-label="Display options"]'),
    ).toBeNull();
  });

  // 【補足】サイドバー折りたたみ時は、セッション一覧がポップオーバー（クリックで開く小窓）に移る。
  // その中でも並び替えボタンが 1 つあり、並び順の選択肢 2 つから「Last question」を選べることを検証する。
  it('keeps sorting reachable in the collapsed session popover', async () => {
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_last_user_prompt_sort'],
    };
    renderSidebar(undefined, undefined, { collapsed: true });
    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => clickSidebarElement(trigger!));
    const sorts = document.querySelectorAll<HTMLElement>(
      'button[aria-label="Display options"]',
    );
    expect(sorts).toHaveLength(1);
    expect(
      sorts[0].parentElement!.querySelector(
        'button[aria-label="Collapse all workspaces"]',
      ),
    ).not.toBeNull();
    await act(async () => clickSidebarElement(sorts[0], true));
    const sortBy = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Sort by'));
    expect(sortBy).toBeDefined();
    await act(async () => {
      sortBy!.focus();
      sortBy!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((item) => item.textContent === 'Last question');
    expect(option).toBeDefined();
    await act(async () => clickSidebarElement(option!));
    expect(
      catalogOptions.mock.calls.some(
        ([options]) => options.sortBy === 'lastUserPromptAt',
      ),
    ).toBe(true);
  });

  // 【補足】ブランド未設定なら、既定の名前「Qwen Code」と組み込みマークを表示する（<img> は使わない）。
  it('renders the built-in name and inline mark when no brand is configured', () => {
    renderSidebar();

    expect(container.textContent).toContain('Qwen Code');
    expect(brandLogoImage()).toBeNull();
    // The positive half of "default unchanged": the built-in mark is actually
    // there, not merely that no img is present (an empty 28px box passes that).
    //
    // 日本語
    // 「既定が変わっていない」ことの肯定側の確認: 単に img が無いことではなく、組み込みマークが
    // 実際にそこにあること（空の 28px の箱でも「img が無い」検査は通ってしまうため）。
    expect(builtInMark()).not.toBeNull();
  });

  // 【補足】ダークテーマ（renderSidebar の既定）ではコンパクト版マーク（currentColor で色が追従）を使う。
  it('uses the compact dark-theme artwork with theme-aware color', () => {
    renderSidebar();

    expectCompactDarkMark();
  });

  // 【補足】ライトテーマでは元の青いロゴ（icon.svg と同一構造）を使う。
  it('keeps the original blue mark in the light theme', () => {
    renderSidebar(undefined, undefined, { theme: 'light' });

    expectOriginalLightMark();
  });

  // Decode fallback shares the entire failure contract across themes.
  // Only the expected artwork differs.
  //
  // 日本語
  // デコード失敗時の代替表示は、どのテーマでも失敗時の約束事（contract）が完全に共通。
  // 違うのは期待するアートワークだけ。
  // 【補足】壊れた SVG の data URI を設定すると、まず <img> で表示を試み、onerror イベントで
  // 組み込みマークに切り替え、console.warn を 1 回だけ出すことを検証する。
  // `$theme` はオブジェクト形式の it.each で、プロパティ値をテスト名に埋め込む書式。
  it.each([
    { theme: 'dark', expectMark: expectCompactDarkMark },
    { theme: 'light', expectMark: expectOriginalLightMark },
  ] as const)(
    'falls back after a logo decode failure in $theme',
    ({ theme, expectMark }) => {
      renderSidebar({ logoDataUri: 'data:image/svg+xml,NOT-SVG' }, undefined, {
        theme,
      });

      const image = brandLogoImage();
      expect(image).not.toBeNull();
      expect(builtInMark()).toBeNull();

      // The warning is the only signal for a daemon-approved but broken logo.
      // （訳: デーモンが承認したが壊れているロゴに気付く手段は、この警告だけである。）
      // 【補足】try/finally で、検証が失敗しても console.warn のスパイを必ず元に戻す。
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        act(() => {
          image!.dispatchEvent(new Event('error'));
        });

        expect(brandLogoImage()).toBeNull();
        expectMark();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenNthCalledWith(
          1,
          '[web-shell] brand logo could not be rendered; falling back to the built-in mark',
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  // 【補足】ブランド名を設定すると「Qwen Code」の代わりにその名前を表示する（ホワイトラベル）。
  it('renders the configured name', () => {
    renderSidebar({ name: 'QiuQiu Code' });

    expect(container.textContent).toContain('QiuQiu Code');
    expect(container.textContent).not.toContain('Qwen Code');
  });

  // 【補足】空文字の名前は「未設定」と同じ扱いにし、既定名「Qwen Code」とツールチップ
  // 「Qwen Code v1.2.3」を表示することを検証する。
  it('treats an empty name as unset rather than blanking the brand row', () => {
    // The version tooltip is rendered above the 344px compact breakpoint.
    // （訳: バージョンのツールチップは、幅 344px のコンパクト表示の境界より広いときに描画される。
    //  そのため localStorage にサイドバー幅 360px を設定しておく。）
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '360');
    // `""` means "use the built-in name" on the settings surface, so a host
    // that builds its prop the same way must not get an empty sidebar row and
    // a version tooltip reading " v1.2.3".
    //
    // 日本語
    // 設定画面では `""` が「組み込みの名前を使う」を意味する。同じやり方で prop を組み立てるホストが、
    // 空のサイドバー行や「 v1.2.3」と表示されるバージョンツールチップを受け取ってはならない。
    renderSidebar({ name: '' });

    expect(container.textContent).toContain('Qwen Code');
    expect(
      container.querySelector('[title="Qwen Code v1.2.3"]'),
    ).not.toBeNull();
  });

  // 【補足】バージョンのツールチップにもブランド名が使われる（「QiuQiu Code v1.2.3」）ことを検証する。
  it('names the version tooltip after the brand', () => {
    // The version tooltip is rendered above the 344px compact breakpoint.
    // （訳: バージョンのツールチップは、幅 344px のコンパクト表示の境界より広いときに描画される。）
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '360');
    renderSidebar({ name: 'QiuQiu Code' });

    expect(
      container.querySelector('[title="QiuQiu Code v1.2.3"]'),
    ).not.toBeNull();
  });

  // 【補足】<script> を含む悪意ある SVG ロゴでも、<img src> としてのみ描画され、
  // DOM に <script> 要素が生まれないことを検証する（セキュリティテスト）。
  it('renders a configured logo as an image, never as injected markup', () => {
    // The daemon does not sanitize the SVG it read, so this is the invariant
    // that keeps a hostile logo file inert: the payload may only ever reach the
    // DOM as an img src. If a future change inlines it, this test must fail.
    // The spy installs BEFORE the render on purpose: the fallback warning
    // must fire only on a real decode failure, so a logo that renders must
    // never produce it — not even during mount.
    //
    // 日本語
    // デーモンは読み込んだ SVG を無害化（sanitize）しない。したがってこれは、悪意あるロゴファイルを
    // 無力なままにしておくための不変条件である: ペイロードが DOM に入るのは img の src としてだけ。
    // 将来の変更でインライン展開されるようになったら、このテストは失敗しなければならない。
    // スパイは意図的に描画「前」に設置している: 代替表示の警告は本当のデコード失敗時にだけ出るべきで、
    // 正しく描画されるロゴでは、マウント中であっても決して出てはならないため。
    // 【補足】<img src="data:image/svg+xml,..."> として読み込まれた SVG 内の <script> は
    // ブラウザが実行しない。一方 innerHTML 等で SVG を DOM に直接挿入すると XSS（クロスサイト
    // スクリプティング）の危険がある。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const hostile =
        'data:image/svg+xml,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        );

      renderSidebar({ name: 'QiuQiu Code', logoDataUri: hostile });

      expect(brandLogoImage()?.getAttribute('src')).toBe(hostile);
      expect(builtInMark()).toBeNull();
      expect(container.querySelectorAll('script')).toHaveLength(0);
      expect(container.innerHTML).not.toContain('alert(1)</script>');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // 【補足】壊れたロゴ A が失敗した後に別のロゴ B へ差し替えると、B は新たに表示を試みることを検証する。
  it('gives a replacement logo a fresh mount after a decode failure', () => {
    // The host-prop path goes URI A → URI B with no intermediate undefined.
    // Without `key={brand.logoDataUri}` remounting the image, A's failed
    // state would stick and B — a perfectly good logo — would render the
    // built-in mark instead: the leak the key exists to prevent.
    //
    // 日本語
    // ホストの prop 経由では、URI が A → B と途中で undefined を挟まずに変わる。
    // `key={brand.logoDataUri}` で画像を再マウントしなければ、A の「失敗した」状態が残り、
    // B（まったく問題ないロゴ）なのに組み込みマークが描画されてしまう。key はこの状態の漏れを防ぐためにある。
    // 【補足】React の key が変わると、そのコンポーネントは破棄・再生成され内部 state もリセットされる。
    renderSidebar({ logoDataUri: 'data:image/svg+xml,BROKEN' });
    act(() => {
      brandLogoImage()!.dispatchEvent(new Event('error'));
    });
    expect(builtInMark()).not.toBeNull();

    renderSidebar({ logoDataUri: 'data:image/svg+xml,GOOD' });

    expect(brandLogoImage()?.getAttribute('src')).toBe(
      'data:image/svg+xml,GOOD',
    );
    expect(builtInMark()).toBeNull();
  });

  // 【補足】ホストが React 要素（logo）を渡すと、組み込みマークの「代わりに」それを描画する。
  it('renders a host-provided logo node in place of the built-in mark', () => {
    renderSidebar({ logo: <span data-testid="host-logo" /> });

    expect(container.querySelector('[data-testid="host-logo"]')).not.toBeNull();
    // "In place of", not "alongside": the built-in mark must not render beside
    // a replacement — that is the one leak a white-label feature exists to stop.
    //
    // 日本語
    // 「並べて」ではなく「代わりに」: 差し替えロゴの横に組み込みマークが描画されてはならない。
    // それこそがホワイトラベル機能が防ぐべき唯一の漏れである。
    expect(builtInMark()).toBeNull();
  });

  // 【補足】logo に false が渡されたら「ロゴなし」とみなし、組み込みマークに戻すことを検証する。
  it('falls back when the host logo node is falsy', () => {
    // The common host idiom `logo: hasCustomLogo && <Logo />` yields `false` —
    // a legal ReactNode that renders nothing. It must mean "no logo", matching
    // the empty-name rule, or the row would blank.
    //
    // 日本語
    // ホストでよくある書き方 `logo: hasCustomLogo && <Logo />` は（条件が偽なら）`false` になる。
    // これは何も描画しない正当な ReactNode だが、空の名前のルールと同様に「ロゴなし」を意味しなければ
    // ならない。そうしないとロゴ部分が空白になってしまう。
    renderSidebar({ logo: false });

    expect(builtInMark()).not.toBeNull();
  });

  // 【補足】branding.render を渡した場合は、ブランド設定（name 等）よりも優先して、
  // ブランド行全体をホストの描画に置き換えることを検証する。
  it('still lets the branding render override replace the whole row', () => {
    renderSidebar(
      { name: 'QiuQiu Code' },
      { render: () => <span data-testid="custom-brand">Custom</span> },
    );

    expect(
      container.querySelector('[data-testid="custom-brand"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('QiuQiu Code');
  });

  // 【補足】既定の主要ナビ項目（DEFAULT_PRIMARY_NAV_ITEMS）に 'artifacts' が含まれるが、
  // ハンドラ onOpenArtifacts が渡されない場合は項目を出さない（押しても何も起きないボタンを避ける）。
  // 渡された場合は「Artifacts」項目が表示され、クリックでハンドラが呼ばれることを検証する。
  it('includes artifacts in DEFAULT_PRIMARY_NAV_ITEMS and hides the nav entry when onOpenArtifacts is omitted', () => {
    expect(DEFAULT_PRIMARY_NAV_ITEMS).toContain('artifacts');

    renderSidebar(undefined, undefined, {});
    expect(
      container.querySelector('[data-testid="sidebar-artifacts-nav"]'),
    ).toBeNull();

    const onOpenArtifacts = vi.fn();
    renderSidebar(undefined, undefined, { onOpenArtifacts });
    const navBtn = container.querySelector(
      '[data-testid="sidebar-artifacts-nav"]',
    );
    expect(navBtn).not.toBeNull();
    expect(navBtn?.textContent).toContain('Artifacts');
    clickSidebarElement(navBtn);
    expect(onOpenArtifacts).toHaveBeenCalledOnce();
  });
});
