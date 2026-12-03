// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { ChatContextHeader } from './ChatContextHeader';

// 【補足】このファイルの役割: Web Shell のチャット画面上部に出るヘッダー
// （ChatContextHeader.tsx）の単体テスト。ヘッダーはセッション名の横に
// 「環境情報」「右パネル」「トークン使用量」「コンテキスト使用量」「成果物（Artifacts）」
// 「スケジュールタスク」などのボタンとワークスペース表示を並べる部品で、
// packages/web-shell/client/App.tsx や components/managed/ManagedSessionsPage.tsx から使われる。
// ここでは「どの props を渡すとどのボタンが出る/出ないか」「ボタンの並び順」
// 「クリックで正しいコールバックが呼ばれるか」「多言語ラベル」を検証する。
// 1 行目の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM 実装（jsdom）で
// 実行させる指定（Java でいえばテスト用のサーブレットコンテナを差し込むイメージ）。

// 【補足】React 18 以降、act() でラップした更新をテスト環境として扱うためのグローバルフラグ。
// これが無いと act() を使っても「テスト環境ではない」という警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】mount() が作った描画先と React ルート。afterEach で毎回破棄するためモジュール変数に保持する。
let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】各テスト後の後片付け: React ツリーをアンマウントし、DOM から描画先を外し、
// 偽タイマー（vi.useFakeTimers）を使ったテストがあっても本物のタイマーに戻す。
// 片付けないと、前のテストの DOM やツールチップが document に残り、後続テストの
// querySelector が誤って古い要素を拾ってしまう。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.useRealTimers();
});

// 【補足】テスト用の描画ヘルパー。最低限必須の props（セッション名、環境ボタンあり、右パネル無し、
// トグル用コールバックはモック vi.fn()）を既定値として与え、テストごとに必要な props だけ上書きする。
// - `Partial<Parameters<typeof ChatContextHeader>[0]>` は「コンポーネント関数の第 1 引数（props）の型」を
//   取り出し、全プロパティを省略可能にした型。Java にはない、型から型を計算する TypeScript の機能。
// - I18nProvider で包むのは、ラベル文言が言語設定（language）で切り替わるため。
// - 戻り値はヘッダーを描画した div。テストはここから querySelector でボタン等を探す。
function mount(
  props: Partial<Parameters<typeof ChatContextHeader>[0]> = {},
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <ChatContextHeader
          content="Session title"
          environmentOpen={false}
          environmentAvailable
          rightPanelOpen={false}
          rightPanelAvailable={false}
          onToggleEnvironment={vi.fn()}
          onToggleRightPanel={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

describe('ChatContextHeader', () => {
  // 【補足】ロシア語は数によって名詞の語形が変わる（1 は単数形）。タスクが 1 件のとき、
  // スケジュールタスクボタンの aria-label（読み上げ用の名前）が単数形の文言になることを確認する。
  // 複数形ルールの扱いを誤ると、スクリーンリーダー利用者に不自然な文が読まれる。
  it('uses the correct Russian singular label for one scheduled task', () => {
    mount(
      {
        scheduledTaskCount: 1,
        scheduledTaskActiveCount: 1,
        scheduledTaskNextRunAt: Date.now() + 60_000,
        onOpenScheduledTasks: vi.fn(),
      },
      'ru',
    );
    const button = container?.querySelector(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label') ?? '').toContain(
      'Задача по расписанию (1)',
    );
  });

  // 【補足】content に文字列ではなく任意の JSX を渡しても表示されること、かつ既定 props では
  // ボタンが「環境情報」の 1 つだけであることを確認する（周りのアクション枠は常に維持される）。
  it('renders custom content inside the persistent action shell', () => {
    const view = mount({ content: <span>Custom header</span> });

    expect(view.textContent).toContain('Custom header');
    expect(view.querySelectorAll('button')).toHaveLength(1);
  });

  // 【補足】location（接続先表示、例: リモートホスト名）の差し込み枠は、props で渡したときだけ描画される。
  it('renders the location slot only when provided', () => {
    const withLocation = mount({
      location: <span data-testid="fake-location">Remote · host</span>,
    });
    expect(
      withLocation.querySelector('[data-testid="fake-location"]')?.textContent,
    ).toBe('Remote · host');

    const withoutLocation = mount();
    expect(
      withoutLocation.querySelector('[data-testid="fake-location"]'),
    ).toBeNull();
  });

  // 【補足】次の 2 つは「中身が無いパネルの開閉ボタンは出さない」ことの確認。
  // rightPanelAvailable / environmentAvailable が false なら該当ボタンは描画されない
  // （押しても空のパネルが開くだけ、という無意味な UI を防ぐ）。
  it('hides the right-panel action until content exists', () => {
    const view = mount();

    expect(
      view.querySelector('button[aria-label="Toggle right panel"]'),
    ).toBeNull();
  });

  it('hides the environment action until content exists', () => {
    const view = mount({ environmentAvailable: false });

    expect(
      view.querySelector('button[aria-label="Toggle environment information"]'),
    ).toBeNull();
  });

  // 【補足】環境ボタン上の「処理中ドット」は environmentRunning が true のときだけ、
  // 環境ボタンの内側に 1 個だけ表示される。ドットは装飾なので aria-hidden="true" で
  // 読み上げ対象から外し、ボタンの名前（aria-label）が状態によって変わらないようにしている。
  it('lights the environment activity dot only while work is in progress', () => {
    const idle = mount();
    expect(
      idle.querySelector('[data-testid="chat-header-environment-activity"]'),
    ).toBeNull();

    const running = mount({ environmentRunning: true });
    const dot = running
      .querySelector('button[aria-label="Toggle environment information"]')
      ?.querySelector('[data-testid="chat-header-environment-activity"]');
    expect(dot).not.toBeNull();
    expect(
      running.querySelectorAll(
        '[data-testid="chat-header-environment-activity"]',
      ),
    ).toHaveLength(1);
    // Decorative: the button keeps its own stable accessible name.
    // （装飾用: ボタン自身のアクセシブルネームは変わらず安定したまま）
    expect(dot?.getAttribute('aria-hidden')).toBe('true');
  });

  // 【補足】環境ボタンと右パネルボタンを 1 回ずつ押すと、それぞれ対応するコールバックだけが
  // ちょうど 1 回呼ばれる（片方のクリックがもう片方を誤って発火させない）ことを確認する。
  it('toggles each available panel independently', () => {
    const onToggleEnvironment = vi.fn();
    const onToggleRightPanel = vi.fn();
    const view = mount({
      rightPanelAvailable: true,
      onToggleEnvironment,
      onToggleRightPanel,
    });

    act(() => {
      view
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
      view
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });

    expect(onToggleEnvironment).toHaveBeenCalledOnce();
    expect(onToggleRightPanel).toHaveBeenCalledOnce();
  });

  // 【補足】ここから数件はボタンの「並び順」の検証。DOM 上の button を順に取り出し、
  // aria-label の配列として比較することで、左から右への表示順を固定する。
  // 並び順が変わるとユーザーの操作習慣を壊すため、意図しない変更をテストで検出する。
  it('keeps the right-panel action to the right of the environment action', () => {
    const view = mount({ rightPanelAvailable: true });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );

    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Toggle environment information',
      'Toggle right panel',
    ]);
  });

  // 【補足】onOpenTokenUsage を渡すと「セッションのトークン使用量」ボタンが環境ボタンと
  // 右パネルボタンの間に現れ、クリックでそのコールバックが呼ばれる。
  // `actions[1]!` の `!` は「undefined ではない」とコンパイラに伝える非 null 表明（non-null assertion）。
  it('opens the token usage panel from the trailing header action', () => {
    const onOpenTokenUsage = vi.fn();
    const view = mount({ rightPanelAvailable: true, onOpenTokenUsage });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );

    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Toggle environment information',
      'Session token usage',
      'Toggle right panel',
    ]);
    act(() => actions[1]!.click());
    expect(onOpenTokenUsage).toHaveBeenCalledOnce();
  });

  // 【補足】onOpenTokenUsage が渡されない（＝対象セッションが無い）ときはボタン自体を出さない。
  it('hides the token usage action when no session is available', () => {
    const view = mount();
    expect(
      view.querySelector('button[aria-label="Session token usage"]'),
    ).toBeNull();
  });

  // 【補足】「コンテキスト使用量」（LLM のコンテキストウィンドウをどれだけ使っているか）と
  // 「トークン使用量」は別のボタン・別のコールバック。片方を押してももう片方は呼ばれないことと、
  // コールバック未指定ならボタンが出ないことを次の 2 件で確認する。
  it('opens context usage independently of token usage', () => {
    const onOpenContextUsage = vi.fn();
    const onOpenTokenUsage = vi.fn();
    const view = mount({ onOpenContextUsage, onOpenTokenUsage });
    act(() => {
      view
        .querySelector<HTMLButtonElement>('[aria-label="Context Usage"]')!
        .click();
    });
    expect(onOpenContextUsage).toHaveBeenCalledOnce();
    expect(onOpenTokenUsage).not.toHaveBeenCalled();
  });

  it('hides context usage when its callback is omitted', () => {
    const view = mount({ onOpenTokenUsage: vi.fn() });
    expect(view.querySelector('[aria-label="Context Usage"]')).toBeNull();
  });

  // 【補足】renderLeadingAction は「先頭に置く追加ボタンを呼び出し側が描画する」ための関数 props
  // （render prop。例: モバイルアクセス用ボタン）。検証内容:
  // 1. ヘッダーが共通のボタン用 CSS クラス名を引数で渡してくること（環境ボタンと同じクラス）。
  //    これにより外部から差し込んだボタンも見た目が揃う。
  // 2. 差し込んだボタンが他のどのボタンよりも左（先頭）に並ぶこと。
  it('renders the leading action slot ahead of the other actions with the shared action class', () => {
    let receivedClassName: string | undefined;
    const view = mount({
      rightPanelAvailable: true,
      renderLeadingAction: (actionClassName) => {
        receivedClassName = actionClassName;
        return (
          <button
            type="button"
            className={actionClassName}
            aria-label="Mobile access"
          />
        );
      },
    });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );
    const environmentButton = view.querySelector<HTMLButtonElement>(
      '[aria-label="Toggle environment information"]',
    );

    expect(environmentButton?.className).toBeTruthy();
    expect(receivedClassName).toBe(environmentButton?.className);
    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Mobile access',
      'Toggle environment information',
      'Toggle right panel',
    ]);
  });

  // 【補足】it.each は同じテストを表形式のデータで繰り返す仕組み（JUnit の @ParameterizedTest 相当）。
  // 各行は [渡す props, 期待する aria-label, 期待するツールチップ本文]。
  // ワークスペース名・パスの有無 3 パターンについて、フォルダーアイコンが出ること、
  // 最初はツールチップが無く、ポインターを乗せて 300ms 経つとツールチップが現れることを確認する。
  // 300ms は ChatContextHeader.tsx の TooltipProvider delayDuration={300} に合わせた待ち時間で、
  // vi.useFakeTimers() + advanceTimersByTime で実時間を待たずに進めている。
  // ツールチップ本文 'api/work/api' は名前とパスの 2 要素の textContent が連結されたもの。
  // `%j` はテスト名に props を JSON で埋め込む書式指定。
  it.each([
    [
      { workspaceName: 'api', workspacePath: '/work/api' },
      'Workspace: api',
      'api/work/api',
    ],
    [{ workspaceName: 'api' }, 'Workspace: api', 'api'],
    [{}, 'No workspace', 'No workspace'],
  ])('reveals the workspace details on hover: %j', (props, label, text) => {
    vi.useFakeTimers();
    const view = mount(props);
    const icon = view.querySelector<HTMLElement>(
      '[data-testid="chat-header-workspace"]',
    )!;
    expect(icon.getAttribute('aria-label')).toBe(label);
    expect(icon.querySelector('.lucide-folder-closed')).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    act(() => {
      icon.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(text);
  });

  // 【補足】onOpenFiles を渡すと、ワークスペース表示が「ファイル一覧を開く」ボタン（type="button"）
  // に変わる。ボタンになってもホバー時のツールチップは維持され、クリックでコールバックが呼ばれる。
  // type="button" の確認は、フォーム内に置かれた場合に submit ボタン扱いされないようにするため。
  it('opens workspace files from a button while retaining the tooltip', () => {
    vi.useFakeTimers();
    const onOpenFiles = vi.fn();
    const view = mount({
      workspaceName: 'api',
      workspacePath: '/work/api',
      onOpenFiles,
    });
    const button = view.querySelector<HTMLButtonElement>(
      'button[data-testid="chat-header-workspace"]',
    )!;
    expect(button.type).toBe('button');
    expect(button.getAttribute('aria-label')).toBe(
      'Browse workspace files: Workspace: api',
    );
    act(() => {
      button.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'api/work/api',
    );
    act(() => button.click());
    expect(onOpenFiles).toHaveBeenCalledOnce();
  });

  // 【補足】onOpenFiles が無い場合、ワークスペース表示はボタンではなく単なる span（情報表示のみ）。
  // 押せない要素をボタンにすると、キーボード操作や読み上げで誤解を招くため。
  it('keeps the workspace icon informational when files are unavailable', () => {
    const view = mount({ workspaceName: 'api', workspacePath: '/work/api' });

    expect(view.querySelectorAll('button')).toHaveLength(1);
    expect(
      view.querySelector('[data-testid="chat-header-workspace"]')?.tagName,
    ).toBe('SPAN');
  });

  // 【補足】ここから「成果物（Artifacts）」入口ボタンのテスト群。
  // 表示条件: artifactCount が 1 以上 かつ onOpenArtifacts が渡されている
  // （例外: 件数 0 でも、右パネルで成果物タブを開いている最中は閉じる手段として残す）。
  // aria-pressed は右パネルが開いているか（トグルボタンの押下状態）を表す。
  it('shows the artifacts entry with its count and opens the panel on click', () => {
    const onOpenArtifacts = vi.fn();
    const view = mount({ artifactCount: 3, onOpenArtifacts });
    const entry = view.querySelector<HTMLButtonElement>(
      '[data-web-shell-artifacts-entry]',
    );

    expect(entry).not.toBeNull();
    expect(entry!.getAttribute('aria-label')).toBe('Artifacts (3)');
    expect(entry!.textContent).toContain('3');
    act(() => entry!.click());
    expect(onOpenArtifacts).toHaveBeenCalledOnce();
  });

  it('reflects the right panel open state on the artifacts entry', () => {
    const closed = mount({
      artifactCount: 3,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: false,
    });
    expect(
      closed
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');

    const open = mount({
      artifactCount: 3,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: true,
    });
    expect(
      open
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('hides the artifacts entry when the count is zero', () => {
    const view = mount({ artifactCount: 0, onOpenArtifacts: vi.fn() });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  // 【補足】成果物 0 件でも、復元された状態で成果物タブが開いている（artifactsTabActive）なら
  // 入口ボタンを残す。消してしまうとパネルを閉じる手段が無くなるため。
  it('keeps the artifacts entry as the close affordance for a restored zero-artifact artifacts tab', () => {
    const view = mount({
      artifactCount: 0,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: true,
      artifactsTabActive: true,
    });
    const entry = view.querySelector('[data-web-shell-artifacts-entry]');
    expect(entry).not.toBeNull();
    expect(entry!.getAttribute('aria-pressed')).toBe('true');
  });

  // 【補足】前のテストの裏返し: 右パネルが開いていても、それが成果物以外のタブなら 0 件時は出さない。
  it('does not invent an artifacts entry for unrelated open tabs at zero artifacts', () => {
    const view = mount({
      artifactCount: 0,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: true,
      artifactsTabActive: false,
    });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  it('hides the artifacts entry when the count is omitted', () => {
    const view = mount({ onOpenArtifacts: vi.fn() });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  it('hides the artifacts entry when no open callback is provided', () => {
    const view = mount({ artifactCount: 3 });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  // 【補足】言語を zh-CN（簡体字中国語）にすると、ラベルが翻訳文言（全角括弧付き）になる。
  it('localizes the artifacts entry label', () => {
    const view = mount({ artifactCount: 3, onOpenArtifacts: vi.fn() }, 'zh-CN');
    expect(
      view
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-label'),
    ).toBe('产物（3）');
  });

  it('places the artifacts entry after the right-panel action', () => {
    const view = mount({
      rightPanelAvailable: true,
      artifactCount: 2,
      onOpenArtifacts: vi.fn(),
    });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );

    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Toggle environment information',
      'Toggle right panel',
      'Artifacts (2)',
    ]);
  });

  // 【補足】スケジュールタスク入口ボタンの表示パターンを 4 通りまとめて検証する。
  // 時刻依存なので vi.setSystemTime で「現在時刻」を 2026-06-01T08:00Z に固定している。
  // 1. 有効タスク 1 件・次回実行 5 分後 → data-active="true"、本文は残り時間 "5m"、
  //    aria-label と title（マウスオーバー時の説明）に "Next in 5m"。クリックでコールバック。
  // 2. 2 件とも一時停止（有効 0 件・次回実行 null）→ data-active="false"、本文は件数 "2"。
  // 3. 次回実行時刻がちょうど現在 → "Due now"（実行予定時刻到来）。
  //    "Next in Due now" のような文言の二重連結が起きていないことも確認する。
  // 4. タスク 0 件 → ボタン自体を出さない。
  it('shows the scheduled tasks entry with countdown or count and opens on click', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
    const onOpenScheduledTasks = vi.fn();

    const single = mount({
      scheduledTaskCount: 1,
      scheduledTaskActiveCount: 1,
      scheduledTaskNextRunAt: Date.parse('2026-06-01T08:05:00Z'),
      onOpenScheduledTasks,
    });
    const singleButton = single.querySelector<HTMLButtonElement>(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(singleButton).not.toBeNull();
    expect(singleButton?.getAttribute('data-active')).toBe('true');
    expect(singleButton?.textContent).toBe('5m');
    expect(singleButton?.getAttribute('aria-label')).toContain('Next in 5m');
    expect(singleButton?.getAttribute('title')).toContain('Next in 5m');
    act(() => singleButton?.click());
    expect(onOpenScheduledTasks).toHaveBeenCalledOnce();

    const paused = mount({
      scheduledTaskCount: 2,
      scheduledTaskActiveCount: 0,
      scheduledTaskNextRunAt: null,
      onOpenScheduledTasks,
    });
    const pausedButton = paused.querySelector<HTMLButtonElement>(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(pausedButton?.getAttribute('data-active')).toBe('false');
    expect(pausedButton?.textContent).toBe('2');

    const due = mount({
      scheduledTaskCount: 1,
      scheduledTaskActiveCount: 1,
      scheduledTaskNextRunAt: Date.parse('2026-06-01T08:00:00Z'),
      onOpenScheduledTasks,
    });
    const dueEntry = due.querySelector(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(dueEntry?.getAttribute('aria-label')).toContain('Due now');
    expect(dueEntry?.getAttribute('title')).toContain('Due now');
    expect(dueEntry?.getAttribute('title')).not.toContain('Next in Due now');

    const empty = mount({
      scheduledTaskCount: 0,
      scheduledTaskActiveCount: 0,
      onOpenScheduledTasks,
    });
    expect(
      empty.querySelector('[data-web-shell-scheduled-tasks-entry]'),
    ).toBeNull();
  });
});
