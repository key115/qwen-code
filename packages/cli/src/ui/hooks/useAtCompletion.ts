/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useReducer, useRef } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { FileSearch } from '@qwen-code/qwen-code-core/utils/filesearch/fileSearch.js';
import { FileSearchFactory } from '@qwen-code/qwen-code-core/utils/filesearch/fileSearch.js';
import { escapePath } from '@qwen-code/qwen-code-core/utils/paths.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import { MAX_SUGGESTIONS_TO_SHOW } from '../components/SuggestionsDisplay.js';
import { matchMcpServerPrefix, buildMcpResourceRef } from './mcpResourceRef.js';
import { getExtensionSuggestions } from './extension-mention-ref.js';
import { getSessionSuggestions } from './session-completion.js';
import { buildMcpServerRef } from '../../utils/mcp-server-mention.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 入力欄で `@` に続けて文字を打ったときの補完候補を作る React フック。
// 候補の種類と並び順: 拡張機能 → MCP サーバー言及（@mcp:）→ MCP リソースサーバー（server:）→
// MCP リソース（全サーバー横断）→ ファイル（ファイル検索）→ 過去セッション。
// `@server:` の形が既知の MCP サーバーに一致した場合だけは、そのサーバーのリソース候補のみを返す。
// 呼び出し元: packages/cli/src/ui/hooks/useCommandCompletion.tsx（@ 補完モード時に有効化される）、
// packages/cli/src/ui/opentui/input-prompt.tsx。
// 内部は useReducer による状態機械（IDLE → INITIALIZING → READY ⇄ SEARCHING、失敗時 ERROR）で、
// 「状態の遷移を決める effect」と「状態に応じて非同期処理を行う worker effect」に分かれている。
// ファイル検索本体は packages/core/src/utils/filesearch/fileSearch.ts の FileSearchFactory。

/**
 * Resource → suggestion input shape. Structurally satisfied by core's
 * `DiscoveredMCPResource` (typed locally to avoid a core import / rebuild).
 *
 * 日本語
 * リソース → 補完候補への変換に使う入力の形。core の `DiscoveredMCPResource` は構造的にこの型を満たす
 * （core の import や再ビルドを避けるため、ここでローカルに型定義している）。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、同じプロパティを持てば別の型名でも代入できる。
 * Java の名前的型付け（nominal typing）とは異なる点に注意。
 */
type CompletableResource = {
  uri: string;
  name?: string;
  title?: string;
  serverName: string;
};

/**
 * Lower rank = better match; `Infinity` means no match (filtered out). Shared by
 * the per-server and global resource paths so their ranking can't drift, best
 * first: URI prefix, then friendly-name prefix, then URI substring, then name
 * substring. `query` must already be lower-cased.
 *
 * 日本語
 * ランクが小さいほど良い一致。`Infinity` は不一致（除外される）。サーバー指定と全体検索の両方の
 * リソース経路で共有し、順位付けがずれないようにしている。良い順に: URI の前方一致、親しみやすい名前
 * （friendly name）の前方一致、URI の部分一致、名前の部分一致。`query` は小文字化済みであること。
 */
function rankResourceMatch(
  uri: string,
  friendly: string,
  query: string,
): number {
  if (uri.startsWith(query)) return 0;
  if (friendly.startsWith(query)) return 1;
  if (uri.includes(query)) return 2;
  if (friendly.includes(query)) return 3;
  return Infinity;
}

/**
 * Rank `resources` against `query` (already lower-cased) and project the matches
 * onto completion suggestions, best first (ties break by the canonical
 * `@server:uri` reference for a stable order).
 *
 * The partial is matched case-INsensitively against each resource's URI AND its
 * friendly name/title (the same `title || name` the `/mcp` dialog shows), so a
 * user who only remembers the human-readable name — not the URI — still gets
 * completions. An empty `query` matches every resource (`''` is a substring of
 * every string); callers gate that where it is unwanted.
 *
 * The injected `value` is always the canonical `@server:uri` reference (the
 * friendly name is not a referenceable identifier); the name rides along as the
 * suggestion `description` only when it adds information beyond the URI (mirrors
 * the `/mcp` resource list, which dims a redundant name).
 *
 * 日本語
 * `resources` を `query`（小文字化済み）に対して順位付けし、一致したものを良い順に補完候補へ変換する
 * （同順位は正規の `@server:uri` 参照文字列で並べ、順序を安定させる）。
 *
 * 入力の断片は大文字小文字を区別せず、各リソースの URI と、親しみやすい名前／タイトル（`/mcp` ダイアログが
 * 表示するのと同じ `title || name`）の両方に照合される。URI ではなく人間向けの名前しか覚えていない
 * ユーザーでも補完できるようにするため。空の `query` はすべてのリソースに一致する（`''` は任意の文字列の
 * 部分文字列）ので、それが望ましくない箇所では呼び出し側で除外する。
 *
 * 挿入される `value` は常に正規の `@server:uri` 参照（親しみやすい名前は参照可能な識別子ではない）。
 * 名前は URI 以上の情報を持つ場合にだけ候補の `description` として添える（冗長な名前を薄く表示する
 * `/mcp` のリソース一覧と同じ方針）。
 */
function rankResourcesToSuggestions(
  resources: CompletableResource[],
  query: string,
): Suggestion[] {
  return resources
    .map((resource) => {
      const friendly = resource.title || resource.name || '';
      return {
        resource,
        friendly,
        ref: buildMcpResourceRef(resource.serverName, resource.uri),
        rank: rankResourceMatch(
          resource.uri.toLowerCase(),
          friendly.toLowerCase(),
          query,
        ),
      };
    })
    .filter((m) => m.rank !== Infinity)
    .sort((a, b) => a.rank - b.rank || a.ref.localeCompare(b.ref))
    .slice(0, MAX_SUGGESTIONS_TO_SHOW * 3)
    .map((m) => ({
      label: m.ref,
      value: m.ref,
      description:
        m.friendly && m.friendly !== m.resource.uri ? m.friendly : undefined,
      isDirectory: false,
    }));
}

/**
 * `@server:uri` per-server MCP resource completion. Returns suggestions when
 * `pattern` is of the form `<server>:<partial>` and `<server>` is a configured
 * MCP server (so a plain file path containing ':' is never hijacked); returns
 * `null` otherwise to let the caller fall through to filesystem search (and the
 * global path below). The resource list comes from the post-discovery
 * `ResourceRegistry`, so an empty result before discovery simply shows nothing.
 *
 * 日本語
 * `@server:uri` 形式の、サーバー単位の MCP リソース補完。`pattern` が `<server>:<partial>` の形で、
 * `<server>` が設定済みの MCP サーバーであるときに候補を返す（そのため ':' を含む普通のファイルパスが
 * 横取りされることはない）。それ以外は `null` を返し、呼び出し側がファイルシステム検索（と下の全体検索）
 * へ進めるようにする。リソース一覧は検出（discovery）後の `ResourceRegistry` から取るので、
 * 検出前は結果が空で単に何も表示されない。
 */
function getMcpResourceSuggestions(
  config: Config | undefined,
  pattern: string,
): Suggestion[] | null {
  if (!config) return null;
  // Don't surface resource URIs in an untrusted folder: the read path
  // (`ToolRegistry.readMcpResource`) is blocked there, so completing them
  // would both mislead and leak the existence of a server's resources.
  // 信頼されていないフォルダではリソース URI を表示しない: 読み取り経路
  // （`ToolRegistry.readMcpResource`）がそこではブロックされるので、補完すると誤解を招くうえ、
  // サーバーのリソースの存在を漏らすことにもなる。
  if (config.isTrustedFolder?.() === false) return null;
  // Shared longest-prefix match (see `matchMcpServerPrefix`) so the
  // completion path and the `@server:uri` injection path stay in lockstep.
  // 共通の最長前方一致（`matchMcpServerPrefix` 参照）を使い、補完経路と `@server:uri` の
  // 挿入（展開）経路の判定が常に一致するようにする。
  const mcpServers = config.getMcpServers?.() || {};
  const match = matchMcpServerPrefix(pattern, Object.keys(mcpServers));
  if (!match) return null;
  const resources =
    config.getResourceRegistry?.()?.getResourcesByServer(match.serverName) ??
    [];
  return rankResourcesToSuggestions(resources, match.rest.toLowerCase());
}

/**
 * Bare `@<partial>` GLOBAL MCP resource completion. When the partial carries no
 * `<server>:` prefix (so `getMcpResourceSuggestions` doesn't apply), match it
 * against EVERY discovered resource across all servers, so a user can pull up a
 * resource by a memorable fragment of its URI/name without first recalling which
 * server exposes it. The injected `value` is still the canonical `@server:uri`.
 *
 * Returns `[]` (never `null`): like `getMcpServerSuggestions`, these are
 * surfaced ALONGSIDE the filesystem results, never replacing them. The empty
 * partial (bare `@`) is intentionally excluded — every resource would otherwise
 * match — keeping the bare `@` a files-only view.
 *
 * 日本語
 * 単独の `@<partial>` に対する、全体（GLOBAL）の MCP リソース補完。断片に `<server>:` の接頭辞が無い
 * （`getMcpResourceSuggestions` が適用されない）場合、全サーバーで検出されたすべてのリソースと照合する。
 * どのサーバーが公開しているかを思い出さなくても、URI や名前の覚えている断片からリソースを呼び出せる。
 * 挿入される `value` は依然として正規の `@server:uri`。
 *
 * 返すのは `[]` で、決して `null` ではない: `getMcpServerSuggestions` と同様、これらはファイルシステムの
 * 結果と「並べて」表示され、置き換えることはない。空の断片（単独の `@`）は意図的に除外する —
 * そうしないとすべてのリソースが一致してしまうため — これで単独の `@` はファイルだけの表示に保たれる。
 */
function getGlobalMcpResourceSuggestions(
  config: Config | undefined,
  pattern: string,
): Suggestion[] {
  if (!config) return [];
  if (config.isTrustedFolder?.() === false) return [];
  if (pattern.length === 0) return [];
  const resources = config.getResourceRegistry?.()?.getAllResources?.() ?? [];
  return rankResourcesToSuggestions(resources, pattern.toLowerCase());
}

/**
 * `@mcp:<partial>` mention suggestions. Bare `@` stays files-only; otherwise
 * these are prepended beside file/resource matches without replacing them.
 *
 * 日本語
 * `@mcp:<partial>` によるサーバー言及（mention）の候補。単独の `@` はファイルのみのまま。
 * それ以外では、ファイルやリソースの一致を置き換えずにその前へ追加される。
 * 【注意: 実装との差異】実装は pattern が空でも早期 return しない（空文字は全サーバー名に部分一致する）。
 * 単独 `@` での表示を抑えるのが呼び出し側の責務なのか、別の箇所で除外されているのかはこのファイルからは確認できない【推測】。
 */
function getMcpServerMentionSuggestions(
  config: Config | undefined,
  pattern: string,
): Suggestion[] {
  if (!config) return [];
  if (config.isTrustedFolder?.() === false) return [];
  const mcpServers = config.getMcpServers?.() || {};
  const query = pattern.startsWith('mcp:')
    ? pattern.slice('mcp:'.length).toLowerCase()
    : pattern.toLowerCase();
  return Object.keys(mcpServers)
    .filter((name) => name.toLowerCase().includes(query))
    .sort((a, b) => {
      const aLower = a.toLowerCase();
      const bLower = b.toLowerCase();
      const aPrefix = aLower.startsWith(query) ? 0 : 1;
      const bPrefix = bLower.startsWith(query) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return aLower.localeCompare(bLower);
    })
    .map((name) => ({
      label: buildMcpServerRef(name),
      value: buildMcpServerRef(name),
      description: t('MCP server'),
      isDirectory: false,
    }))
    .slice(0, MAX_SUGGESTIONS_TO_SHOW);
}

// 【補足】リソースを 1 件以上持つ MCP サーバー名を `server:` の形で候補にする（前方一致のみ）。
// isDirectory: true にしているので、選択するとディレクトリのように続けて `@server:` 配下の
// リソース補完へ進める。空の pattern（単独の `@`）では何も返さない。
function getMcpServerSuggestions(
  config: Config | undefined,
  pattern: string,
): Suggestion[] {
  if (!config) return [];
  if (config.isTrustedFolder?.() === false) return [];
  if (pattern.length === 0) return [];
  const registry = config.getResourceRegistry?.();
  if (!registry) return [];
  const mcpServers = config.getMcpServers?.() || {};
  const query = pattern.toLowerCase();
  return Object.keys(mcpServers)
    .filter(
      (name) =>
        name.toLowerCase().startsWith(query) &&
        (registry.getResourcesByServer(name)?.length ?? 0) > 0,
    )
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      label: `${name}:`,
      value: `${name}:`,
      description: t('MCP resource server'),
      isDirectory: true,
    }));
}

// 【補足】@ 補完の状態。IDLE（未初期化）→ INITIALIZING（ファイル索引の構築中）→ READY（検索可能）、
// 入力が変わると SEARCHING → 結果が出たら READY に戻る。初期化・検索の失敗は ERROR。
export enum AtCompletionStatus {
  IDLE = 'idle',
  INITIALIZING = 'initializing',
  READY = 'ready',
  SEARCHING = 'searching',
  ERROR = 'error',
}

interface AtCompletionState {
  status: AtCompletionStatus;
  suggestions: Suggestion[];
  isLoading: boolean;
  pattern: string | null;
}

// 【補足】reducer に渡すアクションの判別可能ユニオン（discriminated union）。type フィールドの値で
// payload の型が決まり、switch 内で TypeScript が自動的に型を絞り込む（Java の sealed interface に近い）。
type AtCompletionAction =
  | { type: 'INITIALIZE' }
  | { type: 'INITIALIZE_SUCCESS' }
  | { type: 'SEARCH'; payload: string }
  | { type: 'SEARCH_SUCCESS'; payload: Suggestion[] }
  | { type: 'SET_LOADING'; payload: boolean }
  | { type: 'ERROR' }
  | { type: 'RESET' };

const initialState: AtCompletionState = {
  status: AtCompletionStatus.IDLE,
  suggestions: [],
  isLoading: false,
  pattern: null,
};

// 【補足】状態遷移のみを行う純粋関数（副作用なし）。非同期処理は下の worker effect が担当する。
function atCompletionReducer(
  state: AtCompletionState,
  action: AtCompletionAction,
): AtCompletionState {
  switch (action.type) {
    case 'INITIALIZE':
      return {
        ...state,
        status: AtCompletionStatus.INITIALIZING,
        isLoading: true,
      };
    case 'INITIALIZE_SUCCESS':
      return { ...state, status: AtCompletionStatus.READY, isLoading: false };
    case 'SEARCH':
      // Keep old suggestions, don't set loading immediately
      //
      // 日本語
      // 以前の候補を残し、すぐには読み込み中に切り替えない。
      return {
        ...state,
        status: AtCompletionStatus.SEARCHING,
        pattern: action.payload,
      };
    case 'SEARCH_SUCCESS':
      return {
        ...state,
        status: AtCompletionStatus.READY,
        suggestions: action.payload,
        isLoading: false,
      };
    case 'SET_LOADING':
      // Only show loading if we are still in a searching state
      //
      // 日本語
      // 読み込み中の表示を出すのは、まだ検索中の場合だけ。
      if (state.status === AtCompletionStatus.SEARCHING) {
        return { ...state, isLoading: action.payload, suggestions: [] };
      }
      return state;
    case 'ERROR':
      return {
        ...state,
        status: AtCompletionStatus.ERROR,
        isLoading: false,
        suggestions: [],
      };
    case 'RESET':
      return initialState;
    default:
      return state;
  }
}

// 【補足】フックの引数。結果は戻り値ではなく、呼び出し側から渡された setSuggestions /
// setIsLoadingSuggestions を通して呼び出し側の state に書き込む方式。
export interface UseAtCompletionProps {
  enabled: boolean;
  pattern: string;
  config: Config | undefined;
  cwd: string;
  setSuggestions: (suggestions: Suggestion[]) => void;
  setIsLoadingSuggestions: (isLoading: boolean) => void;
}

export function useAtCompletion(props: UseAtCompletionProps): void {
  const {
    enabled,
    pattern,
    config,
    cwd,
    setSuggestions,
    setIsLoadingSuggestions,
  } = props;
  const [state, dispatch] = useReducer(atCompletionReducer, initialState);
  const fileSearch = useRef<FileSearch | null>(null);
  const searchAbortController = useRef<AbortController | null>(null);
  const slowSearchTimer = useRef<NodeJS.Timeout | null>(null);

  // 【補足】内部 state の候補・読み込み中フラグを、呼び出し側の state へ反映する。
  useEffect(() => {
    setSuggestions(state.suggestions);
  }, [state.suggestions, setSuggestions]);

  useEffect(() => {
    setIsLoadingSuggestions(state.isLoading);
  }, [state.isLoading, setIsLoadingSuggestions]);

  // 【補足】作業ディレクトリや config が変わったら状態をリセットし、古いファイル検索インスタンス
  // （内部でワーカースレッドを持ち得る）を破棄する。
  useEffect(() => {
    dispatch({ type: 'RESET' });
    return () => {
      void fileSearch.current?.dispose?.();
      fileSearch.current = null;
    };
  }, [cwd, config]);

  // Reacts to user input (`pattern`) ONLY.
  //
  // 日本語
  // ユーザー入力の pattern の変化だけに反応する。
  useEffect(() => {
    if (!enabled) {
      // reset when first getting out of completion suggestions
      //
      // 日本語
      // 補完候補の表示を抜けた時点でリセットする。
      if (
        state.status === AtCompletionStatus.READY ||
        state.status === AtCompletionStatus.ERROR
      ) {
        dispatch({ type: 'RESET' });
      }
      return;
    }
    if (pattern === null) {
      dispatch({ type: 'RESET' });
      return;
    }

    if (state.status === AtCompletionStatus.IDLE) {
      dispatch({ type: 'INITIALIZE' });
    } else if (
      (state.status === AtCompletionStatus.READY ||
        state.status === AtCompletionStatus.SEARCHING) &&
      pattern !== state.pattern // Only search if the pattern has changed（パターンが変わった場合にだけ検索する。）
    ) {
      dispatch({ type: 'SEARCH', payload: pattern });
    }
  }, [enabled, pattern, state.status, state.pattern]);

  // The "Worker" that performs async operations based on status.
  //
  // 日本語
  // 状態に応じて非同期処理を実行する部分。
  useEffect(() => {
    let cancelled = false;

    const initialize = async () => {
      try {
        // Dispose previous instance to prevent worker thread leaks on
        // re-initialization (cwd/config change triggers RESET → re-init).
        // 再初期化（cwd/config の変更で RESET → 再初期化が起きる）時にワーカースレッドが
        // リークしないよう、以前のインスタンスを破棄する。
        await fileSearch.current?.dispose?.();
        fileSearch.current = null;

        const searcher = FileSearchFactory.create({
          projectRoot: cwd,
          ignoreDirs: [],
          useGitignore:
            config?.getFileFilteringOptions()?.respectGitIgnore ?? true,
          useQwenignore:
            config?.getFileFilteringOptions()?.respectQwenIgnore ?? true,
          customIgnoreFiles:
            config?.getFileFilteringOptions()?.customIgnoreFiles,
          cache: true,
          cacheTtl: 30, // 30 seconds （キャッシュの有効期間は 30 秒）
          enableRecursiveFileSearch:
            config?.getEnableRecursiveFileSearch() ?? true,
          // Use enableFuzzySearch with !== false to default to true when undefined.
          // enableFuzzySearch は !== false で判定し、未定義のときは既定で true にする。
          enableFuzzySearch:
            config?.getFileFilteringEnableFuzzySearch() !== false,
        });
        await searcher.initialize();
        // Guard against the effect being cleaned up (unmount / cwd change)
        // or superseded by a newer initialize() while we were awaiting.
        // await している間に effect がクリーンアップされた（アンマウント／cwd 変更）か、
        // より新しい initialize() に取って代わられた場合に備えるガード。
        if (cancelled) {
          await searcher.dispose?.();
          return;
        }
        fileSearch.current = searcher;
        dispatch({ type: 'INITIALIZE_SUCCESS' });
        // 【補足】初期化中に入力されていたパターンがあれば、すぐに検索を始める。
        if (state.pattern !== null) {
          dispatch({ type: 'SEARCH', payload: state.pattern });
        }
      } catch (_) {
        if (!cancelled) {
          dispatch({ type: 'ERROR' });
        }
      }
    };

    const search = async () => {
      if (state.pattern === null) {
        return;
      }

      // Extension suggestions are computed synchronously from in-memory data.
      // Unlike MCP servers, they show even on bare `@` (empty pattern) since
      // the extension count is typically small and immediate discoverability
      // matters.
      // 拡張機能の候補はメモリ上のデータから同期的に計算する。MCP サーバーと違い、単独の `@`
      // （空のパターン）でも表示する。拡張機能の数は通常少なく、すぐに見つけられることが重要なため。
      const extensionSuggestions = getExtensionSuggestions(
        config,
        state.pattern,
      );

      // `@server:uri` MCP resource completion short-circuits filesystem
      // search. Synchronous (in-memory registry), so no abort/slow-timer
      // machinery is needed.
      // `@server:uri` の MCP リソース補完はファイルシステム検索を省略（ショートサーキット）する。
      // 同期処理（メモリ上のレジストリ）なので、中断や遅延タイマーの仕組みは不要。
      const resourceSuggestions = getMcpResourceSuggestions(
        config,
        state.pattern,
      );
      if (resourceSuggestions !== null) {
        if (slowSearchTimer.current) {
          clearTimeout(slowSearchTimer.current);
        }
        // When drilling into a specific server's resources (`@server:partial`),
        // extension suggestions are noise — only show resource results here.
        // 特定サーバーのリソースに絞り込んでいる（`@server:partial`）ときは、拡張機能の候補は
        // ノイズになる — ここではリソースの結果だけを表示する。
        dispatch({ type: 'SEARCH_SUCCESS', payload: resourceSuggestions });
        return;
      }

      // No `<server>:` prefix yet — offer, ALONGSIDE the filesystem results
      // (never hiding files): matching MCP servers (discovery, so the user can
      // drill in without knowing a URI) AND resources matched globally by
      // URI/name across all servers. Both computed synchronously and prepended
      // below.
      //
      // 日本語
      // まだ `<server>:` 接頭辞が無い — ファイルシステムの結果と「並べて」（ファイルを隠すことなく）、
      // 一致する MCP サーバー（URI を知らなくても掘り下げられるようにするための発見用）と、
      // 全サーバー横断で URI／名前に一致したリソースを提示する。どちらも同期的に計算し、下で先頭に加える。
      const mcpServerMentionSuggestions = getMcpServerMentionSuggestions(
        config,
        state.pattern,
      );
      const serverSuggestions = getMcpServerSuggestions(config, state.pattern);
      const globalResourceSuggestions = getGlobalMcpResourceSuggestions(
        config,
        state.pattern,
      );
      const mcpSuggestions = [
        ...extensionSuggestions,
        ...mcpServerMentionSuggestions,
        ...serverSuggestions,
        ...globalResourceSuggestions,
      ].map((s) => ({ ...s, category: s.category ?? ('mcp' as const) }));

      // Prior-session suggestions (current project). Kicked off CONCURRENTLY so
      // the disk listing never delays the file-search loading timer below;
      // awaited only when assembling the final payload. A listing failure
      // yields [] so it never blocks file/MCP/extension completion.
      // Merge order invariant: sessions are always appended LAST in every
      // SEARCH_SUCCESS dispatch path (mcp → file → session).
      //
      // 日本語
      // 過去セッションの候補（現在のプロジェクト）。ディスク一覧の取得が下のファイル検索の
      // 読み込み中タイマーを遅らせないよう「並行して」開始し、最終的な結果を組み立てるときにだけ await する。
      // 一覧の取得に失敗したら [] になるので、ファイル／MCP／拡張機能の補完を妨げることはない。
      // 結合順の不変条件: どの SEARCH_SUCCESS の経路でも、セッションは必ず最後に追加する（mcp → file → session）。
      const sessionPromise = getSessionSuggestions(
        cwd,
        state.pattern,
        Date.now(),
        config?.getWorktreeRoot?.(),
      );

      if (!fileSearch.current) {
        // File index not ready yet; still surface non-file matches so they
        // don't have to wait on the crawler.
        // ファイル索引はまだ準備できていない。ファイル以外の一致はクローラーを待たずに表示する。
        const sessionSuggestions = await sessionPromise.catch(
          () => [] as Suggestion[],
        );
        // The disk listing awaited above opens a window in which a newer
        // keystroke may have superseded this search; drop a stale result.
        // 上で await したディスク一覧の取得中に、新しいキー入力がこの検索を置き換えている可能性がある。
        // 古い結果は捨てる。
        if (cancelled) {
          return;
        }
        const scoped = [...mcpSuggestions, ...sessionSuggestions];
        if (scoped.length > 0) {
          if (slowSearchTimer.current) {
            clearTimeout(slowSearchTimer.current);
          }
          dispatch({ type: 'SEARCH_SUCCESS', payload: scoped });
        }
        return;
      }

      if (slowSearchTimer.current) {
        clearTimeout(slowSearchTimer.current);
      }

      // 【補足】ファイル検索は AbortController で中断可能にし、200ms 以内に終わらない場合だけ
      // 「読み込み中」表示を出す（短い検索で表示がちらつかないようにするため）。
      const controller = new AbortController();
      searchAbortController.current = controller;

      slowSearchTimer.current = setTimeout(() => {
        dispatch({ type: 'SET_LOADING', payload: true });
      }, 200);

      try {
        const results = await fileSearch.current.search(state.pattern, {
          signal: controller.signal,
          maxResults: MAX_SUGGESTIONS_TO_SHOW * 3,
        });

        if (slowSearchTimer.current) {
          clearTimeout(slowSearchTimer.current);
        }

        if (controller.signal.aborted) {
          return;
        }

        // isDirectory relies on crawler.ts in @qwen-code/qwen-code-core
        // always normalizing paths with posix '/' via fdir.withPathSeparator('/').
        // If the crawler ever switches to path.sep, this check must be updated.
        // isDirectory の判定は、@qwen-code/qwen-code-core の crawler.ts が fdir.withPathSeparator('/') で
        // 常に posix の '/' にパスを正規化していることに依存している。
        // クローラーが path.sep に切り替わった場合は、この判定も更新しなければならない。
        const fileSuggestions = results.map((p) => ({
          label: p,
          value: escapePath(p),
          isDirectory: p.endsWith('/'),
          category: 'file' as const,
        }));
        const sessionSuggestions = await sessionPromise.catch(
          () => [] as Suggestion[],
        );
        if (controller.signal.aborted || cancelled) {
          return;
        }
        dispatch({
          type: 'SEARCH_SUCCESS',
          payload: [
            ...mcpSuggestions,
            ...fileSuggestions,
            ...sessionSuggestions,
          ],
        });
      } catch (error) {
        if (!(error instanceof Error && error.name === 'AbortError')) {
          // A file-search failure shouldn't swallow non-file matches we already
          // have; show those rather than dropping to an error state.
          // ファイル検索の失敗で、既に得ているファイル以外の一致まで捨てるべきではない。
          // エラー状態に落とすのではなく、それらを表示する。
          const sessionSuggestions = await sessionPromise.catch(
            () => [] as Suggestion[],
          );
          if (cancelled) {
            return;
          }
          const scoped = [...mcpSuggestions, ...sessionSuggestions];
          if (scoped.length > 0) {
            dispatch({ type: 'SEARCH_SUCCESS', payload: scoped });
          } else {
            dispatch({ type: 'ERROR' });
          }
        }
      }
    };

    // 【補足】現在の状態に応じて初期化か検索を起動する。クリーンアップ（状態やパターンの変化、アンマウント）
    // では cancelled を立て、進行中の検索を abort し、遅延表示タイマーを止める。
    if (state.status === AtCompletionStatus.INITIALIZING) {
      initialize();
    } else if (state.status === AtCompletionStatus.SEARCHING) {
      search();
    }

    return () => {
      cancelled = true;
      searchAbortController.current?.abort();
      if (slowSearchTimer.current) {
        clearTimeout(slowSearchTimer.current);
      }
    };
  }, [state.status, state.pattern, config, cwd]);
}
