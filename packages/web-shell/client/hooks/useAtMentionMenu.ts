// 【補足】このファイルの役割: 入力欄（CodeMirror エディタ）で `@` を打ったときに開く
// 「@メンションメニュー」の状態管理フック useAtMentionMenu を提供する。
// メニューは 2 階層: (1) categories = プロバイダー（ファイル／拡張機能／MCP リソース／ホスト独自）の一覧、
// (2) items = 選んだプロバイダーの候補一覧（ファイルはディレクトリへ、MCP はサーバー → リソースへと潜れる）。
// 主な流れ:
// 1. refreshForView(): カーソル直前の `@query` を解析し、メニューの開閉・絞り込み・候補読み込みを決める
// 2. scheduleLoadItems(): 150ms のデバウンス（キャッシュ済みなら即時）後に loadItems() でプロバイダーを検索
// 3. moveSelection / select / accept / backToCategories: キーボード・マウス操作
// 4. accept(): 選んだ項目の insertText をエディタに挿入し、必要なら入力欄タグ（インラインタグ）も付ける
// 非同期の検索は AbortController と requestId（通し番号）で、古い要求の結果が新しい状態を上書きしないよう守る。
// 呼び出し元: hooks/useComposerCore.ts。候補の供給元（プロバイダー）は hooks/useAtMentionSources.ts。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SetStateAction } from 'react';
import type { RefObject, ReactNode } from 'react';
import type { StateEffect } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type {
  WebShellAtProvider,
  WebShellAtProviderTab,
  WebShellBuiltinAtProviderId,
  WebShellBuiltinAtProvidersConfig,
  WebShellComposerTag,
} from '../customization';
import { useI18n } from '../i18n';
import {
  BUILTIN_PROVIDER_IDS,
  EXTENSIONS_PROVIDER_ID,
  FILE_PROVIDER_ID,
  FILE_ROOT_ITEM_LIMIT,
  ITEM_LIMIT,
  MCP_RESOURCES_PROVIDER_ID,
  SAFE_DISPLAY_FALLBACK,
  createBuiltinProviderCache,
  createComposerTagForItem,
  createExtensionProvider,
  createFileProvider,
  createMcpResourcesProvider,
  escapeAtReferenceText,
  fileSearchGlobPattern,
  getCached,
  matchesQuery,
  normalizeDirectoryPath,
  safeDisplayText,
  sanitizeAtMentionItem,
  sanitizeDisplayText,
  sanitizeInsertText,
  splitFileQuery,
  unescapeAtReferenceText,
} from './useAtMentionSources';
import type {
  AtMentionItem,
  AtMentionWorkspaceActions,
  BuiltinProviderCache,
  McpStatus,
} from './useAtMentionSources';

// 【補足】利用側が useAtMentionMenu からまとめて import できるよう、一部を再エクスポートしている。
export {
  FILE_PROVIDER_ID,
  MCP_RESOURCES_PROVIDER_ID,
  fileReferenceInsertText,
  sanitizeDisplayText,
} from './useAtMentionSources';
export type {
  AtMentionItem,
  AtMentionWorkspaceActions,
} from './useAtMentionSources';

// 【補足】メニューに表示するためのプロバイダー情報（ラベル等はサニタイズ済み）。textValue は絞り込みに使う文字列。
export interface AtMentionProviderView {
  id: string;
  provider: WebShellAtProvider;
  label: ReactNode;
  textValue: string;
  description?: string;
  tabs?: readonly WebShellAtProviderTab[];
  selectedTabId?: string;
  renderItem?: WebShellAtProvider['renderItem'];
}

// 【補足】メニューの状態（null ならメニューは閉じている）。
// - from / to: エディタ文書内の `@query` の範囲（選択時にここを置き換える）
// - level: 'categories'（プロバイダー一覧）か 'items'（候補一覧）
// - itemMode: MCP の場合、'mcpServers'（サーバー一覧）か 'mcpResources'（あるサーバーのリソース一覧）
// - fileDirectory: ファイルプロバイダーで現在閲覧中のディレクトリ
// - inputMode: 'search' はパネルの検索欄が入力を持つ、'context' はエディタに打った文字を反映する
// - validateMcpServer: 手入力された MCP サーバー名を、実在し有効か確認してからリソースを出すか
export interface AtMentionMenuState {
  from: number;
  to: number;
  query: string;
  level: 'categories' | 'items';
  selectedProviderId?: string;
  selectedIndex: number;
  providers: AtMentionProviderView[];
  items: AtMentionItem[];
  loading: boolean;
  itemMode?: 'default' | 'mcpServers' | 'mcpResources';
  mcpServerName?: string;
  fileDirectory?: string;
  // search mode owns the panel input; context mode mirrors text typed in the editor.
  // search モードではパネルの入力欄が検索語を持ち、context モードではエディタに打った文字をそのまま反映する。
  inputMode?: 'search' | 'context';
  validateMcpServer?: boolean;
  tabs?: readonly WebShellAtProviderTab[];
  selectedTabId?: string;
}

interface LoadMcpResourceOptions {
  validateServer?: boolean;
}

// 【補足】フックの引数。ref で受け取るもの（viewRef・disabledRef 等）は、値が変わってもコールバックを
// 作り直さずに最新値を読めるようにするため。workspaceKey が変わると状態とキャッシュをリセットする。
// createInlineTagEffect は、挿入した参照をチップ（インラインタグ）表示にする CodeMirror の効果を作る関数。
export interface UseAtMentionMenuOptions {
  viewRef: RefObject<EditorView | null>;
  disabledRef: RefObject<boolean>;
  shellModeRef: RefObject<boolean>;
  workspaceActionsRef: RefObject<AtMentionWorkspaceActions | undefined>;
  workspaceKey?: string;
  builtinProviders?: WebShellBuiltinAtProvidersConfig;
  providers?: readonly WebShellAtProvider[];
  createInlineTagEffect?: (range: {
    from: number;
    to: number;
    tag: WebShellComposerTag;
  }) => StateEffect<unknown>;
  /**
   * Invoked when the user selects the synthetic "Upload file" item in the
   * file provider. Receives the directory currently being browsed and a
   * callback that re-inserts the mention query removed before the picker
   * opened — call it when the picker closes without an upload so the typed
   * text is not lost. When absent (upload unsupported), the item is hidden.
   *
   * 日本語
   * ユーザーがファイルプロバイダーの擬似項目「ファイルをアップロード」を選んだときに呼ばれる。
   * 現在閲覧中のディレクトリと、ファイル選択ダイアログを開く前に削除したメンションのクエリを
   * 再挿入するコールバックを受け取る。アップロードせずにダイアログが閉じた場合にそれを呼べば、
   * 打った文字が失われない。未指定（アップロード非対応）の場合、その項目は表示されない。
   */
  onUploadRequest?: (targetDir: string, restoreQuery?: () => void) => void;
}

// 【補足】カーソル直前の `@query` を捉える正規表現。query は文字・数字・`_./:-` またはバックスラッシュで
// エスケープした任意の 1 文字の並び。末尾 `$` でカーソル位置に接していることを要求する。
const AT_PATTERN = /@((?:[\p{L}\p{N}_./:-]|\\.)*)$/u;
const EMPTY_PROVIDERS: readonly WebShellAtProvider[] = [];
const SEARCH_DEBOUNCE_MS = 150;

// 【補足】メニュー状態の浅い比較。各プロパティを Object.is で比べ、配列は要素ごとに比べる。
// setMenu で「実質同じ状態」への更新を捨て、不要な再描画を避けるために使う。
function shallowEqualMenuState(
  current: AtMentionMenuState | null,
  next: AtMentionMenuState | null,
): boolean {
  if (current === next) return true;
  if (!current || !next) return false;
  const keys = Object.keys(current) as Array<keyof AtMentionMenuState>;
  return (
    keys.length === Object.keys(next).length &&
    keys.every((key) => {
      const currentValue = current[key];
      const nextValue = next[key];
      if (Object.is(currentValue, nextValue)) return true;
      return (
        Array.isArray(currentValue) &&
        Array.isArray(nextValue) &&
        currentValue.length === nextValue.length &&
        currentValue.every((value, index) => Object.is(value, nextValue[index]))
      );
    })
  );
}

function equalProviderViews(
  current: readonly AtMentionProviderView[],
  next: readonly AtMentionProviderView[],
): boolean {
  return (
    current.length === next.length &&
    current.every((provider, index) => {
      const nextProvider = next[index];
      return (
        nextProvider !== undefined &&
        provider.id === nextProvider.id &&
        provider.textValue === nextProvider.textValue &&
        Object.is(provider.label, nextProvider.label) &&
        provider.description === nextProvider.description &&
        provider.tabs === nextProvider.tabs &&
        provider.selectedTabId === nextProvider.selectedTabId &&
        provider.renderItem === nextProvider.renderItem
      );
    })
  );
}

function isBuiltinProviderId(providerId: string): boolean {
  return BUILTIN_PROVIDER_IDS.includes(
    providerId as WebShellBuiltinAtProviderId,
  );
}

// 【補足】ホスト設定 builtinProviders で組み込みプロバイダーが有効かを判定する。設定は複数の形を取る:
// undefined / true（全有効）、false（全無効）、ID の配列（列挙したものだけ有効）、
// オブジェクト { enabled, include, exclude }（細かい指定）。
function isBuiltinProviderEnabled(
  providerId: WebShellBuiltinAtProviderId,
  config: WebShellBuiltinAtProvidersConfig | undefined,
): boolean {
  if (config === undefined || config === true) return true;
  if (config === false) return false;
  if (Array.isArray(config)) {
    return (config as readonly WebShellBuiltinAtProviderId[]).includes(
      providerId,
    );
  }
  const options = config as Exclude<
    WebShellBuiltinAtProvidersConfig,
    boolean | readonly WebShellBuiltinAtProviderId[]
  >;
  if (options.enabled === false) return false;
  if (options.include && !options.include.includes(providerId)) return false;
  if (options.exclude?.includes(providerId)) return false;
  return true;
}

// 【補足】ホスト独自プロバイダーのうち、組み込みや先に登録したものと ID が重複するものを除外する。
function getRegisteredCustomProviders(
  customProviders: readonly WebShellAtProvider[],
): WebShellAtProvider[] {
  const registeredIds = new Set<string>(BUILTIN_PROVIDER_IDS);
  const accepted: WebShellAtProvider[] = [];
  for (const provider of customProviders) {
    if (registeredIds.has(provider.id)) {
      console.error(
        `[@mention] duplicate provider id="${provider.id}" ignored`,
      );
      continue;
    }
    registeredIds.add(provider.id);
    accepted.push(provider);
  }
  return accepted;
}

function getProviderTextValue(provider: WebShellAtProvider): string {
  return (
    (provider.textValue === undefined
      ? undefined
      : sanitizeDisplayText(provider.textValue)) ??
    (typeof provider.label === 'string'
      ? sanitizeDisplayText(provider.label)
      : undefined) ??
    safeDisplayText(provider.id) ??
    SAFE_DISPLAY_FALLBACK
  );
}

// 【補足】MCP リソース参照は `@<server>:<uri> ` の形で挿入する。
function buildMcpResourceRef(serverName: string, uri: string): string {
  return `${serverName}:${uri}`;
}

function mcpResourceInsertText(serverName: string, uri: string): string {
  return `@${escapeAtReferenceText(
    buildMcpResourceRef(
      sanitizeInsertText(serverName),
      sanitizeInsertText(uri),
    ),
  )} `;
}

// 【補足】どのプロバイダー名にも一致しないクエリが、既に挿入済みの参照の形
// （直前に選んだ MCP サーバーの `<server>:...`、`ext:...`、`mcp:...`）なら、該当プロバイダーと
// その中での検索語に分解する。これにより参照を手入力・編集しても候補一覧へ直接入れる。
function splitInsertedReferenceQuery(
  query: string,
  lastSelectedProviderId: string | null,
  lastSelectedMcpServerName: string | null,
): {
  providerId: string;
  serverName?: string;
  itemQuery: string;
  validateServer?: boolean;
} | null {
  const unescapedQuery = unescapeAtReferenceText(query);
  if (
    lastSelectedProviderId === MCP_RESOURCES_PROVIDER_ID &&
    lastSelectedMcpServerName &&
    unescapedQuery.startsWith(`${lastSelectedMcpServerName}:`)
  ) {
    return {
      providerId: MCP_RESOURCES_PROVIDER_ID,
      serverName: lastSelectedMcpServerName,
      itemQuery: unescapedQuery.slice(lastSelectedMcpServerName.length + 1),
      validateServer: true,
    };
  }
  if (query.startsWith('ext:')) {
    return {
      providerId: EXTENSIONS_PROVIDER_ID,
      itemQuery: query.slice('ext:'.length),
    };
  }
  if (query.startsWith('mcp:')) {
    return {
      providerId: MCP_RESOURCES_PROVIDER_ID,
      itemQuery: query.slice('mcp:'.length),
    };
  }
  return null;
}

// 【補足】context モードで、エディタ上の `@...` から選択中プロバイダーの検索語を取り出す
// （`ext:` / `mcp:` / `<server>:` / `<独自プロバイダーID>:` の接頭辞を外す）。
function getProviderQueryFromMention(
  providerId: string,
  parsedQuery: string,
  mcpServerName?: string,
): string {
  if (providerId === EXTENSIONS_PROVIDER_ID && parsedQuery.startsWith('ext:')) {
    return parsedQuery.slice('ext:'.length);
  }
  if (
    providerId === MCP_RESOURCES_PROVIDER_ID &&
    parsedQuery.startsWith('mcp:')
  ) {
    return parsedQuery.slice('mcp:'.length);
  }
  const unescapedQuery = unescapeAtReferenceText(parsedQuery);
  if (
    providerId === MCP_RESOURCES_PROVIDER_ID &&
    mcpServerName &&
    unescapedQuery.startsWith(`${mcpServerName}:`)
  ) {
    return unescapedQuery.slice(mcpServerName.length + 1);
  }
  if (
    !isBuiltinProviderId(providerId) &&
    parsedQuery.startsWith(`${providerId}:`)
  ) {
    return parsedQuery.slice(providerId.length + 1);
  }
  return parsedQuery;
}

// 【補足】MCP サーバーが存在し無効化されていないかを確認する。状態取得の失敗や中断は false（安全側）。
async function isEnabledMcpServer(
  actions: AtMentionWorkspaceActions | undefined,
  serverName: string,
  signal?: AbortSignal,
  loadStatus?: () => Promise<McpStatus>,
) {
  if (signal?.aborted) return false;
  const loadMcpStatus = loadStatus ?? actions?.loadMcpStatus;
  if (!loadMcpStatus) return false;
  try {
    const status = await loadMcpStatus();
    if (signal?.aborted) return false;
    return status.servers.some(
      (server) => server.name === serverName && !server.disabled,
    );
  } catch (error) {
    console.warn(`Failed to verify @ MCP server "${serverName}" status`, error);
    return false;
  }
}

function parentDirectoryPath(path: string): string {
  const normalized = normalizeDirectoryPath(path);
  if (normalized === '.') return '.';
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex < 0 ? '.' : normalized.slice(0, slashIndex);
}

// 【補足】エディタのカーソル位置から `@query` を解析する。範囲選択中なら対象外。
// `@` の直前が行頭・空白・開き括弧・引用符のいずれかでなければメンションとみなさない
// （例: メールアドレス `a@b` でメニューが開かないように）。
function parseAtMention(view: EditorView | null) {
  if (!view) return null;
  const selection = view.state.selection.main;
  if (!selection.empty) return null;
  const line = view.state.doc.lineAt(selection.head);
  const textBefore = line.text.slice(0, selection.head - line.from);
  const match = textBefore.match(AT_PATTERN);
  if (!match) return null;
  const from = selection.head - match[0].length;
  if (from > line.from) {
    const previous = view.state.doc.sliceString(from - 1, from);
    if (!/[\s([{'"]/.test(previous)) {
      return null;
    }
  }
  return {
    from,
    to: selection.head,
    query: match[1] ?? '',
  };
}

// 【補足】上下キーでの次の選択位置。端を越える場合はループせず null を返す。
function nextSelectionIndex(
  current: number,
  total: number,
  direction: 'up' | 'down',
) {
  if (total <= 0) return null;
  if (direction === 'up') return current <= 0 ? null : current - 1;
  return current >= total - 1 ? null : current + 1;
}

export function useAtMentionMenu({
  viewRef,
  disabledRef,
  shellModeRef,
  workspaceActionsRef,
  workspaceKey,
  builtinProviders,
  providers = EMPTY_PROVIDERS,
  createInlineTagEffect,
  onUploadRequest,
}: UseAtMentionMenuOptions) {
  const { t } = useI18n();
  // 【補足】state は描画用、stateRef はコールバック内で常に最新状態を同期的に読むための複製
  // （setState は非同期に反映されるため）。両者は setMenu で同時に更新する。
  const [state, setState] = useState<AtMentionMenuState | null>(null);
  const stateRef = useRef<AtMentionMenuState | null>(null);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileDirectoryRef = useRef('.');
  const builtinCacheRef = useRef<BuiltinProviderCache>(
    createBuiltinProviderCache(),
  );
  const lastSelectedProviderIdRef = useRef<string | null>(null);
  const lastSelectedMcpServerNameRef = useRef<string | null>(null);
  const preserveProviderSelectionRef = useRef(false);

  // 【補足】組み込みプロバイダー（ホスト設定で有効なもの）とホスト独自プロバイダーを合わせ、order 順に並べる。
  // 表示文言は i18n の t() で翻訳する。アップロード項目は onUploadRequest がある場合だけ作る。
  const allProviders = useMemo(() => {
    const builtinAtProviders = [
      createFileProvider(
        () => workspaceActionsRef.current,
        () => fileDirectoryRef.current,
        () => builtinCacheRef.current,
        t('at.category.files'),
        t('at.category.files.description'),
        () =>
          onUploadRequest
            ? {
                id: 'upload-file',
                label: t('at.files.upload'),
                description: t('at.files.upload.description'),
                kind: 'upload',
                insertText: '',
              }
            : null,
      ),
      createExtensionProvider(
        () => workspaceActionsRef.current,
        () => builtinCacheRef.current,
        t('at.category.extensions'),
        t('at.category.extensions.description'),
      ),
      createMcpResourcesProvider(
        () => workspaceActionsRef.current,
        () => builtinCacheRef.current,
        t('at.category.mcpResources'),
        t('at.category.mcpResources.description'),
        (count) => t('mcp.resourceCount', { count }),
      ),
    ].filter((provider) =>
      isBuiltinProviderEnabled(
        provider.id as WebShellBuiltinAtProviderId,
        builtinProviders,
      ),
    );
    return [
      ...builtinAtProviders,
      ...getRegisteredCustomProviders(providers),
    ].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }, [builtinProviders, providers, t, workspaceActionsRef, onUploadRequest]);
  const allProvidersRef = useRef(allProviders);
  allProvidersRef.current = allProviders;

  const providerViews = useMemo(
    () =>
      allProviders.map((provider) => ({
        id: provider.id,
        provider,
        textValue: getProviderTextValue(provider),
        label:
          typeof provider.label === 'string'
            ? getProviderTextValue(provider)
            : provider.label,
        description:
          provider.description === undefined
            ? undefined
            : sanitizeDisplayText(provider.description),
        tabs: provider.tabs,
        renderItem: provider.renderItem,
      })),
    [allProviders],
  );
  const providerViewsRef = useRef(providerViews);
  providerViewsRef.current = providerViews;

  // 【補足】メニュー状態の更新。React の setState と同様に値または更新関数を受け取り、
  // 実質同じ状態なら何もしない。stateRef を先に更新するので、直後のコールバックも新しい状態を読める。
  const setMenu = useCallback(
    (next: SetStateAction<AtMentionMenuState | null>) => {
      const resolved =
        typeof next === 'function' ? next(stateRef.current) : next;
      if (shallowEqualMenuState(stateRef.current, resolved)) return;
      stateRef.current = resolved;
      setState(resolved);
    },
    [],
  );

  // 【補足】ワークスペースが切り替わったら、進行中の検索を中断し、閲覧ディレクトリ・キャッシュ・メニューをリセットする
  // （別ワークスペースのファイル候補が混ざらないように）。
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    fileDirectoryRef.current = '.';
    builtinCacheRef.current = createBuiltinProviderCache();
    stateRef.current = null;
    setState(null);
  }, [workspaceKey]);

  const clearPendingLoad = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
  }, []);

  // 【補足】メニューを閉じる。進行中の読み込みを止め、キャッシュを作り直す（次に開いたとき最新を取得するため）。
  // preserveProviderSelection が true なら、直前に選んだプロバイダー／MCP サーバーを覚えておく
  // （挿入した参照をそのまま編集し続けたときに、splitInsertedReferenceQuery で同じ一覧へ戻れるように）。
  const close = useCallback(
    (options: { preserveProviderSelection?: boolean } = {}) => {
      if (
        stateRef.current === null &&
        abortRef.current === null &&
        searchTimerRef.current === null &&
        lastSelectedProviderIdRef.current === null &&
        lastSelectedMcpServerNameRef.current === null &&
        !preserveProviderSelectionRef.current
      ) {
        return;
      }
      clearPendingLoad();
      builtinCacheRef.current = createBuiltinProviderCache();
      const preserveSelection =
        options.preserveProviderSelection ||
        preserveProviderSelectionRef.current;
      preserveProviderSelectionRef.current = false;
      if (!preserveSelection) {
        lastSelectedProviderIdRef.current = null;
        lastSelectedMcpServerNameRef.current = null;
      }
      setMenu(null);
    },
    [clearPendingLoad, setMenu],
  );

  // 【補足】Esc キー等で呼ばれる段階的な閉じ方: items 階層なら categories 階層へ戻り、
  // categories 階層ならメニューを閉じる。戻り値でどちらになったかを伝える（メニューが無ければ false）。
  const closeIfOpen = useCallback(() => {
    const current = stateRef.current;
    if (!current) return false;
    if (current.level === 'items') {
      clearPendingLoad();
      setMenu({
        ...current,
        level: 'categories',
        selectedProviderId: undefined,
        selectedIndex: 0,
        query: '',
        items: [],
        loading: false,
        itemMode: undefined,
        mcpServerName: undefined,
        fileDirectory: undefined,
        inputMode: undefined,
        tabs: undefined,
        selectedTabId: undefined,
      });
      return 'categories';
    }
    close();
    return 'closed';
  }, [clearPendingLoad, close, setMenu]);

  useEffect(
    () => () => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
      }
      abortRef.current?.abort();
      abortRef.current = null;
      fileDirectoryRef.current = '.';
      builtinCacheRef.current = createBuiltinProviderCache();
    },
    [],
  );

  // 【補足】読み込み中に表示し続ける「前回の候補」を返す。同じプロバイダー・タブ・モード・ディレクトリの
  // 場合だけ使い回し（ちらつき防止）、条件が変わったら空にする。独自プロバイダーは検索語が変われば空にする。
  const getPreviousProviderItems = useCallback(
    (
      providerId: string,
      query: string,
      baseState: Omit<AtMentionMenuState, 'items' | 'loading'>,
    ) => {
      const current = stateRef.current;
      if (
        current?.level !== 'items' ||
        current.selectedProviderId !== providerId ||
        current.selectedTabId !== baseState.selectedTabId ||
        current.itemMode !== baseState.itemMode ||
        current.mcpServerName !== baseState.mcpServerName ||
        current.fileDirectory !== baseState.fileDirectory
      ) {
        return [];
      }
      if (current.query !== query && !isBuiltinProviderId(providerId)) {
        return [];
      }
      if (
        providerId === FILE_PROVIDER_ID &&
        query === '' &&
        fileDirectoryRef.current === '.'
      ) {
        return [];
      }
      return current.items;
    },
    [],
  );

  // 【補足】組み込みプロバイダーの結果がキャッシュ済みか。済みならデバウンス待ちせず即座に読み込む。
  // 判定は createFileProvider の分岐（glob / ディレクトリ一覧）と対応させている。
  const hasCachedProviderData = useCallback(
    (providerId: string, query: string) => {
      const actions = workspaceActionsRef.current;
      const cache = builtinCacheRef.current;
      if (providerId === FILE_PROVIDER_ID) {
        if (query && actions?.globWorkspace) {
          return cache.globResults.has(fileSearchGlobPattern(query));
        }
        if (actions?.listDirectory) {
          const { dirPath } = splitFileQuery(
            query,
            normalizeDirectoryPath(fileDirectoryRef.current),
          );
          return cache.directories.has(dirPath);
        }
        const pattern = fileSearchGlobPattern(query);
        return (
          Boolean(actions?.globWorkspace) && cache.globResults.has(pattern)
        );
      }
      if (providerId === EXTENSIONS_PROVIDER_ID) {
        return cache.extensionsStatus !== undefined;
      }
      if (providerId === MCP_RESOURCES_PROVIDER_ID) {
        return cache.mcpStatus !== undefined;
      }
      return false;
    },
    [workspaceActionsRef],
  );

  // 【補足】プロバイダーの search() を呼んで候補を読み込む。手順:
  // 1. 前の要求を abort し、新しい AbortController と requestId を発行
  // 2. 読み込み中状態にする（呼び出し元で設定済みなら省略）
  // 3. 結果が届いたら、中断されておらず最新の要求であり、まだ items 階層にいる場合だけ反映する。
  //    件数上限で切り、独自プロバイダーの項目はより厳しくサニタイズする
  // 4. 失敗時は検索語を伏せて（<redacted>）警告ログを出し、空の一覧にする
  // `Promise.resolve().then(...)` で包むのは、search() が同期的に例外を投げても catch で拾えるようにするため。
  // `Omit<T, K>` は型 T からプロパティ K を除いた型（items と loading はここで決めるので不要）。
  const loadItems = useCallback(
    (
      providerId: string,
      query: string,
      baseState: Omit<AtMentionMenuState, 'items' | 'loading'>,
      options: { loadingAlreadySet?: boolean } = {},
    ) => {
      const provider = allProvidersRef.current.find(
        (item) => item.id === providerId,
      );
      if (!provider) {
        console.warn(
          `[@mention] provider="${providerId}" not found (may have been removed)`,
        );
        setMenu(null);
        return;
      }
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      const previousItems = getPreviousProviderItems(
        providerId,
        query,
        baseState,
      );
      if (!options.loadingAlreadySet) {
        setMenu({ ...baseState, items: previousItems, loading: true });
      }
      Promise.resolve()
        .then(() =>
          provider.search({
            query,
            signal: abort.signal,
            tabId: baseState.selectedTabId,
          }),
        )
        .then((items) => {
          if (abort.signal.aborted || requestIdRef.current !== requestId) {
            return;
          }
          setMenu((prev) => {
            if (!prev || prev.level !== 'items') return prev;
            // The file provider prepends prefix items whenever its entry
            // query is empty (e.g. `@src/`), not only for `query === ''`;
            // filtered queries are already capped inside the provider.
            // ファイルプロバイダーは、`query === ''` のときだけでなく、エントリの検索語が空のとき（例: `@src/`）は
            // 常に先頭に前置項目を付ける。絞り込みのあるクエリは、プロバイダー内で既に上限が適用されている。
            const maxItems =
              providerId === FILE_PROVIDER_ID
                ? FILE_ROOT_ITEM_LIMIT
                : ITEM_LIMIT;
            return {
              ...prev,
              items: items.slice(0, maxItems).map((item) =>
                sanitizeAtMentionItem(item, {
                  customProvider: !isBuiltinProviderId(providerId),
                }),
              ),
              selectedIndex: 0,
              loading: false,
            };
          });
        })
        .catch((error) => {
          if (abort.signal.aborted || requestIdRef.current !== requestId) {
            return;
          }
          console.warn(
            `[@mention] provider="${providerId}" query=<redacted> failed`,
            error,
          );
          setMenu((prev) => {
            if (!prev || prev.level !== 'items') return prev;
            return {
              ...prev,
              items: [],
              selectedIndex: 0,
              loading: false,
            };
          });
        });
    },
    [getPreviousProviderItems, setMenu],
  );

  // 【補足】デバウンス付きの読み込み予約。前の予約と進行中の要求を取り消し、まず読み込み中表示にする。
  // キャッシュ済みなら即座に、そうでなければ 150ms 入力が止まってから loadItems を呼ぶ
  // （1 文字ごとにデーモンへ問い合わせないため）。
  const scheduleLoadItems = useCallback(
    (
      providerId: string,
      query: string,
      baseState: Omit<AtMentionMenuState, 'items' | 'loading'>,
    ) => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
      }
      abortRef.current?.abort();
      abortRef.current = null;
      const previousItems = getPreviousProviderItems(
        providerId,
        query,
        baseState,
      );
      setMenu({ ...baseState, items: previousItems, loading: true });
      if (hasCachedProviderData(providerId, query)) {
        loadItems(providerId, query, baseState, { loadingAlreadySet: true });
        return;
      }
      searchTimerRef.current = setTimeout(() => {
        searchTimerRef.current = null;
        loadItems(providerId, query, baseState, { loadingAlreadySet: true });
      }, SEARCH_DEBOUNCE_MS);
    },
    [getPreviousProviderItems, hasCachedProviderData, loadItems, setMenu],
  );

  // 【補足】指定 MCP サーバーのリソース一覧を読み込む（loadItems の MCP リソース版）。
  // validateServer が true なら、まずサーバーが有効かを確認する（手入力されたサーバー名の場合）。
  // リソースは `@<server>:<uri>` を挿入する項目に変換し、タイトル・名前・説明・URI で絞り込んで名前順に並べる。
  const loadMcpResourceItems = useCallback(
    (
      serverName: string,
      query: string,
      baseState: Omit<AtMentionMenuState, 'items' | 'loading'>,
      options: LoadMcpResourceOptions & { loadingAlreadySet?: boolean } = {},
    ) => {
      const actions = workspaceActionsRef.current;
      const loadMcpResources = actions?.loadMcpResources;
      if (!loadMcpResources) {
        console.warn(
          `[@mention] loadMcpResources not available for server="${serverName}"`,
        );
        setMenu({ ...baseState, items: [], loading: false });
        return;
      }
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      const previousItems =
        stateRef.current?.level === 'items' &&
        stateRef.current.itemMode === 'mcpResources' &&
        stateRef.current.mcpServerName === serverName
          ? stateRef.current.items
          : [];
      if (!options.loadingAlreadySet) {
        setMenu({ ...baseState, items: previousItems, loading: true });
      }
      const loadMcpStatus = actions?.loadMcpStatus;
      const enabledPromise = options.validateServer
        ? isEnabledMcpServer(
            actions,
            serverName,
            abort.signal,
            loadMcpStatus
              ? () => {
                  const cache = builtinCacheRef.current;
                  cache.mcpStatus ??= loadMcpStatus().catch((error) => {
                    cache.mcpStatus = undefined;
                    throw error;
                  });
                  return cache.mcpStatus;
                }
              : undefined,
          )
        : Promise.resolve(true);
      enabledPromise
        .then((enabled) => {
          if (abort.signal.aborted) {
            return { resources: [] };
          }
          if (!enabled) {
            console.warn('[@mention] MCP server disabled or not found', {
              serverName,
            });
            return { resources: [] };
          }
          return getCached(
            builtinCacheRef.current.mcpResources,
            serverName,
            () => loadMcpResources(serverName, { signal: abort.signal }),
            abort.signal,
          );
        })
        .then((status) => {
          if (abort.signal.aborted || requestIdRef.current !== requestId) {
            return;
          }
          const items = status.resources
            .map((resource): AtMentionItem => {
              const label =
                sanitizeDisplayText(resource.title ?? '') ??
                sanitizeDisplayText(resource.name ?? '') ??
                safeDisplayText(resource.uri);
              return {
                id: `mcp-resource:${serverName}:${resource.uri}`,
                label,
                description:
                  sanitizeDisplayText(resource.description ?? '') ??
                  sanitizeDisplayText(resource.mimeType ?? ''),
                detail: safeDisplayText(resource.uri),
                insertText: mcpResourceInsertText(serverName, resource.uri),
                kind: 'insert',
              };
            })
            .filter((resource) => {
              return matchesQuery(
                query,
                resource.label,
                resource.description,
                resource.detail,
              );
            })
            .sort((a, b) => a.label.localeCompare(b.label))
            .slice(0, ITEM_LIMIT);
          setMenu((prev) => {
            if (!prev || prev.level !== 'items') return prev;
            return {
              ...prev,
              items,
              selectedIndex: 0,
              loading: false,
            };
          });
        })
        .catch((error) => {
          if (abort.signal.aborted || requestIdRef.current !== requestId) {
            return;
          }
          console.warn('Failed to load @ MCP resources', error);
          setMenu((prev) => {
            if (!prev || prev.level !== 'items') return prev;
            return {
              ...prev,
              items: [],
              selectedIndex: 0,
              loading: false,
            };
          });
        });
    },
    [setMenu, workspaceActionsRef],
  );

  // 【補足】MCP リソース読み込みのデバウンス予約（scheduleLoadItems と同じ考え方）。
  const scheduleLoadMcpResourceItems = useCallback(
    (
      serverName: string,
      query: string,
      baseState: Omit<AtMentionMenuState, 'items' | 'loading'>,
      options: LoadMcpResourceOptions = {},
    ) => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
      }
      abortRef.current?.abort();
      abortRef.current = null;
      const previousItems =
        stateRef.current?.level === 'items' &&
        stateRef.current.itemMode === 'mcpResources' &&
        stateRef.current.mcpServerName === serverName &&
        baseState.itemMode === 'mcpResources'
          ? stateRef.current.items
          : [];
      setMenu({ ...baseState, items: previousItems, loading: true });
      if (builtinCacheRef.current.mcpResources.has(serverName)) {
        loadMcpResourceItems(serverName, query, baseState, {
          ...options,
          loadingAlreadySet: true,
        });
        return;
      }
      searchTimerRef.current = setTimeout(() => {
        searchTimerRef.current = null;
        loadMcpResourceItems(serverName, query, baseState, {
          ...options,
          loadingAlreadySet: true,
        });
      }, SEARCH_DEBOUNCE_MS);
    },
    [loadMcpResourceItems, setMenu],
  );

  // 【補足】エディタの内容・カーソルが変わるたびに呼ばれ、メニューの状態を決める中心的な関数。
  // 戻り値はメニューが開いているか。判定の順序:
  // 1. 入力無効・シェルモード、または `@query` が無ければ閉じる
  // 2. 既に items 階層で同じ `@` の位置にいるなら、その階層を維持して検索語だけ更新する
  // 3. プロバイダー一覧をクエリで絞り込む（結果が変わらなければ何もしない）
  // 4. 一致するプロバイダーが無くクエリがある場合、次の順に候補一覧へ直接入る:
  //    a. 挿入済み参照の形（splitInsertedReferenceQuery） b. `<独自プロバイダーID>:` 接頭辞
  //    c. claimsTypedQuery() で「このクエリは自分のもの」と名乗る独自プロバイダー
  //    d. ファイルプロバイダー（`@src/App` のような直接入力をファイル検索として扱う）
  // 5. どれでもなければ categories 階層（プロバイダー一覧）を表示
  const refreshForView = useCallback(
    (view: EditorView | null) => {
      if (disabledRef.current || shellModeRef.current) {
        close();
        return false;
      }
      const parsed = parseAtMention(view);
      if (!parsed) {
        close();
        return false;
      }
      const current = stateRef.current;
      const keepItemsLevel =
        current?.level === 'items' &&
        current.from === parsed.from &&
        (current.to === parsed.to ||
          (current.inputMode === 'search' && parsed.to >= current.to) ||
          (current.inputMode === 'context' && parsed.to >= current.to)) &&
        current.selectedProviderId !== undefined &&
        providerViewsRef.current.some(
          (provider) => provider.id === current.selectedProviderId,
        );
      if (keepItemsLevel) {
        if (!current.selectedProviderId) return true;
        const providerId: string = current.selectedProviderId;
        const query =
          current.inputMode === 'context'
            ? getProviderQueryFromMention(
                providerId,
                parsed.query,
                current.mcpServerName,
              )
            : current.query;
        if (query !== current.query) {
          const nextState: Omit<AtMentionMenuState, 'items' | 'loading'> = {
            ...current,
            from: parsed.from,
            to: parsed.to,
            query,
            selectedIndex: 0,
            providers: providerViewsRef.current,
          };
          if (
            providerId === MCP_RESOURCES_PROVIDER_ID &&
            current.itemMode === 'mcpResources' &&
            current.mcpServerName
          ) {
            scheduleLoadMcpResourceItems(
              current.mcpServerName,
              query,
              nextState,
              { validateServer: current.validateMcpServer },
            );
            return true;
          }
          scheduleLoadItems(providerId, query, nextState);
          return true;
        }
        setMenu({
          ...current,
          from: parsed.from,
          to: parsed.to,
          query,
          providers: providerViewsRef.current,
        });
        return true;
      }
      const filteredProviders = providerViewsRef.current
        .filter((provider) => {
          return matchesQuery(
            parsed.query,
            provider.textValue,
            provider.description,
          );
        })
        .slice(0, ITEM_LIMIT);
      if (
        current?.level === 'categories' &&
        current.from === parsed.from &&
        current.to === parsed.to &&
        current.query === parsed.query &&
        equalProviderViews(current.providers, filteredProviders)
      ) {
        return true;
      }
      if (filteredProviders.length === 0 && parsed.query) {
        const insertedReference = splitInsertedReferenceQuery(
          parsed.query,
          lastSelectedProviderIdRef.current,
          lastSelectedMcpServerNameRef.current,
        );
        if (
          insertedReference &&
          providerViewsRef.current.some(
            (provider) => provider.id === insertedReference.providerId,
          )
        ) {
          if (
            insertedReference.providerId === MCP_RESOURCES_PROVIDER_ID &&
            insertedReference.serverName
          ) {
            lastSelectedMcpServerNameRef.current = insertedReference.serverName;
            scheduleLoadMcpResourceItems(
              insertedReference.serverName,
              insertedReference.itemQuery,
              {
                from: parsed.from,
                to: parsed.to,
                query: insertedReference.itemQuery,
                level: 'items',
                selectedProviderId: MCP_RESOURCES_PROVIDER_ID,
                selectedIndex: 0,
                providers: providerViewsRef.current,
                itemMode: 'mcpResources',
                mcpServerName: insertedReference.serverName,
                fileDirectory: undefined,
                inputMode: 'context',
                validateMcpServer: insertedReference.validateServer,
              },
              { validateServer: insertedReference.validateServer },
            );
            return true;
          }
          scheduleLoadItems(
            insertedReference.providerId,
            insertedReference.itemQuery,
            {
              from: parsed.from,
              to: parsed.to,
              query: insertedReference.itemQuery,
              level: 'items',
              selectedProviderId: insertedReference.providerId,
              selectedIndex: 0,
              providers: providerViewsRef.current,
              itemMode: 'default',
              mcpServerName: undefined,
              fileDirectory:
                insertedReference.providerId === FILE_PROVIDER_ID
                  ? fileDirectoryRef.current
                  : undefined,
              inputMode: 'context',
            },
          );
          return true;
        }
        const prefixedProvider = providerViewsRef.current.find(
          (provider) =>
            !isBuiltinProviderId(provider.id) &&
            parsed.query.startsWith(`${provider.id}:`),
        );
        if (prefixedProvider) {
          const itemQuery = parsed.query.slice(prefixedProvider.id.length + 1);
          scheduleLoadItems(prefixedProvider.id, itemQuery, {
            from: parsed.from,
            to: parsed.to,
            query: itemQuery,
            level: 'items',
            selectedProviderId: prefixedProvider.id,
            selectedIndex: 0,
            providers: providerViewsRef.current,
            itemMode: 'default',
            mcpServerName: undefined,
            fileDirectory: undefined,
            inputMode: 'context',
          });
          return true;
        }
        const claimingProvider = providerViewsRef.current.find(
          (view) =>
            !isBuiltinProviderId(view.id) &&
            view.provider.claimsTypedQuery?.(parsed.query),
        );
        if (claimingProvider) {
          scheduleLoadItems(claimingProvider.id, parsed.query, {
            from: parsed.from,
            to: parsed.to,
            query: parsed.query,
            level: 'items',
            selectedProviderId: claimingProvider.id,
            selectedIndex: 0,
            providers: providerViewsRef.current,
            itemMode: 'default',
            mcpServerName: undefined,
            fileDirectory: undefined,
            inputMode: 'context',
          });
          return true;
        }
        if (
          providerViewsRef.current.some(
            (provider) => provider.id === FILE_PROVIDER_ID,
          )
        ) {
          fileDirectoryRef.current = '.';
          scheduleLoadItems(FILE_PROVIDER_ID, parsed.query, {
            from: parsed.from,
            to: parsed.to,
            query: parsed.query,
            level: 'items',
            selectedProviderId: FILE_PROVIDER_ID,
            selectedIndex: 0,
            providers: providerViewsRef.current,
            itemMode: 'default',
            mcpServerName: undefined,
            fileDirectory: fileDirectoryRef.current,
            inputMode: 'context',
          });
          return true;
        }
      }
      setMenu({
        from: parsed.from,
        to: parsed.to,
        query: parsed.query,
        level: 'categories',
        selectedIndex: 0,
        providers: filteredProviders,
        items: [],
        loading: false,
        inputMode: undefined,
      });
      return true;
    },
    [
      close,
      disabledRef,
      scheduleLoadItems,
      scheduleLoadMcpResourceItems,
      setMenu,
      shellModeRef,
    ],
  );

  const moveSelection = useCallback(
    (direction: 'up' | 'down') => {
      const current = stateRef.current;
      if (!current) return false;
      const total =
        current.level === 'categories'
          ? current.providers.length
          : current.items.length;
      if (total <= 0) return true;
      const nextIndex = nextSelectionIndex(
        current.selectedIndex,
        total,
        direction,
      );
      // Keep arrow keys owned by the @ panel while it is open. Returning false
      // at the boundary would fall through to the editor history navigation.
      // @ パネルが開いている間は矢印キーをパネル側で握っておく。端で false を返すと、
      // エディタの入力履歴ナビゲーションへ処理が流れてしまう。
      if (nextIndex === null) return true;
      setMenu({ ...current, selectedIndex: nextIndex });
      return true;
    },
    [setMenu],
  );

  const select = useCallback(
    (index: number) => {
      const current = stateRef.current;
      if (!current) return false;
      const total =
        current.level === 'categories'
          ? current.providers.length
          : current.items.length;
      if (index < 0 || index >= total) return false;
      setMenu({ ...current, selectedIndex: index });
      return true;
    },
    [setMenu],
  );

  // 【補足】プロバイダー一覧から 1 つを選び、その候補一覧（items 階層）へ入る。
  // タブを持つプロバイダーなら最初の無効でないタブを選ぶ。MCP なら最初はサーバー一覧モード。
  const enterCategory = useCallback(
    (index?: number) => {
      const current = stateRef.current;
      if (!current || current.level !== 'categories') return false;
      const provider = current.providers[index ?? current.selectedIndex];
      if (!provider) return false;
      lastSelectedProviderIdRef.current = provider.id;
      if (provider.id === FILE_PROVIDER_ID) {
        fileDirectoryRef.current = '.';
      }
      const selectedTabId = provider.tabs?.find((tab) => !tab.disabled)?.id;
      scheduleLoadItems(provider.id, current.query, {
        ...current,
        level: 'items',
        selectedProviderId: provider.id,
        selectedIndex: 0,
        tabs: provider.tabs,
        selectedTabId,
        itemMode:
          provider.id === MCP_RESOURCES_PROVIDER_ID ? 'mcpServers' : 'default',
        mcpServerName: undefined,
        fileDirectory:
          provider.id === FILE_PROVIDER_ID
            ? fileDirectoryRef.current
            : undefined,
        inputMode: 'search',
      });
      return true;
    },
    [scheduleLoadItems],
  );

  // 【補足】パネルの検索欄に入力されたとき（search モード）に候補を読み直す。
  const updateSearch = useCallback(
    (query: string) => {
      const current = stateRef.current;
      if (
        !current ||
        current.level !== 'items' ||
        !current.selectedProviderId
      ) {
        return false;
      }
      const baseState: Omit<AtMentionMenuState, 'items' | 'loading'> = {
        ...current,
        query,
        selectedIndex: 0,
        inputMode: 'search',
      };
      if (
        current.selectedProviderId === MCP_RESOURCES_PROVIDER_ID &&
        current.itemMode === 'mcpResources' &&
        current.mcpServerName
      ) {
        scheduleLoadMcpResourceItems(current.mcpServerName, query, baseState, {
          validateServer: current.validateMcpServer,
        });
        return true;
      }
      scheduleLoadItems(current.selectedProviderId, query, baseState);
      return true;
    },
    [scheduleLoadItems, scheduleLoadMcpResourceItems],
  );

  const selectTab = useCallback(
    (tabId: string) => {
      const current = stateRef.current;
      if (
        !current ||
        current.level !== 'items' ||
        !current.selectedProviderId ||
        !current.tabs?.some((tab) => tab.id === tabId && !tab.disabled)
      ) {
        return false;
      }
      if (current.selectedTabId === tabId) return true;
      const baseState: Omit<AtMentionMenuState, 'items' | 'loading'> = {
        ...current,
        selectedTabId: tabId,
        selectedIndex: 0,
        inputMode: 'search',
      };
      scheduleLoadItems(current.selectedProviderId, current.query, baseState);
      return true;
    },
    [scheduleLoadItems],
  );

  // 【補足】1 階層戻る（Backspace 等）。MCP リソース一覧 → サーバー一覧、ファイルのサブディレクトリ → 親ディレクトリ、
  // それ以外 → プロバイダー一覧。戻り値は戻った先の階層（items のまま／categories）、戻れなければ false。
  const backToCategories = useCallback((): false | 'items' | 'categories' => {
    const current = stateRef.current;
    if (!current || current.level !== 'items') return false;
    if (
      current.selectedProviderId === MCP_RESOURCES_PROVIDER_ID &&
      current.itemMode === 'mcpResources'
    ) {
      scheduleLoadItems(MCP_RESOURCES_PROVIDER_ID, '', {
        ...current,
        query: '',
        selectedIndex: 0,
        itemMode: 'mcpServers',
        mcpServerName: undefined,
        fileDirectory: undefined,
        inputMode: 'search',
        validateMcpServer: undefined,
      });
      return 'items';
    }
    if (current.selectedProviderId === FILE_PROVIDER_ID) {
      const currentDir = normalizeDirectoryPath(
        current.fileDirectory ?? fileDirectoryRef.current,
      );
      if (currentDir !== '.') {
        fileDirectoryRef.current = parentDirectoryPath(currentDir);
        scheduleLoadItems(FILE_PROVIDER_ID, '', {
          ...current,
          query: '',
          selectedIndex: 0,
          fileDirectory: fileDirectoryRef.current,
          inputMode: 'search',
        });
        return 'items';
      }
    }
    setMenu({
      ...current,
      level: 'categories',
      selectedProviderId: undefined,
      selectedIndex: 0,
      query: '',
      items: [],
      loading: false,
      itemMode: undefined,
      mcpServerName: undefined,
      fileDirectory: undefined,
      inputMode: undefined,
      tabs: undefined,
      selectedTabId: undefined,
    });
    clearPendingLoad();
    return 'categories';
  }, [clearPendingLoad, scheduleLoadItems, setMenu]);

  // 【補足】Enter／クリックで項目を確定する。項目の種類で動作が変わる:
  // - categories 階層 → enterCategory
  // - 読み込み中 → 何もしない（true を返してキーを消費）
  // - 'upload' → `@query` を消してアップロード要求（キャンセル時に元に戻すコールバック付き）
  // - onSelect を持つ項目 → `@query` を消して onSelect を実行
  // - ディレクトリ／MCP サーバー → その中へ潜る
  // - それ以外 → `@query` の範囲を insertText で置き換え、タグがあればインラインタグ効果も適用
  //   ファイル参照で prepareFileReference があれば、非同期の前処理後に挿入する
  //   （その間に文書が変わっていたら挿入せず onFileReferenceDiscarded を通知）
  // 挿入前には範囲が文書内にあり `@` で始まるかを確認し、古い範囲への誤挿入を防ぐ。
  const accept = useCallback(
    (index?: number) => {
      const current = stateRef.current;
      if (!current) return false;
      if (current.level === 'categories') {
        return enterCategory(index);
      }
      const view = viewRef.current;
      if (!view) return false;
      if (current.loading) return true;
      const item = current.items[index ?? current.selectedIndex];
      if (!item) return false;
      if (current.selectedProviderId) {
        lastSelectedProviderIdRef.current = current.selectedProviderId;
      }
      if (item.kind === 'upload') {
        // Menu items are not recomputed when upload availability changes,
        // so a stale item can be accepted after the handler disappears;
        // dropping the typed query in that case would silently eat it.
        // メニュー項目はアップロードの可否が変わっても再計算されないので、ハンドラが無くなった後に古い項目が
        // 確定されることがある。その場合に打ったクエリを消してしまうと、黙って入力を食べることになる。
        if (disabledRef.current || !onUploadRequest) {
          close();
          return true;
        }
        const removedText = view.state.sliceDoc(current.from, current.to);
        view.dispatch({
          changes: { from: current.from, to: current.to, insert: '' },
          selection: { anchor: current.from },
        });
        const docAfterRemoval = view.state.doc;
        // Typed queries (`@src/`) browse a directory derived from the query
        // text without syncing fileDirectoryRef, so re-derive the same
        // directory the panel is displaying.
        // 打ち込んだクエリ（`@src/`）は、fileDirectoryRef を更新せずにクエリ文字列から導いたディレクトリを
        // 閲覧している。そのため、パネルが表示しているのと同じディレクトリをここで導き直す。
        const { dirPath } = splitFileQuery(
          current.query,
          fileDirectoryRef.current,
        );
        onUploadRequest(dirPath, () => {
          const doc = view.state.doc;
          // Tolerate a pure end-append — the upload flow's own completed
          // `@file` tags land there while the picker is open and never move
          // the insertion point. Whole-doc session swaps flush this callback
          // before the swap, so a foreign doc never reaches here.
          // 末尾への純粋な追記だけは許容する。ファイル選択ダイアログが開いている間に、アップロード処理自身が
          // 完了した `@file` タグを末尾に置くが、それは挿入位置を動かさない。文書全体を差し替えるセッション切り替えは
          // 差し替え前にこのコールバックを実行するので、別の文書がここに来ることはない。
          // 【補足】つまり「削除直後の文書」が現在の文書の先頭部分と一致する場合だけ、削除したクエリを元の位置に戻す。
          if (
            current.from > doc.length ||
            doc.length < docAfterRemoval.length ||
            doc.sliceString(0, docAfterRemoval.length) !==
              docAfterRemoval.toString()
          ) {
            return;
          }
          view.dispatch({
            changes: { from: current.from, insert: removedText },
            selection: { anchor: current.from + removedText.length },
          });
        });
        close();
        return true;
      }
      if (item.onSelect) {
        view.dispatch({
          changes: { from: current.from, to: current.to, insert: '' },
          selection: { anchor: current.from },
        });
        close();
        item.onSelect();
        return true;
      }
      if (
        current.selectedProviderId === FILE_PROVIDER_ID &&
        item.kind === 'directory' &&
        item.targetPath
      ) {
        fileDirectoryRef.current = normalizeDirectoryPath(item.targetPath);
        scheduleLoadItems(FILE_PROVIDER_ID, '', {
          ...current,
          query: '',
          selectedIndex: 0,
          fileDirectory: fileDirectoryRef.current,
          inputMode: 'search',
        });
        return true;
      }
      if (
        current.selectedProviderId === MCP_RESOURCES_PROVIDER_ID &&
        item.kind === 'mcp-server' &&
        item.serverName
      ) {
        lastSelectedMcpServerNameRef.current = item.serverName;
        scheduleLoadMcpResourceItems(item.serverName, '', {
          ...current,
          query: '',
          selectedIndex: 0,
          itemMode: 'mcpResources',
          mcpServerName: item.serverName,
          fileDirectory: undefined,
          inputMode: 'search',
          validateMcpServer: undefined,
        });
        return true;
      }
      const rawInsert =
        item.insertText ??
        `@${escapeAtReferenceText(sanitizeInsertText(item.label))} `;
      const insert =
        item.composerTag && !/\s$/.test(rawInsert)
          ? `${rawInsert} `
          : rawInsert;
      const docLength = view.state.doc.length;
      if (
        current.from < 0 ||
        current.to < current.from ||
        current.to > docLength
      ) {
        console.warn('[@mention] stale insertion range', {
          from: current.from,
          to: current.to,
          docLength,
        });
        close();
        return true;
      }
      const currentMention = view.state.doc.sliceString(
        current.from,
        current.to,
      );
      if (!currentMention.startsWith('@')) {
        console.warn('[@mention] stale insertion text', {
          from: current.from,
          to: current.to,
        });
        close();
        return true;
      }
      preserveProviderSelectionRef.current = true;
      const tag = createComposerTagForItem(
        current.selectedProviderId,
        item,
        insert,
      );
      const insertPrepared = (prepared: WebShellComposerTag | null) => {
        const tagText = insert.trimEnd();
        const effects =
          prepared && createInlineTagEffect
            ? [
                createInlineTagEffect({
                  from: current.from,
                  to: current.from + tagText.length,
                  tag: prepared,
                }),
              ]
            : undefined;
        view.dispatch({
          changes: { from: current.from, to: current.to, insert },
          ...(effects ? { effects } : {}),
          selection: { anchor: current.from + insert.length },
          scrollIntoView: true,
        });
        view.focus();
        close({ preserveProviderSelection: true });
      };
      const actions = workspaceActionsRef.current;
      if (tag?.kind === 'file' && actions?.prepareFileReference) {
        const document = view.state.doc;
        close({ preserveProviderSelection: true });
        void actions
          .prepareFileReference(tag)
          .then((prepared) => {
            if (
              viewRef.current === view &&
              workspaceActionsRef.current === actions
            ) {
              if (view.state.doc === document) insertPrepared(prepared);
              else actions.onFileReferenceDiscarded?.();
            }
          })
          .catch(() => undefined);
      } else insertPrepared(tag);
      return true;
    },
    [
      close,
      enterCategory,
      createInlineTagEffect,
      scheduleLoadItems,
      scheduleLoadMcpResourceItems,
      disabledRef,
      viewRef,
      onUploadRequest,
      workspaceActionsRef,
    ],
  );

  return {
    state,
    close,
    closeIfOpen,
    refreshForView,
    moveSelection,
    select,
    accept,
    enterCategory,
    selectTab,
    backToCategories,
    updateSearch,
  };
}
