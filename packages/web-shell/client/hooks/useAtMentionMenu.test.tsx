// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorState, StateEffect } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type {
  WebShellAtProvider,
  WebShellBuiltinAtProvidersConfig,
  WebShellComposerTag,
} from '../customization';
import {
  useAtMentionMenu,
  type AtMentionWorkspaceActions,
} from './useAtMentionMenu';

// 【補足】このファイルの役割: hooks/useAtMentionMenu.ts（入力欄で `@` を打ったときに開く
// 「@メンションメニュー」の状態管理フック）の単体テスト。
// テストの仕組み:
// - CodeMirror の EditorView は本物を作らず、state（EditorState）と dispatch/focus のモックだけを持つ
//   偽オブジェクトを makeView() で作る。挿入結果は dispatch に渡された変更内容（changes/selection）で検証する。
// - Harness コンポーネントでフックを呼び、戻り値を latest に保存して refreshForView / enterCategory /
//   accept / updateSearch などを直接呼ぶ（UI 描画はしない）。
// - フック内の検索は 150ms デバウンスされるため、フェイクタイマーと runDebounce() で時間を進める。
// 主な検証観点: メニューの開閉条件、組み込み/ホスト独自プロバイダーの登録と ID 重複排除、
// ファイル・拡張機能・MCP リソースの検索と挿入テキスト（エスケープ）、表示テキストのサニタイズ
// （ANSI・BiDi・制御文字の除去）、アップロード項目、古い非同期応答・中断（abort）の扱い。
// enterCategory の添字は既定の並び順 0=files、1=extensions、2=mcp-resources（独自プロバイダーは order で前に入る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】フックの戻り値型やワークスペース操作の関数型から、テストで使う型を取り出している。
// ReturnType / Awaited / NonNullable は TypeScript 組み込みのユーティリティ型（戻り値型・Promise の中身・
// null/undefined を除いた型）。`X['key']` はインデックスアクセス型でプロパティの型を取り出す。

type HookResult = ReturnType<typeof useAtMentionMenu>;
type ListDirectory = NonNullable<AtMentionWorkspaceActions['listDirectory']>;
type DirectoryListing = Awaited<ReturnType<ListDirectory>>;
type LoadMcpResources = NonNullable<
  AtMentionWorkspaceActions['loadMcpResources']
>;
type McpResources = Awaited<ReturnType<LoadMcpResources>>;

let latest: HookResult | null = null;
let container: HTMLDivElement | null = null;
let root: Root | null = null;
// Stable identity across renders (like useComposerCore's ref) so tests can
// flip disabled mid-interaction without remounting.
// レンダーをまたいで同一の参照を保つ（useComposerCore の ref と同様）。これによりテストは
// 再マウントせずに操作の途中で disabled を切り替えられる。
const harnessDisabledRef = { current: false };

// 【補足】偽の EditorView を作るヘルパー。makeView はカーソルを文末に、makeViewAt は任意位置（anchor）に置く。
// `as unknown as EditorView` は一度 unknown を経由する強制キャスト（必要なプロパティしか持たない偽物のため）。
function makeView(doc: string): EditorView {
  return {
    state: EditorState.create({ doc, selection: { anchor: doc.length } }),
    dispatch: vi.fn(),
    focus: vi.fn(),
  } as unknown as EditorView;
}

function makeViewAt(doc: string, anchor: number): EditorView {
  return {
    state: EditorState.create({ doc, selection: { anchor } }),
    dispatch: vi.fn(),
    focus: vi.fn(),
  } as unknown as EditorView;
}

// 【補足】既存の偽 view の文書内容を差し替える（ユーザーが途中で入力を変えた状況の再現に使う）。
// state は通常のプロパティなので Object.defineProperty で上書きしている。
function setViewState(view: EditorView, doc: string, anchor = doc.length) {
  Object.defineProperty(view, 'state', {
    value: EditorState.create({ doc, selection: { anchor } }),
    configurable: true,
  });
}

// 【補足】フックに渡す ref を組み立てて useAtMentionMenu を呼び、戻り値を latest に保存するだけのコンポーネント。
function Harness({
  actions,
  disabled = false,
  builtinProviders,
  providers,
  shellMode = false,
  view,
  createInlineTagEffect,
  onUploadRequest,
}: {
  actions?: AtMentionWorkspaceActions;
  disabled?: boolean;
  builtinProviders?: WebShellBuiltinAtProvidersConfig;
  providers?: readonly WebShellAtProvider[];
  shellMode?: boolean;
  view?: EditorView | null;
  createInlineTagEffect?: (range: {
    from: number;
    to: number;
    tag: WebShellComposerTag;
  }) => StateEffect<unknown>;
  onUploadRequest?: (targetDir: string, restoreQuery?: () => void) => void;
}) {
  harnessDisabledRef.current = disabled;
  latest = useAtMentionMenu({
    viewRef: { current: view ?? null },
    disabledRef: harnessDisabledRef,
    shellModeRef: { current: shellMode },
    workspaceActionsRef: { current: actions },
    builtinProviders,
    providers,
    createInlineTagEffect,
    onUploadRequest,
  });
  return null;
}

// 【補足】DOM コンテナを作って Harness を描画する。引数はすべて省略可能（`= {}` で既定値は空オブジェクト）。
function mount({
  actions,
  disabled,
  builtinProviders,
  providers,
  shellMode,
  view,
  createInlineTagEffect,
  onUploadRequest,
}: {
  actions?: AtMentionWorkspaceActions;
  disabled?: boolean;
  builtinProviders?: WebShellBuiltinAtProvidersConfig;
  providers?: readonly WebShellAtProvider[];
  shellMode?: boolean;
  view?: EditorView | null;
  createInlineTagEffect?: (range: {
    from: number;
    to: number;
    tag: WebShellComposerTag;
  }) => StateEffect<unknown>;
  onUploadRequest?: (targetDir: string, restoreQuery?: () => void) => void;
} = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <Harness
        actions={actions}
        disabled={disabled}
        builtinProviders={builtinProviders}
        providers={providers}
        shellMode={shellMode}
        view={view}
        createInlineTagEffect={createInlineTagEffect}
        onUploadRequest={onUploadRequest}
      />,
    );
  });
}

// 【補足】フック内の 150ms デバウンスを経過させ、Promise のマイクロタスクを 1 回進めて検索結果を反映させる。
async function runDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(150);
    await Promise.resolve();
  });
}

// 【補足】各テスト後にアンマウント・DOM 削除・実タイマーへの復帰を行い、テスト間の干渉を防ぐ。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  latest = null;
  vi.useRealTimers();
});

describe('useAtMentionMenu', () => {
  // 【補足】Managed 環境（filesOnly）でファイルを選んだとき、すぐ挿入せず prepareFileReference（ファイル内容の
  // スナップショット取得などの前処理）の完了を待ってからチップ（インラインタグ）を挿入することを検証する。
  // 1. accept 直後は prepare が元のパス情報付きタグで呼ばれ、まだ dispatch（エディタ更新）されない。
  // 2. prepare が解決すると、返ってきたタグ（contents 付き）で createInlineTagEffect が呼ばれ、1 回だけ dispatch される。
  // 3. 正常に挿入できたので onFileReferenceDiscarded（破棄通知）は呼ばれない。
  it('prepares a Managed snapshot before inserting its file chip', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    let resolve!: (tag: WebShellComposerTag) => void;
    const pending = new Promise<WebShellComposerTag>((done) => {
      resolve = done;
    });
    const prepare = vi.fn(() => pending);
    const discarded = vi.fn();
    const effect = vi.fn(() => StateEffect.define<unknown>().of('snapshot'));
    mount({
      view,
      builtinProviders: ['files'],
      createInlineTagEffect: effect,
      actions: {
        filesOnly: true,
        prepareFileReference: prepare,
        onFileReferenceDiscarded: discarded,
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: '.',
          entries: [{ name: 'notes.ts', kind: 'file', ignored: false }],
          truncated: false,
        }),
      },
    });
    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { fileKind: 'file', filePath: 'notes.ts' },
      }),
    );
    expect(view.dispatch).not.toHaveBeenCalled();
    await act(async () =>
      resolve({
        id: 'snapshot',
        kind: 'file',
        value: 'notes.ts',
        metadata: { contents: 'selected bytes' },
      }),
    );
    expect(effect).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: expect.objectContaining({
          id: 'snapshot',
          metadata: { contents: 'selected bytes' },
        }),
      }),
    );
    expect(view.dispatch).toHaveBeenCalledTimes(1);
    expect(discarded).not.toHaveBeenCalled();
  });

  // 【補足】prepare の待機中にユーザーが入力内容を書き換えた場合、遅れて完了した選択結果で下書きを上書きせず、
  // 「選択を破棄した」と onFileReferenceDiscarded で通知することを検証する（ユーザー入力の消失防止）。
  it('keeps a changed draft intact and reports a discarded file selection', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    let resolve!: (tag: WebShellComposerTag) => void;
    const pending = new Promise<WebShellComposerTag>((done) => {
      resolve = done;
    });
    const discarded = vi.fn();
    mount({
      view,
      builtinProviders: ['files'],
      actions: {
        filesOnly: true,
        prepareFileReference: () => pending,
        onFileReferenceDiscarded: discarded,
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: '.',
          entries: [{ name: 'notes.ts', kind: 'file', ignored: false }],
          truncated: false,
        }),
      },
    });
    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => latest!.accept(0));
    setViewState(view, 'changed draft');
    await act(async () =>
      resolve({ id: 'snapshot', kind: 'file', value: 'notes.ts' }),
    );
    expect(view.dispatch).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe('changed draft');
    expect(discarded).toHaveBeenCalledTimes(1);
  });

  // 【補足】入力欄が無効（disabled）のときは `@` を打ってもメニューを開かない（refreshForView が false、state は null）。
  it('does not open while disabled', () => {
    mount({ disabled: true });

    act(() => {
      expect(latest!.refreshForView(makeView('@'))).toBe(false);
    });

    expect(latest!.state).toBeNull();
  });

  // 【補足】シェルモード（`!` で始まるコマンド入力モード【推測】）では `@` メンションメニューを開かない。
  it('does not open in shell mode', () => {
    mount({ shellMode: true });

    act(() => {
      expect(latest!.refreshForView(makeView('@'))).toBe(false);
    });

    expect(latest!.state).toBeNull();
  });

  // 【補足】builtinProviders: false で組み込みプロバイダー（ファイル/拡張機能/MCP）をすべて無効にできる。
  it('can disable all built-in @ providers', () => {
    mount({ builtinProviders: false });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers).toEqual([]);
  });

  // 【補足】builtinProviders に ID 配列を渡すと、その組み込みプロバイダーだけを有効にする（ホワイトリスト）。
  it('can whitelist built-in @ providers', () => {
    mount({ builtinProviders: ['files'] });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers.map((provider) => provider.id)).toEqual([
      'files',
    ]);
  });

  // 【補足】擬似項目「ファイルをアップロード」を選ぶと、先に入力済みの `@` を消してから onUploadRequest
  // （OS のファイル選択ダイアログを開く処理）を呼ぶこと。order 配列で呼び出し順を記録して確認している。
  it('removes the triggering mention before opening the upload picker', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const onUploadRequest = vi.fn();
    mount({
      view,
      builtinProviders: ['files'],
      onUploadRequest,
      actions: {
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: '.',
          entries: [],
          truncated: false,
        }),
      },
    });

    const order: string[] = [];
    view.dispatch = vi.fn(() => {
      order.push('dispatch');
    });
    onUploadRequest.mockImplementation(() => {
      order.push('upload');
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '' },
      selection: { anchor: 0 },
    });
    expect(onUploadRequest).toHaveBeenCalledWith('.', expect.any(Function));
    // The mention must be removed before the picker opens: the native file
    // dialog blocks the event loop, so anything deferred until after it
    // would stay visible (or be skipped) for the whole picker session.
    // メンションはファイル選択ダイアログが開く前に削除されなければならない。ネイティブのファイルダイアログは
    // イベントループをブロックするので、その後に遅延させた処理は、ダイアログを開いている間ずっと
    // 画面に残る（あるいは実行されない）ことになる。
    expect(order).toEqual(['dispatch', 'upload']);
  });

  // 【補足】アップロード用に消した `@src/` は、onUploadRequest の第 2 引数（restoreQuery）を呼ぶと元の位置に再挿入される。
  // ダイアログをキャンセルしたときに、打った文字が失われないようにするための仕組み。
  it('restores the removed mention through the restore callback', async () => {
    vi.useFakeTimers();
    const view = makeView('hello @src/');
    const dispatched: unknown[] = [];
    view.dispatch = vi.fn((tr: unknown) => {
      dispatched.push(tr);
    });
    let restoreQuery: (() => void) | undefined;
    const onUploadRequest = vi.fn(
      (_targetDir: string, restore?: () => void) => {
        restoreQuery = restore;
      },
    );
    mount({
      view,
      builtinProviders: ['files'],
      onUploadRequest,
      actions: {
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: 'src',
          entries: [],
          truncated: false,
        }),
      },
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.items[0]?.id).toBe('upload-file');
    act(() => expect(latest!.accept(0)).toBe(true));
    expect(dispatched).toHaveLength(1);

    // A picker canceled without an upload must give the typed query back.
    // アップロードせずにキャンセルされたら、打っていたクエリを元に戻さなければならない。
    act(() => restoreQuery!());
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toEqual({
      changes: { from: 6, insert: '@src/' },
      selection: { anchor: 11 },
    });
  });

  // 【補足】ダイアログ表示中に文書がまるごと別物（例: 別セッションの下書き）に変わった場合は、restoreQuery を呼んでも
  // 再挿入しない（dispatch は削除時の 1 回だけ）。無関係な文書に `@...` が紛れ込むのを防ぐ。
  it('does not restore a removed mention into a different document', async () => {
    vi.useFakeTimers();
    const view = makeView('@src/');
    let restoreQuery: (() => void) | undefined;
    const onUploadRequest = vi.fn(
      (_targetDir: string, restore?: () => void) => {
        restoreQuery = restore;
      },
    );
    mount({
      view,
      builtinProviders: ['files'],
      onUploadRequest,
      actions: {
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: 'src',
          entries: [],
          truncated: false,
        }),
      },
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));
    setViewState(view, 'new session draft');

    act(() => restoreQuery!());

    expect(view.dispatch).toHaveBeenCalledOnce();
  });

  // 【補足】ダイアログ表示中に、先行アップロードの完了で文書末尾にタグが追記されても、それは「別文書」とはみなさず
  // 元の位置（from: 6）に `@src/` を戻せることを検証する。
  it('restores the mention when an end-placed upload tag landed mid-picker', async () => {
    vi.useFakeTimers();
    const view = makeView('hello @src/');
    const dispatched: unknown[] = [];
    view.dispatch = vi.fn((tr: unknown) => {
      dispatched.push(tr);
    });
    let restoreQuery: (() => void) | undefined;
    const onUploadRequest = vi.fn(
      (_targetDir: string, restore?: () => void) => {
        restoreQuery = restore;
      },
    );
    mount({
      view,
      builtinProviders: ['files'],
      onUploadRequest,
      actions: {
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: 'src',
          entries: [],
          truncated: false,
        }),
      },
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));

    // While the OS picker is open, an earlier upload completes and appends
    // its @file tag at the doc end. Canceling must still give the typed
    // query back: the append does not move the insertion point.
    // OS のファイル選択ダイアログが開いている間に、先に始めたアップロードが完了して文書末尾に @file タグを追記する。
    // それでもキャンセル時には打ったクエリを戻さなければならない。末尾への追記は挿入位置をずらさないため。
    setViewState(view, 'hello @src/@report.pdf ');

    act(() => restoreQuery!());
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toEqual({
      changes: { from: 6, insert: '@src/' },
      selection: { anchor: 11 },
    });
  });

  // 【補足】`@src/` と打って src を閲覧中なら、アップロード先は表示中のディレクトリ（'src'）になることを検証する。
  it('uploads into the directory shown by a typed path query', async () => {
    vi.useFakeTimers();
    const view = makeView('@src/');
    const onUploadRequest = vi.fn();
    mount({
      view,
      builtinProviders: ['files'],
      onUploadRequest,
      actions: {
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: 'src',
          entries: [],
          truncated: false,
        }),
      },
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();

    // The menu browses `src/` from the typed query even though
    // fileDirectoryRef still holds the click-navigation value ('.'), so the
    // upload item must target the displayed directory.
    // fileDirectoryRef にはまだクリック操作で辿った値（'.'）が残っているが、メニューは入力されたクエリから
    // `src/` を閲覧している。したがってアップロード項目は表示中のディレクトリを対象にしなければならない。
    expect(latest!.state?.items[0]?.id).toBe('upload-file');
    act(() => expect(latest!.accept(0)).toBe(true));
    expect(onUploadRequest).toHaveBeenCalledWith('src', expect.any(Function));
  });

  // 【補足】`@file-0` のように絞り込み語があるときは、アップロード項目を表示しない（検索結果に混ぜない）。
  it('hides the upload item while filtering files with an entry query', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        { name: 'file-0.ts', kind: 'file', ignored: false },
        { name: 'other.txt', kind: 'file', ignored: false },
      ],
      truncated: false,
    });
    mount({
      actions: { listDirectory },
      onUploadRequest: vi.fn(),
    });

    act(() => latest!.refreshForView(makeView('@file-0')));
    await runDebounce();

    expect(latest!.state?.items.some((item) => item.id === 'upload-file')).toBe(
      false,
    );
    expect(latest!.state?.items.map((item) => item.label)).toContain(
      'file-0.ts',
    );
  });

  // 【補足】メニュー表示後に入力欄が無効化された状態でアップロード項目を選ぶと、文書を変更せず、
  // アップロードも開始せず、メニューだけ閉じる。harnessDisabledRef を直接書き換えて再現している。
  it('closes the upload item without dispatching once the composer is disabled', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const onUploadRequest = vi.fn();
    mount({
      view,
      builtinProviders: ['files'],
      onUploadRequest,
      actions: {
        listDirectory: vi.fn().mockResolvedValue({
          kind: 'list',
          path: '.',
          entries: [],
          truncated: false,
        }),
      },
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    harnessDisabledRef.current = true;
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(onUploadRequest).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  // 【補足】メニュー表示中に onUploadRequest が外された（アップロード非対応になった）のに古いアップロード項目が残っている場合、
  // それを選んでもメニューを閉じるだけで、打った `@src/` は消さないことを検証する。
  it('keeps the typed query when a stale upload item outlives the handler', async () => {
    vi.useFakeTimers();
    const view = makeView('@src/');
    const onUploadRequest = vi.fn();
    const actions = {
      listDirectory: vi.fn().mockResolvedValue({
        kind: 'list' as const,
        path: 'src',
        entries: [],
        truncated: false,
      }),
    };
    mount({ view, builtinProviders: ['files'], onUploadRequest, actions });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.items[0]?.id).toBe('upload-file');

    // Upload availability can vanish while the menu stays open (items are
    // only recomputed on a workspace-key change): accepting the stale item
    // must close the menu without eating the typed query.
    // メニューを開いたままアップロード機能が使えなくなることがある（候補はワークスペースキーが変わったときにしか
    // 再計算されない）。その古い項目を選んだ場合は、打ったクエリを消さずにメニューを閉じなければならない。
    act(() => {
      root!.render(
        <Harness
          view={view}
          builtinProviders={['files']}
          onUploadRequest={undefined}
          actions={actions}
        />,
      );
    });
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(onUploadRequest).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  // 【補足】同じ入力で refreshForView を 2 回呼んでも state オブジェクトを作り直さない（同一参照 → 無駄な再レンダーなし）。
  // また 100 個のホスト独自プロバイダーを渡しても、描画するのは先頭 50 個までに制限される。
  it('reuses an unchanged category menu and limits rendered providers', () => {
    const providers = Array.from({ length: 100 }, (_, index) => ({
      id: `custom-${index}`,
      label: `Custom ${index}`,
      search: vi.fn().mockResolvedValue([]),
    }));
    mount({ builtinProviders: false, providers });
    const view = makeView('@');

    act(() => latest!.refreshForView(view));
    const firstState = latest!.state;
    act(() => latest!.refreshForView(view));

    expect(latest!.state).toBe(firstState);
    expect(latest!.state?.providers).toHaveLength(50);
  });

  // 【補足】ホスト独自プロバイダーが組み込みの ID（'extensions'）と重複したら無視し、console.error で知らせる。
  // 組み込みの挙動を外部から乗っ取られないようにするため。
  it('rejects custom providers that reuse built-in ids', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mount({
      builtinProviders: ['files'],
      providers: [
        {
          id: 'extensions',
          label: 'Custom Extensions',
          search: vi.fn().mockResolvedValue([]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers.map((provider) => provider.id)).toEqual([
      'files',
    ]);
    expect(error).toHaveBeenCalledWith(
      '[@mention] duplicate provider id="extensions" ignored',
    );
    error.mockRestore();
  });

  // 【補足】組み込みプロバイダーを無効化していても、その ID（'files'）をホスト独自プロバイダーが使うことは許さない。
  it('rejects custom providers that reuse disabled built-in ids', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mount({
      builtinProviders: false,
      providers: [
        {
          id: 'files',
          label: 'Custom Files',
          search: vi.fn().mockResolvedValue([]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      '[@mention] duplicate provider id="files" ignored',
    );
    error.mockRestore();
  });

  // 【補足】ホスト独自プロバイダー同士で ID が重複したら、先に登録した方（order 0 の 'First'）を残し、後のものを無視する。
  it('rejects duplicate custom provider ids', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mount({
      providers: [
        {
          id: 'custom',
          label: 'First',
          order: 0,
          search: vi.fn().mockResolvedValue([]),
        },
        {
          id: 'custom',
          label: 'Second',
          order: 1,
          search: vi.fn().mockResolvedValue([]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers.map((provider) => provider.id)).toEqual([
      'custom',
      'files',
      'extensions',
      'mcp-resources',
    ]);
    expect(latest!.state?.providers[0]?.label).toBe('First');
    expect(error).toHaveBeenCalledWith(
      '[@mention] duplicate provider id="custom" ignored',
    );
    error.mockRestore();
  });

  // 【補足】拡張機能の表示名から ANSI エスケープ（色指定）・BiDi 制御文字（U+202E: 文字の表示方向を反転させる）・
  // 制御文字を取り除くことを検証する。表示の偽装（なりすまし）や端末制御の混入を防ぐセキュリティ上の対策。
  // serialized（実際に送る参照文字列）は表示名ではなく拡張機能の name から作られる。
  it('strips ANSI, BiDi, and control characters from extension display text', async () => {
    vi.useFakeTimers();
    mount({
      view: makeView('@'),
      actions: {
        loadExtensionsStatus: vi.fn().mockResolvedValue({
          extensions: [
            {
              name: 'review',
              displayName: '\u001b[31mReview\u001b[0m\u202E\u0085txt\u0007中文',
              description: 'safe',
              isActive: true,
            },
          ],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();

    expect(latest!.state?.items[0]).toMatchObject({
      description: 'Reviewtxt中文',
      composerTag: {
        id: 'extension:@ext:review',
        kind: 'extension',
        value: 'Reviewtxt中文',
        serialized: '@ext:review',
      },
    });
  });

  // 【補足】拡張機能の一覧は 1 回だけ読み込んでキャッシュし、検索語を変えたときはキャッシュを絞り込むだけで再取得しない。
  it('filters cached extension provider data while searching', async () => {
    vi.useFakeTimers();
    const loadExtensionsStatus = vi.fn().mockResolvedValue({
      extensions: [
        {
          name: 'first',
          isActive: true,
        },
        {
          name: 'second',
          isActive: true,
        },
      ],
    });
    mount({ actions: { loadExtensionsStatus } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();
    expect(latest!.state?.items.map((item) => item.label)).toEqual([
      'first',
      'second',
    ]);

    act(() => latest!.updateSearch('second'));
    await runDebounce();
    expect(loadExtensionsStatus).toHaveBeenCalledTimes(1);
    expect(latest!.state?.items.map((item) => item.label)).toEqual(['second']);
  });

  // 【補足】検索語が名前に一致するもの（alpha）を、表示名/説明にだけ一致するもの（zeta）より上に並べる。
  it('ranks extension name matches before description-only matches', async () => {
    vi.useFakeTimers();
    mount({
      actions: {
        loadExtensionsStatus: vi.fn().mockResolvedValue({
          extensions: [
            {
              name: 'zeta',
              displayName: 'alpha helper',
              isActive: true,
            },
            {
              name: 'alpha',
              isActive: true,
            },
          ],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();
    act(() => latest!.updateSearch('alpha'));
    await runDebounce();

    expect(latest!.state?.items.map((item) => item.label)).toEqual([
      'alpha',
      'zeta',
    ]);
  });

  // 【補足】一度拡張機能を選んだ後、エディタに `@ext:revie` と打つと拡張機能プロバイダーの候補一覧が開き、
  // `ext:` 以降を検索語にすることを検証する。後半では、パネルの検索欄で入力した場合（inputMode: 'search'）、
  // 以後エディタ側の文字が変わっても検索語を上書きしないことも確認する。
  it('opens extension items using the inserted ref suffix as search text', async () => {
    vi.useFakeTimers();
    mount({
      view: makeView('@'),
      actions: {
        loadExtensionsStatus: vi.fn().mockResolvedValue({
          extensions: [
            {
              name: 'review',
              isActive: true,
            },
          ],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();
    act(() => latest!.close());
    act(() => latest!.refreshForView(makeView('@ext:revie')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      query: 'revie',
    });
    expect(latest!.state?.items.map((item) => item.label)).toEqual(['review']);

    act(() => latest!.refreshForView(makeView('@ext:revie')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      query: 'revie',
    });

    act(() => latest!.refreshForView(makeView('@ext:revi')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      query: 'revi',
    });

    act(() => {
      latest!.updateSearch('rev');
    });
    await runDebounce();
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      query: 'rev',
      inputMode: 'search',
    });

    act(() => latest!.refreshForView(makeView('@ext:review')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      query: 'rev',
      inputMode: 'search',
    });
  });

  // 【補足】`@custom:one` のように「プロバイダー ID + `:`」で始まる入力は、そのホスト独自プロバイダーに
  // 接頭辞を除いた検索語で問い合わせる。
  it('routes custom provider id prefixes back to that provider', async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue([
      {
        id: 'one',
        label: 'one',
      },
    ]);
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search,
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@custom:one')));
    await runDebounce();

    expect(search).toHaveBeenCalledWith({
      query: 'one',
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'custom',
      query: 'one',
    });

    act(() => latest!.refreshForView(makeView('@custom:on')));
    await runDebounce();

    expect(search).toHaveBeenLastCalledWith({
      query: 'on',
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'custom',
      query: 'on',
    });
  });

  // 【補足】onSelect を持つ「アクション項目」（例: 新しいエージェントを作る）は文字を挿入せず onSelect を実行し、
  // 打った `@custom:ne` は文書から削除してメニューを閉じる。
  it('runs an action item instead of inserting it, dropping the typed query', async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    const view = makeView('ask @custom:ne');
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi
            .fn()
            .mockResolvedValue([{ id: 'new', label: 'New agent…', onSelect }]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 4, to: 14, insert: '' },
      selection: { anchor: 4 },
    });
    expect(latest!.state).toBeNull();
  });

  // 【補足】`@mcp:do` と打つと MCP プロバイダーが開き、`mcp:` を除いた 'do' でサーバーを検索する。
  it('strips the mcp prefix while refreshing MCP server searches', async () => {
    vi.useFakeTimers();
    const loadMcpStatus = vi.fn().mockResolvedValue({
      servers: [
        {
          kind: 'mcp_server',
          name: 'docs',
          disabled: false,
          resourceCount: 1,
        },
      ],
    });
    mount({
      actions: {
        loadMcpStatus,
      },
    });

    act(() => latest!.refreshForView(makeView('@mcp:do')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      query: 'do',
    });

    act(() => latest!.refreshForView(makeView('@mcp:d')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      query: 'd',
    });
  });

  // 【補足】MCP サーバー docs を選んでリソースを挿入した後、`@docs:https://...` と打ち直すと、
  // そのサーバーのリソース一覧（itemMode: 'mcpResources'）が開き、`docs:` 以降を検索語にすることを検証する。
  it('opens MCP resource items using the inserted ref suffix as search text', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({
      resources: [
        {
          uri: 'https://example.com/docs',
          name: 'Docs',
        },
      ],
    });
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => latest!.accept());
    await runDebounce();
    act(() => latest!.accept());
    act(() =>
      latest!.refreshForView(makeView('@docs:https://example.com/doc')),
    );
    await runDebounce();

    expect(loadMcpResources).toHaveBeenLastCalledWith('docs', {
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'docs',
      query: 'https://example.com/doc',
    });
    expect(latest!.state?.items.map((item) => item.label)).toEqual(['Docs']);

    act(() =>
      latest!.refreshForView(makeView('@docs:https://example.com/doc')),
    );
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'docs',
      query: 'https://example.com/doc',
    });

    act(() => latest!.refreshForView(makeView('@docs:https://example.com/do')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'docs',
      query: 'https://example.com/do',
    });
  });

  // 【補足】`@src/foo` と打つと、ファイルプロバイダーが src ディレクトリを一覧し 'foo' で絞り込む。
  // 同じディレクトリ内で検索語を短くしても listDirectory のキャッシュを使い、呼び出しは 2 回のまま。
  it('opens file items using the typed mention text as search text', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'foo.ts',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => latest!.closeIfOpen());
    act(() => latest!.refreshForView(makeView('@src/foo')));
    await runDebounce();

    expect(listDirectory).toHaveBeenLastCalledWith('src', {
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      query: 'src/foo',
    });
    expect(latest!.state?.items.map((item) => item.label)).toContain('foo.ts');

    act(() => latest!.refreshForView(makeView('@src/foo')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      query: 'src/foo',
    });

    act(() => latest!.refreshForView(makeView('@src/fo')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      query: 'src/fo',
    });
    expect(listDirectory).toHaveBeenCalledTimes(2);
  });

  // 【補足】一度もプロバイダーを選んでいなくても、`@pac` のような入力はファイル検索として開く（inputMode: 'context'）。
  it('opens typed file queries without provider history', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'package.json',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory } });

    act(() => latest!.refreshForView(makeView('@pac')));
    await runDebounce();

    expect(listDirectory).toHaveBeenCalledTimes(1);
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      query: 'pac',
      inputMode: 'context',
    });
    expect(latest!.state?.items.map((item) => item.label)).toEqual([
      'package.json',
    ]);
  });

  // 【補足】ホスト独自プロバイダーが claimsTypedQuery で「この入力は自分が扱う」と宣言すれば、
  // ファイル検索へのフォールバックより優先してそのプロバイダーで検索する。
  it('lets a custom provider claim a typed query before the file fallback', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [],
      truncated: false,
    });
    const search = vi
      .fn()
      .mockResolvedValue([
        { id: 'ag_1', label: 'reviewer', insertText: '@reviewer ' },
      ]);
    mount({
      actions: { listDirectory },
      providers: [
        {
          id: 'people',
          label: 'People',
          search,
          claimsTypedQuery: (query) => 'reviewer'.startsWith(query),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@rev')));
    await runDebounce();
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'rev' }),
    );
    expect(listDirectory).not.toHaveBeenCalled();
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'people',
      query: 'rev',
    });
  });

  // 【補足】どのホスト独自プロバイダーも入力を引き受けなければ、ファイルプロバイダーにフォールバックする。
  it('falls back to files when no custom provider claims the typed query', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [],
      truncated: false,
    });
    mount({
      actions: { listDirectory },
      providers: [
        {
          id: 'people',
          label: 'People',
          search: vi.fn().mockResolvedValue([]),
          claimsTypedQuery: (query) => 'reviewer'.startsWith(query),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@src/')));
    await runDebounce();
    expect(latest!.state).toMatchObject({ selectedProviderId: 'files' });
  });

  // 【補足】globWorkspace が使える場合、`@config` はワークスペース全体を大文字小文字無視の glob パターンで検索し
  // （最大 50 件）、ディレクトリ一覧（listDirectory）は使わない。
  it('searches matching files across the workspace', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn();
    const globWorkspace = vi.fn().mockResolvedValue({
      matches: ['packages/cli/src/config.ts', 'packages/core/src/config.ts'],
    });
    mount({ actions: { globWorkspace, listDirectory } });

    act(() => latest!.refreshForView(makeView('@config')));
    await runDebounce();

    expect(globWorkspace).toHaveBeenCalledWith(
      '**/*[cC][oO][nN][fF][iI][gG]*',
      {
        maxResults: 50,
        signal: expect.any(AbortSignal),
      },
    );
    expect(listDirectory).not.toHaveBeenCalled();
    expect(latest!.state?.items.map((item) => item.label)).toEqual([
      'packages/cli/src/config.ts',
      'packages/core/src/config.ts',
    ]);
  });

  // 【補足】accept 時の dispatch の中で（実際のエディタのように）同期的に refreshForView が走っても、
  // 選択中のプロバイダー（extensions）が失われないことを検証する。dispatch モックの中で文書を書き換え、
  // 再入（reentrancy）を再現している。その後 `@ext:revie` と打てば拡張機能の候補一覧に戻る。
  it('preserves provider selection when accept dispatch triggers a synchronous refresh', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    mount({
      view,
      actions: {
        loadExtensionsStatus: vi.fn().mockResolvedValue({
          extensions: [
            {
              name: 'review',
              isActive: true,
            },
          ],
        }),
      },
    });
    view.dispatch = vi.fn((spec) => {
      if ('changes' in spec) {
        setViewState(view, '@ext:review ');
        act(() => latest!.refreshForView(view));
      }
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });
    setViewState(view, '@ext:revie');
    act(() => latest!.refreshForView(view));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      query: 'revie',
    });
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に第 1 要素が入る。
  // 拡張機能を選んで `@ext:review ` を挿入するとき、インラインタグ（チップ）の表示値は
  // displayName があればそれ、無ければ拡張機能名になることを検証する。
  // タグの範囲は末尾スペースを除いた 0〜11、serialized は送信される実テキスト `@ext:review`。
  it.each([
    ['localized displayName', 'Review', 'Review'],
    ['extension name fallback', undefined, 'review'],
  ])(
    'decorates accepted extension refs using the %s',
    async (_case, displayName, expectedValue) => {
      vi.useFakeTimers();
      const inlineTagEffect = StateEffect.define<{
        from: number;
        to: number;
        tag: WebShellComposerTag;
      }>();
      const view = makeView('@');
      mount({
        view,
        createInlineTagEffect: (range) => inlineTagEffect.of(range),
        actions: {
          loadExtensionsStatus: vi.fn().mockResolvedValue({
            extensions: [
              {
                name: 'review',
                ...(displayName ? { displayName } : {}),
                isActive: true,
              },
            ],
          }),
        },
      });

      act(() => latest!.refreshForView(view));
      act(() => latest!.enterCategory(1));
      await runDebounce();
      act(() => {
        expect(latest!.accept()).toBe(true);
      });

      const spec = vi.mocked(view.dispatch).mock.calls[0]?.[0];
      expect(spec).toMatchObject({
        changes: { from: 0, to: 1, insert: '@ext:review ' },
        selection: { anchor: 12 },
        scrollIntoView: true,
      });
      expect(Array.isArray(spec?.effects)).toBe(true);
      const effect = Array.isArray(spec?.effects) ? spec.effects[0] : undefined;
      expect(effect?.is(inlineTagEffect)).toBe(true);
      expect(effect?.value).toEqual({
        from: 0,
        to: 11,
        tag: {
          id: 'extension:@ext:review',
          kind: 'extension',
          value: expectedValue,
          serialized: '@ext:review',
        },
      });
    },
  );

  // 【補足】候補一覧を開いた直後（デバウンス待ち中）に閉じたら、予約済みの検索は実行されない。
  // closeIfOpen は items レベルからはプロバイダー一覧（categories）へ戻る動作になる。
  it('clears a pending provider search when closing from items', async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue([]);
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search,
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    act(() => latest!.closeIfOpen());
    await runDebounce();

    expect(search).not.toHaveBeenCalled();
    expect(latest!.state?.level).toBe('categories');
  });

  // 【補足】backToCategories でプロバイダー一覧に戻った場合も、予約済みの検索をキャンセルする。
  it('clears a pending provider search when backing to categories', async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue([]);
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search,
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    act(() => latest!.backToCategories());
    await runDebounce();

    expect(search).not.toHaveBeenCalled();
    expect(latest!.state?.level).toBe('categories');
  });

  // 【補足】候補が 0 件でも上下キーはメニューが処理した扱い（true）にし、エディタのカーソル移動に漏れないようにする。
  it('keeps arrow keys owned when the active list is empty', async () => {
    vi.useFakeTimers();
    mount();

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();

    expect(latest!.state?.items).toEqual([]);
    expect(latest!.moveSelection('down')).toBe(true);
  });

  // 【補足】`hello@example.com` のように単語の途中にある `@` ではメニューを開かない（メールアドレス誤検知の防止）。
  it('does not open for email-style @ mentions inside a word', () => {
    mount();

    act(() => latest!.refreshForView(makeView('hello@example.com')));

    expect(latest!.state).toBeNull();
  });

  // 【補足】`(@foo` のように括弧の直後の `@` はメンションとして開く。
  it('opens after bracket punctuation', () => {
    mount();

    act(() => latest!.refreshForView(makeView('(@foo')));

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      query: 'foo',
    });
  });

  // 【補足】ホスト独自プロバイダーが 60 件返しても、表示は ITEM_LIMIT（50 件）までに切り詰める。
  it('caps custom provider results', async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 60 }, (_, index) => ({
      id: `${index}`,
      label: `item-${index}`,
    }));
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue(items),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items).toHaveLength(50);
  });

  // 【補足】ディレクトリ一覧では先頭の「現在ディレクトリ」項目 + ファイル 50 件 = 51 件まで表示する。
  it('keeps the current directory item plus fifty file entries', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: Array.from({ length: 55 }, (_, index) => ({
        name: `file-${String(index).padStart(2, '0')}.ts`,
        kind: 'file',
        ignored: false,
      })),
      truncated: false,
    });
    mount({
      actions: { listDirectory },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items).toHaveLength(51);
    expect(latest!.state?.items[0]?.id).toBe('current:.');
    expect(latest!.state?.items[50]?.label).toBe('file-49.ts');
  });

  // 【補足】アップロード項目も先頭に付く場合は 52 件（FILE_ROOT_ITEM_LIMIT）まで許し、ファイル 50 件が削られないこと。
  it('keeps fifty file entries when the upload item is prepended', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: Array.from({ length: 55 }, (_, index) => ({
        name: `file-${String(index).padStart(2, '0')}.ts`,
        kind: 'file',
        ignored: false,
      })),
      truncated: false,
    });
    mount({
      actions: { listDirectory },
      onUploadRequest: vi.fn(),
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items).toHaveLength(52);
    expect(latest!.state?.items[0]?.id).toBe('upload-file');
    expect(latest!.state?.items[1]?.id).toBe('current:.');
    expect(latest!.state?.items[51]?.label).toBe('file-49.ts');
  });

  // 【補足】`@src/` のようなディレクトリ指定でも同様に、先頭 2 項目（アップロード・現在ディレクトリ）+ 50 件を保つ。
  it('keeps prefix items for directory queries like @src/', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: 'src',
      entries: Array.from({ length: 55 }, (_, index) => ({
        name: `file-${String(index).padStart(2, '0')}.ts`,
        kind: 'file',
        ignored: false,
      })),
      truncated: false,
    });
    mount({
      actions: { listDirectory },
      onUploadRequest: vi.fn(),
    });

    // The entry query is empty here too, so the provider prepends the same
    // two prefix items and the menu cap must grant the extra slots.
    // ここでもエントリの検索語は空なので、プロバイダーは同じ 2 つの先頭項目を付ける。
    // メニューの件数上限はその分の追加枠を認めなければならない。
    act(() => latest!.refreshForView(makeView('@src/')));
    await runDebounce();

    expect(latest!.state?.query).toBe('src/');
    expect(latest!.state?.items).toHaveLength(52);
    expect(latest!.state?.items[0]?.id).toBe('upload-file');
    expect(latest!.state?.items[1]?.id).toBe('current:src');
    expect(latest!.state?.items[51]?.label).toBe('file-49.ts');
  });

  // 【補足】globWorkspace が使えるなら `@src/` も glob 検索（`**/*[sS][rR][cC]/*`）で処理し、listDirectory は呼ばない。
  it('keeps slash queries on workspace glob search when available', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn();
    const globWorkspace = vi.fn().mockResolvedValue({
      matches: ['src/index.ts'],
    });
    mount({ actions: { listDirectory, globWorkspace } });

    act(() => latest!.refreshForView(makeView('@src/')));
    await runDebounce();

    expect(globWorkspace).toHaveBeenCalledWith(
      '**/*[sS][rR][cC]/*',
      expect.objectContaining({ maxResults: 50 }),
    );
    expect(listDirectory).not.toHaveBeenCalled();
    expect(latest!.state?.items.map((item) => item.label)).toEqual([
      'src/index.ts',
    ]);
  });

  // 【補足】ホスト独自プロバイダーの ID が組み込み（files）と衝突したら組み込みを残し、独自側の search は呼ばない。
  it('keeps built-in providers when custom provider ids collide', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const search = vi.fn().mockResolvedValue([]);
    mount({
      providers: [
        {
          id: 'files',
          label: 'Custom Files',
          search,
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers.map((provider) => provider.id)).toEqual([
      'files',
      'extensions',
      'mcp-resources',
    ]);
    expect(search).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      '[@mention] duplicate provider id="files" ignored',
    );
    error.mockRestore();
  });

  // 【補足】insertText を持たない独自項目は、label から `@snippet ` を作って挿入し、カーソルを末尾に移してメニューを閉じる。
  it('accepts a custom item by inserting its label fallback', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'item',
              label: 'snippet',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@snippet ' },
      selection: { anchor: 9 },
      scrollIntoView: true,
    });
    expect(latest!.state).toBeNull();
  });

  // 【補足】独自項目が composerTag を持つ場合、挿入テキストの範囲（末尾スペースを除く 0〜18）にインラインタグを付け、
  // serialized に挿入テキスト（末尾スペース除く）を自動で補うことを検証する。
  it('decorates custom items when they provide composer tags', async () => {
    vi.useFakeTimers();
    const inlineTagEffect = StateEffect.define<{
      from: number;
      to: number;
      tag: WebShellComposerTag;
    }>();
    const view = makeView('@');
    mount({
      view,
      createInlineTagEffect: (range) => inlineTagEffect.of(range),
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'ticket-123',
              label: 'TICKET-123',
              insertText: '@ticket:TICKET-123 ',
              composerTag: {
                id: 'ticket-123',
                kind: 'table',
                value: 'TICKET-123',
              },
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    const spec = vi.mocked(view.dispatch).mock.calls[0]?.[0];
    expect(spec).toMatchObject({
      changes: { from: 0, to: 1, insert: '@ticket:TICKET-123 ' },
      selection: { anchor: 19 },
      scrollIntoView: true,
    });
    const effect = Array.isArray(spec?.effects) ? spec.effects[0] : undefined;
    expect(effect?.is(inlineTagEffect)).toBe(true);
    expect(effect?.value).toEqual({
      from: 0,
      to: 18,
      tag: {
        id: 'ticket-123',
        kind: 'table',
        value: 'TICKET-123',
        serialized: '@ticket:TICKET-123',
      },
    });
  });

  // 【補足】insertText が空白で終わっていなければ、区切りの空白を 1 つ足して挿入する（タグ範囲には含めない）。
  it('adds a separator after custom composer tag insert text', async () => {
    vi.useFakeTimers();
    const inlineTagEffect = StateEffect.define<{
      from: number;
      to: number;
      tag: WebShellComposerTag;
    }>();
    const view = makeView('@');
    mount({
      view,
      createInlineTagEffect: (range) => inlineTagEffect.of(range),
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'ctx-1',
              label: 'ctx-1',
              insertText: '<host_context_ref id="ctx-1">',
              composerTag: {
                id: 'ctx-1',
                kind: 'table',
                value: 'ctx-1',
              },
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    const spec = vi.mocked(view.dispatch).mock.calls[0]?.[0];
    expect(spec).toMatchObject({
      changes: {
        from: 0,
        to: 1,
        insert: '<host_context_ref id="ctx-1"> ',
      },
      selection: { anchor: 30 },
      scrollIntoView: true,
    });
    const effect = Array.isArray(spec?.effects) ? spec.effects[0] : undefined;
    expect(effect?.value).toMatchObject({
      from: 0,
      to: 29,
      tag: {
        id: 'ctx-1',
        serialized: '<host_context_ref id="ctx-1">',
      },
    });
  });

  // 【補足】label から挿入文字列を作るときも制御文字（\u0001）を取り除く。
  it('sanitizes custom item label fallbacks before insertion', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'item',
              label: 'snip\u0001pet',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@snippet ' },
      selection: { anchor: 9 },
      scrollIntoView: true,
    });
  });

  // 【補足】検索語を変えて新しい検索が読み込み中の間は、表示に残っている古い候補を選んでも挿入しない
  // （ユーザーの意図と違う項目を挿入する事故を防ぐ）。
  it('does not accept stale items while a provider search is loading', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    let resolveSecond!: (items: []) => void;
    const secondSearch = new Promise<[]>((resolve) => {
      resolveSecond = resolve;
    });
    const search = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'old',
          label: 'old',
          insertText: '@old ',
        },
      ])
      .mockReturnValueOnce(secondSearch);
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search,
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => latest!.updateSearch('new'));
    await runDebounce();
    act(() => {
      expect(latest!.accept(0)).toBe(true);
    });

    expect(view.dispatch).not.toHaveBeenCalled();
    act(() => resolveSecond([]));
    await act(async () => {
      await Promise.resolve();
    });
  });

  // 【補足】選択前にエディタ内容が変わって、もう `@` メンションの位置でない場合は、挿入せずにメニューを閉じる。
  it('closes without dispatching when accept no longer targets an @ mention', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = makeView('@');
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'item',
              label: 'snippet',
              insertText: '@snippet ',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    setViewState(view, 'x', 1);
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
    warn.mockRestore();
  });

  // 【補足】ディレクトリ項目（src）を選ぶと挿入せずにそのディレクトリへ潜り、listDirectory('src') で一覧を取り直す。
  // backToCategories は親ディレクトリへ戻る動作になり（戻り値 'items' = 候補一覧レベルに留まる）、
  // ルートの一覧はキャッシュ済みなので listDirectory は合計 2 回のまま。
  it('accepts a directory item by drilling into that directory', async () => {
    vi.useFakeTimers();
    const listDirectory = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'list',
        path: '.',
        entries: [
          {
            name: 'src',
            kind: 'directory',
            ignored: false,
          },
        ],
        truncated: false,
      })
      .mockResolvedValue({
        kind: 'list',
        path: 'src',
        entries: [],
        truncated: false,
      });
    mount({ actions: { listDirectory }, view: makeView('@') });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept(1)).toBe(true);
    });
    await runDebounce();

    expect(listDirectory).toHaveBeenLastCalledWith('src', {
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      query: '',
    });
    act(() => {
      expect(latest!.backToCategories()).toBe('items');
    });
    await runDebounce();
    expect(listDirectory).toHaveBeenCalledTimes(2);
  });

  // 【補足】リソースを持つ MCP サーバー項目を選ぶと、そのサーバーのリソース一覧（itemMode: 'mcpResources'）へ潜る。
  it('accepts an MCP server item by drilling into its resources', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({ resources: [] });
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });
    await runDebounce();

    expect(loadMcpResources).toHaveBeenCalledWith('docs', {
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'docs',
    });
  });

  // 【補足】リソース読み込み操作（loadMcpResources）が無い環境では、サーバー項目を選ぶと `@mcp:docs ` を挿入する。
  // 警告ログも出さない（異常ではなく想定内の構成のため）。
  it('inserts an MCP server reference when resource loading is unavailable', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = makeView('@');
    mount({
      view,
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });
    await runDebounce();

    expect(warn).not.toHaveBeenCalled();
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@mcp:docs ' },
      selection: { anchor: 10 },
      scrollIntoView: true,
    });
    warn.mockRestore();
  });

  // 【補足】リソースが 0 件（ツールだけを提供する）MCP サーバーは、潜らずにサーバー参照 `@mcp:tools ` として挿入する。
  it('accepts a tools-only MCP server item as a server reference', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    mount({
      view,
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'tools',
              disabled: false,
              resourceCount: 0,
            },
          ],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@mcp:tools ' },
      selection: { anchor: 11 },
      scrollIntoView: true,
    });
  });

  // 【補足】リソース一覧から backToCategories で戻ると、プロバイダー一覧ではなく MCP サーバー一覧（itemMode: 'mcpServers'）に戻る。
  it('backs from MCP resources to the MCP server list', async () => {
    vi.useFakeTimers();
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources: vi.fn().mockResolvedValue({
          resources: [{ uri: 'res://doc', name: 'Doc' }],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => latest!.accept(0));
    await runDebounce();
    act(() => {
      expect(latest!.backToCategories()).toBe('items');
    });

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpServers',
      mcpServerName: undefined,
      items: [],
    });
  });

  // 【補足】メニューは `@`（別の view）で開いたが、実際のエディタ（view）の文書が空で記録済みの位置（from/to）が
  // もう有効でない場合、挿入せずにメニューを閉じる（範囲外への書き込み防止）。
  it('closes without dispatching when accept uses stale document positions', async () => {
    vi.useFakeTimers();
    const view = makeView('');
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'item',
              label: 'snippet',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  // 【補足】`../secret` のような親ディレクトリ指定は正規化され、ワークスペースのルート（'.'）より外を一覧しない
  // （パストラバーサル（path traversal）対策）。
  it('normalizes parent directory segments before listing files', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [],
      truncated: false,
    });
    mount({ actions: { listDirectory } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    act(() => latest!.updateSearch('../secret'));
    await runDebounce();

    expect(listDirectory).toHaveBeenCalledWith('.', {
      signal: expect.any(AbortSignal),
    });
  });

  // 【補足】検索語中の glob 特殊文字（* ?）はエスケープしてリテラルとして検索する。
  it('escapes glob metacharacters in workspace file search', async () => {
    vi.useFakeTimers();
    const globWorkspace = vi.fn().mockResolvedValue({ matches: [] });
    mount({ actions: { globWorkspace } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    act(() => latest!.updateSearch('foo*bar?'));
    await runDebounce();

    expect(globWorkspace).toHaveBeenCalledWith(
      '**/*[fF][oO][oO]\\*[bB][aA][rR]\\?*',
      {
        maxResults: 50,
        signal: expect.any(AbortSignal),
      },
    );
  });

  // 【補足】先頭の `./` を除き、`\ `（エスケープされた空白）を空白に戻し、extglob 演算子 `+(...)` もリテラル化する。
  it('normalizes escaped paths and literalizes extglob operators', async () => {
    vi.useFakeTimers();
    const globWorkspace = vi.fn().mockResolvedValue({ matches: [] });
    mount({ actions: { globWorkspace } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    act(() => latest!.updateSearch('./foo\\ bar+(test)'));
    await runDebounce();

    expect(globWorkspace).toHaveBeenCalledWith(
      '**/*[fF][oO][oO] [bB][aA][rR]\\+\\([tT][eE][sS][tT]\\)*',
      { maxResults: 50, signal: expect.any(AbortSignal) },
    );
  });

  // 【補足】listDirectory が失敗しても、メニューは読み込み中のまま固まらず空の一覧になり、警告ログを出す。
  it('recovers from file provider list failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const listDirectory = vi.fn().mockRejectedValue(new Error('boom'));
    mount({ actions: { listDirectory } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      loading: false,
      items: [],
    });
    expect(warn).toHaveBeenCalledWith(
      'Failed to load @ file suggestions',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】glob 検索が失敗した場合も同様に、空の一覧 + 警告ログで回復する。
  it('recovers from fallback file glob failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const globWorkspace = vi.fn().mockRejectedValue(new Error('boom'));
    mount({ actions: { globWorkspace } });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      loading: false,
      items: [],
    });
    expect(warn).toHaveBeenCalledWith(
      'Failed to load @ file suggestions',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】ホスト独自項目の表示用テキスト（label/description/detail/iconTooltip）から ANSI・BiDi 制御文字を除去する。
  // icon（data URL）は表示テキストではないので改行を含んでもそのまま保持する。
  it('sanitizes custom provider item display text', async () => {
    vi.useFakeTimers();
    const dataIcon = 'data:image/png;base64,a\nb';
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'custom-item',
              label: '\u001b[31mName\u001b[0m\u202E',
              description: 'Desc\u202E',
              detail: 'Detail\u202E',
              icon: dataIcon,
              iconTooltip: 'Tip\u202E',
              composerTag: {
                id: 'tag',
                icon: dataIcon,
              },
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items[0]).toMatchObject({
      label: 'Name',
      description: 'Desc',
      detail: 'Detail',
      icon: dataIcon,
      iconTooltip: 'Tip',
      composerTag: {
        id: 'tag',
        icon: dataIcon,
      },
    });
  });

  // 【補足】ホスト独自項目が kind: 'directory' を名乗っても、ファイルシステムを辿れる項目としては扱わず 'insert' に変え、
  // targetPath も捨てる（外部プロバイダーに任意のパスを閲覧させない）。
  it('does not allow custom items to masquerade as navigable directories', async () => {
    vi.useFakeTimers();
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'custom-item',
              label: 'Custom item',
              kind: 'directory',
              targetPath: 'src',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items[0]).toMatchObject({
      label: 'Custom item',
      kind: 'insert',
    });
    expect(latest!.state?.items[0]?.targetPath).toBeUndefined();
  });

  // 【補足】プロバイダー一覧に表示する独自プロバイダーのラベル・説明も同様にサニタイズする。
  it('sanitizes custom provider category display text', () => {
    mount({
      providers: [
        {
          id: 'custom',
          label: '\u001b[31mCustom\u001b[0m\u202E',
          description: 'Desc\u202E',
          order: 0,
          search: vi.fn().mockResolvedValue([]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));

    expect(latest!.state?.providers[0]).toMatchObject({
      label: 'Custom',
      description: 'Desc',
    });
  });

  // 【補足】挿入テキストからも ANSI・BiDi・制御文字（U+0085 など）を除去する。日本語など通常の文字は残す。
  it('strips unsafe controls from custom provider insert text', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    mount({
      view,
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'custom-item',
              label: 'Name',
              insertText: '@\u001b[31mName\u001b[0m\u202E\u0085中文 ',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@Name中文 ' },
      selection: { anchor: 8 },
      scrollIntoView: true,
    });
  });

  // 【補足】ラベルがサニタイズで空になった場合は、項目 ID（safe-id）を代わりの表示名にする。
  it('uses a safe label fallback when display text strips to empty', async () => {
    vi.useFakeTimers();
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            {
              id: 'safe-id',
              label: '\u202E',
            },
          ]),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items[0]?.label).toBe('safe-id');
  });

  // 【補足】select(index) は範囲内なら選択位置を変えて true、範囲外や負の値、メニューが閉じているときは false。
  // プロバイダー一覧・候補一覧の両方のレベルで確認する。
  it('selects valid indices and rejects out-of-range indices', async () => {
    vi.useFakeTimers();
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          search: vi.fn().mockResolvedValue([
            { id: 'first', label: 'First' },
            { id: 'second', label: 'Second' },
          ]),
        },
      ],
    });

    expect(latest!.select(0)).toBe(false);
    act(() => latest!.refreshForView(makeView('@')));
    act(() => {
      expect(latest!.select(-1)).toBe(false);
      expect(latest!.select(99)).toBe(false);
      expect(latest!.select(1)).toBe(true);
    });
    expect(latest!.state?.selectedIndex).toBe(1);

    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.select(1)).toBe(true);
    });
    expect(latest!.state?.selectedIndex).toBe(1);
  });

  // 【補足】タブ付きプロバイダーでは、最初に有効なタブ（open）で検索し、tabId を search に渡す。
  // 無効なタブは選べず（false）、同じタブの再選択は true だが再検索しない。別タブを選ぶと loading になり再検索する。
  it('selects enabled provider tabs and ignores disabled or same-tab choices', async () => {
    vi.useFakeTimers();
    const search = vi.fn(({ tabId }) =>
      Promise.resolve([{ id: tabId ?? 'none', label: tabId ?? 'none' }]),
    );
    mount({
      providers: [
        {
          id: 'custom',
          label: 'Custom',
          order: 0,
          tabs: [
            { id: 'open', label: 'Open' },
            { id: 'disabled', label: 'Disabled', disabled: true },
            { id: 'all', label: 'All' },
          ],
          search,
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: '', tabId: 'open' }),
    );
    expect(latest!.state).toMatchObject({
      selectedTabId: 'open',
      items: [expect.objectContaining({ id: 'open' })],
    });

    act(() => {
      expect(latest!.selectTab('disabled')).toBe(false);
      expect(latest!.selectTab('open')).toBe(true);
    });

    expect(search).toHaveBeenCalledTimes(1);
    expect(latest!.state?.selectedTabId).toBe('open');

    act(() => {
      expect(latest!.selectTab('all')).toBe(true);
    });
    expect(latest!.state).toMatchObject({
      selectedTabId: 'all',
      loading: true,
    });
    await runDebounce();

    expect(search).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: '', tabId: 'all' }),
    );
    expect(latest!.state?.items[0]?.id).toBe('all');
  });

  // 【補足】検索語で絞り込んだときは「現在ディレクトリ」項目を出さず、最初に一致したファイルが既定の選択になる。
  it('prefers the first matching file over the current-directory item', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'README.md',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory }, view });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => latest!.updateSearch('read'));
    await runDebounce();

    expect(latest!.state?.items[0]?.label).toBe('README.md');
    act(() => {
      expect(latest!.accept()).toBe(true);
    });
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@README.md ' },
      selection: { anchor: 11 },
      scrollIntoView: true,
    });
  });

  // 【補足】ファイル名に含まれる BiDi・制御文字は、挿入するパスからも除去する（index 0 は現在ディレクトリ項目なので 1 を選ぶ）。
  it('strips unsafe controls from file insert paths', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'safe\u202E\u0085中文.md',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory }, view });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept(1)).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@safe中文.md ' },
      selection: { anchor: 11 },
      scrollIntoView: true,
    });
  });

  // 【補足】ファイル名中の空白・括弧・# ・+ はバックスラッシュでエスケープして挿入する。送信時に `@参照` を解析する
  // パーサーがこれらを区切り文字と誤認し、参照が途中で切れるのを防ぐため。
  it('escapes parser delimiters in file insert paths', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'space name(1)#plus+.md',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory }, view });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept(1)).toBe(true);
    });

    const expectedInsert = '@space\\ name\\(1\\)\\#plus\\+.md ';
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: expectedInsert },
      selection: { anchor: expectedInsert.length },
      scrollIntoView: true,
    });
  });

  // 【補足】ファイル名中の `@` もエスケープする（`\@`）。エスケープしないと新しいメンションの開始と誤認される。
  it('escapes @ characters in file insert paths', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'user@example.ts',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory }, view });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept(1)).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@user\\@example.ts ' },
      selection: { anchor: 18 },
      scrollIntoView: true,
    });
  });

  // 【補足】`ext:config.json` のような名前は `ext:` が拡張機能の接頭辞と衝突するので、`:` をエスケープして挿入する。
  it('escapes provider-prefix delimiters in file insert paths', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'ext:config.json',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory }, view });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept(1)).toBe(true);
    });

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: '@ext\\:config.json ' },
      selection: { anchor: 18 },
      scrollIntoView: true,
    });
  });

  // 【補足】エスケープ済みの参照をエディタで編集し直すときは、エスケープを外した実ファイル名で検索・表示する
  // （挿入時のエスケープと対になる逆変換の検証）。
  it('unescapes parser delimiters when reopening a file mention', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'space name(1)#plus+.md',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory } });

    act(() =>
      latest!.refreshForView(makeView('@space\\ name\\(1\\)\\#plus\\+.md')),
    );
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      items: [expect.objectContaining({ label: 'space name(1)#plus+.md' })],
    });
  });

  // 【補足】`@ext\:config.json` は拡張機能参照ではなくファイル参照として開き直す。
  it('reopens escaped provider-prefix file mentions as files', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'ext:config.json',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({ actions: { listDirectory } });

    act(() => latest!.refreshForView(makeView('@ext\\:config.json')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      items: [expect.objectContaining({ label: 'ext:config.json' })],
    });
  });

  // 【補足】MCP リソースは `@<サーバー>:<URI> ` の形で挿入し、URI 中の : ? = & + 空白 @ などをエスケープする。
  it('inserts MCP resources with parser-safe escaping', async () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const loadMcpResources = vi.fn().mockResolvedValue({
      resources: [
        {
          uri: 'res://doc?version=1&tag=a+b path@x.',
          name: 'Doc',
        },
      ],
    });
    mount({
      view,
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => latest!.accept(0));
    await runDebounce();
    act(() => {
      expect(latest!.accept()).toBe(true);
    });

    const expectedInsert =
      '@docs\\:res\\://doc\\?version\\=1\\&tag\\=a\\+b\\ path\\@x. ';
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: {
        from: 0,
        to: 1,
        insert: expectedInsert,
      },
      selection: { anchor: expectedInsert.length },
      scrollIntoView: true,
    });
  });

  // 【補足】リソースの説明に使う MIME タイプからも BiDi 制御文字を除去する。
  it('sanitizes MCP resource mime type fallbacks', async () => {
    vi.useFakeTimers();
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources: vi.fn().mockResolvedValue({
          resources: [
            {
              uri: 'res://doc',
              name: 'Doc',
              mimeType: 'text/plain\u202E',
            },
          ],
        }),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => latest!.accept());
    await runDebounce();

    expect(latest!.state?.items[0]?.description).toBe('text/plain');
  });

  // 【補足】リソース読み込みが失敗しても、リソース一覧モードのまま空の一覧になり警告ログを出す（固まらない）。
  it('recovers from MCP resource load failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources: vi.fn().mockRejectedValue(new Error('boom')),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => latest!.accept());
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'docs',
      loading: false,
      items: [],
    });
    expect(warn).toHaveBeenCalledWith(
      'Failed to load @ MCP resources',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】サーバー名自体に `:` を含む（my:server）場合でも、直前に選んだサーバー名を手掛かりに
  // `@my\:server\:res\://doc` をそのサーバーのリソース参照として正しく解釈し直す。
  it('reopens MCP resources with the last selected colon-containing server name', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({ resources: [] });
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'my:server',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => latest!.accept());
    await runDebounce();
    act(() => latest!.refreshForView(makeView('@my\\:server\\:res\\://doc')));
    await runDebounce();

    expect(loadMcpResources).toHaveBeenLastCalledWith('my:server', {
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'my:server',
      query: '',
    });
  });

  // 【補足】エディタ上のエスケープ済みテキスト（`@docs\:res\://two`）を解釈して、リソースの検索語 'res://two' に反映する。
  // close({ preserveProviderSelection: true }) は「閉じるが選択中プロバイダーは覚えておく」オプション。
  it('updates MCP resource search from escaped editor text', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({
      resources: [
        { uri: 'res://one', name: 'One' },
        { uri: 'res://two', name: 'Two' },
      ],
    });
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 2,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => latest!.accept());
    await runDebounce();
    act(() => latest!.close({ preserveProviderSelection: true }));
    act(() => latest!.refreshForView(makeView('@docs\\:')));
    await runDebounce();
    act(() => latest!.refreshForView(makeView('@docs\\:res\\://two')));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'docs',
      query: 'res://two',
      items: [expect.objectContaining({ label: 'Two' })],
    });
    expect(loadMcpResources).toHaveBeenLastCalledWith('docs', {
      signal: expect.any(AbortSignal),
    });
  });

  // 【補足】MCP サーバー名が 'ext'（拡張機能の接頭辞と同じ）でも、直前にそのサーバーを選んでいれば
  // `@ext:resource` を拡張機能ではなく MCP リソース検索として扱う。
  it('prefers the selected MCP server name over generic provider prefixes', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({ resources: [] });
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'ext',
              disabled: false,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => latest!.accept());
    await runDebounce();
    act(() => latest!.closeIfOpen());
    act(() => latest!.refreshForView(makeView('@ext:resource')));
    await runDebounce();

    expect(loadMcpResources).toHaveBeenLastCalledWith('ext', {
      signal: expect.any(AbortSignal),
    });
    expect(latest!.state).toMatchObject({
      selectedProviderId: 'mcp-resources',
      itemMode: 'mcpResources',
      mcpServerName: 'ext',
      query: 'resource',
    });
  });

  // 【補足】無効化された MCP サーバーの参照 `@docs:res://doc` を開き直しても、リソースは読み込まない
  // （サーバーの実在・有効性を確認してからでないと読まない）。結果的にファイル検索へフォールバックする。
  it('does not load resources when reopening a disabled MCP server ref', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({
      resources: [{ uri: 'res://doc', name: 'Doc' }],
    });
    mount({
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: true,
              resourceCount: 1,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    act(() => latest!.close());
    act(() => latest!.refreshForView(makeView('@docs:res://doc')));
    await runDebounce();

    expect(loadMcpResources).not.toHaveBeenCalled();
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'files',
      itemMode: 'default',
      items: [],
      loading: false,
    });
  });

  // 【補足】ホスト独自プロバイダーの search が reject しても空の一覧で回復する。警告ログでは検索語を
  // `<redacted>` に伏せる（ユーザーの入力内容をログに残さないため）。
  it('recovers from provider search failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mount({
      providers: [
        {
          id: 'broken',
          label: 'Broken',
          search: vi.fn().mockRejectedValue(new Error('boom')),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      loading: false,
      items: [],
    });
    expect(warn).toHaveBeenCalledWith(
      '[@mention] provider="broken" query=<redacted> failed',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】組み込みの拡張機能プロバイダーの読み込み失敗でも同様に回復する。
  it('recovers from built-in provider search failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mount({
      actions: {
        loadExtensionsStatus: vi.fn().mockRejectedValue(new Error('boom')),
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(1));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'extensions',
      loading: false,
      items: [],
    });
    expect(warn).toHaveBeenCalledWith(
      'Failed to load @ extension suggestions',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】search が Promise を返さず同期的に例外を投げても、メニュー全体が壊れず回復する。
  it('recovers from synchronous provider search failures', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mount({
      providers: [
        {
          id: 'broken',
          label: 'Broken',
          search: vi.fn(() => {
            throw new Error('boom');
          }),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      loading: false,
      items: [],
    });
    expect(warn).toHaveBeenCalledWith(
      '[@mention] provider="broken" query=<redacted> failed',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】古い検索（検索語 ''）の応答が新しい検索（'n'）の後に届いても、新しい結果を上書きしない（requestId での保護）。
  it('discards stale provider responses', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (items: []) => void;
    const first = new Promise<[]>((resolve) => {
      resolveFirst = resolve;
    });
    const search = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce([{ id: 'new', label: 'newer' }]);
    mount({
      providers: [{ id: 'custom', label: 'Custom', search }],
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    act(() => latest!.updateSearch('n'));
    await runDebounce();
    await act(async () => {
      resolveFirst([]);
      await Promise.resolve();
    });

    expect(latest!.state?.items).toEqual([
      expect.objectContaining({ id: 'new', label: 'newer' }),
    ]);
  });

  // 【補足】パネルの検索欄でリソースを絞り込むときは、読み込み済みのリソース一覧をフィルタするだけで再読み込みしない。
  it('updates MCP resource search from the item search box', async () => {
    vi.useFakeTimers();
    const loadMcpResources = vi.fn().mockResolvedValue({
      resources: [
        { uri: 'res://one', name: 'One' },
        { uri: 'res://two', name: 'Two' },
      ],
    });
    mount({
      view: makeView('@'),
      actions: {
        loadMcpStatus: vi.fn().mockResolvedValue({
          servers: [
            {
              kind: 'mcp_server',
              name: 'docs',
              disabled: false,
              resourceCount: 2,
            },
          ],
        }),
        loadMcpResources,
      },
    });

    act(() => latest!.refreshForView(makeView('@')));
    act(() => latest!.enterCategory(2));
    await runDebounce();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => latest!.accept(0));
    await runDebounce();
    act(() => latest!.updateSearch('two'));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      itemMode: 'mcpResources',
      query: 'two',
      items: [expect.objectContaining({ label: 'Two' })],
    });
    expect(loadMcpResources).toHaveBeenCalledTimes(1);
  });

  // 【補足】カーソルが参照の途中（`@it|em`）に移動したら、前の状態を使い回さず、カーソルまでの範囲（to: 3）と
  // 検索語（'it'）で状態を作り直す。
  it('does not reuse an items-level panel after the cursor moves inside the reference', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [
        {
          name: 'item',
          kind: 'file',
          ignored: false,
        },
      ],
      truncated: false,
    });
    mount({
      actions: { listDirectory },
    });

    act(() => latest!.refreshForView(makeView('@item')));
    await runDebounce();
    act(() => latest!.refreshForView(makeViewAt('@item', 3)));
    await runDebounce();

    expect(latest!.state).toMatchObject({
      level: 'items',
      from: 0,
      to: 3,
      query: 'it',
    });
  });
});

// 【補足】中断（abort）された要求とキャッシュの「所有権」に関するテスト群。古い要求の後始末が、
// 後から作られた新しい要求のキャッシュや表示結果を壊さないことを検証する（useAtMentionSources.ts の getCached 参照）。
describe('cancelled @-mention cache ownership', () => {
  // 【補足】入力 `@pac` → `@pack` で 1 回目のディレクトリ取得が中断（abort）され、その AbortError が遅れて届くケース。
  // 1. 2 回目の取得結果（package.json）が残り、古い失敗で一覧が消えたり読み込み中に戻ったりしない。
  // 2. 古い要求の後始末が新しいキャッシュを消さないので、`@packa` ではキャッシュを再利用し取得は 2 回のまま。
  it('keeps the latest directory query when an older abort settles late', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let firstSignal!: AbortSignal;
    const firstRequest = Promise.withResolvers<DirectoryListing>();
    const listDirectory = vi
      .fn<ListDirectory>()
      .mockImplementationOnce((_path, options) => {
        firstSignal = options!.signal!;
        return firstRequest.promise;
      })
      .mockResolvedValue({
        kind: 'list',
        path: '.',
        truncated: false,
        entries: [{ name: 'package.json', kind: 'file', ignored: false }],
      });
    try {
      mount({ actions: { listDirectory } });
      act(() => latest!.refreshForView(makeView('@pac')));
      await runDebounce();
      act(() => latest!.refreshForView(makeView('@pack')));
      await runDebounce();
      expect(firstSignal.aborted).toBe(true);
      await act(async () => {
        firstRequest.reject(new DOMException('aborted', 'AbortError'));
      });
      expect(latest!.state?.items.map((item) => item.label)).toEqual([
        'package.json',
      ]);
      expect(listDirectory).toHaveBeenCalledTimes(2);
      act(() => latest!.refreshForView(makeView('@packa')));
      await runDebounce();
      expect(latest!.state?.items.map((item) => item.label)).toEqual([
        'package.json',
      ]);
      expect(listDirectory).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  // 【補足】MCP リソースでも同様に、中断された古い読み込みの遅延 reject が最新の結果とキャッシュを壊さないことを検証する。
  it('keeps the latest MCP filter when an older abort settles late', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let firstSignal!: AbortSignal;
    const firstRequest = Promise.withResolvers<McpResources>();
    const loadMcpResources = vi
      .fn<LoadMcpResources>()
      .mockImplementationOnce((_server, options) => {
        firstSignal = options!.signal!;
        return firstRequest.promise;
      })
      .mockResolvedValue({ resources: [{ uri: 'res://two', name: 'Two' }] });
    try {
      mount({
        view: makeView('@'),
        actions: {
          loadMcpStatus: vi.fn().mockResolvedValue({
            servers: [
              {
                kind: 'mcp_server',
                name: 'docs',
                disabled: false,
                resourceCount: 1,
              },
            ],
          }),
          loadMcpResources,
        },
      });
      act(() => latest!.refreshForView(makeView('@')));
      act(() => latest!.enterCategory(2));
      await runDebounce();
      act(() => latest!.accept(0));
      await runDebounce();
      act(() => latest!.updateSearch('two'));
      await runDebounce();
      expect(firstSignal.aborted).toBe(true);
      await act(async () => {
        firstRequest.reject(new DOMException('aborted', 'AbortError'));
      });
      expect(latest!.state?.items.map((item) => item.label)).toEqual(['Two']);
      expect(loadMcpResources).toHaveBeenCalledTimes(2);
      act(() => latest!.updateSearch('tw'));
      await runDebounce();
      expect(latest!.state?.items.map((item) => item.label)).toEqual(['Two']);
      expect(loadMcpResources).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
