// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../themeContext';
import PierreFilePreview from './PierreFilePreview';
import { ErrorBoundary } from '../ErrorBoundary';

// 【補足】このファイルの役割: PierreFilePreview.tsx（@pierre/diffs を使ったソースファイルの
// シンタックスハイライト付きプレビュー）の単体テスト。呼び出し元は ArtifactPanel.tsx。
// 実ライブラリは仮想スクロールや Shiki によるハイライトを行い jsdom では動かせないため、
// '@pierre/diffs' をまるごとモックし、生成・描画・後片付け・テーマ切替の呼び出しだけを記録して検証する。
// 検証内容: (1) 初期化失敗時に後片付けしてから Error Boundary で再試行できること、
// (2) テーマ変更ではビューを作り直さないこと、(3) ファイル変更では作り直し、巨大ファイルは 'text' 扱いになること。

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る。vi.mock() のファクトリは
// ファイル先頭へ巻き上げ（hoist）られて import 前に実行されるため、通常の const は参照できない。

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  render: vi.fn(),
  cleanUp: vi.fn(),
  setThemeType: vi.fn(),
  virtualizerCleanUp: vi.fn(),
}));
// 【補足】@pierre/diffs のモック。言語判定は常に 'typescript'、Virtualizer は何もしない。
// VirtualizedFile はコンストラクタ引数（オプション）を mocks.create に記録し、render / cleanUp /
// setThemeType をモック関数に差し替えて呼び出し回数・引数を検証できるようにしている。
vi.mock('@pierre/diffs', () => ({
  getFiletypeFromFileName: () => 'typescript',
  DIFFS_TAG_NAME: 'diffs-container',
  Virtualizer: class {
    setup() {}
    cleanUp = mocks.virtualizerCleanUp;
  },
  VirtualizedFile: class {
    constructor(options: unknown) {
      mocks.create(options);
    }
    render = mocks.render;
    cleanUp = mocks.cleanUp;
    setThemeType = mocks.setThemeType;
  },
}));

// 【補足】render() が 1 回だけ例外を投げるようにし、次を確認する:
// 1. 例外は ErrorBoundary に捕まりフォールバック（role="alert"）が表示される。
// 2. 失敗時に VirtualizedFile と Virtualizer の両方の cleanUp が 1 回ずつ呼ばれる（リソースを残さない）。
// 3. resetKeys を変えて再描画（ローカルな再試行）すると、プレビュー領域に子要素がちょうど 1 つだけある
//    （失敗時の残骸が重複して残っていない）。
// console.error は React がエラー境界で出すログを黙らせるためにスパイしている。
it('cleans up a failed renderer initialization before a local retry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.cleanUp.mockClear();
  mocks.virtualizerCleanUp.mockClear();
  mocks.render.mockImplementationOnce(() => {
    throw new Error('Renderer failed');
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (attempt: number) => (
    <ErrorBoundary
      resetKeys={[attempt]}
      fallback={<div role="alert">Preview failed</div>}
    >
      <PierreFilePreview path="app.ts" content="const value = 1;" />
    </ErrorBoundary>
  );
  try {
    await act(async () => root.render(render(0)));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.cleanUp).toHaveBeenCalledOnce();
    expect(mocks.virtualizerCleanUp).toHaveBeenCalledOnce();
    await act(async () => root.render(render(1)));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="pierre-file-preview"]')?.childNodes
        .length,
    ).toBe(1);
  } finally {
    await act(async () => root.unmount());
    log.mockRestore();
    mocks.create.mockClear();
    mocks.render.mockClear();
    mocks.cleanUp.mockClear();
    mocks.setThemeType.mockClear();
    vi.unstubAllGlobals();
  }
});

// 【補足】ライト → ダークのテーマ変更で、VirtualizedFile を作り直さず（create・render は 1 回のまま、
// cleanUp なし）setThemeType('dark') だけが呼ばれることを確認する。DOM 要素とスクロール位置
// （scrollTop=123）がそのまま保たれる点が利用者にとっての要件。生成時オプション
// （エラーハンドリング無効・1 行あたりのトークン化上限 10,000 文字）も合わせて固定している。
// 最後にアンマウント時に cleanUp が呼ばれることも確認する。
it('updates the theme without replacing the virtualized file or scroll position', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ThemeProvider value="light">
          <PierreFilePreview path="app.ts" content="const value = 1;" />
        </ThemeProvider>,
      ),
    );
    const host = container.querySelector<HTMLElement>(
      '[data-testid="pierre-file-preview"]',
    )!;
    const file = host.firstChild;
    host.scrollTop = 123;
    await act(async () =>
      root.render(
        <ThemeProvider value="dark">
          <PierreFilePreview path="app.ts" content="const value = 1;" />
        </ThemeProvider>,
      ),
    );
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.render).toHaveBeenCalledOnce();
    expect(mocks.cleanUp).not.toHaveBeenCalled();
    expect(mocks.setThemeType.mock.calls).toEqual([['dark']]);
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        themeType: 'light',
        disableErrorHandling: true,
        tokenizeMaxLength: 10_000,
      }),
    );
    expect(host.firstChild).toBe(file);
    expect(host.scrollTop).toBe(123);
    await act(async () => root.unmount());
    expect(mocks.cleanUp).toHaveBeenCalledOnce();
  } finally {
    if (container.hasChildNodes()) act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

// 【補足】path / content が変わるとビューを作り直すこと、その際に現在のテーマ（dark）で生成することを確認する。
// また 1 MiB（1024 * 1024 文字）を超える内容は性能対策で lang 'text'（ハイライトなし）に固定され、
// 小さい内容に戻ると再び言語判定（'typescript'）が使われることを確認する。
it('recreates changed files with the current shell theme and pins the character fallback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.create.mockClear();
  mocks.render.mockClear();
  mocks.cleanUp.mockClear();
  const root = createRoot(document.createElement('div'));
  const render = (path: string, content: string) => (
    <ThemeProvider value="dark">
      <PierreFilePreview path={path} content={content} />
    </ThemeProvider>
  );
  try {
    await act(async () => root.render(render('first.ts', 'small')));
    expect(mocks.render).toHaveBeenLastCalledWith(
      expect.objectContaining({
        file: expect.objectContaining({ name: 'first.ts', lang: 'typescript' }),
      }),
    );
    await act(async () =>
      root.render(render('second.ts', 'x'.repeat(1024 * 1024 + 1))),
    );
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.cleanUp).toHaveBeenCalledOnce();
    expect(mocks.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        themeType: 'dark',
        disableErrorHandling: true,
        tokenizeMaxLength: 10_000,
      }),
    );
    expect(mocks.render).toHaveBeenLastCalledWith(
      expect.objectContaining({
        file: expect.objectContaining({ name: 'second.ts', lang: 'text' }),
      }),
    );
    await act(async () => root.render(render('second.ts', 'changed')));
    expect(mocks.create).toHaveBeenCalledTimes(3);
    expect(mocks.render).toHaveBeenLastCalledWith(
      expect.objectContaining({
        file: expect.objectContaining({
          name: 'second.ts',
          contents: 'changed',
          lang: 'typescript',
        }),
      }),
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
