// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WorkspaceFileBrowser } from './WorkspaceFileBrowser';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';

// 【補足】このファイルの役割: WorkspaceFileBrowser.tsx（成果物パネルの「ファイル」タブ）のうち、
// ドラッグ＆ドロップによるファイルアップロードの可否・エラー通知と、ヘッダーのパス表示を検証する DOM テスト。
// - アップロード処理本体は hooks/useFileUpload.ts（1 回のドロップは最大 100 件、超過分は 1 行の通知にまとめる）。
// - ホスト側カスタマイズ（customization の fileUploadEnabled）と daemon の capabilities をモックで差し替えて条件を作る。
// - ファイルツリー描画ライブラリ @pierre/trees は jsdom では動かないため、選択イベントを直接呼べる偽クラスに置き換える。
// 1 行目の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM 環境で実行する指定。

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（import より先に実行される）から参照できる。
// テストごとに enabled / maxBytes を書き換え、afterEach で既定値に戻す。
const settings = vi.hoisted(() => ({
  enabled: true,
  maxBytes: 2 * 1024 * 1024,
}));
vi.mock('../../customization', () => ({
  useWebShellCustomization: () => ({ fileUploadEnabled: settings.enabled }),
}));
vi.mock('../../themeContext', () => ({ useTheme: () => 'light' }));
// 【補足】daemon がワークスペースへのアップロード機能と上限サイズ（既定 2 MiB）を広告している状態を模す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    capabilities: {
      features: ['workspace_file_upload', 'workspace_qualified_rest_core'],
      limits: { maxWorkspaceFileUploadBytes: settings.maxBytes },
    },
  }),
}));
// 【補足】分割パネルはレイアウト計算が jsdom で不要なため、子要素をそのまま描画するだけの div に置き換える。
vi.mock('react-resizable-panels', () => ({
  usePanelRef: () => ({ current: null }),
}));
vi.mock('../ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizablePanel: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizableHandle: () => null,
}));
// 【補足】偽の FileTree がコンストラクタで受け取ったオプション（onSelectionChange などのコールバック）を保存しておき、
// テストから「ツリーでファイルを選択した」操作を直接再現できるようにする。
const treeOptions = vi.hoisted(() => ({
  current: undefined as
    | ConstructorParameters<typeof import('@pierre/trees').FileTree>[0]
    | undefined,
}));
vi.mock('@pierre/trees', () => ({
  FileTree: class {
    constructor(
      options: ConstructorParameters<
        typeof import('@pierre/trees').FileTree
      >[0],
    ) {
      treeOptions.current = options;
    }
    render() {}
    getFileTreeContainer() {
      return undefined;
    }
    subscribe() {
      return () => {};
    }
    batch() {}
    setSearch() {}
    cleanUp() {}
  },
}));
let root: Root | undefined;
let container: HTMLDivElement;
const upload = vi.fn();
// 【補足】コンポーネントを I18nProvider（英語）で包んで描画する。workspaceCwd とルートディレクトリの一覧
// （listDirectory の戻り値）を引数で変えられる。uploadWorkspaceFile は呼ばれたかどうかを確認するためのモック。
async function mount(
  workspaceCwd = '/workspace',
  rootListing: {
    entries: Array<{ name: string; kind: 'file' }>;
    truncated: boolean;
  } = {
    entries: [],
    truncated: false,
  },
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const actions = {
    listDirectory: vi.fn().mockResolvedValue(rootListing),
    uploadWorkspaceFile: upload,
  } as unknown as ArtifactWorkspaceActions;
  await act(async () =>
    root!.render(
      <I18nProvider language="en">
        <WorkspaceFileBrowser
          workspaceCwd={workspaceCwd}
          actions={actions}
          renderPreview={() => null}
          onOpenPreview={() => {}}
        />
      </I18nProvider>,
    ),
  );
}
// 【補足】サイドバー要素へ dragover / drop イベントを発火させる。jsdom の Event には dataTransfer が無いため
// Object.defineProperty で後付けする。戻り値の defaultPrevented は、コンポーネントがブラウザ既定動作
// （ファイルをタブで開く等）を抑止したかどうか。
function dispatch(type: string, files: File[]) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files },
  });
  act(() =>
    container
      .querySelector('[data-testid="workspace-file-sidebar"]')!
      .dispatchEvent(event),
  );
  return event.defaultPrevented;
}
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  settings.enabled = true;
  settings.maxBytes = 2 * 1024 * 1024;
  upload.mockReset();
});
// 【補足】ホストがアップロードを無効化した場合、daemon が機能を広告し actions にアップロード関数があっても
// アップロードしないこと。ただしブラウザの既定動作は抑止し（true）、「Drop files」の案内や進捗バーも出さない。
it('host disable overrides both daemon capabilities and the available upload action', async () => {
  settings.enabled = false;
  await mount();
  expect(dispatch('dragover', [new File(['x'], 'disabled.bin')])).toBe(true);
  expect(container.textContent).not.toContain('Drop files');
  expect(dispatch('drop', [new File(['x'], 'disabled.bin')])).toBe(true);
  expect(upload).not.toHaveBeenCalled();
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
});
// 【補足】上限（2 MiB）を超えるファイルは送信せず、広告された上限値とファイル名を通知すること。
// 複数ファイルでも通知領域（role="status"、スクリーンリーダーに控えめに読み上げられる）は 1 つにまとめ、
// role="alert"（割り込み読み上げ）は使わない。Dismiss ボタンで通知を消せることも確認する。
it('reports the advertised size limit through one polite status and allows dismissal', async () => {
  await mount();
  dispatch('drop', [
    new File([new Uint8Array(3 * 1024 * 1024)], 'large.bin'),
    new File([new Uint8Array(3 * 1024 * 1024)], 'other.bin'),
  ]);
  expect(upload).not.toHaveBeenCalled();
  expect(container.textContent).toContain('2 MiB');
  expect(container.textContent).toContain('large.bin');
  expect(container.textContent).toContain('other.bin');
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    'large.bin',
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
  act(() =>
    (
      container.querySelector('[aria-label="Dismiss"]') as HTMLButtonElement
    ).click(),
  );
  expect(container.textContent).not.toContain('large.bin');
});
// 【補足】102 件ドロップすると先頭 100 件だけ受け付け、超過分は「最初にスキップしたファイル名（file-100.bin）
// + 残り件数（2 more files）」の 1 件の通知になること。maxBytes = 0 にして受け付けた 100 件も
// サイズ超過にし、実際のアップロードが走らないようにしている。
it('reports overflow once with the skipped filename and count', async () => {
  settings.maxBytes = 0;
  await mount();
  dispatch(
    'drop',
    Array.from(
      { length: 102 },
      (_, index) => new File(['x'], `file-${index}.bin`),
    ),
  );
  expect(upload).not.toHaveBeenCalled();
  expect(container.textContent).toContain('file-100.bin');
  expect(container.textContent).toContain('2 more files');
  expect(container.textContent).not.toContain('file-101.bin');
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
// 【補足】以下 2 件は、名前に連続した空白があっても、表示用の整形（file-name-display.ts の formatFileName など）で
// 1 つに潰されず、そのまま表示されることを確認する。
// ワークスペース名（cwd の末尾）をヘッダーに表示するケース。
it('keeps repeated spaces in the workspace name shown in the header', async () => {
  await mount('/workspace/notes  draft');
  expect(container.textContent).toContain('notes  draft');
});
// 【補足】ツリーで選択したファイル名をヘッダーに表示するケース。表示テキストと title 属性（ツールチップ）の両方を確認する。
it('keeps repeated spaces in the selected file shown in the header', async () => {
  await mount('/workspace', {
    entries: [{ name: 'notes  draft.md', kind: 'file' }],
    truncated: false,
  });
  act(() => treeOptions.current?.onSelectionChange?.(['notes  draft.md']));
  const header = container.querySelector('header span')!;
  expect(header.textContent).toContain('notes  draft.md');
  expect(header.getAttribute('title')).toContain('notes  draft.md');
});
