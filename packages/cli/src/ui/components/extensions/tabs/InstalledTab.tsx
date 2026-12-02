/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログの「Installed」タブ。インストール済みの拡張機能（プラグイン）と
// MCP サーバーを、グループ（お気に入り / ユーザー / プロジェクト / 無効）ごとに 1 つの一覧で表示する。
// - 一覧での操作: ↑↓ 移動、Space で有効/無効の切替、f でお気に入り切替、Enter で詳細ビューへ。
// - 詳細ビューは views/ExtensionActionsView.tsx（拡張機能）と views/McpServerActionsView.tsx（MCP サーバー）に委譲する。
// - データ源: ExtensionManager（packages/core/src/extension/extensionManager.ts）、Config の MCP 設定、
//   ツールレジストリ（サーバーごとのツール数）、MCP 接続状態（getMCPServerStatus と状態変化リスナー）、
//   OAuth トークン保存領域（MCPOAuthTokenStorage）。
// - 呼び出し元: ExtensionsManagerDialog.tsx（activeTab が INSTALLED のとき描画）。
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { ICON } from '../../../constants.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import { t } from '../../../../i18n/index.js';
import { stripUnsafeCharacters } from '../../../utils/textUtils.js';
import {
  type Config,
  type Extension,
  type ExtensionScope,
  type MCPServerConfig,
  SettingScope,
  MCPServerStatus,
  getMCPServerStatus,
  removeMCPServerStatus,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  mcpServerRequiresOAuth,
  MCPOAuthTokenStorage,
  createDebugLogger,
  matchesAnyServerPattern,
} from '@qwen-code/qwen-code-core';
import {
  loadSettings,
  SettingScope as CliSettingScope,
} from '../../../../config/settings.js';
import { getErrorMessage } from '../../../../utils/errors.js';
import type { ExtensionUpdateState } from '../../../state/extensions.js';
import type {
  InstalledItem,
  InstalledGroup,
  InstalledMcpInfo,
} from '../types.js';
import { McpServerActionsView } from '../views/McpServerActionsView.js';
import { ExtensionActionsView } from '../views/ExtensionActionsView.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

const debugLogger = createDebugLogger('INSTALLED_TAB');

// 【補足】グループの表示順。一覧の並べ替えと見出しの出力順の両方に使う。
const GROUP_ORDER: InstalledGroup[] = [
  'favorites',
  'user',
  'project',
  'disabled',
];

// Localized group/scope label. Literal t() calls keep the strings extractable.
// 翻訳済みのグループ/スコープ名。t() をリテラルで呼ぶことで文字列を翻訳用に抽出できるようにしている。
const groupLabel = (group: InstalledGroup): string => {
  switch (group) {
    case 'favorites':
      return t('Favorites');
    case 'user':
      return t('User level');
    case 'project':
      return t('Project level');
    case 'disabled':
      return t('Disabled');
    default:
      return group;
  }
};

// 【補足】タブ内の画面状態（一覧 / 拡張機能の詳細 / MCP サーバーの詳細）。
type InstalledView = 'list' | 'plugin-detail' | 'mcp-detail';

// 【補足】props は ExtensionsManagerDialog.tsx から渡される。extensionsUpdateState は拡張機能名 → 更新状態の Map
// （UIState 由来）で、拡張機能の詳細ビューへ渡される。
interface InstalledTabProps {
  config: Config;
  isActive: boolean;
  onLockChange: (locked: boolean) => void;
  onStatus: (status: StatusMessage | null) => void;
  extensionsUpdateState: Map<string, string>;
  reloadSignal: number;
  /** Adopt the state an update settled on into the app's update-state map. （更新処理の最終的な状態を、アプリ全体の更新状態マップに反映する） */
  onUpdateStateChange?: (name: string, state: ExtensionUpdateState) => void;
}

// 【補足】行が属するグループを決める。優先順位は 無効 > お気に入り > プロジェクト > ユーザー。
// つまり無効化された項目はお気に入りでも「Disabled」グループに入る。
function groupFor(
  isActive: boolean,
  isFavorite: boolean,
  scope: InstalledGroup | ExtensionScope,
): InstalledGroup {
  if (!isActive) return 'disabled';
  if (isFavorite) return 'favorites';
  if (scope === 'project') return 'project';
  return 'user';
}

export const InstalledTab = ({
  config,
  isActive,
  onLockChange,
  onStatus,
  extensionsUpdateState,
  reloadSignal,
  onUpdateStateChange,
}: InstalledTabProps) => {
  const [items, setItems] = useState<InstalledItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [view, setView] = useState<InstalledView>('list');
  const [loading, setLoading] = useState(true);
  // Tracks the currently-selected item's stable key so that after a reload
  // re-sorts the list (e.g. favorite/enable/disable moves an item to another
  // group) the cursor — and any open detail view — stays on the SAME item
  // rather than whatever now sits at the old index.
  // 現在選択中の項目の安定したキーを追跡する。再読み込みで一覧が並べ替えられても
  // （例: お気に入り/有効化/無効化で項目が別グループへ移動）、カーソルと開いている詳細ビューが、
  // 古いインデックスに今ある別の項目ではなく「同じ項目」に留まるようにするため。
  // 【補足】useRef は再レンダーを起こさずに値を保持できる箱（Java のフィールドに近い）。
  const selectedKeyRef = useRef<string | null>(null);
  // Guards against overlapping mutations (e.g. mashing Space) while an
  // enable/disable is still being applied.
  // 有効化/無効化の適用中に操作が重複する（例: Space の連打）のを防ぐためのガード。
  // 【補足】state ではなく ref にしているので、値の変更が即座に（同じイベント処理内でも）反映される。
  const mutatingRef = useRef(false);

  const extensionManager = config.getExtensionManager();

  // 【補足】一覧データの構築。処理の流れ:
  // 1. extensionManager.refreshCache() で拡張機能の状態を読み直し、拡張機能ごとの行（kind: 'plugin'）を作る。
  // 2. Config の MCP サーバー設定から、単独の MCP サーバー行（kind: 'mcp'）を作る。
  //    スコープはワークスペース設定に同名定義があれば 'project'、なければ 'user'。
  // 3. 拡張機能同梱の MCP サーバーを子行として親拡張機能ごとにまとめる。
  // 4. 最上位の行をグループ順 → 名前順で並べ、各拡張機能の直下に子行を展開する。
  // 5. 再読み込み前に選択していた項目（キーで識別）にカーソルを合わせ直す。
  const load = useCallback(async () => {
    if (!extensionManager) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      await extensionManager.refreshCache();
      const extensions = extensionManager.getLoadedExtensions();
      const favorites = new Set(extensionManager.getFavorites());
      const scopes = extensionManager.getExtensionScopes();

      const pluginItems: InstalledItem[] = extensions.map((ext: Extension) => {
        const isFavorite = favorites.has(ext.name);
        const scope: ExtensionScope = scopes[ext.name] ?? 'user';
        return {
          kind: 'plugin',
          key: `plugin:${ext.name}`,
          name: ext.name,
          extension: ext,
          isActive: ext.isActive,
          isFavorite,
          scope,
          group: groupFor(ext.isActive, isFavorite, scope),
        };
      });

      // MCP servers: standalone ones are top-level rows; extension-bundled
      // ones are nested under their parent extension.
      // MCP サーバー: 単独のものは最上位の行にし、拡張機能に同梱されたものは親の拡張機能の下に入れ子にする。
      // 【補足】config.getMcpServers() は設定ファイル由来のサーバーに、有効な拡張機能の同梱サーバーをマージした実行時の MCP 設定
      // （同梱分は extensionName を持ち、同名があれば設定ファイル側が優先される）。packages/core/src/config/config.ts 参照。
      const mcpServers = config.getMcpServers() ?? {};
      const hasAnyMcp =
        Object.keys(mcpServers).length > 0 ||
        extensions.some((ext) => Object.keys(ext.mcpServers ?? {}).length > 0);
      // Only touch settings/tool registry when there are MCP servers.
      // MCP サーバーがある場合だけ、設定ファイルやツールレジストリにアクセスする。
      const workspaceMcp = hasAnyMcp
        ? loadSettings().forScope(CliSettingScope.Workspace).settings.mcpServers
        : undefined;
      const toolRegistry = hasAnyMcp ? config.getToolRegistry() : undefined;

      // Count tools per server in a single pass; buildMcpInfo is called once per
      // MCP server (top-level + extension children), so re-scanning getAllTools()
      // inside it would be O(servers × tools).
      // サーバーごとのツール数を 1 回の走査で数える。buildMcpInfo は MCP サーバーごと（最上位 + 拡張機能の子）に
      // 1 回呼ばれるので、その中で毎回 getAllTools() を走査し直すと O(サーバー数 × ツール数) になってしまう。
      const toolCountByServer = new Map<string, number>();
      if (toolRegistry) {
        for (const tool of toolRegistry.getAllTools()) {
          const sn = (tool as { serverName?: string }).serverName;
          if (sn)
            toolCountByServer.set(sn, (toolCountByServer.get(sn) ?? 0) + 1);
        }
      }

      // Servers that need (re-)authentication: either the connect attempt hit
      // a 401 (runtime signal), or OAuth is declared but no token is stored.
      // Connected servers are skipped — they are evidently authenticated.
      // （再）認証が必要なサーバー: 接続試行で 401 を受けた（実行時のシグナル）か、
      // OAuth が宣言されているのにトークンが保存されていないもの。
      // 接続済みのサーバーは明らかに認証済みなので対象外とする。
      // 【補足】mcpServerRequiresOAuth は core 側が接続失敗時に記録する Map。トークンの読み出しに失敗した場合も
      // 安全側に倒して「認証が必要」とみなす。
      const needsAuthNames = new Set<string>();
      const tokenStorage = new MCPOAuthTokenStorage();
      for (const [name, sc] of Object.entries(mcpServers)) {
        if (getMCPServerStatus(name) === MCPServerStatus.CONNECTED) continue;
        if (mcpServerRequiresOAuth.get(name)) {
          needsAuthNames.add(name);
          continue;
        }
        if (sc.oauth?.enabled) {
          try {
            const creds = await tokenStorage.getCredentials(name);
            if (!creds) needsAuthNames.add(name);
          } catch {
            needsAuthNames.add(name);
          }
        }
      }

      const buildMcpInfo = (
        name: string,
        serverConfig: MCPServerConfig,
        scope: InstalledMcpInfo['scope'],
        isDisabled: boolean,
      ): InstalledMcpInfo => {
        // Status (and the status-derived needs-auth flag) are read here, in
        // the same synchronous tick as setItems, so a transition during the
        // earlier token-check awaits can't leave a stale combination.
        // 状態（およびそこから導かれる「認証が必要」フラグ）はここで、setItems と同じ同期的な処理の中で読む。
        // そうすれば、先行するトークン確認の await の最中に状態が変わっても、古い組み合わせが残らない。
        // 【補足】transport は設定の形から推定する: command があれば stdio、httpUrl なら http、url なら sse。
        const status = getMCPServerStatus(name);
        return {
          name,
          status,
          scope,
          isDisabled,
          requiresAuth:
            status === MCPServerStatus.CONNECTED
              ? false
              : mcpServerRequiresOAuth.get(name) === true ||
                needsAuthNames.has(name),
          transport: serverConfig.command
            ? 'stdio'
            : serverConfig.httpUrl
              ? 'http'
              : serverConfig.url
                ? 'sse'
                : 'unknown',
          toolCount: toolCountByServer.get(name) ?? 0,
        };
      };

      // 【補足】単独の MCP サーバー行。extensionName を持つ（拡張機能同梱の）ものはここでは飛ばし、後で子行として扱う。
      const mcpItems: InstalledItem[] = [];
      for (const [name, serverConfig] of Object.entries(mcpServers)) {
        if (serverConfig.extensionName) continue;
        const scope: InstalledMcpInfo['scope'] = workspaceMcp?.[name]
          ? 'project'
          : 'user';
        const isDisabled = config.isMcpServerDisabled(name);
        const isFavorite = favorites.has(name);
        mcpItems.push({
          kind: 'mcp',
          key: `mcp:${name}`,
          name,
          mcp: buildMcpInfo(name, serverConfig, scope, isDisabled),
          isActive: !isDisabled,
          isFavorite,
          group: groupFor(!isDisabled, isFavorite, scope),
        });
      }

      // Extension-bundled MCP servers, keyed by parent extension name. They
      // inherit the parent's group so they always render right under it.
      // 拡張機能同梱の MCP サーバーを、親の拡張機能名をキーにしてまとめる。
      // 親と同じグループを引き継ぐので、常に親の直下に描画される。
      const childMcpItems = new Map<string, InstalledItem[]>();
      for (const item of pluginItems) {
        if (item.kind !== 'plugin') continue;
        const ext = item.extension;
        const children: InstalledItem[] = [];
        for (const name of Object.keys(ext.mcpServers ?? {})) {
          const merged = mcpServers[name];
          // The merged runtime config wins on name collisions (a user/project
          // server, or another extension's, shadows this one) — don't render a
          // child row for a server this extension didn't actually contribute.
          // 名前が衝突した場合は、マージ済みの実行時設定が優先される（ユーザー/プロジェクトのサーバーや、
          // 別の拡張機能のサーバーがこちらを隠す）。この拡張機能が実際には提供していないサーバーの子行は描画しない。
          if (merged && merged.extensionName !== ext.name) continue;
          // Active extension but absent from the runtime config: blocked by
          // the MCP allow-list. Hide it, matching standalone behavior.
          // 拡張機能は有効なのに実行時設定に存在しない: MCP の許可リスト（allow-list）で遮断されている。
          // 単独サーバーと同じ挙動に合わせて非表示にする。
          // 【補足】無効な拡張機能のサーバーは実行時設定に載らないため、その場合は拡張機能側の定義
          // （ext.mcpServers）を使って無効状態の子行として表示する。`!` は非 null アサーション（null でないとコンパイラに伝える）。
          if (!merged && ext.isActive) continue;
          const isDisabled = !ext.isActive || config.isMcpServerDisabled(name);
          children.push({
            kind: 'mcp',
            key: `mcp:${ext.name}:${name}`,
            name,
            mcp: buildMcpInfo(
              name,
              merged ?? ext.mcpServers![name],
              'extension',
              isDisabled,
            ),
            isActive: !isDisabled,
            isFavorite: false,
            group: item.group,
            parentExtension: ext.name,
          });
        }
        if (children.length) childMcpItems.set(ext.name, children);
      }

      const topLevel = [...pluginItems, ...mcpItems];
      // Stable sort by group order then name.
      // グループ順、次に名前順で安定ソートする。
      topLevel.sort((a, b) => {
        const ga = GROUP_ORDER.indexOf(a.group);
        const gb = GROUP_ORDER.indexOf(b.group);
        if (ga !== gb) return ga - gb;
        return a.name.localeCompare(b.name);
      });
      // Expand each extension's bundled MCP servers directly beneath it.
      // 各拡張機能に同梱された MCP サーバーを、その拡張機能の直下に展開する。
      const all: InstalledItem[] = [];
      for (const item of topLevel) {
        all.push(item);
        if (item.kind === 'plugin') {
          all.push(...(childMcpItems.get(item.name) ?? []));
        }
      }
      setItems(all);
      // Re-point the cursor at the same item by key (it may have moved groups).
      // キーを使ってカーソルを同じ項目に合わせ直す（項目が別グループへ移動している可能性がある）。
      const prevKey = selectedKeyRef.current;
      setSelectedIndex((prev) => {
        if (prevKey) {
          const idx = all.findIndex((it) => it.key === prevKey);
          if (idx >= 0) return idx;
        }
        return prev < all.length ? prev : 0;
      });
    } catch (error) {
      debugLogger.error('Failed to load installed items:', error);
    } finally {
      setLoading(false);
    }
  }, [config, extensionManager]);

  // 【補足】初回表示時と reloadSignal の変化時（Discover でのインストールなど他タブでの変更時）に一覧を作り直す。
  useEffect(() => {
    load();
  }, [load, reloadSignal]);

  const selectedItem = items[selectedIndex] ?? null;

  // Keep the stable-key ref in sync with the current selection.
  // 安定キーの ref を現在の選択と同期させておく。
  useEffect(() => {
    selectedKeyRef.current = selectedItem?.key ?? null;
  }, [selectedItem]);

  // Live-update MCP rows when a server's connection status changes (e.g. a
  // "connecting" server finishing) without re-running the full load().
  // サーバーの接続状態が変わったとき（例: 「接続中」のサーバーの接続完了）に、load() 全体を再実行せずに
  // MCP の行だけをその場で更新する。
  // 【補足】マウント時に core のグローバルな状態変化リスナーへ登録し、useEffect の戻り値（クリーンアップ関数）で
  // アンマウント時に登録解除する。解除しないとリスナーが残り続けメモリリークや更新済みコンポーネントへの setState になる。
  useEffect(() => {
    const listener = (serverName: string, status?: MCPServerStatus) => {
      if (status === undefined) return; // removals are handled by reloads （削除は再読み込みで処理される）
      setItems((prev) =>
        prev.map((it) =>
          it.kind === 'mcp' && it.mcp.name === serverName
            ? {
                ...it,
                mcp: {
                  ...it.mcp,
                  status,
                  requiresAuth:
                    status === MCPServerStatus.CONNECTED
                      ? false
                      : mcpServerRequiresOAuth.get(serverName) === true ||
                        it.mcp.requiresAuth,
                },
              }
            : it,
        ),
      );
    };
    addMCPStatusChangeListener(listener);
    return () => removeMCPStatusChangeListener(listener);
  }, []);

  const { rows: terminalRows } = useTerminalSize();
  // One line per display row; reserve space for the dialog border, tab bar,
  // scroll hints, status line (which may wrap) and footer around this tab.
  // 表示行 1 つにつき 1 行。このタブの周囲にあるダイアログの枠、タブバー、スクロールの目印、
  // ステータス行（折り返す可能性あり）、フッターの分の行を確保しておく。
  const visibleCount = Math.max(6, (terminalRows || 24) - 12);
  const [scrollOffset, setScrollOffset] = useState(0);

  // Flatten the grouped list into display rows (headers, items, gaps) so the
  // list can be windowed to the terminal height.
  // グループ分けされた一覧を表示行（見出し、項目、空行）に平坦化し、端末の高さに合わせて窓表示できるようにする。
  // 【補足】DisplayRow は type を判別子とする判別可能ユニオン。`out.at(-1)` は配列の末尾要素を返す。
  type DisplayRow =
    | { type: 'header'; group: InstalledGroup; count: number }
    | { type: 'item'; item: InstalledItem }
    | { type: 'gap' };
  const displayRows = useMemo(() => {
    const out: DisplayRow[] = [];
    for (const group of GROUP_ORDER) {
      const rows = items.filter((it) => it.group === group);
      if (!rows.length) continue;
      out.push({
        type: 'header',
        group,
        // Bundled MCP rows travel with their extension; the header counts
        // only top-level entries.
        // 同梱 MCP の行は拡張機能と一緒に動くので、見出しの件数は最上位の項目だけを数える。
        count: rows.filter((it) => !(it.kind === 'mcp' && it.parentExtension))
          .length,
      });
      for (const item of rows) out.push({ type: 'item', item });
      out.push({ type: 'gap' });
    }
    if (out.at(-1)?.type === 'gap') out.pop();
    return out;
  }, [items]);

  // Keep the cursor — and its group header when directly above — visible,
  // and re-clamp the offset when the list shrinks or the window grows.
  // カーソル（と、その直上にあるグループ見出し）が見えるように保ち、一覧が縮んだり窓が大きくなったりしたときは
  // オフセットを有効範囲に収め直す。
  useEffect(() => {
    const maxOffset = Math.max(0, displayRows.length - visibleCount);
    if (scrollOffset > maxOffset) {
      setScrollOffset(maxOffset);
      return;
    }
    const idx = displayRows.findIndex(
      (r) => r.type === 'item' && r.item.key === selectedItem?.key,
    );
    if (idx < 0) return;
    const top = displayRows[idx - 1]?.type === 'header' ? idx - 1 : idx;
    if (top < scrollOffset) {
      setScrollOffset(top);
    } else if (idx >= scrollOffset + visibleCount) {
      setScrollOffset(idx - visibleCount + 1);
    }
  }, [displayRows, selectedItem, scrollOffset, visibleCount]);

  // O(1) row→index lookup for render, instead of items.indexOf() per visible row.
  // 描画時に行 → インデックスを O(1) で引けるようにする（表示行ごとに items.indexOf() を呼ぶ代わり）。
  const indexByKey = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((it, i) => map.set(it.key, i));
    return map;
  }, [items]);

  const goToList = useCallback(() => {
    setView('list');
    onLockChange(false);
  }, [onLockChange]);

  // If a reload removed (or re-typed) the item whose detail is open, fall back
  // to the list — otherwise the tab stays locked with no active key handler.
  // 再読み込みによって、詳細を開いている項目が削除された（または種類が変わった）場合は一覧に戻る。
  // そうしないと、有効なキーハンドラーが無いままタブがロックされた状態になってしまう。
  useEffect(() => {
    if (view === 'list' || loading) return;
    const matches =
      selectedItem && (view === 'mcp-detail') === (selectedItem.kind === 'mcp');
    if (!matches) goToList();
  }, [view, loading, selectedItem, goToList]);

  // 【補足】同梱 MCP サーバーの親拡張機能が有効かどうか。
  // `Extract<InstalledItem, { kind: 'mcp' }>` はユニオン型から kind が 'mcp' の型だけを取り出すユーティリティ型。
  const isParentExtensionActive = useCallback(
    (item: Extract<InstalledItem, { kind: 'mcp' }>): boolean =>
      items.some(
        (p) =>
          p.kind === 'plugin' && p.name === item.parentExtension && p.isActive,
      ),
    [items],
  );

  const enterDetail = useCallback(
    (item: InstalledItem) => {
      // A disabled extension's servers are not loaded into the runtime config,
      // so the MCP detail view would have nothing to show.
      // 無効な拡張機能のサーバーは実行時設定に読み込まれていないので、MCP の詳細ビューに表示できるものが無い。
      if (
        item.kind === 'mcp' &&
        item.parentExtension &&
        !isParentExtensionActive(item)
      ) {
        onStatus({
          type: 'info',
          text: t('Enable extension "{{name}}" to manage this MCP server.', {
            name: item.parentExtension,
          }),
        });
        return;
      }
      onStatus(null);
      setView(item.kind === 'plugin' ? 'plugin-detail' : 'mcp-detail');
      onLockChange(true);
    },
    [onLockChange, onStatus, isParentExtensionActive],
  );

  // 【補足】拡張機能の有効/無効を切り替える（一覧で Space）。行のスコープに対応する SettingScope
  // （User / Workspace）に対して ExtensionManager の enableExtension / disableExtension を呼ぶ。
  // 結果に警告があれば warning、なければ success を表示し、最後に一覧を作り直す。
  const togglePlugin = useCallback(
    async (item: Extract<InstalledItem, { kind: 'plugin' }>) => {
      if (!extensionManager || mutatingRef.current) return;
      const scope =
        item.scope === 'user' ? SettingScope.User : SettingScope.Workspace;
      mutatingRef.current = true;
      onStatus({
        type: 'info',
        text: item.isActive
          ? t('Disabling "{{name}}"...', { name: item.name })
          : t('Enabling "{{name}}"...', { name: item.name }),
      });
      try {
        let result;
        if (item.isActive) {
          result = await extensionManager.disableExtension(item.name, scope);
        } else {
          result = await extensionManager.enableExtension(item.name, scope);
        }
        const warnings = result.warnings ?? [];
        onStatus({
          type: warnings.length > 0 ? 'warning' : 'success',
          text:
            warnings.length > 0
              ? t('"{{name}}" changed with warnings: {{detail}}', {
                  name: item.name,
                  detail: warnings.map((warning) => warning.error).join('; '),
                })
              : t('"{{name}}" {{state}}.', {
                  name: item.name,
                  state: item.isActive ? t('disabled') : t('enabled'),
                }),
        });
        await load();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      } finally {
        mutatingRef.current = false;
      }
    },
    [extensionManager, load, onStatus],
  );

  // 【補足】MCP サーバーの有効/無効を切り替える（一覧で Space）。経路は 3 通り:
  // (a) 同梱サーバーの無効化: 拡張機能単位の設定（setMcpServerDisabled）に記録して切断する。
  // (b) 単独サーバーの無効化: 該当スコープの settings の mcp.excluded に追加し、disableMcpServer() する。
  // (c) 有効化（単独・同梱とも）: 同梱なら拡張機能単位の無効フラグを外し、User/Workspace 両方の
  //     mcp.excluded と実行時の除外リストから取り除いて、discoverToolsForServer() でツールを再探索する。
  const toggleMcp = useCallback(
    async (item: Extract<InstalledItem, { kind: 'mcp' }>) => {
      if (mutatingRef.current) return;
      if (item.parentExtension) {
        if (!isParentExtensionActive(item)) {
          onStatus({
            type: 'info',
            text: t('Enable extension "{{name}}" to manage this MCP server.', {
              name: item.parentExtension,
            }),
          });
          return;
        }
        if (item.isActive) {
          // Disable via the extension-scoped preference (not the global
          // mcp.excluded list) so same-named servers from other sources are
          // unaffected and uninstalling the extension cleans it up.
          // グローバルな mcp.excluded リストではなく、拡張機能単位の設定で無効化する。
          // そうすれば他のソースにある同名サーバーは影響を受けず、拡張機能をアンインストールすれば設定も片付く。
          if (!extensionManager) return;
          mutatingRef.current = true;
          onStatus({
            type: 'info',
            text: t('Disabling MCP "{{name}}"...', { name: item.name }),
          });
          try {
            extensionManager.setMcpServerDisabled(
              item.parentExtension,
              item.name,
              true,
            );
            await config.getToolRegistry()?.disconnectServer(item.name);
            // Drop the status entry so the footer health pill doesn't keep
            // counting an intentionally disabled server as offline.
            // 状態の記録を削除し、フッターのヘルス表示（health pill）が意図的に無効化したサーバーを
            // オフラインとして数え続けないようにする。
            removeMCPServerStatus(item.name);
            // The per-extension disable record is user-global, unlike the
            // scope-aware standalone toggle — say so.
            // 拡張機能単位の無効化記録は、スコープを区別する単独サーバーの切替と違ってユーザー全体（全プロジェクト）に
            // 適用される。そのことをメッセージで明示する。
            onStatus({
              type: 'success',
              text: t('MCP "{{name}}" disabled for all projects.', {
                name: item.name,
              }),
            });
            await load();
          } catch (error) {
            onStatus({ type: 'error', text: getErrorMessage(error) });
          } finally {
            mutatingRef.current = false;
          }
          return;
        }
        // Enable: clear the extension-scoped flag inside the try below (so a
        // write failure routes to the error toast instead of crashing as an
        // unhandled rejection), then fall through to the shared enable path
        // (which also clears any manual exclusions).
        // 有効化: 拡張機能単位のフラグは下の try の中で解除する（書き込みに失敗しても、未処理の Promise 拒否で
        // クラッシュせずエラー表示に回るように）。その後、共通の有効化処理へそのまま進む
        // （共通処理は手動で設定された除外も解除する）。
      }
      // Whether this is the bundled-MCP enable fall-through that still needs the
      // extension-scoped disable flag cleared.
      // 同梱 MCP の有効化から共通処理へ進んできたケースで、拡張機能単位の無効フラグをまだ解除する必要があるかどうか。
      const clearBundledDisable =
        Boolean(item.parentExtension) && !item.isActive;
      const toolRegistry = config.getToolRegistry();
      mutatingRef.current = true;
      // Enabling rediscovers the server's tools, which can take a while.
      // 有効化ではサーバーのツールを再探索するため、時間がかかることがある（そのため先に進行中メッセージを出す）。
      onStatus({
        type: 'info',
        text: item.isActive
          ? t('Disabling MCP "{{name}}"...', { name: item.name })
          : t('Enabling MCP "{{name}}"...', { name: item.name }),
      });
      try {
        if (clearBundledDisable && extensionManager && item.parentExtension) {
          extensionManager.setMcpServerDisabled(
            item.parentExtension,
            item.name,
            false,
          );
        }
        const settings = loadSettings();
        const targetScope =
          item.mcp.scope === 'project'
            ? CliSettingScope.Workspace
            : CliSettingScope.User;
        if (item.isActive) {
          // Disable: add to excluded + disconnect.
          // 無効化: 除外リストに追加して切断する。
          // 【補足】既存のパターン（ワイルドカード等）で既に除外されていれば追加しない（matchesAnyServerPattern）。
          const excluded =
            settings.forScope(targetScope).settings.mcp?.excluded ?? [];
          if (!matchesAnyServerPattern(item.name, excluded)) {
            settings.setValue(targetScope, 'mcp.excluded', [
              ...excluded,
              item.name,
            ]);
          }
          await toolRegistry?.disableMcpServer(item.name);
        } else {
          // Enable: remove from excluded in both scopes + rediscover.
          // 有効化: 両方のスコープの除外リストから取り除き、ツールを再探索する。
          // 【補足】設定ファイル上の除外に加え、実行中の Config が持つ除外リストも更新しないと、
          // 再探索時にまだ除外扱いされてしまう【推測】。
          for (const scope of [
            CliSettingScope.User,
            CliSettingScope.Workspace,
          ]) {
            const excluded =
              settings.forScope(scope).settings.mcp?.excluded ?? [];
            if (excluded.includes(item.name)) {
              settings.setValue(
                scope,
                'mcp.excluded',
                excluded.filter((n: string) => n !== item.name),
              );
            }
          }
          const runtimeExcluded = config.getExcludedMcpServers() ?? [];
          config.setExcludedMcpServers(
            runtimeExcluded.filter((n) => n !== item.name),
          );
          await toolRegistry?.discoverToolsForServer(item.name);
        }
        onStatus({
          type: 'success',
          text: t('MCP "{{name}}" {{state}}.', {
            name: item.name,
            state: item.isActive ? t('disabled') : t('enabled'),
          }),
        });
        await load();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      } finally {
        mutatingRef.current = false;
      }
    },
    [config, extensionManager, load, onStatus, isParentExtensionActive],
  );

  const toggleFavorite = useCallback(
    async (item: InstalledItem) => {
      if (!extensionManager) return;
      // toggleFavorite() -> atomicWriteFileSync can throw; this runs in a
      // void-invoked handler, so an unguarded throw surfaces as the alarming
      // "Unhandled Promise Rejection" banner. Route it to an error toast.
      // toggleFavorite() → atomicWriteFileSync は例外を投げ得る。この処理は void で呼び出される（await されない）
      // ハンドラー内で動くため、捕捉しない例外は物々しい「Unhandled Promise Rejection」バナーとして表示されてしまう。
      // そこでエラー表示（トースト）に回す。
      try {
        const nowFavorite = extensionManager.toggleFavorite(item.name);
        onStatus({
          type: 'info',
          text: nowFavorite
            ? t('Added "{{name}}" to favorites.', { name: item.name })
            : t('Removed "{{name}}" from favorites.', { name: item.name }),
        });
        await load();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      }
    },
    [extensionManager, load, onStatus],
  );

  // List keyboard handling.
  // 一覧でのキー操作。
  // 【補足】↑↓（SELECTION_UP/DOWN）で循環移動、Enter で詳細、Space で有効/無効、f でお気に入り切替。
  // view が 'list' のときだけ有効で、詳細ビューのキー操作は各 *ActionsView が担当する。
  useKeypress(
    (key) => {
      if (items.length === 0) return;
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : items.length - 1));
      } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => (prev < items.length - 1 ? prev + 1 : 0));
      } else if (key.name === 'return') {
        if (selectedItem) enterDetail(selectedItem);
      } else if (key.name === 'space' || key.sequence === ' ') {
        if (!selectedItem) return;
        if (selectedItem.kind === 'plugin') {
          void togglePlugin(selectedItem);
        } else {
          void toggleMcp(selectedItem);
        }
      } else if (key.sequence === 'f' && !key.ctrl && !key.meta) {
        if (!selectedItem || mutatingRef.current) return;
        // Bundled MCP servers stay nested under their extension, so they
        // cannot be favorited independently.
        // 同梱 MCP サーバーは常に拡張機能の下に入れ子で表示されるため、単独でお気に入りにはできない。
        if (selectedItem.kind === 'mcp' && selectedItem.parentExtension) {
          onStatus({
            type: 'info',
            text: t('Extension-provided MCP servers cannot be favorited.'),
          });
          return;
        }
        void toggleFavorite(selectedItem);
      }
    },
    { isActive: isActive && view === 'list' },
  );

  if (loading) {
    return <Text color={theme.text.secondary}>{t('Loading...')}</Text>;
  }

  // 【補足】詳細ビューへの委譲。onReload に load を渡すので、詳細ビューでの操作後に一覧が作り直される。
  // onExit（goToList）で一覧へ戻り、タブのロックも解除される。
  if (view === 'plugin-detail' && selectedItem?.kind === 'plugin') {
    return (
      <ExtensionActionsView
        config={config}
        extension={selectedItem.extension}
        isActive={isActive}
        updateState={extensionsUpdateState.get(selectedItem.name)}
        onStatus={onStatus}
        onReload={load}
        onExit={goToList}
        onUpdateStateChange={onUpdateStateChange}
      />
    );
  }

  if (view === 'mcp-detail' && selectedItem?.kind === 'mcp') {
    return (
      <McpServerActionsView
        config={config}
        serverName={selectedItem.mcp.name}
        isActive={isActive}
        onStatus={onStatus}
        onReload={load}
        onExit={goToList}
      />
    );
  }

  if (items.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('No plugins or MCP servers installed.')}
        </Text>
        <Text color={theme.text.secondary}>
          {t('Use the Discover tab to find and install plugins.')}
        </Text>
      </Box>
    );
  }

  // Windowed list rendering. A gap row at the window's top edge would render
  // as a stray blank line under the "more above" hint, so trim it.
  // 窓表示による一覧の描画。窓の上端に空行があると「more above」ヒントの下に余計な空行として表示されるので、取り除く。
  const visibleRows = displayRows.slice(
    scrollOffset,
    scrollOffset + visibleCount,
  );
  while (visibleRows[0]?.type === 'gap') visibleRows.shift();
  const hasAbove = scrollOffset > 0;
  const hasBelow = scrollOffset + visibleCount < displayRows.length;

  return (
    <Box flexDirection="column">
      {hasAbove ? (
        <Text color={theme.text.secondary}>{t('↑ more above')}</Text>
      ) : null}
      {visibleRows.map((row, i) => {
        if (row.type === 'gap') {
          return <Box key={`gap-${scrollOffset + i}`} height={1} />;
        }
        if (row.type === 'header') {
          return (
            <Text key={`header-${row.group}`} color={theme.text.accent} bold>
              {groupLabel(row.group)} ({row.count})
            </Text>
          );
        }
        const item = row.item;
        const globalIndex = indexByKey.get(item.key) ?? -1;
        const isSelected = globalIndex === selectedIndex;
        const marker = isSelected ? ICON.CIRCLE_FILLED : ' ';
        const isChild = item.kind === 'mcp' && !!item.parentExtension;
        const kindBadge =
          item.kind === 'mcp'
            ? t('MCP')
            : t('Extension v{{version}}', {
                // Persisted marketplace metadata: `version` is stored verbatim
                // by the converter and only `name` is validated on load, so
                // scrub it here (the Discover-side sanitization doesn't cover
                // this persisted/Installed render path).
                // 永続化されたマーケットプレイスのメタデータ: `version` は変換処理でそのまま保存され、
                // 読み込み時に検証されるのは `name` だけなので、ここで（端末エスケープ等を）除去する
                // （Discover 側のサニタイズは、この永続化データ/Installed の描画経路をカバーしない）。
                version: stripUnsafeCharacters(item.extension.version ?? ''),
              });
        // MCP rows surface the live connection state — "enabled" alone would
        // read as usable even when the server failed to connect or still
        // needs authentication.
        // MCP の行には実際の接続状態を表示する。「enabled」だけだと、サーバーの接続に失敗していたり
        // まだ認証が必要だったりしても、使える状態のように読めてしまうため。
        // 【補足】判定順: 無効 → 接続済み → 認証が必要 → 接続中 → それ以外は切断。
        let statusLabel: string;
        let statusColor: string;
        if (item.kind === 'mcp') {
          if (!item.isActive) {
            statusLabel = t('disabled');
            statusColor = theme.text.secondary;
          } else if (item.mcp.status === MCPServerStatus.CONNECTED) {
            statusLabel = t('connected');
            statusColor = theme.status.success;
          } else if (item.mcp.requiresAuth) {
            statusLabel = t('needs authentication');
            statusColor = theme.status.warning;
          } else if (item.mcp.status === MCPServerStatus.CONNECTING) {
            statusLabel = t('connecting');
            statusColor = theme.status.warning;
          } else {
            statusLabel = t('disconnected');
            statusColor = theme.status.error;
          }
        } else {
          statusLabel = item.isActive ? t('active') : t('disabled');
          statusColor = item.isActive
            ? theme.status.success
            : theme.text.secondary;
        }
        return (
          <Box key={item.key}>
            <Box minWidth={2} flexShrink={0}>
              <Text color={isSelected ? theme.text.accent : theme.text.primary}>
                {marker}
              </Text>
            </Box>
            <Box flexGrow={1}>
              <Text color={isSelected ? theme.text.accent : theme.text.primary}>
                {isChild ? '  └ ' : ''}
                {item.name}
              </Text>
              {item.isFavorite ? (
                <Text color={theme.status.warning}> {ICON.STAR}</Text>
              ) : null}
            </Box>
            <Text color={isSelected ? theme.text.accent : theme.text.secondary}>
              {kindBadge}{' '}
            </Text>
            <Text color={isSelected ? theme.text.accent : statusColor}>
              ({statusLabel})
            </Text>
          </Box>
        );
      })}
      {hasBelow ? (
        <Text color={theme.text.secondary}>{t('↓ more below')}</Text>
      ) : null}
    </Box>
  );
};
