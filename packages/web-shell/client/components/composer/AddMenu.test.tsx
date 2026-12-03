// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { AddMenu, type AddMenuProps } from './AddMenu';

// 【補足】このファイルの役割: AddMenu（チャット入力欄（コンポーザー）左の「+」ボタンから開く
// 追加メニュー）のテスト。ファイル添付/アップロード、ワークスペースのファイル参照（@path）、
// 拡張機能（@ext:）、MCP サーバー（@mcp:）、スキル（/skill を先頭に挿入）、Workflow モード、
// Plan モード、BTW などの各項目について、表示・多言語化（en / zh-CN）・aria 属性・
// フォーカス復帰・サブメニュー操作を検証する。後半はモバイル用の下部ドロワー版
// （mobileActions 指定時）と BTW 項目のテスト。
// メニューは Radix の Portal で描画されるため、項目は container ではなく portalRoot 側から探す。
// 呼び出し元: AddMenu は ChatEditor.tsx などのコンポーザーから使われる【推測】。
// 【補足】React の act() 環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
});

// 【補足】AddMenu に渡す既定プロップ。コールバックはすべて vi.fn()（呼び出し記録用のモック）。
// Partial<AddMenuProps> は「全プロパティを省略可能にした型」で、必要な部分だけ上書きできる。
function baseProps(overrides: Partial<AddMenuProps> = {}): AddMenuProps {
  return {
    availabilityKey: 'default',
    addFileAvailable: true,
    uploadAvailable: false,
    onAddFiles: vi.fn(),
    onFilePickerCancel: vi.fn(),
    onInsertReference: vi.fn(),
    onPrependSkill: vi.fn(),
    getWorkspaceActions: () => undefined,
    skills: [],
    ...overrides,
  };
}

// 【補足】render: 任意の JSX（ui）か既定の AddMenu を描画する。Portal の描画先 portalRoot を
// 用意し、WebShellPortalRootContext で渡す（AGENTS.md の portal 規約どおり）。
function render(ui?: ReactNode): AddMenuProps {
  const props = baseProps();
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          {ui ?? <AddMenu {...props} />}
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
  return props;
}

// 【補足】renderWith: 指定プロップと言語で AddMenu を描画する。rerenderWith: 同じ root で
// プロップだけ変えて再描画し、開いたまま状態が変わる状況を再現する。
function renderWith(
  props: AddMenuProps,
  language: WebShellLanguage = 'en',
): void {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language={language}>
          <AddMenu {...props} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}

function rerenderWith(props: AddMenuProps): void {
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <AddMenu {...props} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}

// 【補足】「+」トリガーを開く。Radix は pointerdown で開閉を判定するため、click と合わせて両方送る。
async function openMenu(): Promise<void> {
  const trigger = container!.querySelector(
    '[data-testid="composer-add-menu-trigger"]',
  ) as HTMLButtonElement;
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0 }),
    );
  });
}

// 【補足】Portal 内から data-testid で項目を探す。
function menuItem(testId: string): HTMLElement | null {
  return portalRoot!.querySelector(`[data-testid="${testId}"]`);
}

// 【補足】サブメニューのトリガーをクリックして開く。
async function openSubmenu(triggerTestId: string): Promise<void> {
  const subTrigger = menuItem(triggerTestId);
  expect(subTrigger).not.toBeNull();
  await act(async () => {
    subTrigger!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, button: 0 }),
    );
  });
}

// 【補足】検索欄に入力する。React 管理下の input には prototype の value setter を直接呼び、
// input イベントを発火する必要がある（el.value = x では React が変更を検知しない）。
async function typeIntoSearch(testId: string, value: string): Promise<void> {
  const input = menuItem(testId) as HTMLInputElement;
  expect(input).not.toBeNull();
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Let the search debounce and the provider promise settle.
  // 日本語
  // 検索のデバウンス（debounce: 入力が止むまで待つ遅延）とプロバイダーの Promise が落ち着くのを待つ。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
}

// Wait out an immediate (zero-debounce) provider search, or the menu's
// post-unmount focus-restore timeout.
// 日本語
// 即時（デバウンス 0）のプロバイダー検索、またはメニューがアンマウント後に
// フォーカスを戻すためのタイムアウトが終わるまで待つ。
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

describe('AddMenu', () => {
  // 【補足】it.each は表（パラメータ）駆動テスト。言語 × モバイル有無の 4 通りで、各項目の
  // 表示ラベル・説明文と aria-label / aria-describedby の対応が正しいことを確認する。
  // モバイルでは "file" 項目が別 UI になるため検証から除外している。
  it.each([
    ['en', false],
    ['zh-CN', false],
    ['en', true],
    ['zh-CN', true],
  ] as const)(
    'renders visible labels and linked descriptions in %s (mobile: %s)',
    async (language, mobile) => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            listDirectory: vi.fn().mockResolvedValue([]),
            loadExtensionsStatus: vi.fn(),
            loadMcpStatus: vi.fn(),
          }),
          onSkillsOpenChange: vi.fn(),
          ...(mobile
            ? {
                mobileActions: {
                  commands: [],
                  onHistory: vi.fn(),
                  onToggleShell: vi.fn(),
                  shellMode: false,
                },
              }
            : {}),
        }),
        language,
      );
      await openMenu();
      const t = getTranslator(language);
      for (const [testId, key] of [
        ['file', 'file'],
        ['reference-file', 'referenceFile'],
        ['extensions', 'extensions'],
        ['mcp', 'mcp'],
        ['skills', 'skills'],
      ] as const) {
        if (mobile && key === 'file') continue;
        const row = menuItem(`composer-add-menu-${testId}`)!;
        const label = t(`composerAdd.${key}.label`);
        const description = t(`composerAdd.${key}.description`);
        expect(row.textContent).toBe(`${label}${description}`);
        expect(row.getAttribute('aria-label')).toBe(label);
        const descriptionId = row.getAttribute('aria-describedby');
        expect(descriptionId).toBeTruthy();
        expect(document.getElementById(descriptionId!)?.textContent).toBe(
          description,
        );
      }
    },
  );

  // 【補足】「+」トリガーの aria-label が "Add to message" で、ツールチップ属性を持たないことを確認。
  it('renders a "+" trigger with an add-to-message label', () => {
    render();
    const trigger = container!.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute('aria-label')).toBe('Add to message');
    expect(trigger!.hasAttribute('data-tooltip')).toBe(false);
  });

  // 【補足】コンポーザーが disabled ならトリガーも無効になることを確認。
  it('is disabled when the composer is disabled', () => {
    renderWith(baseProps({ disabled: true }));
    const trigger = container!.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    ) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
  });

  // 【補足】Escape で閉じたらキーボードフォーカスがトリガーに戻ることを確認（アクセシビリティ）。
  it('returns keyboard focus to the trigger after Escape', async () => {
    render();
    await openMenu();
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    // The menu restores focus from a timeout after it unmounts, which a
    // zero-delay wait of our own only sometimes loses to.
    // 日本語
    // メニューはアンマウント後にタイムアウト経由でフォーカスを戻す。こちらが待ち時間 0 で待つだけだと、
    // 競争に負けたり負けなかったりする（だから settle() で十分に待つ）。
    await settle();
    expect(document.activeElement).toBe(
      container!.querySelector('[data-testid="composer-add-menu-trigger"]'),
    );
  });

  // 【補足】メニュー外のエディタをクリックして閉じた場合は、トリガーにフォーカスを戻さず
  // エディタにフォーカスが残ることを確認（ユーザーの入力先を奪わない）。
  it('lets an outside editor click close the menu without restoring trigger focus', async () => {
    render(
      <>
        <textarea data-editor />
        <AddMenu {...baseProps()} />
      </>,
    );
    await openMenu();
    const editor = container!.querySelector<HTMLElement>('[data-editor]')!;
    const trigger = container!.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-trigger"]',
    )!;
    await act(async () => {
      editor.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      editor.focus();
      editor.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Long enough to catch a focus restore that arrives from the menu's
    // post-unmount timeout, which is what this asserts does not happen.
    // 日本語
    // メニューのアンマウント後のタイムアウトから来るフォーカス復帰を捕まえるのに十分な時間待つ。
    // このテストは、それが「起きない」ことを検証している。
    await settle();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(editor);
  });

  // 【補足】利用可能な機能が 1 つも無いときは、空状態の行を表示することを確認。
  it('opens to an empty-state row when no inner capability is available', async () => {
    renderWith(
      baseProps({
        addFileAvailable: false,
        getWorkspaceActions: () => undefined,
        skills: [],
      }),
    );
    await openMenu();
    const empty = menuItem('composer-add-menu-empty');
    expect(empty).not.toBeNull();
    expect(empty!.textContent).toBe('No add actions are available here');
  });

  // 【補足】Plan モード行のプロップを作るヘルパー。NonNullable<T> は T から null/undefined を除いた型。
  const planControl = (
    overrides: Partial<NonNullable<AddMenuProps['plan']>> = {},
  ): NonNullable<AddMenuProps['plan']> => ({
    checked: false,
    onToggle: vi.fn(),
    ...overrides,
  });

  // 【補足】Workflow モードの切り替えを要求しても、確定値（daemon からの応答）が変わるまでは
  // チェック状態を楽観的に変えない（optimistic update しない）ことを確認。
  it('requests a change without optimistically changing the confirmed value', async () => {
    const onWorkflowModeChange = vi.fn();
    renderWith(
      baseProps({
        workflow: {
          workflowModeStatus: 'ready',
          workflowMode: { requested: false, available: true, effective: false },
          onWorkflowModeChange,
        },
      }),
    );
    await openMenu();
    expect(
      menuItem('composer-add-menu-workflow')!.querySelector(
        '[data-workflow-summary]',
      )?.textContent,
    ).toBe('Let new tasks use workflows');
    await act(async () => menuItem('composer-add-menu-workflow')!.click());
    await settle();
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(true);
    await openMenu();
    expect(
      menuItem('composer-add-menu-workflow')!.getAttribute('aria-checked'),
    ).toBe('false');
  });

  // 【補足】通常/シンプルモードの両方で、Workflow 行がチェックボックス型メニュー項目として
  // 動き、利用不可の理由を表示し、クリックで反転した値を通知して閉じることを確認。
  it.each([false, true])(
    'toggles Workflow from the menu (simple: %s)',
    async (simpleMode) => {
      const onWorkflowModeChange = vi.fn();
      renderWith(
        baseProps({
          simpleMode,
          workflow: {
            workflowModeStatus: 'ready',
            workflowMode: {
              requested: true,
              available: false,
              effective: false,
              reason: 'workflow_unavailable',
            },
            onWorkflowModeChange,
          },
        }),
      );
      await openMenu();
      const row = menuItem('composer-add-menu-workflow')!;
      expect(row.getAttribute('role')).toBe('menuitemcheckbox');
      expect(row.getAttribute('aria-checked')).toBe('true');
      expect(row.textContent).toContain('The Workflow tool is unavailable');
      await act(async () => row.click());
      await settle();
      expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(menuItem('composer-add-menu-workflow')).toBeNull();
    },
  );

  // 【補足】unbound / syncing / unknown / ready（利用不可）の各状態で、Workflow 行が表示されたまま無効であることを確認。
  it.each(['unbound', 'syncing', 'unknown', 'ready'] as const)(
    'keeps %s Workflow state visible and disabled',
    async (workflowModeStatus) => {
      const onWorkflowModeChange = vi.fn();
      renderWith(
        baseProps({
          workflow: {
            workflowModeStatus,
            workflowMode: {
              requested: false,
              available: false,
              effective: false,
            },
            onWorkflowModeChange,
          },
        }),
      );
      await openMenu();
      const row = menuItem('composer-add-menu-workflow')!;
      expect(row.getAttribute('data-disabled')).toBe('');
      await act(async () => row.click());
      expect(onWorkflowModeChange).not.toHaveBeenCalled();
    },
  );

  // 【補足】unsupported のときは Workflow 行を出さず、書き込み中（pending）は aria-busy で無効化することを確認。
  it('omits unsupported Workflow and keeps pending writes disabled', async () => {
    const props = baseProps({
      workflow: { workflowModeStatus: 'unsupported' },
    });
    renderWith(props);
    await openMenu();
    expect(menuItem('composer-add-menu-workflow')).toBeNull();
    rerenderWith({
      ...props,
      workflow: {
        workflowModeStatus: 'ready',
        workflowModePending: true,
        workflowMode: { requested: true, available: true, effective: true },
        onWorkflowModeChange: vi.fn(),
      },
    });
    const row = menuItem('composer-add-menu-workflow')!;
    expect(row.getAttribute('aria-busy')).toBe('true');
    expect(row.getAttribute('data-disabled')).toBe('');
    expect(row.textContent).toContain('Updating Workflow mode');
  });

  // 【補足】ホストが plan を渡さない限り Plan 項目を出さないことを確認。
  it('omits the Plan entry unless the host supplies one', async () => {
    renderWith(baseProps());
    await openMenu();
    // The menu is open, so the missing entry is not an unopened menu.
    // 日本語
    // メニューは開いているので、項目が無いのは「メニューが開いていないから」ではない。
    expect(menuItem('composer-add-menu-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-plan')).toBeNull();
  });

  // 【補足】追加アクションが何も無くても Plan 項目は残り、チェック状態・説明文を持ち、
  // 内部に別のスイッチやボタンを持たない（行全体が 1 つの menuitemcheckbox）ことを確認。
  it('keeps the Plan entry when no add action is available', async () => {
    renderWith(
      baseProps({
        addFileAvailable: false,
        getWorkspaceActions: () => undefined,
        skills: [],
        plan: planControl({ checked: true }),
      }),
    );
    await openMenu();
    expect(menuItem('composer-add-menu-empty')).not.toBeNull();
    const plan = menuItem('composer-add-menu-plan')!;
    expect(plan.getAttribute('role')).toBe('menuitemcheckbox');
    expect(plan.getAttribute('aria-checked')).toBe('true');
    expect(plan.textContent).toBe('Plan modePlan first, run after you approve');
    const description = Array.from(plan.querySelectorAll('span')).find(
      (element) => element.textContent === 'Plan first, run after you approve',
    )!;
    expect(description).toBeDefined();
    expect(
      plan.querySelector('[data-checked]')?.getAttribute('data-checked'),
    ).toBe('true');
    expect(plan.querySelector('button, [role="switch"]')).toBeNull();
  });

  // 【補足】Plan 項目が最後に区切り線付きで並び、無効時は理由（Switching mode）を示し、
  // クリックしても onToggle を呼ばず、メニューも閉じないことを確認。
  it('puts the Plan entry last and states why it is disabled', async () => {
    const onToggle = vi.fn();
    renderWith(
      baseProps({
        skills: [{ name: 'review', description: '' }],
        plan: planControl({ disabled: true, onToggle }),
      }),
    );
    await openMenu();
    const rows = portalRoot!.querySelectorAll('[role^="menuitem"]');
    const plan = menuItem('composer-add-menu-plan')!;
    expect(rows[rows.length - 1]).toBe(plan);
    // A separator keeps the mode row apart from the add actions.
    // 日本語
    // 区切り線（separator）がモード行を追加アクション群から離している。
    expect(plan.previousElementSibling?.getAttribute('role')).toBe('separator');
    expect(plan.querySelector('span[style*="mode-icon-url"]')).not.toBeNull();
    expect(plan.hasAttribute('data-disabled')).toBe(true);
    expect(plan.textContent).toContain('Switching mode');
    expect(
      plan.querySelector('[data-checked]')?.getAttribute('data-checked'),
    ).toBe('false');
    await act(async () => {
      plan.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    await settle();
    expect(onToggle).not.toHaveBeenCalled();
    // A disabled row does not close the menu either.
    // 日本語
    // 無効な行はメニューも閉じない。
    expect(menuItem('composer-add-menu-plan')).not.toBeNull();
  });

  // 【補足】zh-CN で Plan 行（無効理由を含む）が翻訳カタログの文言で表示されることを確認。
  it('localizes the Plan row, including the reason it is disabled', async () => {
    renderWith(baseProps({ plan: planControl({ disabled: true }) }), 'zh-CN');
    await openMenu();
    // Read from the catalog, so a literal in place of t() goes red.
    // 日本語
    // カタログから読む。こうしておけば t() の代わりに文字列リテラルを埋め込んだ場合にテストが失敗する。
    const zh = getTranslator('zh-CN');
    // The catalog oracle cannot see a key dropped from zh-CN: the translator
    // falls back to English on both sides. Pin that the keys are translated.
    // 日本語
    // カタログを基準にした検証では、zh-CN からキーが抜けたことを検出できない: 翻訳関数は
    // 両側とも英語にフォールバックするからだ。そこでキーが実際に翻訳されていることを固定する。
    const en = getTranslator('en');
    for (const key of [
      'composerAdd.plan.label',
      'composerAdd.plan.description',
      'composerAdd.plan.busy',
    ] as const) {
      expect(zh(key)).not.toBe(en(key));
    }
    expect(menuItem('composer-add-menu-plan')!.textContent).toBe(
      `${zh('composerAdd.plan.label')}${zh(
        'composerAdd.plan.description',
      )}${zh('composerAdd.plan.busy')}`,
    );
  });

  // 【補足】Plan を選ぶとメニューが閉じ、onToggle が 1 回だけ呼ばれ、トリガーへフォーカスを戻さないことを確認。
  it('closes on a Plan choice and toggles once without refocusing the trigger', async () => {
    const onToggle = vi.fn();
    renderWith(baseProps({ plan: planControl({ onToggle }) }));
    await openMenu();
    expect(menuItem('composer-add-menu-plan')!.textContent).not.toContain(
      'Switching mode',
    );
    await act(async () => {
      menuItem('composer-add-menu-plan')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    await settle();
    expect(onToggle).toHaveBeenCalledOnce();
    expect(menuItem('composer-add-menu-plan')).toBeNull();
    expect(document.activeElement).not.toBe(
      container!.querySelector('[data-testid="composer-add-menu-trigger"]'),
    );
  });

  // 【補足】機能がすべて利用可能なら 5 項目（ファイル・参照・拡張・MCP・スキル）が並び、空状態は出ないことを確認。
  it('lists all five items when capabilities are available', async () => {
    renderWith(
      baseProps({
        getWorkspaceActions: () => ({
          globWorkspace: async () => ({ matches: [] }),
          loadExtensionsStatus: async () => ({ extensions: [] }),
          loadMcpStatus: async () => ({ servers: [] }),
        }),
        skills: [{ name: 'review', description: '' }],
      }),
    );
    await openMenu();
    expect(menuItem('composer-add-menu-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-reference-file')).not.toBeNull();
    expect(menuItem('composer-add-menu-extensions')).not.toBeNull();
    expect(menuItem('composer-add-menu-mcp')).not.toBeNull();
    expect(menuItem('composer-add-menu-skills')).not.toBeNull();
    expect(menuItem('composer-add-menu-empty')).toBeNull();
  });

  // 【補足】「添付」を選ぶと隠し <input type="file"> 経由でファイルを選び、onAddFiles(files, 'attach') が呼ばれることを確認。
  // jsdom では実際のファイル選択ダイアログは開けないので、files プロパティを defineProperty で差し込み change を発火する。
  it('picks files through the hidden input and reports them', async () => {
    const props = baseProps();
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    const item = menuItem('composer-add-menu-file-attach') as HTMLElement;
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const input = container!.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(props.onAddFiles).toHaveBeenCalledWith([file], 'attach');
  });

  // 【補足】「アップロード」（ワークスペースへ保存）は 'upload' として別ルートで通知されることを確認。
  it('routes the upload submenu choice separately', async () => {
    const props = baseProps({ uploadAvailable: true });
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    const item = menuItem('composer-add-menu-file-upload') as HTMLElement;
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const input = container!.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(props.onAddFiles).toHaveBeenCalledWith([file], 'upload');
  });

  // 【補足】ファイル選択中に機能が使えなくなったら、後から届いた選択結果を捨てることを確認。
  it('drops a pending attachment when its capability becomes unavailable', async () => {
    const props = baseProps();
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    await act(async () => {
      menuItem('composer-add-menu-file-attach')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const input =
      container!.querySelector<HTMLInputElement>('input[type="file"]')!;

    rerenderWith({ ...props, addFileAvailable: false });
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(props.onAddFiles).not.toHaveBeenCalled();
  });

  // 【補足】availabilityKey が変わると保留中のピッカーを破棄して onFilePickerCancel を呼び、
  // 新しいピッカーでもキャンセル処理が引き続き働くことを確認。
  it('replaces a pending picker and keeps cancel handling after availability changes', async () => {
    const props = baseProps({ availabilityKey: 'available' });
    renderWith(props);
    await openMenu();
    await openSubmenu('composer-add-menu-file');
    await act(async () => {
      menuItem('composer-add-menu-file-attach')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const staleInput =
      container!.querySelector<HTMLInputElement>('input[type="file"]')!;

    rerenderWith({ ...props, availabilityKey: 'unavailable' });
    expect(staleInput.isConnected).toBe(false);
    expect(props.onFilePickerCancel).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });

    await openMenu();
    await openSubmenu('composer-add-menu-file');
    await act(async () => {
      menuItem('composer-add-menu-file-attach')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    const currentInput =
      container!.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      currentInput.dispatchEvent(new Event('cancel'));
    });
    expect(props.onFilePickerCancel).toHaveBeenCalledTimes(2);
  });

  describe('reference-file submenu', () => {
    // 【補足】参照ファイル（@path）サブメニュー。renderWithGlob は globWorkspace（ワークスペース内のファイル検索 API）を差し込む。
    function renderWithGlob(matches: string[]) {
      const globWorkspace = vi.fn(async () => ({ matches }));
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({ globWorkspace }),
        }),
      );
      return globWorkspace;
    }

    // 【補足】ルート一覧の読み込み中も検索欄がマウントされたままで、フォーカスを持ち、
    // 親要素の onClick（エディタへのフォーカス移動）にクリックが漏れないことを確認。
    it('keeps the search input mounted while loading the root listing', async () => {
      const focusEditor = vi.fn(() => {
        container!.querySelector<HTMLElement>('[data-editor]')?.focus();
      });
      const props = baseProps({
        getWorkspaceActions: () => ({
          globWorkspace: async () => ({ matches: [] }),
        }),
      });
      render(
        <div onClick={focusEditor}>
          <textarea data-editor />
          <AddMenu {...props} />
        </div>,
      );
      await openMenu();
      expect(focusEditor).not.toHaveBeenCalled();
      await openSubmenu('composer-add-menu-reference-file');
      const search = menuItem(
        'composer-add-menu-reference-file-search',
      ) as HTMLInputElement;
      expect(search.getAttribute('aria-label')).toBe('Search workspace files');
      expect(document.activeElement).toBe(search);
      focusEditor.mockClear();
      await act(async () => {
        search.focus();
        search.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(focusEditor).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(search);
      expect(search.isConnected).toBe(true);
      await settle();
    });

    // 【補足】ホバーでサブメニューが開いた場合は検索欄にフォーカスを移さないことを確認（ポインター操作を邪魔しない）。
    it('does not focus the search input when the submenu opens on hover', async () => {
      renderWithGlob([]);
      await openMenu();
      const trigger = menuItem('composer-add-menu-reference-file')!;
      const pointerMove = new MouseEvent('pointermove', {
        bubbles: true,
        clientX: 10,
        clientY: 10,
      });
      Object.defineProperty(pointerMove, 'pointerType', { value: 'mouse' });
      await act(async () => {
        trigger.dispatchEvent(pointerMove);
        await new Promise((resolve) => setTimeout(resolve, 150));
      });

      const search = menuItem(
        'composer-add-menu-reference-file-search',
      ) as HTMLInputElement;
      expect(search).not.toBeNull();
      expect(document.activeElement).not.toBe(search);
    });

    // 【補足】ルート一覧を表示し、フォルダを選ぶとメニューを閉じずにその中へ移動し、
    // listDirectory が中断シグナル（AbortSignal）付きで呼ばれることを確認。
    it('shows the root listing and browses into folders without closing', async () => {
      const listDirectory = vi.fn(async (path: string) => ({
        kind: 'list' as const,
        path,
        entries:
          path === '.'
            ? [
                {
                  name: 'src',
                  kind: 'directory' as const,
                  ignored: false,
                },
              ]
            : [
                {
                  name: 'index.ts',
                  kind: 'file' as const,
                  ignored: false,
                },
              ],
        truncated: false,
      }));
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            listDirectory,
            globWorkspace: async () => ({ matches: [] }),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await settle();
      const folder = Array.from(
        portalRoot!.querySelectorAll<HTMLElement>(
          '[data-testid="composer-add-menu-reference-file-item"]',
        ),
      ).find((item) => item.textContent?.includes('src/'))!;
      expect(folder.textContent).toBe('src/');
      await act(async () => {
        folder.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(
        menuItem('composer-add-menu-reference-file-search'),
      ).not.toBeNull();
      expect(
        Array.from(
          portalRoot!.querySelectorAll<HTMLElement>(
            '[data-testid="composer-add-menu-reference-file-item"]',
          ),
        ).some((item) => item.textContent?.includes('index.ts')),
      ).toBe(true);
      expect(listDirectory).toHaveBeenLastCalledWith(
        'src',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    // 【補足】検索語 "foo" が大文字小文字を区別しない glob（[fF][oO][oO]）に変換されて最大 50 件で検索され、
    // 選んだファイルが "@src/foo.ts" の参照タグとして挿入され、フォーカスがエディタに戻ることを確認。
    it('searches the workspace and inserts a file reference on select', async () => {
      const globWorkspace = vi.fn(async () => ({ matches: ['src/foo.ts'] }));
      const props = baseProps({
        getWorkspaceActions: () => ({ globWorkspace }),
        onInsertReference: vi.fn(() => {
          container!.querySelector<HTMLElement>('[data-editor]')!.focus();
        }),
      });
      render(
        <>
          <textarea data-editor />
          <AddMenu {...props} />
        </>,
      );
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await typeIntoSearch('composer-add-menu-reference-file-search', 'foo');
      expect(globWorkspace).toHaveBeenCalledWith(
        '**/*[fF][oO][oO]*',
        expect.objectContaining({ maxResults: 50 }),
      );
      const item = menuItem('composer-add-menu-reference-file-item');
      expect(item).not.toBeNull();
      expect(item!.textContent).toContain('src/foo.ts');
      await act(async () => {
        item!.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
        item!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(props.onInsertReference).toHaveBeenCalledTimes(1);
      const tag = props.onInsertReference.mock.calls[0][0];
      expect(tag.serialized).toBe('@src/foo.ts');
      expect(tag.kind).toBe('file');
      expect(document.activeElement).toBe(
        container!.querySelector('[data-editor]'),
      );
    });

    // 【補足】一致なしのときは「結果なし」の行を出すことを確認。
    it('shows a no-results row when nothing matches', async () => {
      renderWithGlob([]);
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await typeIntoSearch('composer-add-menu-reference-file-search', 'zzz');
      expect(menuItem('composer-add-menu-reference-file-none')).not.toBeNull();
      expect(menuItem('composer-add-menu-reference-file-item')).toBeNull();
    });

    // 【補足】検索 API が失敗したら、空結果ではなく読み込みエラーを表示することを確認（console.warn は抑止）。
    it('shows a load error instead of an empty result', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            globWorkspace: vi.fn().mockRejectedValue(new Error('boom')),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-reference-file');
      await typeIntoSearch('composer-add-menu-reference-file-search', 'foo');
      expect(portalRoot!.textContent).toContain('Failed to load results');
      expect(menuItem('composer-add-menu-reference-file-none')).toBeNull();
      warn.mockRestore();
    });
  });

  describe('extensions submenu', () => {
    // 【補足】有効な拡張機能だけを即時に一覧（検索欄なし）し、選ぶと "@ext:<name>" を挿入することを確認。
    it('lists enabled extensions immediately and inserts @ext: on select', async () => {
      const props = baseProps({
        getWorkspaceActions: () => ({
          loadExtensionsStatus: vi.fn(async () => ({
            extensions: [
              {
                name: 'my-ext',
                displayName: 'My Extension',
                description: 'Reviews code',
                isActive: true,
              },
              { name: 'off-ext', isActive: false },
            ],
          })),
        }),
      });
      renderWith(props);
      await openMenu();
      await openSubmenu('composer-add-menu-extensions');
      await settle();
      expect(menuItem('composer-add-menu-extensions-search')).toBeNull();
      const items = portalRoot!.querySelectorAll(
        '[data-testid="composer-add-menu-extensions-item"]',
      );
      expect(items).toHaveLength(1);
      expect(items[0]!.textContent).toContain('my-ext');
      expect(items[0]!.textContent).toContain('My Extension - Reviews code');
      await act(async () => {
        items[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onInsertReference).toHaveBeenCalledTimes(1);
      const tag = props.onInsertReference.mock.calls[0][0];
      expect(tag.serialized).toBe('@ext:my-ext');
      expect(tag.kind).toBe('extension');
    });

    // 【補足】有効な拡張機能が無いときの空メッセージを確認。
    it('shows the empty message when no extension is enabled', async () => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            loadExtensionsStatus: vi.fn(async () => ({ extensions: [] })),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-extensions');
      await settle();
      const empty = menuItem('composer-add-menu-extensions-none');
      expect(empty).not.toBeNull();
      expect(empty!.textContent).toBe('No extensions are enabled');
    });

    // 【補足】件数が多くても（51 件）絞り込まずに全件を表示することを確認。
    it('lists every enabled extension without a filter', async () => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            loadExtensionsStatus: vi.fn().mockResolvedValue({
              extensions: Array.from({ length: 51 }, (_, index) => ({
                name: `extension-${index}`,
                isActive: true,
              })),
            }),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-extensions');
      await settle();

      expect(
        portalRoot!.querySelectorAll(
          '[data-testid="composer-add-menu-extensions-item"]',
        ),
      ).toHaveLength(51);
    });
  });

  describe('MCP submenu', () => {
    // 【補足】リソースを持つサーバーでもリソース単位ではなくサーバー単位の参照（@mcp:<name>）を挿入することを確認。
    it('inserts a server-level reference even for servers with resources', async () => {
      const props = baseProps({
        getWorkspaceActions: () => ({
          loadMcpStatus: vi.fn(async () => ({
            servers: [
              {
                kind: 'mcp_server',
                name: 'with-resources',
                disabled: false,
                resourceCount: 3,
              },
              {
                kind: 'mcp_server',
                name: 'plain',
                disabled: false,
                resourceCount: 0,
              },
            ],
          })),
        }),
      });
      renderWith(props);
      await openMenu();
      await openSubmenu('composer-add-menu-mcp');
      await settle();
      expect(menuItem('composer-add-menu-mcp-search')).toBeNull();
      const items = portalRoot!.querySelectorAll(
        '[data-testid="composer-add-menu-mcp-item"]',
      );
      expect(items).toHaveLength(2);
      await act(async () => {
        items[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onInsertReference).toHaveBeenCalledTimes(1);
      const firstTag = props.onInsertReference.mock.calls[0][0];
      expect(firstTag.serialized).toBe('@mcp:plain');
      expect(firstTag.kind).toBe('mcp');
      await settle();
      await openMenu();
      await openSubmenu('composer-add-menu-mcp');
      await settle();
      const secondItem = Array.from(
        portalRoot!.querySelectorAll(
          '[data-testid="composer-add-menu-mcp-item"]',
        ),
      ).find((node) => node.textContent?.includes('with-resources'));
      expect(secondItem).toBeDefined();
      await act(async () => {
        secondItem!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onInsertReference).toHaveBeenCalledTimes(2);
      const secondTag = props.onInsertReference.mock.calls[1][0];
      expect(secondTag.serialized).toBe('@mcp:with-resources');
      expect(secondTag.kind).toBe('mcp');
    });

    // 【補足】MCP サーバーも件数が多くても全件を表示することを確認。
    it('lists every MCP server without a filter', async () => {
      renderWith(
        baseProps({
          getWorkspaceActions: () => ({
            loadMcpStatus: vi.fn().mockResolvedValue({
              servers: Array.from({ length: 51 }, (_, index) => ({
                kind: 'mcp_server' as const,
                name: `server-${index}`,
                disabled: false,
                resourceCount: 0,
              })),
            }),
          }),
        }),
      );
      await openMenu();
      await openSubmenu('composer-add-menu-mcp');
      await settle();

      expect(
        portalRoot!.querySelectorAll(
          '[data-testid="composer-add-menu-mcp-item"]',
        ),
      ).toHaveLength(51);
    });
  });

  describe('skills submenu', () => {
    // 【補足】スキル一覧は遅延読み込み。メニューを開いただけでは要求せず、サブメニューを開いた時に
    // onSkillsOpenChange(true) で読み込みを要求し、データ到着後もサブメニューが開いたままであることを確認。
    it('opens unloaded Skills and keeps the submenu open when data arrives', async () => {
      const onSkillsOpenChange = vi.fn();
      const props = baseProps({ onSkillsOpenChange, skillsLoading: true });
      renderWith(props);
      await openMenu();
      expect(onSkillsOpenChange).not.toHaveBeenCalledWith(true);
      expect(
        menuItem('composer-add-menu-skills')?.hasAttribute('data-disabled'),
      ).toBe(false);
      await openSubmenu('composer-add-menu-skills');
      expect(onSkillsOpenChange).toHaveBeenLastCalledWith(true);
      expect(portalRoot?.textContent).toContain('Loading skills...');
      rerenderWith({
        ...props,
        skillsLoading: false,
        skills: [{ name: 'review', description: 'Review' }],
      });
      expect(menuItem('composer-add-menu-skills-item')?.textContent).toContain(
        '/review',
      );
      expect(onSkillsOpenChange).toHaveBeenLastCalledWith(true);
    });

    // 【補足】カタログを要求する前（skillsLoaded: false）は「結果なし」を表示しないことを確認（誤った空表示の防止）。
    it('shows no empty-state text before the catalog is requested', async () => {
      const props = baseProps({
        onSkillsOpenChange: vi.fn(),
        skills: [],
        skillsLoaded: false,
      });
      renderWith(props);
      await openMenu();
      await openSubmenu('composer-add-menu-skills');
      await settle();
      expect(portalRoot!.querySelector('[role="status"]')).toBeNull();
      rerenderWith({ ...props, skillsLoaded: true });
      await settle();
      expect(portalRoot?.textContent).toContain('No results');
    });

    // 【補足】スキルを選ぶと "/review" を入力欄の先頭に挿入する onPrependSkill が呼ばれ、フォーカスがエディタへ戻ることを確認。
    it('lists skills and prepends the invocation on select', async () => {
      const props = baseProps({
        skills: [
          { name: 'review', description: 'Review code' },
          { name: 'brainstorm', description: '' },
        ],
        onPrependSkill: vi.fn(() => {
          container!.querySelector<HTMLElement>('[data-editor]')!.focus();
        }),
      });
      render(
        <>
          <textarea data-editor />
          <AddMenu {...props} />
        </>,
      );
      await openMenu();
      await openSubmenu('composer-add-menu-skills');
      const items = portalRoot!.querySelectorAll(
        '[data-testid="composer-add-menu-skills-item"]',
      );
      expect(items).toHaveLength(2);
      expect(items[0]!.textContent).toContain('/review');
      expect(items[0]!.querySelector('.sm\\:block')).not.toBeNull();
      await act(async () => {
        items[0]!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await settle();
      expect(props.onPrependSkill).toHaveBeenCalledWith('/review');
      expect(document.activeElement).toBe(
        container!.querySelector('[data-editor]'),
      );
    });

    // 【補足】スキルが 0 件ならスキル項目を無効化することを確認。
    it('disables the skills entry when there are no skills', async () => {
      renderWith(baseProps({ skills: [] }));
      await openMenu();
      const subTrigger = menuItem('composer-add-menu-skills');
      expect(subTrigger).not.toBeNull();
      expect(subTrigger!.getAttribute('data-disabled')).toBe('');
    });
  });
});

describe('mobile AddMenu', () => {
  // 【補足】モバイル版（下部ドロワー）用の既定プロップと、ラベルまたは aria-label でボタンを押すヘルパー。
  function mobileProps(overrides: Partial<AddMenuProps> = {}) {
    return baseProps({
      mobileActions: {
        commands: [{ name: 'goal', description: 'Set a goal' }],
        onHistory: vi.fn(),
        onToggleShell: vi.fn(),
        shellMode: false,
      },
      ...overrides,
    });
  }
  async function tap(label: string) {
    const button = Array.from(portalRoot!.querySelectorAll('button')).find(
      (item) =>
        item.textContent === label || item.getAttribute('aria-label') === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
    });
    await settle();
  }
  // 【補足】シンプルモードで機能が無いときは理由（空状態）を表示し、次に開いたときには新たに使えるようになった機能を見つけることを確認。
  it.each(['en', 'zh-CN'] as const)(
    'explains unavailable simple actions in %s and discovers them on the next open',
    async (language) => {
      let actions: ReturnType<AddMenuProps['getWorkspaceActions']> = undefined;
      renderWith(
        mobileProps({
          simpleMode: true,
          addFileAvailable: false,
          getWorkspaceActions: () => actions,
        }),
        language,
      );
      await openMenu();
      expect(menuItem('composer-add-menu-empty')?.textContent).toBe(
        getTranslator(language)('composerAdd.emptyState'),
      );
      const close = portalRoot!.querySelector<HTMLButtonElement>(
        `[aria-label="${getTranslator(language)('common.close')}"]`,
      )!;
      await act(async () => close.click());
      await settle();
      actions = { listDirectory: vi.fn().mockResolvedValue([]) };
      await openMenu();
      expect(menuItem('composer-add-menu-empty')).toBeNull();
      expect(menuItem('composer-add-menu-reference-file')).not.toBeNull();
    },
  );
  // 【補足】モバイルではスコープされた下部ドロワーを使い、参照検索と「戻る」「閉じる」が動くことを確認。
  it('uses the scoped bottom drawer and supports reference search and back', async () => {
    const props = mobileProps({
      getWorkspaceActions: () => ({
        globWorkspace: vi.fn().mockResolvedValue({ matches: ['src/main.ts'] }),
      }),
    });
    renderWith(props);
    await openMenu();
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).not.toBeNull();
    await tap('Reference file');
    await typeIntoSearch('composer-add-menu-reference-file-search', 'main');
    expect(menuItem('composer-add-menu-reference-file-item')!.textContent).toBe(
      'src/main.ts',
    );
    await tap('back');
    expect(menuItem('composer-add-menu-reference-file-search')).toBeNull();
    await tap('close');
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
    expect(props.onInsertReference).not.toHaveBeenCalled();
  });
  // 【補足】写真・撮影・ファイル添付・アップロードの各ボタンが、<input type="file"> の accept / capture /
  // multiple を正しく設定してピッカーを開き、選択結果を正しい宛先（attach / upload）へ渡すことを確認。
  // 事前に accept 等へ別の値を入れておき、毎回上書きされることを確かめている。
  it.each([
    ['Photos', 'image/*', null, 'attach'],
    ['Take photo', 'image/*', 'environment', 'attach'],
    ['Attach files', '', null, 'attach'],
    ['Upload to workspace', '', null, 'upload'],
  ] as const)(
    'opens %s with the correct picker and destination',
    async (label, accept, capture, destination) => {
      const props = mobileProps({ uploadAvailable: true });
      renderWith(props);
      await openMenu();
      const input =
        container!.querySelector<HTMLInputElement>('input[type="file"]')!;
      const click = vi
        .spyOn(input, 'click')
        .mockImplementation(() => undefined);
      input.accept = 'video/*';
      input.multiple = label === 'Take photo';
      input.setAttribute('capture', 'user');
      await tap(label);
      expect(input.multiple).toBe(label !== 'Take photo');
      expect(click).toHaveBeenCalledOnce();
      expect(input.accept).toBe(accept);
      expect(input.getAttribute('capture')).toBe(capture);
      const file = new File(['image'], 'photo.png', { type: 'image/png' });
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [file],
      });
      await act(async () =>
        input.dispatchEvent(new Event('change', { bubbles: true })),
      );
      expect(props.onAddFiles).toHaveBeenCalledWith([file], destination);
    },
  );
  // 【補足】モバイルでもスキルカタログの読み込み前は空表示せず、読み込み中→結果なしと遷移することを確認。
  it('waits for the mobile skills catalog before announcing an empty result', async () => {
    const props = mobileProps({
      skills: [],
      skillsLoaded: false,
      onSkillsOpenChange: vi.fn(),
    });
    renderWith(props);
    await openMenu();
    await tap('Skills');
    expect(portalRoot!.querySelector('[role="status"]')).toBeNull();
    rerenderWith({ ...props, skillsLoading: true });
    expect(portalRoot!.querySelector('[role="status"]')!.textContent).toContain(
      'Loading',
    );
    rerenderWith({ ...props, skillsLoaded: true });
    expect(portalRoot!.querySelector('[role="status"]')!.textContent).toContain(
      'No results',
    );
  });

  // 【補足】シェルモード中はスラッシュコマンドを挿入する導線を出さないことを確認（シェルに / コマンドは送れないため）。
  it.each([false, true])(
    'does not insert slash commands in shell mode (commandsOnly=%s)',
    async (commandsOnly) => {
      const props = mobileProps({ commandsOnly });
      props.mobileActions!.shellMode = true;
      renderWith(props);
      await openMenu();
      const drawer = portalRoot!.querySelector(
        '[data-web-shell-mobile-add-menu]',
      )!;
      expect(
        [...drawer.querySelectorAll('button')].some(
          (b) =>
            b.textContent === 'All commands' ||
            b.textContent?.includes('/goal'),
        ),
      ).toBe(false);
      expect(props.onPrependSkill).not.toHaveBeenCalled();
    },
  );

  // 【補足】コマンドのメタ情報（表示名・セクション・優先度・引数ヒント）と並び順を保ち、
  // 検索語の前後空白と先頭の / を正規化し、説明文でも検索できることを確認。
  it('preserves command metadata, ordering, slash normalization and description search', async () => {
    const props = mobileProps();
    props.mobileActions!.commands = [
      { name: 'later', description: 'Secondary choice', completionPriority: 5 },
      {
        name: 'goal',
        description: 'Plan an objective',
        completionLabel: 'Goal shortcut',
        completionSection: 'Host actions',
        completionPriority: -1,
        argumentHint: '<objective>',
      },
    ];
    renderWith(props);
    await openMenu();
    await tap('All commands');
    const rows = () =>
      [
        ...portalRoot!.querySelectorAll(
          '[data-web-shell-mobile-add-menu] button',
        ),
      ].filter(
        (b) =>
          b.textContent?.includes('Goal shortcut') ||
          b.textContent?.includes('Secondary choice'),
      );
    expect(rows()[0]!.textContent).toContain('Goal shortcut');
    expect(rows()[0]!.textContent).toContain('<objective>');
    const search = portalRoot!.querySelector<HTMLInputElement>(
      '[aria-label="Search commands"]',
    )!;
    for (const query of ['  /goal  ', 'objective']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(search, query);
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]!.textContent).toContain('Goal shortcut');
    }
    await act(async () => (rows()[0] as HTMLButtonElement).click());
    await settle();
    expect(props.onPrependSkill).toHaveBeenCalledExactlyOnceWith('/goal');
  });

  // 【補足】参照の挿入はドロワーがフォーカスを手放した（閉じた）後に行うことを確認。
  // コールバック内でドロワーが既に消えていることを assert している。
  it('inserts a mobile reference only after the drawer releases focus', async () => {
    const props = mobileProps({
      getWorkspaceActions: () => ({
        globWorkspace: vi.fn().mockResolvedValue({ matches: ['src/main.ts'] }),
      }),
    });
    props.onInsertReference.mockImplementation(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    renderWith(props);
    await openMenu();
    await tap('Reference file');
    await typeIntoSearch('composer-add-menu-reference-file-search', 'main');
    await act(async () =>
      menuItem('composer-add-menu-reference-file-item')!.click(),
    );
    await settle();
    expect(props.onInsertReference).toHaveBeenCalledOnce();
    expect(props.onInsertReference.mock.calls[0]![0].serialized).toContain(
      'src/main.ts',
    );
  });

  // 【補足】シェルモードの切り替えも、ドロワーを閉じてから行うことを確認。
  it.each([false, true])(
    'closes before toggling shell from shellMode=%s',
    async (shellMode) => {
      const props = mobileProps();
      props.mobileActions!.shellMode = shellMode;
      const onToggle = vi.fn(() => {
        expect(
          portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
        ).toBeNull();
      });
      props.mobileActions!.onToggleShell = onToggle;
      renderWith(props);
      await openMenu();
      await tap(shellMode ? 'Exit Shell' : 'Shell mode');
      expect(onToggle).toHaveBeenCalledOnce();
    },
  );

  // 【補足】選んだコマンドを挿入用の経路（onPrependSkill）で先頭に付け、ドロワーを閉じることを確認。
  it('prefixes a selected command through the insertion lane and closes', async () => {
    const props = mobileProps();
    renderWith(props);
    await openMenu();
    await tap('All commands');
    const command = Array.from(portalRoot!.querySelectorAll('button')).find(
      (button) => button.textContent?.startsWith('/goal'),
    )!;
    await act(async () => command.click());
    await settle();
    expect(props.onPrependSkill).toHaveBeenCalledExactlyOnceWith('/goal');
    expect(
      portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
  });
  // 【補足】ライブ音声（Live Voice）の行がアイコン付きのタイル行で、ドロワーを閉じてから開くことを確認。
  it('opens live voice from a tiled row after closing the drawer', async () => {
    const props = mobileProps();
    const onLiveVoice = vi.fn(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    props.mobileActions!.onLiveVoice = onLiveVoice;
    renderWith(props);
    await openMenu();
    const row = Array.from(portalRoot!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Open Live Voice',
    )!;
    expect(
      row.querySelector(':scope > span[aria-hidden="true"] svg'),
    ).not.toBeNull();
    await tap('Open Live Voice');
    expect(onLiveVoice).toHaveBeenCalledOnce();
  });

  // 【補足】モバイルの Plan 行も無効理由を含めて各言語で表示され、無効時は押せないことを確認。
  it.each(['en', 'zh-CN'] as const)(
    'localizes the busy mobile Plan row in %s',
    async (language) => {
      const onToggle = vi.fn();
      renderWith(
        mobileProps({ plan: { checked: false, disabled: true, onToggle } }),
        language,
      );
      await openMenu();
      const row = menuItem('composer-add-menu-plan') as HTMLButtonElement;
      const t = getTranslator(language);
      expect(row.textContent).toBe(
        `${t('composerAdd.plan.label')}${t('composerAdd.plan.description')}${t('composerAdd.plan.busy')}`,
      );
      expect(row.disabled).toBe(true);
      expect(
        document.getElementById(row.getAttribute('aria-describedby')!)
          ?.textContent,
      ).toBe(t('composerAdd.plan.busy'));
      await act(async () => row.click());
      expect(onToggle).not.toHaveBeenCalled();
    },
  );

  // 【補足】Plan の切り替えは 1 回だけ行われ、入力履歴（history）の通知もドロワーを閉じた後であることを確認。
  it('toggles Plan once and notifies history only after closing', async () => {
    const onToggle = vi.fn();
    const props = mobileProps({
      plan: {
        checked: false,
        onToggle,
      },
    });
    props.mobileActions!.onHistory = vi.fn(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    renderWith(props);
    await openMenu();
    await tap('Plan mode');
    expect(onToggle).toHaveBeenCalledOnce();
    await openMenu();
    await tap('Input history');
    expect(props.mobileActions!.onHistory).toHaveBeenCalledOnce();
  });
});

// 【補足】BTW（by the way: 実行中のタスクを中断せずに一時的な質問をする /btw コマンド）の項目のテスト。
describe('AddMenu BTW entry', () => {
  // 【補足】各言語で BTW の名前・説明・/btw が表示されることを確認。
  it.each(['en', 'zh-CN'] as const)('explains BTW in %s', async (language) => {
    const t = getTranslator(language);
    const props = baseProps({ btw: { onSelect: vi.fn() } });
    renderWith(props, language);
    await openMenu();
    const item = menuItem('composer-add-menu-btw')!;
    expect(item.textContent).toContain(t('composerAdd.btw.label'));
    expect(item.textContent).toContain(t('composerAdd.btw.description'));
    expect(item.textContent).toContain('/btw');
  });

  // 【補足】モバイルでも BTW の操作はドロワーがフォーカスを手放した後に実行されることを確認。
  it('runs the mobile action after the drawer releases focus', async () => {
    const onSelect = vi.fn(() => {
      expect(
        portalRoot!.querySelector('[data-web-shell-mobile-add-menu]'),
      ).toBeNull();
    });
    renderWith(
      baseProps({
        btw: { onSelect },
        mobileActions: {
          commands: [],
          onHistory: vi.fn(),
          onToggleShell: vi.fn(),
          shellMode: false,
        },
      }),
    );
    await openMenu();
    await act(async () => menuItem('composer-add-menu-btw')!.click());
    await settle();
    expect(onSelect).toHaveBeenCalledOnce();
  });
});
