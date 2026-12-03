// 【補足】このファイルの役割: 入力欄で `@` を打ったときに出る候補メニュー（@メンション）の
// 「組み込みプロバイダー（候補の供給元）」と、その周辺のユーティリティを定義する。
// - ファイル（files）: ワークスペースのディレクトリ一覧／ファイル検索／glob で `@path/to/file` 候補を出す
// - 拡張機能（extensions）: 有効な拡張機能を `@ext:<name>` 候補として出す
// - MCP リソース（mcp-resources）: MCP サーバーを候補に出し、選ぶとそのリソース一覧へ潜る
// あわせて、プロバイダー由来のテキスト（ファイル名・説明など）に混じる ANSI エスケープや
// BiDi 制御文字を除去するサニタイズ処理、`@` 参照用のエスケープ処理、結果のキャッシュも提供する。
// 主な利用元: hooks/useAtMentionMenu.ts（メニュー本体のフック）。
// 【補足】ワークスペース操作（listDirectory など）は関数型として注入され、このファイル自体は
// デーモン API に直接依存しない（テストで差し替えやすい設計）。
import type {
  WebShellAtItem,
  WebShellAtProvider,
  WebShellBuiltinAtProviderId,
  WebShellComposerTag,
} from '../customization';

type GlobWorkspaceFn = (
  pattern: string,
  opts?: { maxResults?: number; signal?: AbortSignal },
) => Promise<{ matches: string[] }>;

interface ExtensionEntry {
  name: string;
  displayName?: string;
  description?: string;
  isActive: boolean;
}

type LoadExtensionsStatusFn = () => Promise<{
  extensions: ExtensionEntry[];
}>;

interface DirectoryEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  ignored: boolean;
}

type ListDirectoryFn = (
  dirPath: string,
  options?: { signal?: AbortSignal },
) => Promise<{
  kind: 'list';
  path: string;
  entries: DirectoryEntry[];
  truncated: boolean;
}>;

interface McpServerEntry {
  kind: 'mcp_server';
  name: string;
  disabled: boolean;
  mcpStatus?: string;
  resourceCount?: number;
  description?: string;
}

type LoadMcpStatusFn = () => Promise<{
  servers: McpServerEntry[];
}>;

type LoadMcpResourcesFn = (
  serverName: string,
  options?: { signal?: AbortSignal },
) => Promise<{
  resources: Array<{
    uri: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
    size?: number;
  }>;
}>;

// 【補足】`Awaited<ReturnType<F>>` は「関数 F の戻り値 Promise が解決した後の型」を取り出す型演算。
type DirectoryListing = Awaited<ReturnType<ListDirectoryFn>>;
type GlobWorkspaceResult = Awaited<ReturnType<GlobWorkspaceFn>>;
type ExtensionsStatus = Awaited<ReturnType<LoadExtensionsStatusFn>>;
export type McpStatus = Awaited<ReturnType<LoadMcpStatusFn>>;
type McpResources = Awaited<ReturnType<LoadMcpResourcesFn>>;

// 【補足】組み込みプロバイダーの結果キャッシュ。値は Promise のまま保持するので、同じキーへの同時要求は
// 1 回の通信を共有する。ディレクトリ一覧は dirPath、glob 結果はパターン、MCP リソースはサーバー名がキー。
// useAtMentionMenu.ts 側で、メニューを閉じたとき・ワークスペースが切り替わったとき・アンマウント時に作り直される。
export interface BuiltinProviderCache {
  directories: Map<string, Promise<DirectoryListing>>;
  globResults: Map<string, Promise<GlobWorkspaceResult>>;
  extensionsStatus?: Promise<ExtensionsStatus>;
  mcpStatus?: Promise<McpStatus>;
  mcpResources: Map<string, Promise<McpResources>>;
}

export function createBuiltinProviderCache(): BuiltinProviderCache {
  return {
    directories: new Map(),
    globResults: new Map(),
    mcpResources: new Map(),
  };
}

// 【補足】キャッシュ付き読み込み。キャッシュに無ければ load() を呼んで Promise を登録する。
// - 失敗したらキャッシュから消す（次回再試行できるように）
// - 完了前に signal が中断されたらキャッシュから消す（中断された要求の Promise を他が使い回さないように）
// - `cache.get(key) === promise` の確認は、既に別の Promise に置き換わっていたら消さないための保護
export function getCached<K, V>(
  cache: Map<K, Promise<V>>,
  key: K,
  load: () => Promise<V>,
  signal: AbortSignal,
) {
  let promise = cache.get(key);
  if (!promise) {
    const discard = () => {
      if (cache.get(key) === promise) cache.delete(key);
    };
    promise = load().then(
      (value) => {
        signal.removeEventListener('abort', discard);
        return value;
      },
      (error) => {
        signal.removeEventListener('abort', discard);
        discard();
        throw error;
      },
    );
    cache.set(key, promise);
    if (signal.aborted) discard();
    else signal.addEventListener('abort', discard, { once: true });
  }
  return promise;
}

// 【補足】プロバイダーが使うワークスペース操作。いずれも省略可能で、無い機能は候補に出さない。
// searchWorkspaceFiles はファイル名検索（あれば glob より優先）、prepareFileReference は参照挿入前の前処理、
// scopeKey はキャッシュのスコープ識別子、filesOnly はファイルのみ（ディレクトリ自体の参照を出さない）。
export interface AtMentionWorkspaceActions {
  globWorkspace?: GlobWorkspaceFn;
  searchWorkspaceFiles?: (
    query: string,
    signal: AbortSignal,
  ) => Promise<string[]>;
  prepareFileReference?: (
    tag: WebShellComposerTag,
  ) => Promise<WebShellComposerTag>;
  onFileReferenceDiscarded?: () => void;
  scopeKey?: string;
  filesOnly?: boolean;
  loadExtensionsStatus?: LoadExtensionsStatusFn;
  listDirectory?: ListDirectoryFn;
  loadMcpStatus?: LoadMcpStatusFn;
  loadMcpResources?: LoadMcpResourcesFn;
}

// 【補足】メニューの 1 項目。kind の意味: 'insert' は選ぶと insertText を挿入、'directory' はそのディレクトリへ
// 潜る、'mcp-server' はそのサーバーのリソース一覧へ潜る、'upload' はファイルアップロードを開始する。
export interface AtMentionItem extends WebShellAtItem {
  kind?: 'insert' | 'directory' | 'mcp-server' | 'upload';
  fileKind?: DirectoryEntry['kind'];
  targetPath?: string;
  serverName?: string;
}

export const ITEM_LIMIT = 50;
// The empty-query file root view prefixes the current-directory item and,
// when upload is available, the upload item ahead of the file entries.
// クエリが空のファイルのルート表示では、ファイル項目の前に「現在のディレクトリ」項目と、
// アップロードが使えるときは「アップロード」項目を置くので、その 2 件分だけ上限を増やす。
export const FILE_ROOT_ITEM_LIMIT = ITEM_LIMIT + 2;
export const FILE_PROVIDER_ID = 'files';
export const EXTENSIONS_PROVIDER_ID = 'extensions';
export const MCP_RESOURCES_PROVIDER_ID = 'mcp-resources';
export const BUILTIN_PROVIDER_IDS: readonly WebShellBuiltinAtProviderId[] = [
  FILE_PROVIDER_ID,
  EXTENSIONS_PROVIDER_ID,
  MCP_RESOURCES_PROVIDER_ID,
];
// 【補足】ESC（0x1B）で始まる ANSI エスケープシーケンス（端末の色指定など）を検出する正規表現。
const ESC = String.fromCharCode(27);
const ANSI_RE = new RegExp(`${ESC}(?:[@-Z\\\\-_]|\\[[0-?]*[ -/]*[@-~])`, 'g');
// Strip zero-width and BiDi controls so provider text cannot spoof paths/URIs.
// ゼロ幅文字と BiDi（双方向テキスト）制御文字を除去し、プロバイダーのテキストでパスや URI を
// 偽装（表示順を入れ替えて別のファイル名に見せる等）できないようにする。
const BIDI_CONTROL_RE = /[\u200B\u200E\u200F\u061C\u2066-\u2069\u202A-\u202E]/g;
// 【補足】サニタイズの結果が空になった場合に代わりに表示する文字列。
export const SAFE_DISPLAY_FALLBACK = '[invalid]';
// 【補足】`@` 参照の中でそのまま書けない文字（文字・数字・`_./-` 以外）。これらは `\` でエスケープする。
const AT_REFERENCE_UNSAFE_CHARS = /[^\p{L}\p{N}_./-]/gu;

function joinWorkspacePath(dirPath: string, name: string): string {
  if (dirPath === '.' || dirPath === '') return name;
  return `${dirPath.replace(/\/+$/, '')}/${name}`;
}

// 【補足】パスを正規化する。空要素と `.` を除き、`..` で 1 つ上がる。結果が空なら '.'（ルート）。
// 例: './src/../lib//a' → 'lib/a'。ルートより上へは出られない（pop が空配列で何もしない）。
export function normalizeDirectoryPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : '.';
}

// 【補足】ユーザー入力を glob パターンに安全に埋め込む。英字は `[aA]` の形にして大文字小文字を区別しない検索にし、
// glob の特殊文字（`*?[]{}()!@+|\`）はバックスラッシュでエスケープする。
export function escapeGlobQuery(query: string): string {
  return Array.from(query, (char) => {
    if (/[a-z]/i.test(char)) {
      return `[${char.toLowerCase()}${char.toUpperCase()}]`;
    }
    return /[\\*?[{\]}()!@+|]/.test(char) ? `\\${char}` : char;
  }).join('');
}

// 【補足】ファイル検索用の glob パターン。例: クエリ 'App' → '**/*[aA][pP][pP]*'（どの階層でも部分一致）。
export function fileSearchGlobPattern(query: string): string {
  const normalizedQuery = unescapeAtReferenceText(query).replace(/^\.\//, '');
  return normalizedQuery ? `**/*${escapeGlobQuery(normalizedQuery)}*` : '**/*';
}

export function matchesQuery(
  query: string,
  ...values: Array<string | undefined>
) {
  const lowerQuery = query.toLowerCase();
  return values.some((value) => value?.toLowerCase().includes(lowerQuery));
}

// 【補足】ディレクトリ参照として挿入するテキスト（ルートなら '@./ '、それ以外は '@dir/ '）。
function directoryInsertText(path: string): string {
  const normalized = normalizeDirectoryPath(path);
  const safePath = sanitizeInsertText(normalized);
  return normalized === '.' ? '@./ ' : `@${escapeAtReferenceText(safePath)}/ `;
}

export function escapeAtReferenceText(ref: string): string {
  return ref.replace(AT_REFERENCE_UNSAFE_CHARS, '\\$&');
}

export function unescapeAtReferenceText(ref: string): string {
  return ref.replace(/\\(.)/g, '$1');
}

// 【補足】C0 制御文字（0x00〜0x1F）、DEL（0x7F）、C1 制御文字（0x80〜0x9F）以外なら安全な文字。
function isSafeTextChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code > 0x1f && code !== 0x7f && (code < 0x80 || code > 0x9f);
}

// 【補足】ファイルクエリを「ディレクトリ部分」と「エントリ名の検索語」に分ける。
// 例: 現在ディレクトリ 'src' でクエリ 'hooks/use' → { dirPath: 'src/hooks', entryQuery: 'use' }。
// スラッシュを含まなければ現在ディレクトリ（fallbackDir）内を検索する。
export function splitFileQuery(query: string, fallbackDir: string) {
  const normalizedQuery = unescapeAtReferenceText(query)
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/');
  const slashIndex = normalizedQuery.lastIndexOf('/');
  if (slashIndex < 0) {
    return {
      dirPath: normalizeDirectoryPath(fallbackDir),
      entryQuery: normalizedQuery,
    };
  }
  const dirQuery = normalizedQuery.slice(0, slashIndex);
  const fallback = normalizeDirectoryPath(fallbackDir);
  const dirPath =
    fallback === '.' ? dirQuery : joinWorkspacePath(fallback, dirQuery);
  return {
    dirPath: normalizeDirectoryPath(dirPath),
    entryQuery: normalizedQuery.slice(slashIndex + 1),
  };
}

// 【補足】表示用のサニタイズ: ANSI・BiDi・制御文字を除去し、連続空白を 1 つにまとめて trim。空なら undefined。
// 下の sanitizeInsertText は挿入用で、空白を潰さず（ファイル名を変えないため）、空ならフォールバック文字列を返す。
export function sanitizeDisplayText(raw: string): string | undefined {
  const stripped = raw
    .replace(ANSI_RE, '')
    .replace(BIDI_CONTROL_RE, '')
    .split('')
    .filter(isSafeTextChar)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length > 0 ? stripped : undefined;
}

export function sanitizeInsertText(raw: string): string {
  const stripped = raw
    .replace(ANSI_RE, '')
    .replace(BIDI_CONTROL_RE, '')
    .split('')
    .filter(isSafeTextChar)
    .join('');
  return stripped.length > 0 ? stripped : SAFE_DISPLAY_FALLBACK;
}

/**
 * Build the composer insert text for a workspace file reference, e.g.
 * `@path/to/file `. Shared by the @ file provider and the file-upload flow so
 * both escape identically (filenames with spaces / non-ASCII / `%` are common).
 *
 * 日本語
 * ワークスペースのファイル参照として入力欄に挿入するテキスト（例: `@path/to/file `）を組み立てる。
 * @ ファイルプロバイダーとファイルアップロードの流れで共有し、両者が同じ方法でエスケープするようにする
 * （空白・非 ASCII・`%` を含むファイル名はよくある）。
 */
export function fileReferenceInsertText(filePath: string): string {
  return `@${escapeAtReferenceText(sanitizeInsertText(filePath))} `;
}

export function safeDisplayText(raw: string | undefined): string {
  if (raw === undefined) return SAFE_DISPLAY_FALLBACK;
  return sanitizeDisplayText(raw) ?? SAFE_DISPLAY_FALLBACK;
}

function sanitizeOptionalInsertText(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  return sanitizeInsertText(raw).trim();
}

// 【補足】入力欄タグ（チップ表示される参照）の文字列フィールドをサニタイズする。icon / metadata はそのまま。
function sanitizeComposerTag(
  tag: WebShellComposerTag | undefined,
): WebShellComposerTag | undefined {
  if (!tag) return undefined;
  const kind =
    tag.kind === undefined ? undefined : sanitizeDisplayText(tag.kind);
  return {
    id: sanitizeDisplayText(tag.id) ?? SAFE_DISPLAY_FALLBACK,
    label: tag.label === undefined ? undefined : sanitizeDisplayText(tag.label),
    value: tag.value === undefined ? undefined : sanitizeDisplayText(tag.value),
    removable: tag.removable,
    kind,
    icon: tag.icon,
    metadata: tag.metadata,
    serialized: sanitizeOptionalInsertText(tag.serialized),
  };
}

// 【補足】候補項目の全テキストをサニタイズする。ホストが追加した独自プロバイダー（customProvider）の項目は
// 信頼度が低いので、内部用のフィールド（targetPath・serverName）を削除し、kind を 'insert' に固定する。
// これにより独自プロバイダーが「任意のディレクトリへ潜る」「MCP サーバーを開く」動作を起こせない。
export function sanitizeAtMentionItem(
  item: AtMentionItem,
  options?: { customProvider?: boolean },
): AtMentionItem {
  const sanitized = {
    ...item,
    label: sanitizeDisplayText(item.label) ?? safeDisplayText(item.id),
    description:
      item.description === undefined
        ? undefined
        : sanitizeDisplayText(item.description),
    subtitle:
      item.subtitle === undefined
        ? undefined
        : sanitizeDisplayText(item.subtitle),
    detail:
      item.detail === undefined ? undefined : sanitizeDisplayText(item.detail),
    icon: item.icon,
    iconTooltip:
      item.iconTooltip === undefined
        ? undefined
        : sanitizeDisplayText(item.iconTooltip),
    insertText:
      item.insertText === undefined
        ? undefined
        : sanitizeInsertText(item.insertText),
    composerTag: sanitizeComposerTag(item.composerTag),
  };
  if (!options?.customProvider) {
    return sanitized;
  }
  const safe = { ...sanitized };
  delete safe.targetPath;
  delete safe.serverName;
  return {
    ...safe,
    kind: 'insert',
  };
}

// 【補足】項目を選んだときに入力欄へ付けるタグを作る。項目自身が composerTag を持てばそれを使い、
// 無ければ組み込みプロバイダーの種類（拡張機能・MCP・ファイル）に応じて作る。該当しなければ null（タグ無し）。
// serialized は送信時にプロンプトへ書き出される文字列（挿入テキストを trim したもの）。
export function createComposerTagForItem(
  providerId: string | undefined,
  item: AtMentionItem,
  insert: string,
): WebShellComposerTag | null {
  const serialized = insert.trim();
  if (!serialized) return null;
  if (item.composerTag) {
    return {
      ...item.composerTag,
      serialized: item.composerTag.serialized?.trim() || serialized,
    };
  }
  if (providerId === EXTENSIONS_PROVIDER_ID) {
    return {
      id: `extension:${serialized}`,
      kind: 'extension',
      value: item.label,
      serialized,
    };
  }
  if (providerId === MCP_RESOURCES_PROVIDER_ID) {
    return {
      id: `mcp:${serialized}`,
      kind: 'mcp',
      value: item.label,
      serialized,
    };
  }
  if (providerId === FILE_PROVIDER_ID) {
    return {
      id: `file:${serialized}`,
      kind: 'file',
      value: item.description ?? item.label,
      metadata: { fileKind: item.fileKind, filePath: item.targetPath },
      serialized,
    };
  }
  return null;
}

// 【補足】ファイルプロバイダーを作る。search() は次の優先順で候補を求める:
// 1. クエリがあり '/' で終わらず、searchWorkspaceFiles があれば → ファイル名検索の結果
// 2. listDirectory があり、（クエリが空 または ディレクトリ閲覧モードで '/' 終わり または glob が無い）なら
//    → ディレクトリ一覧（ignore 対象を除き、名前で絞り込み、ディレクトリ優先・名前順）。
//    先頭にアップロード項目と現在ディレクトリ項目を付ける
// 3. それ以外は → glob（fileSearchGlobPattern）でワークスペース全体を検索
// 引数はゲッター関数で受け取り、呼び出し時点の最新の操作・現在ディレクトリ・キャッシュを使う。
// 中断（signal.aborted）された場合は空配列を返し、警告ログも出さない。
export function createFileProvider(
  getActions: () => AtMentionWorkspaceActions | undefined,
  getCurrentDir: () => string,
  getCache: () => BuiltinProviderCache,
  label: string,
  description: string,
  getUploadItem: () => AtMentionItem | null,
  browseDirectories = false,
): WebShellAtProvider {
  return {
    id: FILE_PROVIDER_ID,
    label,
    description,
    order: 1,
    async search({ query, signal }) {
      const actions = getActions();
      const currentDir = normalizeDirectoryPath(getCurrentDir());
      const listDirectory = actions?.listDirectory;
      if (query && !query.endsWith('/') && actions?.searchWorkspaceFiles) {
        const files = await actions.searchWorkspaceFiles(query, signal);
        return files.map(
          (file): AtMentionItem => ({
            id: `file:${file}`,
            label: safeDisplayText(file),
            targetPath: file,
            insertText: fileReferenceInsertText(file),
            kind: 'insert',
            fileKind: 'file',
          }),
        );
      }
      if (
        listDirectory &&
        (!query ||
          (browseDirectories && query.endsWith('/')) ||
          !actions?.globWorkspace)
      ) {
        try {
          const { dirPath, entryQuery } = splitFileQuery(query, currentDir);
          const lowerQuery = entryQuery.toLowerCase();
          const listing = await getCached(
            getCache().directories,
            dirPath,
            () => listDirectory(dirPath, { signal }),
            signal,
          );
          if (signal.aborted) return [];
          const entries = listing.entries
            .filter((entry) => !entry.ignored)
            .filter((entry) => entry.name.toLowerCase().includes(lowerQuery))
            .sort((a, b) => {
              if (a.kind === 'directory' && b.kind !== 'directory') return -1;
              if (a.kind !== 'directory' && b.kind === 'directory') return 1;
              return a.name.localeCompare(b.name);
            });
          const currentDirectoryItem: AtMentionItem = {
            id: `current:${dirPath}`,
            label: directoryInsertText(dirPath).trim(),
            description: sanitizeDisplayText(dirPath),
            insertText: directoryInsertText(dirPath),
            kind: 'insert',
            fileKind: 'directory',
          };
          // The upload item only shows with an empty entry query (like the
          // current-directory item) so it never pollutes filtered results.
          // アップロード項目は（現在ディレクトリ項目と同様に）エントリの検索語が空のときだけ表示し、
          // 絞り込み結果に紛れ込まないようにする。
          const uploadItem = entryQuery ? null : getUploadItem();
          return [
            ...(uploadItem ? [uploadItem] : []),
            ...(entryQuery || actions?.filesOnly ? [] : [currentDirectoryItem]),
            ...entries.slice(0, ITEM_LIMIT).map((entry): AtMentionItem => {
              const path = joinWorkspacePath(dirPath, entry.name);
              const safeName = safeDisplayText(entry.name);
              const safePath = sanitizeDisplayText(path);
              if (entry.kind === 'directory') {
                return {
                  id: `dir:${path}`,
                  label: `${safeName}/`,
                  description: safePath,
                  kind: 'directory',
                  targetPath: path,
                };
              }
              return {
                id: `file:${path}`,
                targetPath: path,
                label: safeName,
                description: safePath,
                insertText: fileReferenceInsertText(path),
                kind: 'insert',
                fileKind: entry.kind,
              };
            }),
          ].slice(0, entryQuery ? ITEM_LIMIT : FILE_ROOT_ITEM_LIMIT);
        } catch (error) {
          if (!signal.aborted) {
            console.warn('Failed to load @ file suggestions', error);
          }
          throw error;
        }
      }
      const globWorkspace = actions?.globWorkspace;
      if (!globWorkspace) {
        console.warn(
          '[@mention] file provider unavailable: workspace actions are not configured',
        );
        return [];
      }
      try {
        const pattern = fileSearchGlobPattern(query);
        const result = await getCached(
          getCache().globResults,
          pattern,
          () => globWorkspace(pattern, { maxResults: ITEM_LIMIT, signal }),
          signal,
        );
        if (signal.aborted) return [];
        return result.matches
          .filter((file) => file !== '.')
          .map((file) => ({
            id: file,
            label: safeDisplayText(file),
            insertText: fileReferenceInsertText(file),
            kind: 'insert',
            fileKind: 'file',
          }));
      } catch (error) {
        if (!signal.aborted) {
          console.warn('Failed to load @ file suggestions', error);
        }
        throw error;
      }
    },
  };
}

// 【補足】拡張機能プロバイダーを作る。有効な拡張機能だけを `@ext:<name>` 候補にし、名前か説明で絞り込み、
// クエリで始まるものを先に、その後は名前順に並べる。拡張機能の状態は 1 回だけ取得してキャッシュし、
// 失敗したらキャッシュを消して次回再取得する（`??=` で未取得時だけ代入）。
export function createExtensionProvider(
  getActions: () => AtMentionWorkspaceActions | undefined,
  getCache: () => BuiltinProviderCache,
  label: string,
  description: string,
): WebShellAtProvider {
  return {
    id: EXTENSIONS_PROVIDER_ID,
    label,
    description,
    order: 2,
    async search({ query, signal }) {
      const loadExtensionsStatus = getActions()?.loadExtensionsStatus;
      if (!loadExtensionsStatus) return [];
      try {
        const cache = getCache();
        cache.extensionsStatus ??= loadExtensionsStatus().catch((error) => {
          cache.extensionsStatus = undefined;
          throw error;
        });
        const status = await cache.extensionsStatus;
        if (signal.aborted) return [];
        const lowerQuery = query.toLowerCase();
        return status.extensions
          .filter((ext) => ext.isActive)
          .map((ext) => {
            const label = safeDisplayText(ext.name);
            const insertName = escapeAtReferenceText(
              sanitizeInsertText(ext.name),
            );
            const serialized = `@ext:${insertName}`;
            const displayName = sanitizeDisplayText(ext.displayName ?? '');
            const description = sanitizeDisplayText(ext.description ?? '');
            return {
              id: ext.name,
              label,
              description:
                displayName && displayName !== label
                  ? displayName
                  : description,
              detail:
                displayName && description
                  ? `${displayName} - ${description}`
                  : (displayName ?? description),
              composerTag: {
                id: `extension:${serialized}`,
                kind: 'extension',
                value: displayName || label,
                serialized,
              },
              insertText: `${serialized} `,
            };
          })
          .filter((ext) => {
            return matchesQuery(lowerQuery, ext.label, ext.description);
          })
          .sort((a, b) => {
            const aLabel = a.label.toLowerCase();
            const bLabel = b.label.toLowerCase();
            const aPrefix = aLabel.startsWith(lowerQuery) ? 0 : 1;
            const bPrefix = bLabel.startsWith(lowerQuery) ? 0 : 1;
            if (aPrefix !== bPrefix) return aPrefix - bPrefix;
            return aLabel.localeCompare(bLabel);
          });
      } catch (error) {
        if (!signal.aborted) {
          console.warn('Failed to load @ extension suggestions', error);
        }
        throw error;
      }
    },
  };
}

// 【補足】MCP リソースプロバイダーを作る。無効でない MCP サーバーを候補に出す。
// - リソース数が 0、またはリソース一覧を取得できない場合 → サーバー自体への参照 `@mcp:<server>` を挿入する項目
// - それ以外 → kind 'mcp-server' の項目（選ぶと useAtMentionMenu.ts 側でそのサーバーのリソース一覧へ潜る）
// description にはリソース数（formatResourceCount で多言語整形）を表示する。
export function createMcpResourcesProvider(
  getActions: () => AtMentionWorkspaceActions | undefined,
  getCache: () => BuiltinProviderCache,
  label: string,
  description: string,
  formatResourceCount: (count: number) => string,
): WebShellAtProvider {
  return {
    id: MCP_RESOURCES_PROVIDER_ID,
    label,
    description,
    order: 3,
    async search({ query, signal }) {
      const loadMcpStatus = getActions()?.loadMcpStatus;
      if (!loadMcpStatus) return [];
      try {
        const cache = getCache();
        cache.mcpStatus ??= loadMcpStatus().catch((error) => {
          cache.mcpStatus = undefined;
          throw error;
        });
        const status = await cache.mcpStatus;
        if (signal.aborted) return [];
        const lowerQuery = query.toLowerCase();
        return status.servers
          .filter((server) => !server.disabled)
          .map((server): AtMentionItem => {
            const safeName = sanitizeInsertText(server.name);
            const count =
              server.resourceCount === undefined
                ? undefined
                : formatResourceCount(server.resourceCount);
            if (server.resourceCount === 0 || !getActions()?.loadMcpResources) {
              return {
                id: `mcp-server-ref:${server.name}`,
                label: safeDisplayText(server.name),
                description: sanitizeDisplayText(server.description ?? ''),
                detail: sanitizeDisplayText(server.description ?? ''),
                insertText: `@mcp:${escapeAtReferenceText(safeName)} `,
                kind: 'insert',
              };
            }
            return {
              id: `mcp-server:${server.name}`,
              label: safeDisplayText(server.name),
              description:
                count === undefined
                  ? sanitizeDisplayText(server.description ?? '')
                  : count,
              detail: sanitizeDisplayText(server.description ?? ''),
              kind: 'mcp-server',
              serverName: server.name,
            };
          })
          .filter((server) => {
            return matchesQuery(lowerQuery, server.label, server.description);
          })
          .sort((a, b) => a.label.localeCompare(b.label));
      } catch (error) {
        if (!signal.aborted) {
          console.warn('Failed to load @ MCP resource suggestions', error);
        }
        throw error;
      }
    },
  };
}
