// 【補足】このファイルの役割: 成果物パネル（ArtifactPanel.tsx）の「ファイル」タブに表示する、
// ワークスペースのファイルブラウザー。ファイルツリー（右側）と、選択したファイルのプレビュー（左側）を分割表示する。
// 主な機能:
// - ディレクトリを展開したときだけ中身を遅延読み込み（actions.listDirectory）し、ツリーへ追加する。
// - ツリー描画は外部ライブラリ @pierre/trees の FileTree（Shadow DOM 内に描画・仮想スクロール対応）を使う。
// - 右クリック／ボタンのコンテキストメニュー（プレビュー・参照・パスのコピー・ダウンロード・削除・新規作成）。
// - ドラッグ＆ドロップによるファイルアップロード（useFileUpload）と進捗表示。
// - 絞り込み検索、ツリー／プレビューのリサイズ可能な分割表示（react-resizable-panels）。
// ワークスペース操作（actions）は artifact-workspace-target.ts で解決され、権限が無い操作は undefined になる。
// ArtifactPanel.tsx から <WorkspaceFileBrowser ... renderPreview={...} /> として使われる。

import { formatFileName } from './file-name-display';
import { safeDisplayText } from '../../hooks/useAtMentionSources';
import { usePanelRef } from 'react-resizable-panels';
import { FileTree, type ContextMenuOpenContext } from '@pierre/trees';
import {
  Code2Icon,
  EyeIcon,
  FolderIcon,
  RotateCwIcon,
  StickyNotePlusIcon,
  FolderPlusIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type DragEvent,
} from 'react';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useWebShellCustomization } from '../../customization';
import { useFileUpload } from '../../hooks/useFileUpload';
import type { DaemonDirectoryEntry } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';
import { Button } from '../ui/button';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '../ui/alert-dialog';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '../ui/dialog';
import { Label } from '../ui/label';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '../ui/dropdown-menu';
import {
  downloadWorkspaceFile,
  getImageMimeTypeFromPath,
  isExcelFile,
  isDocxFile,
  isPdfArtifact,
} from './artifactUtils';
import { writeClipboardText } from '../../utils/clipboard';
import { Input } from '../ui/input';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '../ui/resizable';
import styles from './WorkspaceFileBrowser.module.css';

// 【補足】読み込み済みディレクトリごとの状態。ツリーの下に「空」「件数上限で切り詰め」「エラー（再試行）」を
// 通知として表示するのに使う。path は '' がワークスペースのルート。
interface DirectoryState {
  path: string;
  error?: string;
  empty?: boolean;
  truncated?: boolean;
}

// 【補足】props:
// - workspaceCwd: ワークスペースの絶対パス（絶対パスのコピーや表示に使う）。
// - actions: ワークスペースのファイル操作群（読み取り・作成・削除・アップロード等。権限に応じて一部欠ける）。
// - onOpenPreview: プレビュー用のタブで開く。onReferenceFile: チャット入力にファイル参照を挿入する。
// - renderPreview: 選択ファイルのプレビュー描画を親に委ねる（source は「ソース表示」か、version は再読み込み番号）。
interface WorkspaceFileBrowserProps {
  workspaceCwd: string;
  actions: ArtifactWorkspaceActions;
  onOpenPreview: (path: string) => void;
  onReferenceFile?: (path: string) => void;
  renderPreview: (path: string, source: boolean, version: number) => ReactNode;
}

// 【補足】'a/b/c'（末尾スラッシュ可）から親ディレクトリ 'a/b' を返す。ルート直下なら ''。
function parentDirectory(path: string): string {
  const normalized = path.replace(/\/$/, '');
  return normalized.slice(0, Math.max(0, normalized.lastIndexOf('/')));
}

export function WorkspaceFileBrowser({
  workspaceCwd,
  actions,
  renderPreview,
  onOpenPreview,
  onReferenceFile,
}: WorkspaceFileBrowserProps) {
  const { t } = useI18n();
  const theme = useTheme();
  const workspace = useWorkspace();
  const { fileUploadEnabled } = useWebShellCustomization();
  // 【補足】アップロード機能は「ホストのカスタマイズで無効化されていない」かつ「権限がある」ときだけ有効。
  // 上限サイズは daemon が広告する値を優先し、無ければ 50 MiB。targetKey はワークスペースや可否が変わったら
  // アップロード状態をリセットするためのキー（hooks/useFileUpload.ts 参照）。
  const uploadClient = useMemo(
    () =>
      fileUploadEnabled !== false && actions.uploadWorkspaceFile
        ? { uploadWorkspaceFile: actions.uploadWorkspaceFile }
        : undefined,
    [actions, fileUploadEnabled],
  );
  const maxUploadBytes =
    workspace.capabilities?.limits?.maxWorkspaceFileUploadBytes ??
    50 * 1024 * 1024;
  const { uploads, isBusy, uploadFiles, removeUpload } = useFileUpload({
    client: uploadClient,
    maxBytes: maxUploadBytes,
    targetKey: `${workspaceCwd}:${uploadClient ? 'enabled' : 'disabled'}`,
  });
  // 【補足】以下は多数の ref/state。ref（useRef）は再描画を起こさない可変の入れ物で、Java のフィールドに近い。
  // - progressRef / previousDoneRef: アップロード全体の進捗計算用。
  // - uploadedRef / createdRef / deletedRef / retryRef: ツリー構築エフェクト内のクロージャ（内部の Map を
  //   参照する関数）を、エフェクト外のイベントハンドラから呼ぶための差し込み口。
  // - lifetimeRef: ツリーの「世代」を表すトークン。非同期処理の完了時に世代が変わっていたら結果を捨てる。
  // - treeRef: FileTree インスタンス。dialogRestoreFocusRef: ダイアログを閉じた後のフォーカス復帰処理。
  const progressRef = useRef(
    new Map<string, { size: number; progress: number }>(),
  );
  const previousDoneRef = useRef(new Set<string>());
  const [dropDirectory, setDropDirectory] = useState<string>();
  const uploadedRef = useRef<((path: string) => void) | undefined>(undefined);
  const treePanelRef = usePanelRef();
  const contentPanelRef = usePanelRef();
  const hostRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const restoreFilterFocusRef = useRef(false);
  const treeLabelRef = useRef(t('files.title'));
  treeLabelRef.current = t('files.title');
  const treeRef = useRef<FileTree | undefined>(undefined);
  const nameInputId = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const transferMenuFocusRef = useRef(false);
  const dialogRestoreFocusRef = useRef<(() => void) | undefined>(undefined);
  const createdRef = useRef<
    ((path: string, kind: 'file' | 'directory') => void) | undefined
  >(undefined);
  const [createTarget, setCreateTarget] = useState<{
    parent: string;
    kind: 'file' | 'directory';
  }>();
  const deletedRef = useRef<((path: string) => void) | undefined>(undefined);
  const [deletePath, setDeletePath] = useState<string>();
  const [deleteKind, setDeleteKind] = useState<'file' | 'directory'>('file');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  const [createName, setCreateName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const retryRef = useRef<((path: string) => void) | undefined>(undefined);
  const [selectedPath, setSelectedPath] = useState<string>();
  const hasPreview = selectedPath !== undefined;
  const [source, setSource] = useState(false);
  const [treeVisible, setTreeVisible] = useState(true);
  const [filter, setFilter] = useState('');
  const [noMatches, setNoMatches] = useState(false);
  const [version, setVersion] = useState(0);
  const [directories, setDirectories] = useState<DirectoryState[]>([]);
  const [menu, setMenu] = useState<{
    path: string;
    kind: DaemonDirectoryEntry['kind'];
    context: ContextMenuOpenContext;
  }>();
  const [actionError, setActionError] = useState<string>();
  const lifetimeRef = useRef<object | undefined>(undefined);
  // Pierre restores focus synchronously and can reenter Radix dismissal.
  // Pierre（FileTree）はフォーカスを同期的に復元するため、Radix のメニューを閉じる処理に再入し得る。
  // 【補足】そのため「閉じ処理中」フラグで二重に閉じる処理を防いでいる。
  const closingMenuRef = useRef(false);

  useEffect(() => {
    // Wait for the group to register the nonzero preview constraints.
    // パネルグループが（プレビュー表示時の）0 でないサイズ制約を登録するのを待つ。
    // 【補足】プレビューの有無に応じて、次フレームでプレビュー 70% / ツリー 100% にリサイズする。
    const frame = requestAnimationFrame(() => {
      if (hasPreview) contentPanelRef.current?.resize('70%');
      else treePanelRef.current?.resize('100%');
    });
    return () => cancelAnimationFrame(frame);
  }, [hasPreview, contentPanelRef, treePanelRef]);

  // 【補足】プレビューを閉じた後、絞り込み入力欄にフォーカスを戻す（閉じるボタンで要求された場合のみ）。
  useEffect(() => {
    if (hasPreview || !treeVisible || !restoreFilterFocusRef.current) return;
    restoreFilterFocusRef.current = false;
    const frame = requestAnimationFrame(() => {
      filterRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [hasPreview, treeVisible]);

  // 【補足】ファイルツリー本体の構築エフェクト（actions か version＝再読み込み番号が変わるたびに作り直す）。
  // 処理の流れ:
  // 1. 世代トークン（lifetime）を作り、メニュー・ダイアログの状態をリセットする。
  // 2. FileTree を生成してホスト要素に描画する。ツリー内のパスはディレクトリなら末尾 '/' 付き。
  // 3. load(path): ディレクトリの一覧を取得し、未登録の子をツリーへ一括追加する（キャッシュ済みなら何もしない）。
  // 4. ツリーの状態変化を購読し、展開されたディレクトリの中身を load する（遅延読み込み）。
  // 5. 作成・削除・アップロード完了時にツリーとキャッシュを局所的に更新する関数を ref に登録する。
  // 6. ルート（''）を読み込む。クリーンアップで購読解除・ツリー破棄・ref の解除を行う。
  // 内部の Map: entries（パス → エントリ）、cache（ディレクトリ状態）、loads（進行中リクエスト識別）、
  // createdEntries（作成済みだが一覧にまだ出ないもの）、deletedPaths（削除済みで一覧から除外するもの）。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let disposed = false;
    const lifetime = {};
    lifetimeRef.current = lifetime;
    setMenu(undefined);
    setCreateTarget(undefined);
    setCreating(false);
    setDeletePath(undefined);
    setDeleting(false);
    const deletedPaths = new Set<string>();
    const loads = new Map<string, object>();
    const createdEntries = new Map<string, DaemonDirectoryEntry>();
    const entries = new Map<string, DaemonDirectoryEntry>();
    const cache = new Map<string, DirectoryState>();
    const hasDirectoryActions = Boolean(
      actions.createFile || actions.createDirectory || actions.deleteDirectory,
    );
    const tree = new FileTree({
      paths: [],
      initialExpansion: 'closed',
      flattenEmptyDirectories: false,
      icons: 'complete',
      formatItemName: formatFileName,
      unsafeCSS: `
        [data-file-tree-virtualized-scroll] { overflow: auto; }
        [data-file-tree-virtualized-list] {
          width: max-content;
          min-width: 100%;
        }
        [data-item-section="content"] {
          min-width: max-content;
          flex-shrink: 0;
        }
        [data-item-section="spacing"] { flex-shrink: 0; }
        [data-truncate-content] { white-space: pre; }
      `,
      // The host supplies the visible filter instead of Pierre's search input.
      // Pierre 組み込みの検索入力ではなく、ホスト側（このコンポーネント）が表示上の絞り込み欄を提供する。
      // 【補足】unsafeCSS は Shadow DOM 内に注入する CSS で、長いファイル名を折り返さず横スクロールさせる。
      // contextMenu.onOpen では、ファイル・シンボリックリンク、または操作可能なディレクトリのときだけ
      // 自前のメニュー（下の DropdownMenu）を開く。
      search: false,
      searchFakeFocus: true,
      searchBlurBehavior: 'retain',
      fileTreeSearchMode: 'hide-non-matches',
      composition: {
        contextMenu: {
          triggerMode: hasDirectoryActions ? 'both' : 'right-click',
          buttonVisibility: 'when-needed',
          onOpen(item, context) {
            const entry = entries.get(item.path);
            if (
              entry &&
              (entry.kind === 'file' ||
                entry.kind === 'symlink' ||
                (entry.kind === 'directory' && hasDirectoryActions))
            ) {
              closingMenuRef.current = false;
              transferMenuFocusRef.current = false;
              setActionError(undefined);
              setMenu({ path: item.path, kind: entry.kind, context });
            } else {
              context.close();
            }
          },
          onClose() {
            closingMenuRef.current = true;
            if (!disposed) setMenu(undefined);
          },
        },
      },
      onSearchChange(value) {
        // Selection and Escape close search; normalized queries must not edit input.
        // 選択や Escape で検索は閉じる。正規化されたクエリで入力欄の文字を書き換えてはならない。
        // 【補足】そのため null（検索終了）のときだけ絞り込み文字列を空にする。
        if (value === null) setFilter('');
      },
      onSelectionChange(paths) {
        const path = paths.at(-1);
        const entry = path ? entries.get(path) : undefined;
        if (path && (entry?.kind === 'file' || entry?.kind === 'symlink')) {
          setSelectedPath(path);
          setSource(false);
        }
      },
    });
    // 【補足】ツリーを描画し、Shadow DOM 内の role="tree" 要素に aria-label を付ける。
    // FileTree が DOM を作り直すことがあるため、MutationObserver で変化を監視して付け直す。
    treeRef.current = tree;
    setDirectories([]);
    setNoMatches(false);
    tree.render({ fileTreeContainer: host });
    const shadow = tree.getFileTreeContainer()?.shadowRoot;
    const labelTree = () =>
      shadow
        ?.querySelector('[role="tree"]')
        ?.setAttribute('aria-label', treeLabelRef.current);
    const observer = new MutationObserver(labelTree);
    if (shadow) observer.observe(shadow, { childList: true, subtree: true });
    labelTree();

    const publish = () => {
      if (!disposed) setDirectories([...cache.values()]);
    };
    // 【補足】ディレクトリ読み込み。request（空オブジェクト）を識別子として loads に登録し、
    // 完了時に「自分が最新のリクエストか」を確認する（再試行・削除で古い応答を捨てるため）。
    // 一覧には、作成済みだがまだ一覧に出ていないエントリを足し、削除済みのものを除外してから、
    // ツリーに無い子だけを batch で追加する。
    const load = async (path: string) => {
      if (disposed || cache.has(path)) return;
      const request = {};
      loads.set(path, request);
      cache.set(path, { path });
      publish();
      try {
        const listing = await actions.listDirectory(path || '.');
        if (disposed || loads.get(path) !== request) return;
        const mergedEntries = new Map(
          listing.entries.map((entry) => [entry.name, entry]),
        );
        for (const [createdPath, entry] of createdEntries) {
          const parent = createdPath
            .replace(/\/$/, '')
            .split('/')
            .slice(0, -1)
            .join('/');
          if (parent === path) mergedEntries.set(entry.name, entry);
        }
        const listedEntries = [...mergedEntries.values()].filter(
          (entry) =>
            !deletedPaths.has(`${path ? `${path}/` : ''}${entry.name}`),
        );
        cache.set(path, {
          path,
          empty: listedEntries.length === 0,
          truncated: listing.truncated,
        });
        const added = listedEntries.flatMap((entry) => {
          const child = `${path ? `${path}/` : ''}${entry.name}${entry.kind === 'directory' ? '/' : ''}`;
          const exists = entries.has(child);
          entries.set(child, entry);
          return exists ? [] : [{ type: 'add' as const, path: child }];
        });
        const missing = added.filter((entry) => !tree.getItem(entry.path));
        if (missing.length) tree.batch(missing);
      } catch (error) {
        if (disposed || loads.get(path) !== request) return;
        cache.set(path, {
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      publish();
    };
    const unsubscribe = tree.subscribe(() => {
      const searching = Boolean(tree.getSearchValue());
      setNoMatches(searching && tree.getSearchMatchingPaths().length === 0);
      // Search expands matching ancestors without requesting their contents.
      // 検索は一致したものの祖先ディレクトリを展開するが、その中身の取得は要求しない。
      // 【補足】検索中に展開状態を見て読み込むと大量の一覧取得が走るため、検索中はスキップする。
      if (searching) return;
      for (const [path, entry] of entries) {
        if (entry.kind !== 'directory') continue;
        const item = tree.getItem(path);
        if (item && 'isExpanded' in item && item.isExpanded()) {
          void load(path.slice(0, -1));
        }
      }
    });
    // 【補足】以下はエフェクト外から呼ばれる局所更新関数:
    // - retryRef: エラーになったディレクトリのキャッシュを消して読み直す。
    // - createdRef: 新規作成したファイル／フォルダーをツリーへ追加し、親を展開する。
    //   同名フォルダーが既にあれば一旦削除扱いにして作り直す。
    // - deletedRef: 削除したパスと配下をツリー・キャッシュから取り除き、親が空になったか更新する。
    // - uploadedRef: アップロード完了したファイルをツリーへ追加する（削除済みフォルダー配下なら無視）。
    retryRef.current = (path) => {
      cache.delete(path);
      void load(path);
    };
    createdRef.current = (path, kind) => {
      const child = `${path}${kind === 'directory' ? '/' : ''}`;
      if (kind === 'directory' && tree.getItem(child)) {
        deletedRef.current?.(path);
        setSelectedPath((selected) =>
          selected?.startsWith(child) ? undefined : selected,
        );
      }
      const entry: DaemonDirectoryEntry = {
        name: path.split('/').at(-1)!,
        kind,
        ignored: false,
      };
      deletedPaths.delete(path);
      createdEntries.set(child, entry);
      entries.set(child, entry);
      const parent = path.split('/').slice(0, -1).join('/');
      const directory = cache.get(parent);
      if (directory) cache.set(parent, { ...directory, empty: false });
      if (!tree.getItem(child)) tree.add(child);
      const parentItem = parent ? tree.getItem(`${parent}/`) : undefined;
      if (parentItem && 'expand' in parentItem) parentItem.expand();
      publish();
    };
    deletedRef.current = (path) => {
      const child = `${path}/`;
      deletedPaths.add(path);
      for (const key of entries.keys()) {
        if (key === path || key === child || key.startsWith(child)) {
          entries.delete(key);
          createdEntries.delete(key);
        }
      }
      for (const key of cache.keys()) {
        if (key === path || key.startsWith(child)) {
          cache.delete(key);
          loads.delete(key);
        }
      }
      if (tree.getItem(child)) tree.remove(child, { recursive: true });
      else if (tree.getItem(path)) tree.remove(path);
      const parent = path.split('/').slice(0, -1).join('/');
      const directory = cache.get(parent);
      if (directory)
        cache.set(parent, {
          ...directory,
          empty: ![...entries.keys()].some(
            (key) =>
              key.startsWith(parent ? `${parent}/` : '') &&
              key !== `${parent}/`,
          ),
        });
      publish();
    };
    uploadedRef.current = (path) => {
      if ([...deletedPaths].some((deleted) => path.startsWith(`${deleted}/`)))
        return;
      deletedPaths.delete(path);
      const parent = parentDirectory(path);
      if (!entries.has(path)) {
        const entry: DaemonDirectoryEntry = {
          name: path.split('/').at(-1)!,
          kind: 'file',
          ignored: false,
        };
        createdEntries.set(path, entry);
        entries.set(path, entry);
        if (!tree.getItem(path)) tree.add(path);
      }
      const directory = cache.get(parent);
      if (directory) cache.set(parent, { ...directory, empty: false });
      publish();
    };
    void load('');
    return () => {
      disposed = true;
      if (lifetimeRef.current === lifetime) lifetimeRef.current = undefined;
      observer.disconnect();
      unsubscribe();
      tree.cleanUp();
      host.replaceChildren();
      treeRef.current = undefined;
      retryRef.current = undefined;
      createdRef.current = undefined;
      deletedRef.current = undefined;
      uploadedRef.current = undefined;
    };
  }, [actions, version]);

  // 【補足】絞り込み文字列をツリーの検索に反映する（空なら null で検索解除）。ツリー再生成後にも再適用する。
  useEffect(() => {
    treeRef.current?.setSearch(filter || null);
  }, [filter, version, actions]);

  // 【補足】言語切替時にツリーの aria-label を更新する。
  useEffect(() => {
    treeRef.current
      ?.getFileTreeContainer()
      ?.shadowRoot?.querySelector('[role="tree"]')
      ?.setAttribute('aria-label', t('files.title'));
  }, [t]);

  // 【補足】ドロップ先ディレクトリの決定。イベントの composedPath()（Shadow DOM の内側も含む経路）から
  // ツリー行を探し、ディレクトリ行ならそこ、ファイル行ならその親、行以外ならルート（'.'）にする。
  const dropTarget = (event: DragEvent<HTMLDivElement>) => {
    const row = event.nativeEvent
      .composedPath()
      .find(
        (node) =>
          node instanceof HTMLElement &&
          node.getAttribute('role') === 'treeitem',
      );
    const path =
      row instanceof HTMLElement
        ? row.getAttribute('data-item-path')
        : undefined;
    if (!path) return '.';
    if (treeRef.current?.getItem(path)?.isDirectory())
      return path.replace(/\/$/, '');
    return parentDirectory(path) || '.';
  };
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = uploadClient && !deleting ? 'copy' : 'none';
    if (uploadClient && !deleting) setDropDirectory(dropTarget(event));
  };
  // 【補足】ドロップされたファイルをアップロードする。フォルダーのドロップは対象外
  // （webkitGetAsEntry で判定して除外）。削除処理中やアップロード不可の場合は何もしない。
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    setDropDirectory(undefined);
    if (!uploadClient || deleting) return;
    const items = Array.from(event.dataTransfer.items ?? []);
    const files = items.length
      ? items.flatMap((item) => {
          if (item.kind !== 'file' || item.webkitGetAsEntry?.()?.isDirectory)
            return [];
          const file = item.getAsFile();
          return file ? [file] : [];
        })
      : Array.from(event.dataTransfer.files);
    uploadFiles(files, dropTarget(event), (path) =>
      uploadedRef.current?.(path),
    );
  };
  const failedUploads = uploads.filter((upload) => upload.status === 'error');
  // Success notices expire after three seconds; byte accounting lasts until idle.
  // 成功通知は 3 秒で消えるが、バイト数の集計はアップロードが全部終わる（アイドルになる）まで保持する。
  // 【補足】レンダー中に ref を更新して、進行中アップロードのサイズで重み付けした全体進捗（0〜1）を計算する。
  // アイドル時は集計をクリアし、その時点で完了済みのものを記録して次回の集計から除外する。
  if (!isBusy) {
    progressRef.current.clear();
    previousDoneRef.current = new Set(
      uploads
        .filter((upload) => upload.status === 'done')
        .map((upload) => upload.id),
    );
  } else {
    for (const upload of uploads) {
      if (upload.status === 'error') progressRef.current.delete(upload.id);
      else if (!previousDoneRef.current.has(upload.id))
        progressRef.current.set(upload.id, {
          size: Math.max(1, upload.file.size),
          progress: upload.progress,
        });
    }
  }
  const progressItems = [...progressRef.current.values()];
  const totalBytes = progressItems.reduce((sum, item) => sum + item.size, 0);
  const progress = totalBytes
    ? progressItems.reduce((sum, item) => sum + item.size * item.progress, 0) /
      totalBytes
    : 0;
  const uploadErrorText = (upload: (typeof uploads)[number]) =>
    `${safeDisplayText(upload.file.name)}: ${
      upload.error ??
      (upload.errorCode === 'tooLarge'
        ? t('composer.upload.error.tooLarge', {
            limit: `${Math.round(maxUploadBytes / (1024 * 1024))} MiB`,
          })
        : upload.errorCode === 'tooManyFiles'
          ? t('composer.upload.error.tooManyFiles', {
              count: upload.skippedCount ?? 0,
            })
          : t('composer.upload.error.noDaemon'))
    }`;
  const uploadProgress = isBusy && (
    <div
      className={styles.uploadProgress}
      role="progressbar"
      aria-label={t('composer.upload.uploading')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
    >
      <div style={{ width: `${Math.max(2, progress * 100)}%` }} />
    </div>
  );
  // 【補足】ツリー以外の領域にファイルがドロップされても、ブラウザーがファイルを開いて
  // ページ遷移しないよう既定動作を止める。
  const preventFileDrop = (event: DragEvent<HTMLElement>) => {
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'none';
    }
  };

  // 【補足】コンテキストメニュー項目の共通実行処理。メニューを閉じてから action を実行し、
  // 失敗したらエラーを表示する（ツリーの世代が変わっていれば表示しない）。
  // transferFocus が true なら、閉じた後のフォーカスをツリーに戻さない（ダイアログ等に移すため）。
  const runMenuAction = async (
    action: () => void | Promise<void>,
    transferFocus = false,
  ) => {
    const lifetime = lifetimeRef.current;
    closingMenuRef.current = true;
    transferMenuFocusRef.current = transferFocus;
    menu?.context.close({ restoreFocus: !transferFocus });
    setMenu(undefined);
    try {
      await action();
    } catch (error) {
      if (lifetimeRef.current === lifetime) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  // 【補足】ダイアログを閉じた後のフォーカス復帰先を記録する。メニューから開いた場合は
  // そのツリー行（無ければツリー内の既定行・ツリー自体）、そうでなければ開く前にフォーカスしていた要素。
  const captureDialogFocus = () => {
    const focused = document.activeElement;
    const menuPath = menu?.path;
    const lifetime = lifetimeRef.current;
    dialogRestoreFocusRef.current = () => {
      if (lifetimeRef.current !== lifetime) return;
      if (menuPath) {
        const shadow = treeRef.current?.getFileTreeContainer()?.shadowRoot;
        const row = Array.from(
          shadow?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
        ).find((item) => item.dataset.itemPath === menuPath);
        (
          row ??
          shadow?.querySelector<HTMLElement>(
            '[role="treeitem"][tabindex="0"]',
          ) ??
          shadow?.querySelector<HTMLElement>('[role="tree"]')
        )?.focus();
      } else if (focused instanceof HTMLElement && focused.isConnected) {
        focused.focus();
      }
    };
  };
  const openCreate = (kind: 'file' | 'directory', parent: string) => {
    captureDialogFocus();
    setCreateName('');
    setCreateError(undefined);
    setCreateTarget({ kind, parent: parent.replace(/\/$/, '') });
  };
  // 【補足】新規作成の確定。名前の検証（空・'.'・'..'・パス区切り文字や制御文字 \p{Cc} を含むものを拒否）
  // を行い、パストラバーサル（親ディレクトリへの脱出）や不正なファイル名を防ぐ。
  // 成功したらツリーへ追加してダイアログを閉じる。世代が変わっていれば結果を反映しない。
  const confirmCreate = async () => {
    if (!createTarget || creating) return;
    if (
      !createName.trim() ||
      createName === '.' ||
      createName === '..' ||
      /[\\/\p{Cc}]/u.test(createName)
    ) {
      setCreateError(t('files.invalidName'));
      return;
    }
    const target = createTarget;
    const create =
      target.kind === 'file' ? actions.createFile : actions.createDirectory;
    if (!create) return;
    const path = `${target.parent ? `${target.parent}/` : ''}${createName}`;
    const lifetime = lifetimeRef.current;
    setCreating(true);
    setCreateError(undefined);
    try {
      await create(path);
      if (lifetimeRef.current !== lifetime) return;
      createdRef.current?.(path, target.kind);
      setCreateTarget(undefined);
    } catch (error) {
      if (lifetimeRef.current === lifetime)
        setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      if (lifetimeRef.current === lifetime) setCreating(false);
    }
  };

  // 【補足】削除の確定。アップロード中（isBusy）は削除しない。成功したらツリーから除去し、
  // 削除したパス（またはその配下）を選択中ならプレビューを閉じる。
  const confirmDelete = async () => {
    const remove =
      deleteKind === 'directory'
        ? actions.deleteDirectory
        : actions.deleteWorkspaceFile;
    if (!deletePath || deleting || isBusy || !remove) return;
    const path = deletePath;
    const lifetime = lifetimeRef.current;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      await remove(path);
      if (lifetimeRef.current !== lifetime) return;
      deletedRef.current?.(path);
      setSelectedPath((selected) =>
        selected === path || selected?.startsWith(`${path}/`)
          ? undefined
          : selected,
      );
      setDeletePath(undefined);
    } catch (error) {
      if (lifetimeRef.current === lifetime)
        setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      if (lifetimeRef.current === lifetime) setDeleting(false);
    }
  };

  // 【補足】ワークスペースが Windows パス（'C:\' やネットワークパス '\\'）なら区切り文字を '\' にして、
  // 相対パスから表示・コピー用の絶対パスを組み立てる。
  const separator = /^(?:[a-z]:[\\/]|\\\\)/i.test(workspaceCwd) ? '\\' : '/';
  const absolutePath = (path: string) =>
    path
      ? `${workspaceCwd.replace(separator === '\\' ? /[\\/]+$/ : /\/+$/, '')}${separator}${path.replaceAll('/', separator)}`
      : workspaceCwd;
  const workspaceName = formatFileName(
    workspaceCwd.split(/[\\/]/).filter(Boolean).at(-1) ?? workspaceCwd,
  );
  const absoluteMenuPath = absolutePath(menu?.path ?? '');
  const canPreview =
    selectedPath && /\.(?:md|markdown|html?)$/i.test(selectedPath);
  const notices = directories.filter(
    (directory) => directory.error || directory.empty || directory.truncated,
  );
  // 【補足】描画構成（JSX 内にコメントを書かない方針のためここで説明）:
  // 1. コンテキストメニュー: FileTree が渡す anchorRect の位置に 0 サイズの透明要素を置き、それを
  //    トリガーとして Radix の DropdownMenu を開く。ディレクトリなら新規ファイル／フォルダー・削除、
  //    ファイルならプレビュー（対応形式のみ）・参照・相対／絶対パスのコピー・ダウンロード・削除。
  // 2. 新規作成ダイアログ、削除確認ダイアログ（処理中は Escape や外側クリックで閉じない）。
  // 3. ツールバー: パス表示、ソース／プレビュー切替、新規作成、再読み込み（version を増やしてツリー再構築）、
  //    ツリー表示切替、プレビューを閉じる。
  // 4. 通知（操作エラー・スクリーンリーダー向けアップロード結果・アップロード失敗一覧）。
  // 5. 分割パネル: プレビュー（左）とツリー（右）。ツリー側でドラッグ＆ドロップ、絞り込み、ディレクトリ通知、
  //    アップロード進捗を表示する。
  // 6. ツリー行クリック時、FileTree が行の DOM を再利用することがあるため、次フレームでパスから行を探し直して
  //    フォーカスする。マウスダウン時の既定フォーカスは仮想スクロールをずらすため止める。
  // 7. 絞り込み欄の Escape は、IME 変換中（isComposing / keyCode 229）を除いて絞り込みを解除する。
  return (
    <section
      className={styles.browser}
      data-testid="workspace-file-browser"
      style={{ colorScheme: theme }}
      onDragOver={preventFileDrop}
      onDrop={preventFileDrop}
    >
      {menu && (
        <DropdownMenu
          open
          modal={false}
          onOpenChange={(open) => {
            if (!open && !closingMenuRef.current) {
              closingMenuRef.current = true;
              menu.context.close();
              setMenu(undefined);
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              tabIndex={-1}
              style={{
                position: 'fixed',
                left: menu.context.anchorRect.left,
                top: menu.context.anchorRect.top,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-48"
            aria-label={`${t('files.title')}: ${formatFileName(menu.path)}`}
            aria-labelledby={undefined}
            data-file-tree-context-menu-root="true"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!transferMenuFocusRef.current) menu.context.restoreFocus();
            }}
          >
            {menu.kind === 'directory' ? (
              <>
                {actions.createFile && (
                  <DropdownMenuItem
                    onSelect={() =>
                      void runMenuAction(
                        () => openCreate('file', menu.path),
                        true,
                      )
                    }
                  >
                    {t('files.newFile')}
                  </DropdownMenuItem>
                )}
                {actions.createDirectory && (
                  <DropdownMenuItem
                    onSelect={() =>
                      void runMenuAction(
                        () => openCreate('directory', menu.path),
                        true,
                      )
                    }
                  >
                    {t('files.newFolder')}
                  </DropdownMenuItem>
                )}
                {actions.deleteDirectory && (
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => {
                      captureDialogFocus();
                      const path = menu.path.replace(/\/$/, '');
                      void runMenuAction(() => {
                        setDeleteError(undefined);
                        setDeleteKind('directory');
                        setDeletePath(path);
                      }, true);
                    }}
                  >
                    {t('files.deleteMenu')}
                  </DropdownMenuItem>
                )}
              </>
            ) : (
              <>
                {(/\.(?:md|markdown|html?)$/i.test(menu.path) ||
                  getImageMimeTypeFromPath(menu.path) ||
                  isExcelFile(menu.path) ||
                  isDocxFile(menu.path) ||
                  isPdfArtifact({ workspacePath: menu.path })) && (
                  <DropdownMenuItem
                    onSelect={() =>
                      void runMenuAction(() => onOpenPreview(menu.path), true)
                    }
                  >
                    {t('attachment.showPreview')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  disabled={!onReferenceFile}
                  onSelect={() =>
                    void runMenuAction(() => onReferenceFile?.(menu.path), true)
                  }
                >
                  {t('files.reference')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    void runMenuAction(() => writeClipboardText(menu.path))
                  }
                >
                  {t('files.copyRelativePath')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    void runMenuAction(() =>
                      writeClipboardText(absoluteMenuPath),
                    )
                  }
                >
                  {t('files.copyAbsolutePath')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    const lifetime = lifetimeRef.current;
                    void runMenuAction(() =>
                      downloadWorkspaceFile(
                        actions,
                        menu.path,
                        undefined,
                        () => lifetimeRef.current !== lifetime,
                      ),
                    );
                  }}
                >
                  {t('common.download')}
                </DropdownMenuItem>
                {menu.kind === 'file' && actions.deleteWorkspaceFile && (
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => {
                      captureDialogFocus();
                      const path = menu.path;
                      void runMenuAction(() => {
                        setDeleteError(undefined);
                        setDeleteKind('file');
                        setDeletePath(path);
                      }, true);
                    }}
                  >
                    {t('files.deleteMenu')}
                  </DropdownMenuItem>
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Dialog
        open={createTarget !== undefined}
        onOpenChange={(open) => {
          if (!open && !creating) setCreateTarget(undefined);
        }}
      >
        <DialogContent
          showCloseButton={!creating}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            nameInputRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (creating) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (creating) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            dialogRestoreFocusRef.current?.();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t(
                createTarget?.kind === 'directory'
                  ? 'files.newFolder'
                  : 'files.newFile',
              )}
            </DialogTitle>
            <DialogDescription className="break-all">
              {t('files.destination')}:{' '}
              {safeDisplayText(absolutePath(createTarget?.parent ?? ''))}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void confirmCreate();
            }}
          >
            <Label htmlFor={nameInputId}>{t('files.name')}</Label>
            <Input
              className="mt-2"
              id={nameInputId}
              ref={nameInputRef}
              value={createName}
              disabled={creating}
              onChange={(event) => {
                setCreateName(event.target.value);
                setCreateError(undefined);
              }}
              aria-invalid={Boolean(createError)}
            />
            {createError && (
              <div
                role="alert"
                className="mt-2 break-words text-sm text-destructive"
              >
                {createError}
              </div>
            )}
            <DialogFooter className="mt-4">
              <Button
                type="button"
                variant="outline"
                disabled={creating}
                onClick={() => setCreateTarget(undefined)}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={creating || !createName.trim()}>
                {t(creating ? 'files.creating' : 'files.create')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={deletePath !== undefined}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeletePath(undefined);
        }}
      >
        <AlertDialogContent
          onEscapeKeyDown={(event) => {
            if (deleting) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            dialogRestoreFocusRef.current?.();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(
                deleteKind === 'directory'
                  ? 'files.deleteFolderTitle'
                  : 'files.deleteTitle',
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                deleteKind === 'directory'
                  ? 'files.deleteFolderWarning'
                  : 'files.deleteWarning',
              )}
              <span className="mt-2 block break-all font-medium text-foreground">
                {safeDisplayText(
                  deleteKind === 'file'
                    ? absolutePath(deletePath ?? '')
                    : deletePath,
                )}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <div role="alert" className="break-words text-sm text-destructive">
              {deleteError}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting || isBusy}
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              {t(
                deleting
                  ? 'files.deleting'
                  : deleteKind === 'file'
                    ? 'files.delete'
                    : 'files.deleteMenu',
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <header className={styles.toolbar}>
        <span
          className={styles.path}
          title={formatFileName(absolutePath(selectedPath ?? ''))}
        >
          {workspaceName}
          {selectedPath && <> / {formatFileName(selectedPath)}</>}
        </span>
        {canPreview && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setSource((value) => !value)}
          >
            {source ? <EyeIcon /> : <Code2Icon />}
            {t(source ? 'attachment.showPreview' : 'attachment.showSource')}
          </Button>
        )}
        {actions.createFile && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('files.newFile')}
            title={t('files.newFile')}
            onClick={() => openCreate('file', '')}
          >
            <StickyNotePlusIcon />
          </Button>
        )}
        {actions.createDirectory && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('files.newFolder')}
            title={t('files.newFolder')}
            onClick={() => openCreate('directory', '')}
          >
            <FolderPlusIcon />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => setVersion((value) => value + 1)}
          aria-label={t('common.refresh')}
          title={t('common.refresh')}
        >
          <RotateCwIcon />
        </Button>
        {hasPreview && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() =>
              treeVisible
                ? treePanelRef.current?.collapse()
                : treePanelRef.current?.expand()
            }
            aria-label={t('files.toggleTree')}
            title={t('files.toggleTree')}
            aria-pressed={treeVisible}
          >
            <FolderIcon />
          </Button>
        )}
        {hasPreview && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('files.closePreview')}
            title={t('files.closePreview')}
            onClick={() => {
              restoreFilterFocusRef.current = true;
              treeRef.current?.getItem(selectedPath)?.deselect();
              treePanelRef.current?.expand();
              setSelectedPath(undefined);
            }}
          >
            <XIcon />
          </Button>
        )}
      </header>
      {actionError && (
        <div className={styles.notices} role="alert">
          {actionError}
        </div>
      )}
      <div
        className="sr-only"
        role="status"
        data-testid="workspace-file-upload-status"
      >
        {uploads
          .filter(
            (upload) => upload.status === 'done' || upload.status === 'error',
          )
          .map((upload) =>
            upload.status === 'done'
              ? `${t('composer.upload.done')}: ${safeDisplayText(upload.resultPath)}`
              : uploadErrorText(upload),
          )
          .join('; ')}
      </div>
      {failedUploads.length > 0 && (
        <div className={styles.notices}>
          {failedUploads.map((upload) => (
            <div className={styles.uploadError} key={upload.id}>
              <span>{uploadErrorText(upload)}</span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('composer.upload.dismiss')}
                onClick={() => removeUpload(upload.id)}
              >
                <XIcon />
              </Button>
            </div>
          ))}
        </div>
      )}
      <ResizablePanelGroup
        className={styles.columns}
        orientation="horizontal"
        // Drawer pointer capture would retarget clicks out of Pierre's shadow DOM.
        // （訳）ドロワーのポインターキャプチャがクリックを Pierre の Shadow DOM の外へ付け替えてしまうため、伝播を止める。
        onPointerDown={(event) => event.stopPropagation()}
      >
        <ResizablePanel
          defaultSize="0%"
          minSize={hasPreview ? 120 : 0}
          maxSize={hasPreview ? '100%' : '0%'}
          panelRef={contentPanelRef}
        >
          <div
            className={styles.content}
            data-testid="workspace-file-content"
            hidden={!hasPreview}
          >
            {selectedPath && renderPreview(selectedPath, source, version)}
          </div>
        </ResizablePanel>
        <ResizableHandle
          className={styles.splitHandle}
          hidden={!hasPreview || !treeVisible}
          aria-label={t('files.resizeTree')}
        />
        <ResizablePanel
          defaultSize="100%"
          minSize={150}
          maxSize={hasPreview ? '70%' : '100%'}
          collapsible
          panelRef={treePanelRef}
          onResize={(size) => setTreeVisible(size.asPercentage > 0)}
        >
          <div
            className={styles.sidebar}
            hidden={!treeVisible}
            data-testid="workspace-file-sidebar"
            onDragOverCapture={handleDragOver}
            onDropCapture={handleDrop}
            onDragLeaveCapture={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                setDropDirectory(undefined);
              }
            }}
          >
            {dropDirectory !== undefined && uploadClient && (
              <div className={styles.dropHint}>
                {t('files.uploadTo')}:{' '}
                {dropDirectory === '.'
                  ? workspaceName
                  : safeDisplayText(dropDirectory)}
              </div>
            )}
            <div className={styles.search}>
              <SearchIcon aria-hidden />
              <Input
                ref={filterRef}
                data-workspace-file-filter
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'Escape' ||
                    !filter ||
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  )
                    return;
                  event.preventDefault();
                  event.stopPropagation();
                  setFilter('');
                }}
                placeholder={t('files.filter')}
                aria-label={t('files.filter')}
              />
            </div>
            <div
              ref={hostRef}
              className={styles.tree}
              hidden={noMatches}
              onClickCapture={(event) => {
                const row = event.nativeEvent
                  .composedPath()
                  .find(
                    (node) =>
                      node instanceof HTMLElement &&
                      node.getAttribute('role') === 'treeitem',
                  );
                if (!(row instanceof HTMLElement) || row.matches(':focus'))
                  return;
                const path = row.getAttribute('data-item-path');
                const root = row.getRootNode();
                const lifetime = lifetimeRef.current;
                if (!path || !(root instanceof ShadowRoot)) return;
                // Pierre can reuse the clicked DOM row before bubbling finishes.
                // Pierre はイベントのバブリングが終わる前に、クリックされた行の DOM を再利用することがある。
                requestAnimationFrame(() => {
                  if (lifetimeRef.current !== lifetime) return;
                  root
                    .querySelector<HTMLElement>(
                      `[role="treeitem"][data-item-path="${CSS.escape(path)}"]`,
                    )
                    ?.focus({ preventScroll: true });
                });
              }}
              onMouseDownCapture={(event) => {
                // Native focus can scroll virtual rows before the click lands.
                // ブラウザー標準のフォーカス処理は、クリックが届く前に仮想スクロールの行をずらしてしまうことがある。
                if (
                  event.button === 0 &&
                  event.nativeEvent
                    .composedPath()
                    .some(
                      (node) =>
                        node instanceof HTMLElement &&
                        node.getAttribute('role') === 'treeitem',
                    )
                ) {
                  event.preventDefault();
                }
              }}
            />
            {noMatches && (
              <div className={styles.noMatches} role="status">
                {t('files.noMatches')}
              </div>
            )}
            {notices.length > 0 && (
              <div className={styles.notices}>
                {notices.map((directory) => (
                  <div key={directory.path}>
                    <span>
                      {directory.path
                        ? formatFileName(directory.path)
                        : t('files.title')}
                      :{' '}
                    </span>
                    {directory.empty && (
                      <span>{t('files.emptyDirectory')}</span>
                    )}
                    {directory.truncated && (
                      <span role="status">{t('files.truncated')}</span>
                    )}
                    {directory.error && (
                      <>
                        <span role="alert">{directory.error}</span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => retryRef.current?.(directory.path)}
                        >
                          {t('common.retry')}
                        </Button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
            {treeVisible && uploadProgress}
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
      {!treeVisible && uploadProgress}
    </section>
  );
}
