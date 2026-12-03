/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { buildPluginId, openBrowserSecurely } from '@qwen-code/core';
import {
  formatPluginMutationMessage,
  resolveScopeForPlugin,
  setPluginEnabledForCommand,
  uninstallPluginForCommand,
  type PluginCliScope,
} from '@qwen-code/core/plugin-management';
import type { Key } from '../../contexts/KeypressContext.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
} from '../../contexts/ActionHandlerRegistry.js';
import { usePagination } from './usePagination.js';
import type { ManagePluginsProps } from './ManagePlugins.js';
import type {
  UnifiedInstalledItem,
  UnifiedPluginItem,
} from './unifiedTypes.js';
import type { PluginDetailField } from './pluginDetailsHelpers.js';
import type { InstalledPluginPresentation } from './installedPluginPresentation.js';

// 【補足】このファイルの役割: インストール済みタブの「コントローラ」。画面状態（viewMode・選択位置・検索語・
// 処理中フラグ・ステータスメッセージ）を持ち、キー操作を受けて有効化/無効化・アンインストール・詳細表示などを行う。
// - 呼び出し元: ManagePlugins.tsx。戻り値（InstalledPluginsController）はそのまま InstalledPluginsView.tsx に渡され描画に使われる。
// - キー入力は ActionHandlerRegistry に viewMode ごとのハンドラーを登録する方式。各 useRegister... の第 3 引数が
//   「今その画面か」を表し、該当画面のハンドラーだけが有効になる。
// - 実際の設定変更は core の plugin-management（setPluginEnabledForCommand / uninstallPluginForCommand）に委譲し、
//   CLI コマンド版の /plugins enable 等と同じ処理を共有する。
// 主なキー操作（一覧）: ↑↓ 移動、Enter 詳細、Space 有効/無効、/ 検索開始、Esc 検索解除→閉じる。

// 【補足】一覧に一度に表示する最大行数。
const MAX_VISIBLE_ITEMS = 8;

type ViewMode =
  | 'list'
  | 'plugin-details'
  | 'confirm-uninstall'
  | 'confirm-data-cleanup'
  | 'failed-plugin-details'
  | 'mcp-detail'
  | 'pending-plugin-details';

/** Error message for attempting to toggle a flag-loaded (--plugin-dir) plugin. */
// --plugin-dir で読み込んだプラグインを有効・無効に切り替えようとしたときのエラーメッセージ。
function flagPluginToggleError(name: string): string {
  return `Cannot toggle '${name}': plugins loaded via --plugin-dir are session-only and cannot be disabled.`;
}

// 【補足】有効/無効を書き込む設定スコープを決める。組み込みプラグインは常に user 設定に書く。
// インストール先スコープが user/project/local のいずれかでなければ undefined を返し、
// 呼び出し側が resolveScopeForPlugin（設定から推定）にフォールバックする。
function getInstalledToggleScope(
  item: UnifiedPluginItem | undefined,
): PluginCliScope | undefined {
  if (item?.plugin.isBuiltin) return 'user';
  const scope = item?.installScope;
  return scope === 'user' || scope === 'project' || scope === 'local'
    ? scope
    : undefined;
}

export function useInstalledPluginsController(
  {
    config,
    settings,
    onClose,
    onPluginsChanged,
    targetPlugin,
    targetAction,
  }: ManagePluginsProps,
  items: UnifiedInstalledItem[],
  presentation: ReadonlyMap<string, InstalledPluginPresentation>,
) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // 【補足】items のうち読み込み済みプラグイン（type === 'plugin'）の LoadedPlugin だけを取り出す。
  // flatMap で「該当なら [値]、非該当なら []」を返すのは filter + map を 1 回で行う定番の書き方。
  const allPlugins = useMemo(
    () =>
      items.flatMap((item) => (item.type === 'plugin' ? [item.plugin] : [])),
    [items],
  );
  const unifiedItems = useMemo(
    () =>
      [...items].sort(
        (a, b) =>
          (presentation.get(a.id)?.groupOrder ?? 0) -
          (presentation.get(b.id)?.groupOrder ?? 0),
      ),
    [items, presentation],
  );
  // 【補足】グループ順に並べ替えた一覧で、グループが切り替わる位置に見出しを出すための Map を作る。
  // 例: [user-a, user-b, project-c] → グループ順で [project-c, user-a, user-b] → {0: 'Project', 1: 'User'}
  const scopeGroupBoundaries = useMemo(() => {
    const boundaries = new Map<number, string>();
    let lastGroup: string | undefined;
    unifiedItems.forEach((item, index) => {
      const group = presentation.get(item.id)?.groupLabel ?? '';
      if (group !== lastGroup) {
        boundaries.set(index, group);
        lastGroup = group;
      }
    });
    return boundaries;
  }, [unifiedItems, presentation]);
  // Selectable items (non-header items)
  // 選択可能な項目。
  // 見出しは除く。
  const selectableItems = useMemo(() => unifiedItems, [unifiedItems]);

  // Search filter
  // 検索による絞り込み
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);

  // 【補足】検索語（大文字小文字を区別しない）で、名前または説明に含まれる項目だけに絞る。
  const filteredItems = useMemo(() => {
    if (!searchQuery) return selectableItems;
    const q = searchQuery.toLowerCase();
    return selectableItems.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        (item.type === 'plugin' &&
          item.plugin.manifest.description?.toLowerCase().includes(q)),
    );
  }, [selectableItems, searchQuery]);

  // View state
  // 画面の状態
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [detailItemId, setDetailItemId] = useState<string | null>(null);
  const [detailFieldIndex, setDetailFieldIndex] = useState(0);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);

  // 【補足】詳細画面は項目オブジェクトではなく ID（detailItemId）だけを state に持ち、表示時に最新の一覧から引き直す。
  // こうすると有効/無効の切り替えなどで一覧が再生成されても、詳細画面に古い情報が残らない。
  // Derive detailItem and detailPlugin from live unifiedItems
  // 現在の unifiedItems から detailItem と detailPlugin を求める。
  const detailItem = useMemo(
    () =>
      detailItemId
        ? (unifiedItems.find((i) => i.id === detailItemId) ?? null)
        : null,
    [detailItemId, unifiedItems],
  );

  const detailPlugin = useMemo(
    () => (detailItem?.type === 'plugin' ? detailItem.plugin : null),
    [detailItem],
  );

  // Pagination
  // ページ送り
  const pagination = usePagination<UnifiedInstalledItem>({
    totalItems: filteredItems.length,
    maxVisible: MAX_VISIBLE_ITEMS,
    selectedIndex,
  });

  const visibleItems = pagination.getVisibleItems(filteredItems);
  // 【補足】切り替え処理中のプラグイン ID。キー連打で同じプラグインの切り替えが多重実行されるのを防ぐ。
  const togglingPluginIdsRef = useRef(new Set<string>());

  // 【補足】有効/無効の切り替え本体（非同期）。設定ファイルへの書き込み後、親へ onPluginsChanged で通知する。
  // 組み込みプラグイン以外は、実際の反映に /plugins reload が必要な旨を表示する。
  // await の後は画面が閉じられている可能性があるため mountedRef を確認してから setState する。
  const togglePlugin = useCallback(
    async (
      pluginId: string,
      label: string,
      enabled: boolean,
      scope: ReturnType<typeof resolveScopeForPlugin>,
    ) => {
      if (togglingPluginIdsRef.current.has(pluginId)) return;
      togglingPluginIdsRef.current.add(pluginId);
      const isBuiltin = config
        ?.getPlugins()
        .some(
          (plugin) =>
            plugin.isBuiltin &&
            buildPluginId(plugin.name, plugin.source) === pluginId,
        );
      try {
        await setPluginEnabledForCommand({
          plugin: pluginId,
          enabled,
          settings,
          config,
          scope,
        });
        if (!mountedRef.current) return;
        onPluginsChanged?.();
        setStatusMessage(
          `✓ ${label} ${enabled ? 'enabled' : 'disabled'}.${isBuiltin ? '' : ' Run /plugins reload to apply.'}`,
        );
      } catch (err) {
        if (!mountedRef.current) return;
        setStatusMessage(
          `✗ ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        togglingPluginIdsRef.current.delete(pluginId);
      }
    },
    [onPluginsChanged, settings, config],
  );

  // Auto-execute target action on mount
  // マウント時に対象の操作を自動実行する。
  // 【補足】`/plugins enable|disable|uninstall <name>` で開かれたときの自動実行。autoExecutedRef で 1 回だけ実行する
  // （依存値が変わって effect が再実行されても二重に操作しない）。
  // - enable/disable: --plugin-dir 由来や切り替え不可のものはメッセージだけ出し、それ以外は togglePlugin を呼ぶ
  // - uninstall: アンインストール可能か確認し、可能なら確認画面（confirm-uninstall）を開く（即削除はしない）
  // `(item): item is UnifiedPluginItem =>` は型ガード（type guard）。find の結果型を UnifiedPluginItem に絞り込む。
  const autoExecutedRef = useRef(false);
  useEffect(() => {
    if (targetPlugin && targetAction && !autoExecutedRef.current) {
      autoExecutedRef.current = true;
      const plugin = allPlugins.find((p) => p.name === targetPlugin);
      if (!plugin) {
        setStatusMessage(`Plugin '${targetPlugin}' not found.`);
        return;
      }

      if (targetAction === 'enable' || targetAction === 'disable') {
        if (plugin.source === 'flag') {
          setStatusMessage(flagPluginToggleError(targetPlugin));
          return;
        }
        const enabled = targetAction === 'enable';
        const pluginId = buildPluginId(plugin.name, plugin.source);
        const targetItem = unifiedItems.find(
          (item): item is UnifiedPluginItem =>
            item.type === 'plugin' &&
            item.id === `plugin-${plugin.name}` &&
            !item.shadowed,
        );
        if (targetItem?.canToggle === false) {
          setStatusMessage(
            presentation.get(targetItem.id)?.toggleDisabledReason ??
              `Plugin "${targetPlugin}" cannot be toggled.`,
          );
          return;
        }
        const scope =
          getInstalledToggleScope(targetItem) ??
          resolveScopeForPlugin(pluginId, settings);
        void togglePlugin(pluginId, targetPlugin, enabled, scope);
      } else if (targetAction === 'uninstall') {
        // Find the unified item for this plugin to get its id
        // プラグインに対応する一覧の項目を探し、ID を得る。
        const targetItem = unifiedItems.find(
          (i) => i.type === 'plugin' && i.id === `plugin-${plugin.name}`,
        );
        if (
          targetItem &&
          !presentation
            .get(targetItem.id)
            ?.fields.some(
              (field) => field.action === 'uninstall' && !field.disabled,
            )
        ) {
          setStatusMessage(
            presentation.get(targetItem.id)?.uninstallDisabledReason ??
              `Plugin "${targetPlugin}" cannot be uninstalled.`,
          );
          return;
        }
        if (targetItem) {
          setDetailItemId(targetItem.id);
        } else {
          setDetailItemId(`plugin-${plugin.name}`);
        }
        setViewMode('confirm-uninstall');
      }
    }
  }, [
    targetPlugin,
    targetAction,
    allPlugins,
    unifiedItems,
    settings,
    togglePlugin,
    presentation,
  ]);

  // ---------------------------------------------------------------------------
  // List operations
  // ---------------------------------------------------------------------------
  // 一覧の操作

  // 【補足】一覧または詳細画面での有効/無効切り替え。切り替えできないケースを順に弾いてメッセージを出す:
  //   1. プラグイン以外（MCP サーバー等）は何もしない。未読み込み（pending）なら reload が必要と案内
  //   2. 別スコープの同名インストールに隠されている（shadowed）
  //   3. --plugin-dir（flag）由来でセッション限りのもの
  //   4. canToggle === false（ポリシー等で変更不可）
  // すべて通過したら現在の状態を反転して togglePlugin を呼ぶ。
  const handleToggle = useCallback(
    (item: UnifiedInstalledItem) => {
      if (item.type !== 'plugin') {
        if (item.type === 'pending-plugin') {
          if (item.shadowed) {
            setStatusMessage(
              `This "${item.name}" installation (${item.scope} scope) is shadowed by ${item.shadowedBy} scope.`,
            );
          } else {
            setStatusMessage(
              `Plugin "${item.name}" needs reload first. Run /plugins reload to activate.`,
            );
          }
        }
        return;
      }
      if (item.shadowed) {
        setStatusMessage(
          `This "${item.name}" installation (${item.installScope} scope) is shadowed by ${item.shadowedBy} scope.`,
        );
        return;
      }
      if (item.plugin.source === 'flag') {
        setStatusMessage(flagPluginToggleError(item.name));
        return;
      }
      if (item.canToggle === false) {
        setStatusMessage(
          presentation.get(item.id)?.toggleDisabledReason ??
            `Plugin "${item.name}" cannot be toggled.`,
        );
        return;
      }

      const currentlyEnabled = item.isEnabled;
      const newEnabled = !currentlyEnabled;
      const pluginId = buildPluginId(item.plugin.name, item.plugin.source);
      const scope =
        getInstalledToggleScope(item) ??
        resolveScopeForPlugin(pluginId, settings);
      void togglePlugin(pluginId, item.name, newEnabled, scope);
    },
    [settings, togglePlugin, presentation],
  );

  const openDetail = useCallback((item: UnifiedInstalledItem) => {
    setDetailItemId(item.id);
    setDetailFieldIndex(0);
    setStatusMessage(null);

    switch (item.type) {
      case 'plugin':
        setViewMode('plugin-details');
        break;
      case 'failed-plugin':
        setViewMode('failed-plugin-details');
        break;
      case 'mcp-server':
        setViewMode('mcp-detail');
        break;
      case 'pending-plugin':
        setViewMode('pending-plugin-details');
        break;
      default:
        break;
    }
  }, []);

  const backToList = useCallback(() => {
    setViewMode('list');
    setDetailItemId(null);
    setDetailFieldIndex(0);
  }, []);

  // ---------------------------------------------------------------------------
  // List keyboard handling — new action handler system
  // ---------------------------------------------------------------------------
  // アクションハンドラーを使った一覧のキー入力処理

  // 【補足】一覧画面のアクション。検索入力中（isSearching）は↑↓を無効化し（false を返して他に処理を譲る）、
  // Enter で検索入力を確定、Esc は「検索語をクリア → 検索モード終了 → ダイアログを閉じる」の順に段階的に戻る。
  // 'edit:deleteLeft'（Backspace）は検索語の末尾 1 文字を消す。
  const listActionHandlers = useMemo(
    () => ({
      'dialog:navigate:up': () => {
        if (isSearching) return false;
        setSelectedIndex((i) => Math.max(0, i - 1));
        return true;
      },
      'dialog:navigate:down': () => {
        if (isSearching) return false;
        setSelectedIndex((i) => Math.min(filteredItems.length - 1, i + 1));
        return true;
      },
      'dialog:confirm': () => {
        if (isSearching) {
          setIsSearching(false);
          return true;
        }
        const item = filteredItems[selectedIndex];
        if (item) openDetail(item);
        return true;
      },
      'dialog:escape': () => {
        if (isSearching) {
          if (searchQuery) {
            setSearchQuery('');
          } else {
            setIsSearching(false);
          }
          return true;
        }
        if (searchQuery) {
          setSearchQuery('');
          return true;
        }
        onClose();
        return true;
      },
      'edit:deleteLeft': () => {
        if (isSearching) {
          setSearchQuery((prev) => prev.slice(0, -1));
          return true;
        }
        return false;
      },
    }),
    [
      isSearching,
      searchQuery,
      filteredItems,
      selectedIndex,
      openDetail,
      onClose,
    ],
  );

  const listFallbackHandler = useCallback(
    (key: Key): boolean | void => {
      if (isSearching) {
        // Search mode: printable chars
        // 検索中は表示可能な文字を入力として扱う。
        if (key.insertable && !key.ctrl && !key.alt && !key.cmd) {
          setSearchQuery((prev) => prev + key.sequence);
          setSelectedIndex(0);
          return true;
        }
        return false;
      }

      // Non-search mode fallbacks
      // Space: toggle enable/disable
      // 検索中でない場合の予備のキー処理。
      // Space で有効・無効を切り替える。
      if (key.insertable && key.sequence === ' ') {
        const item = filteredItems[selectedIndex];
        if (item) handleToggle(item);
        return true;
      }

      // '/': activate search
      // / キーで検索を開始する。
      if (key.insertable && key.sequence === '/') {
        setIsSearching(true);
        return true;
      }

      return false;
    },
    [isSearching, filteredItems, selectedIndex, handleToggle],
  );

  useRegisterActionHandlers('Dialog', listActionHandlers, viewMode === 'list');

  useRegisterFallbackHandler(
    'Dialog',
    listFallbackHandler,
    viewMode === 'list',
  );

  // ---------------------------------------------------------------------------
  // Plugin details view
  // ---------------------------------------------------------------------------
  // プラグインの詳細画面

  const detailFields = useMemo(
    () => (detailItem ? (presentation.get(detailItem.id)?.fields ?? []) : []),
    [detailItem, presentation],
  );

  const handleDetailAction = useCallback(
    (field: PluginDetailField) => {
      if (!detailPlugin || !detailItem) return;

      switch (field.action) {
        case 'toggle': {
          if (detailItem.type === 'plugin') {
            handleToggle(detailItem);
          }
          break;
        }
        case 'uninstall':
          setViewMode('confirm-uninstall');
          break;
        case 'open-homepage':
          if (field.value) {
            void openBrowserSecurely(field.value);
          }
          break;
        case 'view-repository':
          if (field.value) {
            void openBrowserSecurely(field.value);
          }
          break;
        default:
          break;
      }
    },
    [detailPlugin, detailItem, handleToggle],
  );

  const detailActionHandlers = useMemo(
    () => ({
      'dialog:navigate:up': () => {
        setDetailFieldIndex((i) => Math.max(0, i - 1));
        return true;
      },
      'dialog:navigate:down': () => {
        setDetailFieldIndex((i) => Math.min(detailFields.length - 1, i + 1));
        return true;
      },
      'dialog:confirm': () => {
        const field = detailFields[detailFieldIndex];
        if (field?.action && !field.disabled) handleDetailAction(field);
        return true;
      },
      'dialog:escape': () => {
        backToList();
        return true;
      },
    }),
    [detailFields, detailFieldIndex, handleDetailAction, backToList],
  );

  useRegisterActionHandlers(
    'Dialog',
    detailActionHandlers,
    viewMode === 'plugin-details',
  );

  // ---------------------------------------------------------------------------
  // Confirm uninstall
  // ---------------------------------------------------------------------------
  // アンインストールの確認

  // 【補足】アンインストール本体。deleteData が true なら、プラグインが保存した設定やデータ（API キー等）も消す
  // （core へは keepData: !deleteData として渡す）。スコープは実際のインストール先を優先し、
  // 不明なら設定から推定する。失敗時は詳細画面に戻してエラーを表示する。
  const handleUninstall = useCallback(
    async (deleteData: boolean) => {
      if (!detailPlugin || processing) return;
      setProcessing(true);
      setStatusMessage(`Uninstalling ${detailPlugin.name}...`);

      try {
        const pluginId = buildPluginId(detailPlugin.name, detailPlugin.source);
        const itemScope =
          detailItem?.type === 'plugin' ? detailItem.installScope : undefined;
        const targetScope =
          itemScope === 'user' ||
          itemScope === 'project' ||
          itemScope === 'local'
            ? itemScope
            : resolveScopeForPlugin(pluginId, settings);
        const operation = await uninstallPluginForCommand({
          plugin: pluginId,
          scope: targetScope,
          settings,
          config,
          keepData: !deleteData,
        });

        if (mountedRef.current) {
          onPluginsChanged?.();
          setStatusMessage(`✓ ${formatPluginMutationMessage(operation)}`);
          backToList();
          setProcessing(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setStatusMessage(
            `✗ Failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          setViewMode('plugin-details');
          setProcessing(false);
        }
      }
    },
    [
      config,
      detailPlugin,
      detailItem,
      processing,
      backToList,
      onPluginsChanged,
      settings,
    ],
  );

  const confirmActionHandlers = useMemo(
    () => ({
      'dialog:escape': () => {
        setViewMode('plugin-details');
        return true;
      },
    }),
    [],
  );

  // 【補足】確認画面の y/n 処理（2 段階）:
  //   confirm-uninstall で y → confirm-data-cleanup へ / n → 詳細に戻る（中止）
  //   confirm-data-cleanup で y → データごと削除 / n → データを残して削除
  const confirmFallbackHandler = useCallback(
    (key: Key): boolean | void => {
      if (key.insertable && !key.ctrl && !key.alt && !key.cmd) {
        const ch = key.sequence.toLowerCase();
        if (ch === 'y') {
          if (viewMode === 'confirm-uninstall') {
            // Ask about data cleanup
            // データも削除するか尋ねる。
            setViewMode('confirm-data-cleanup');
          } else if (viewMode === 'confirm-data-cleanup') {
            void handleUninstall(true);
          }
          return true;
        }
        if (ch === 'n') {
          if (viewMode === 'confirm-data-cleanup') {
            void handleUninstall(false);
          } else {
            setViewMode('plugin-details');
          }
          return true;
        }
      }
      return false;
    },
    [viewMode, handleUninstall],
  );

  useRegisterActionHandlers(
    'Dialog',
    confirmActionHandlers,
    viewMode === 'confirm-uninstall' || viewMode === 'confirm-data-cleanup',
  );

  useRegisterFallbackHandler(
    'Dialog',
    confirmFallbackHandler,
    viewMode === 'confirm-uninstall' || viewMode === 'confirm-data-cleanup',
  );

  // ---------------------------------------------------------------------------
  // Shared escape-to-list handler for simple detail views
  // ---------------------------------------------------------------------------
  // 簡易詳細画面から Esc で一覧に戻る共通ハンドラー

  const escapeToListHandlers = useMemo(
    () => ({
      'dialog:escape': () => {
        backToList();
        return true;
      },
    }),
    [backToList],
  );

  useRegisterActionHandlers(
    'Dialog',
    escapeToListHandlers,
    viewMode === 'failed-plugin-details' ||
      viewMode === 'mcp-detail' ||
      viewMode === 'pending-plugin-details',
  );

  return {
    selectableItems,
    viewMode,
    detailPlugin,
    detailItem,
    detailFields,
    detailFieldIndex,
    processing,
    statusMessage,
    isSearching,
    searchQuery,
    filteredItems,
    pagination,
    visibleItems,
    selectedIndex,
    scopeGroupBoundaries,
    presentation,
  };
}

// 【補足】フックの戻り値の型をそのまま型名として公開する（ReturnType で関数の戻り値型を取り出す）。
// 戻り値のプロパティを増やしても、この型を手で書き直す必要がない。
export type InstalledPluginsController = ReturnType<
  typeof useInstalledPluginsController
>;
