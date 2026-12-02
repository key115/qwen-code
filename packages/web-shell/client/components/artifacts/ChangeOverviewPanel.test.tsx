// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ChangeOverviewState } from './useChangeOverview';

// 【補足】このファイルの役割: ChangeOverviewPanel.tsx（右パネルの「変更概要」タブ。git の変更を
// 未コミット / PR / コミットの単位ごとのチップで切り替えて表示する）の単体テスト。
// データ取得フック useChangeOverview をモックして任意の状態を注入し、表示・操作だけを検証する。
// 検証の柱: スコープ（単位）の切替と表示内容、git 不可・読み込み中・失敗などの状態表示、
// 省略件数の注記、バイナリ行、制御文字のサニタイズ、外部リンクの開き方、
// WAI-ARIA のタブパターン（roving tabindex・矢印キー/Home/End 操作）によるアクセシビリティ。

const mock = vi.hoisted(() => ({
  // Partial overrides spread over a complete default below, so every fixture
  // is a full ChangeOverviewState (the hook's sole output shape) and a renamed
  // or added field is a type error here rather than a silently-wrong state.
  //
  // 日本語
  // 部分的な上書き値を下の完全な既定値の上にスプレッドするので、すべてのフィクスチャは
  // 完全な ChangeOverviewState（フックの唯一の出力形）になる。フィールドの改名や追加は、
  // 気づかれずに誤った状態になるのではなく、ここで型エラーとして表面化する。
  // 【補足】hook はフックに渡された引数（workspaceCwd, sessionId）を記録するためのモック関数。
  state: {} as Partial<ChangeOverviewState>,
  refresh: vi.fn(),
  hook: vi.fn(),
  openExternalLink: vi.fn(),
}));
// 【補足】useChangeOverview のモック。既定値（git 利用可・読み込み済み・単位 0 件）に mock.state を重ね、
// refresh は常にモック関数を返す。
vi.mock('./useChangeOverview', () => ({
  useChangeOverview: (...args: unknown[]) => {
    mock.hook(...args);
    return {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [],
      commitsTruncated: false,
      ...mock.state,
      refresh: mock.refresh,
    };
  },
}));
// 【補足】外部リンクを開く処理（デスクトップ版などではブラウザ遷移の代わりに独自処理をする）を
// モックし、PR リンクのクリックがこの経路を通るかを検証できるようにする。
vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => mock.openExternalLink,
}));

// 【補足】モック登録後に動的 import で被テストモジュールを読み込む（トップレベル await。ESM なので可能）。
const { ChangeOverviewPanel } = await import('./ChangeOverviewPanel');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;

// 【補足】既定のフィクスチャ: 未コミット（1 ファイル）、PR #7（2 ファイル、+10 / -7）、
// どの PR にも属さないコミット（1 ファイル）の 3 単位。チップもこの順で並ぶ。
// `ChangeOverviewState['units']` はインデックスアクセス型（型の特定プロパティの型を取り出す）。
const units: ChangeOverviewState['units'] = [
  {
    kind: 'uncommitted',
    id: 'uncommitted',
    files: [{ path: 'pending.ts', additions: 2, deletions: 0 }],
    additions: 2,
    deletions: 0,
    filesCount: 1,
    hiddenCount: 0,
  },
  {
    kind: 'pr',
    id: 'pr:7',
    number: 7,
    title: '#7',
    url: 'https://github.com/o/r/pull/7',
    state: 'ready',
    files: [
      { path: 'src/a.ts', additions: 10, deletions: 2 },
      { path: 'src/b.ts', additions: 0, deletions: 5 },
    ],
    additions: 10,
    deletions: 7,
    filesCount: 2,
    hiddenCount: 0,
  },
  {
    kind: 'commit',
    id: 'commit:abc',
    sha: 'abc1234',
    shortSha: 'abc1234',
    subject: 'feat: loose commit',
    files: [{ path: 'loose.ts', additions: 1, deletions: 0 }],
    additions: 1,
    deletions: 0,
    filesCount: 1,
    hiddenCount: 0,
  },
];

// 【補足】workspaceCwd='/work'、sessionId='s1' でパネルを描画する。
function renderPanel() {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ChangeOverviewPanel workspaceCwd="/work" sessionId="s1" />
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mock.state = { gitAvailable: true, loading: false, units };
  mock.refresh.mockClear();
  mock.hook.mockClear();
  mock.openExternalLink.mockClear();
});

// 【補足】要素に keydown イベントを送る（バブリング・キャンセル可能）。キーボード操作のテスト用。
function pressKey(el: Element, key: string) {
  act(() => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe('ChangeOverviewPanel', () => {
  // 【補足】単位ごとにタブ（チップ）が 1 つずつ並び、初期選択が未コミットで、そのファイルと行数（+2）が表示される。
  it('renders a scope chip per delivery unit and defaults to uncommitted', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    expect(chips).toHaveLength(3);
    expect(container.textContent).toContain('Uncommitted');
    expect(container.textContent).toContain('#7');
    expect(container.textContent).toContain('pending.ts');
    expect(container.textContent).toContain('+2');
  });

  // 【補足】PR のチップを選ぶと、ファイル一覧と合計行数が PR のものに切り替わり、PR へのリンクが表示される。
  it('switches the file list and scale when a PR scope is selected', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[1] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('src/a.ts');
    expect(container.textContent).toContain('src/b.ts');
    expect(container.textContent).toContain('+10');
    expect(container.textContent).toContain('-7');
    expect(container.textContent).not.toContain('pending.ts');
    const prLink = container.querySelector(
      'a[href="https://github.com/o/r/pull/7"]',
    );
    expect(prLink).not.toBeNull();
  });

  // 【補足】コミットのチップを選ぶと、コミットの件名（subject）とファイルが表示される。
  it('shows the commit subject and files for a commit scope', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[2] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('feat: loose commit');
    expect(container.textContent).toContain('loose.ts');
  });

  // 【補足】PR のファイル一覧取得に失敗した（state='unavailable'）とき「File list unavailable」を表示する。
  it('shows an unavailable state for a PR whose file list failed', () => {
    mock.state = {
      gitAvailable: true,
      loading: false,
      units: [
        {
          kind: 'pr',
          id: 'pr:9',
          number: 9,
          title: '#9',
          url: 'https://github.com/o/r/pull/9',
          state: 'unavailable',
          files: [],
          additions: 0,
          deletions: 0,
          filesCount: 0,
          hiddenCount: 0,
        },
      ],
    };
    renderPanel();
    expect(container.textContent).toContain('File list unavailable');
  });

  // 【補足】git リポジトリでない場合は専用メッセージを出し、チップを 1 つも出さない。
  it('shows a not-a-git message when git is unavailable', () => {
    mock.state = { gitAvailable: false, loading: false, units: [] };
    renderPanel();
    expect(container.textContent).toContain('not a git repository');
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
  });

  // 【補足】ツールバーの更新ボタンがフックの refresh() を 1 回呼ぶ。
  it('calls refresh from the toolbar button', () => {
    renderPanel();
    const refreshButton = container.querySelector(
      'button[aria-label="Refresh"]',
    ) as HTMLButtonElement;
    act(() => {
      refreshButton.click();
    });
    expect(mock.refresh).toHaveBeenCalledTimes(1);
  });

  // 【補足】ファイル数が多く一部しか返されない（hiddenCount=10）コミットで、総数「60 files」と
  // 「…and 10 more files」の注記を出す。
  it('shows the hidden-files note for a truncated commit scope', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [
        {
          kind: 'commit',
          id: 'commit:big',
          sha: 'big1234',
          shortSha: 'big1234',
          subject: 'feat: squash',
          files: [{ path: 'f0.ts', additions: 1, deletions: 0 }],
          additions: 60,
          deletions: 0,
          filesCount: 60,
          hiddenCount: 10,
        },
      ],
    };
    renderPanel();
    expect(container.textContent).toContain('60 files');
    expect(container.textContent).toContain('…and 10 more files');
  });

  // 【補足】取得したコミット範囲が打ち切られた（commitsTruncated）とき「…and more commits」を表示する。
  it('shows the hidden-commits note when the commit window is truncated', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      commitsTruncated: true,
      units,
    };
    renderPanel();
    expect(container.textContent).toContain('…and more commits');
  });

  // 【補足】打ち切りが無いときはその注記を出さない（上のテストと対）。
  it('omits the hidden-commits note when the commit window is complete', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      commitsTruncated: false,
      units,
    };
    renderPanel();
    expect(container.textContent).not.toContain('…and more commits');
  });

  // 【補足】props の workspaceCwd と sessionId がそのままフックに渡される。
  it('forwards its workspace cwd and session id to the hook', () => {
    renderPanel();
    expect(mock.hook).toHaveBeenCalledWith('/work', 's1');
  });

  // 【補足】セッションなし（sessionId 省略）でも描画でき、フックには undefined が渡る。
  it('passes an undefined session id when rendered session-less', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ChangeOverviewPanel workspaceCwd="/work" />
        </I18nProvider>,
      );
    });
    expect(mock.hook).toHaveBeenCalledWith('/work', undefined);
  });

  // 【補足】初回取得中（単位がまだ 0 件）は「変更なし」ではなく読み込み中メッセージを出す。
  it('shows the loading message, not an empty scope, during the initial fetch', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: true,
      units: [],
      commitsTruncated: false,
    };
    renderPanel();
    expect(container.textContent).toContain('Loading changes');
    expect(container.textContent).not.toContain('No changes in this scope');
  });

  it('keeps the current scope visible while a refresh is in flight', () => {
    // The hook keeps the previous units while re-fetching, so loading with
    // populated units is the normal refresh state: the visible file list must
    // not blank out to "Loading changes" on every refresh.
    //
    // 日本語
    // フックは再取得中も前回の units を保持するので、「loading かつ units あり」が通常の更新中の状態である。
    // 表示中のファイル一覧が更新のたびに「Loading changes」へ切り替わって消えてはならない。
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: true,
      units,
      commitsTruncated: false,
    };
    renderPanel();
    expect(container.textContent).not.toContain('Loading changes');
    expect(container.textContent).toContain('pending.ts');
  });

  // 【補足】一時的な取得失敗（loadFailed）は git 不可とは区別した失敗メッセージにし、再試行用に更新ボタンを残す。
  it('shows a retryable load-failed message on a transient fetch failure', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: true,
      loading: false,
      units: [],
    };
    renderPanel();
    expect(container.textContent).toContain(
      'Couldn’t load the change overview',
    );
    expect(container.textContent).not.toContain('not a git repository');
    expect(
      container.querySelector('button[aria-label="Refresh"]'),
    ).not.toBeNull();
  });

  // 【補足】上限超過でファイル配列が空（全件 hidden）の未コミット単位を「変更なし」と誤表示せず、
  // 件数と省略注記を出す。
  it('treats a capped-but-empty uncommitted list as truncated, not empty', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [
        {
          kind: 'uncommitted',
          id: 'uncommitted',
          files: [],
          additions: 4000,
          deletions: 3000,
          filesCount: 501,
          hiddenCount: 501,
        },
      ],
    };
    renderPanel();
    expect(container.textContent).toContain('501 files');
    expect(container.textContent).not.toContain('No changes in this scope');
    expect(container.textContent).toContain('…and 501 more files');
  });

  // 【補足】取得できなかった PR では件数・合計行数・チップのバッジ（ファイル数）を表示しない
  // （0 件と誤解させない）。
  it('omits the count, totals and badge for an unavailable PR', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [
        {
          kind: 'pr',
          id: 'pr:9',
          number: 9,
          title: '#9',
          url: 'https://github.com/o/r/pull/9',
          state: 'unavailable',
          unavailableCause: 'error',
          files: [],
          additions: 0,
          deletions: 0,
          filesCount: 0,
          hiddenCount: 0,
        },
      ],
    };
    renderPanel();
    expect(container.textContent).not.toContain('0 files');
    const badge = container.querySelector('[class*="scopeBadge"]');
    expect(badge).toBeNull();
  });

  // 【補足】失敗原因ごとに具体的な文言を出す: 'cli' は gh CLI 未インストール、
  // 'route' はデーモンが PR ファイル一覧ルートより古い。
  it('names the actual cause of an unavailable PR file list', () => {
    const base = {
      kind: 'pr' as const,
      id: 'pr:9',
      number: 9,
      title: '#9',
      url: 'https://github.com/o/r/pull/9',
      state: 'unavailable' as const,
      files: [],
      additions: 0,
      deletions: 0,
      filesCount: 0,
      hiddenCount: 0,
    };
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [{ ...base, unavailableCause: 'cli' }],
    };
    renderPanel();
    expect(container.textContent).toContain('GitHub CLI (gh) is not installed');
    mock.state = {
      ...mock.state,
      units: [{ ...base, unavailableCause: 'route' }],
    };
    renderPanel();
    expect(container.textContent).toContain('predates the PR file-list route');
  });

  // 【補足】バイナリファイルの行は「+0 -0」ではなく「~」マーカーを表示し、行数表示（LineStats）を描画しない。
  it('renders a binary marker instead of +0 -0 for binary rows', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [
        {
          kind: 'uncommitted',
          id: 'uncommitted',
          files: [
            { path: 'logo.png', additions: 0, deletions: 0, isBinary: true },
          ],
          additions: 0,
          deletions: 0,
          filesCount: 1,
          hiddenCount: 0,
        },
      ],
    };
    renderPanel();
    expect(container.textContent).toContain('logo.png');
    // The binary row renders a marker, not a "+0 -0" LineStats. (The scope
    // header may still total +0 for a binary-only scope; that is correct.)
    // 日本語: バイナリの行は「+0 -0」の LineStats ではなくマーカーを描画する。
    // （バイナリだけのスコープでも、スコープ見出しの合計は +0 のままでよい。それが正しい。）
    const row = container.querySelector('[class*="fileRow"]');
    expect(row?.textContent).toContain('~');
    expect(row?.textContent).not.toContain('+0');
    expect(row?.querySelector('[class*="lineStats"]')).toBeNull();
  });

  // 【補足】取得処理の実行中は更新ボタンを無効化する（多重実行の防止）。
  it('disables refresh while a pass is in flight', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: true,
      units: [],
    };
    renderPanel();
    const refreshButton = container.querySelector(
      'button[aria-label="Refresh"]',
    ) as HTMLButtonElement;
    expect(refreshButton.disabled).toBe(true);
  });

  // 【補足】git 不可の状態でも更新ボタンは残す（後で git init した場合などに再取得できるように）。
  it('keeps refresh available in the not-a-git state', () => {
    mock.state = {
      gitAvailable: false,
      loadFailed: false,
      loading: false,
      units: [],
    };
    renderPanel();
    expect(
      container.querySelector('button[aria-label="Refresh"]'),
    ).not.toBeNull();
  });

  // 【補足】WAI-ARIA タブパターン: 選択中のチップだけ tabindex=0（他は -1。roving tabindex）、aria-selected、
  // aria-controls / aria-labelledby によるタブとパネルの関連付けを確認する。
  it('exposes a roving tabindex, selected state and tabpanel linkage', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    expect(chips[0].getAttribute('tabindex')).toBe('0');
    expect(chips[0].getAttribute('aria-selected')).toBe('true');
    expect(chips[1].getAttribute('tabindex')).toBe('-1');
    expect(chips[1].getAttribute('aria-selected')).toBe('false');
    expect(chips[2].getAttribute('tabindex')).toBe('-1');
    expect(chips[0].getAttribute('aria-controls')).toBe(
      'change-overview-tabpanel',
    );
    const panel = container.querySelector('[role="tabpanel"]');
    expect(panel?.id).toBe('change-overview-tabpanel');
    expect(panel?.getAttribute('aria-labelledby')).toBe(
      'change-overview-tab-uncommitted',
    );
  });

  // 【補足】右矢印キーで次のチップへ選択とフォーカスが移り、末尾から先頭へ循環する。
  it('moves selection and focus with ArrowRight, wrapping at the end', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    pressKey(chips[0], 'ArrowRight');
    expect(chips[1].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[1]);
    expect(container.textContent).toContain('src/a.ts');
    pressKey(chips[1], 'ArrowRight');
    expect(chips[2].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[2]);
    pressKey(chips[2], 'ArrowRight');
    expect(chips[0].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[0]);
  });

  // 【補足】キーボードで選択したチップが横スクロール領域内に見えるよう scrollIntoView が呼ばれる。
  it('brings the newly selected chip into view on keyboard navigation', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    // The chip row scrolls horizontally; navigating past the visible strip
    // must scroll the selected chip into view or it stays clipped. Spy on the
    // target chip's scrollIntoView (jsdom's is a no-op) to pin the call.
    //
    // 日本語
    // チップの行は横スクロールする。見えている範囲を越えて移動したら、選択したチップを
    // スクロールして表示しないと見切れたままになる。対象チップの scrollIntoView
    // （jsdom では何もしない）をスパイして、呼び出しを固定的に検証する。
    const scrollIntoView = vi.fn();
    chips[1].scrollIntoView = scrollIntoView;
    pressKey(chips[0], 'ArrowRight');
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
  });

  // 【補足】左矢印キーで前のチップへ移り、先頭から末尾へ循環する。
  it('moves selection backward with ArrowLeft, wrapping at the start', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    pressKey(chips[0], 'ArrowLeft');
    expect(chips[2].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[2]);
    pressKey(chips[2], 'ArrowLeft');
    expect(chips[1].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[1]);
  });

  // 【補足】Home で先頭、End で末尾のチップへ移動する。
  it('jumps to the first and last scope with Home and End', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[1] as HTMLButtonElement).click();
    });
    pressKey(chips[1], 'Home');
    expect(chips[0].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[0]);
    pressKey(chips[0], 'End');
    expect(chips[2].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(chips[2]);
  });

  // 【補足】ファイル数バッジは未コミットと PR のチップには付き、コミットのチップには付かない。
  it('suppresses the file-count badge for commit scopes but not others', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    expect(chips[0].querySelector('[class*="scopeBadge"]')).not.toBeNull();
    expect(chips[1].querySelector('[class*="scopeBadge"]')).not.toBeNull();
    expect(chips[2].querySelector('[class*="scopeBadge"]')).toBeNull();
  });

  // 【補足】コミット件名に含まれる制御文字（ESC \u001b による ANSI 色指定など）を生の文字ではなく
  // エスケープ表記で表示する（表示崩れ・端末エスケープ注入の防止）。
  it('sanitizes control characters in a commit subject', () => {
    mock.state = {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [
        {
          kind: 'commit',
          id: 'commit:esc',
          sha: 'esc1234',
          shortSha: 'esc1234',
          subject: 'feat:\u001b[31mred',
          files: [{ path: 'x.ts', additions: 1, deletions: 0 }],
          additions: 1,
          deletions: 0,
          filesCount: 1,
          hiddenCount: 0,
        },
      ],
    };
    renderPanel();
    const title = container.querySelector('[class*="scaleTitle"]');
    expect(title?.textContent).toContain('\\u001b');
    expect(title?.textContent).not.toContain('\u001b');
  });

  // 【補足】PR リンクのクリックが useExternalLinkOpener の処理を経由する（環境に応じた外部リンクの開き方を一元化）。
  it('routes the PR open link through the external-link opener', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      (chips[1] as HTMLButtonElement).click();
    });
    const link = container.querySelector(
      'a[href="https://github.com/o/r/pull/7"]',
    ) as HTMLAnchorElement;
    act(() => {
      link.click();
    });
    expect(mock.openExternalLink).toHaveBeenCalledWith(
      expect.anything(),
      'https://github.com/o/r/pull/7',
    );
  });

  // 【補足】Alt 付きの矢印キー（ブラウザの戻る/進む）は横取りせず、選択を変えない。
  it('leaves modified arrow keys to the browser (Alt+Left/Right is navigation)', () => {
    renderPanel();
    const chips = container.querySelectorAll('[role="tab"]');
    act(() => {
      chips[0].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(chips[0].getAttribute('aria-selected')).toBe('true');
    expect(chips[1].getAttribute('aria-selected')).toBe('false');
  });

  // 【補足】タブパネル自体に tabindex=0 を付け、キーボードだけで本文をスクロールできるようにする。
  it('gives the tabpanel a tab stop so its body is keyboard-scrollable', () => {
    renderPanel();
    const panel = container.querySelector('[role="tabpanel"]');
    expect(panel?.getAttribute('tabindex')).toBe('0');
  });

  // 【補足】タブリストに aria-label（スクリーンリーダー向けの名前）がある。
  it('gives the tablist an accessible name', () => {
    renderPanel();
    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist?.getAttribute('aria-label')).toBeTruthy();
  });

  // 【補足】タブリストが無い状態（git 不可）では、対応するタブの無いタブパネルも出さない。
  it('does not advertise an orphan tabpanel when no tablist renders', () => {
    mock.state = { gitAvailable: false, loading: false, units: [] };
    renderPanel();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('[role="tabpanel"]')).toBeNull();
  });
});
