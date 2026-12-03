/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ManageMarketplaces — Marketplaces Tab content for the PluginBrowser.
 *
 * Lists configured marketplace sources with status info, supports:
 *  - Viewing marketplace details (plugin count, last updated)
 *  - Refreshing marketplaces
 *  - Removing marketplaces
 *  - Adding new marketplace sources
 *  - Toggling auto-update
 */
// プラグイン一覧のマーケットプレイスタブ。
// 設定済みの取得元と状態を一覧にし、プラグインの件数や最終更新日時の確認、更新、削除、取得元の追加、自動更新の切り替えを提供する。

// 【補足】このファイルの役割（補足）:
// - 呼び出し元: PluginSettings.tsx の「Marketplaces」タブ（/plugins marketplace add <src> の場合は addSource が渡され追加画面から始まる）。
// - マーケットプレイスとは、プラグインのカタログ（一覧マニフェスト）を配布する取得元（Git リポジトリ・URL・ローカルパス等）。
// - 内部の画面状態 InternalView: list（一覧）/ details（詳細と操作）/ confirm-remove（削除の y/n 確認）/ add（追加フォーム）。
// - 実際の更新・削除処理は core の plugin-management（updateMarketplaceForCommand など）に委譲し、
//   CLI のコマンド版（/plugins marketplace update 等）と同じ処理を共有している。
import type React from 'react';
import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { Key } from '../../contexts/KeypressContext.js';
import { Command } from '../../key/keyMatchers.js';
import { useKeyMatchers } from '../../hooks/useKeyMatchers.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
} from '../../contexts/ActionHandlerRegistry.js';
import {
  SettingsListPanel,
  type SettingsDialogItem,
} from '../shared/SettingsListPanel.js';
import {
  loadKnownMarketplacesConfig,
  getMarketplace,
  getEffectiveBlockedMarketplaces,
  setMarketplaceAutoUpdate,
  getErrorMessage,
  type KnownMarketplace,
  type PluginMarketplace,
  type Config,
} from '@qwen-code/core';
import { AddMarketplace } from './AddMarketplace.js';
import type { LoadedSettings } from '../../../config/settings.js';
import { usePluginManager } from './usePluginManager.js';
import {
  formatMarketplaceOperationStatus,
  getMarketplaceOperationTimeoutMs,
  getRemainingOperationSeconds,
  removeMarketplaceForCommand,
  updateMarketplaceForCommand,
} from '@qwen-code/core/plugin-management';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型の定義

type InternalView = 'list' | 'details' | 'confirm-remove' | 'add';

interface MarketplaceState {
  name: string;
  known: KnownMarketplace;
  manifest: PluginMarketplace | null;
}

// 【補足】一覧の先頭に置く「+ Add marketplace...」行の識別キー。実在のマーケットプレイス名と衝突しない特殊な値にしている。
const ADD_MARKETPLACE_KEY = '__add_marketplace__';
const noop = () => {};

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------
// プロパティ

export interface ManageMarketplacesProps {
  config?: Config | null;
  settings: LoadedSettings;
  onClose: () => void;
  /** Pre-filled source for the add-marketplace form. */
  // マーケットプレイス追加フォームにあらかじめ入力する取得元。
  addSource?: string;
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------
// メインコンポーネント

export function ManageMarketplaces({
  config,
  settings,
  onClose,
  addSource,
}: ManageMarketplacesProps): React.JSX.Element {
  const keyMatchers = useKeyMatchers();
  const manager = usePluginManager(config, settings);

  const [view, setView] = useState<InternalView>(addSource ? 'add' : 'list');
  const [marketplaces, setMarketplaces] = useState<MarketplaceState[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [selectedMarketplace, setSelectedMarketplace] =
    useState<MarketplaceState | null>(null);
  const [detailFieldIndex, setDetailFieldIndex] = useState(0);
  const [processing, setProcessing] = useState(false);
  const blockedMarketplaceSet = useMemo(
    () =>
      new Set(
        getEffectiveBlockedMarketplaces(settings.merged.blockedMarketplaces),
      ),
    [settings.merged.blockedMarketplaces],
  );

  // 【補足】アンマウント（画面破棄）を検知するフラグ。非同期処理の完了後に破棄済みの画面へ setState しないために使う。
  // `() => () => {...}` は「cleanup 関数を返す effect 関数」で、アンマウント時だけ false にする。
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  // ---------------------------------------------------------------------------
  // Load marketplaces
  // ---------------------------------------------------------------------------
  // マーケットプレイスを読み込む。

  const loadMarketplaces = useCallback(async () => {
    setLoading(true);
    try {
      const config = loadKnownMarketplacesConfig();
      const entries = Object.entries(config).filter(
        ([name]) => !blockedMarketplaceSet.has(name.toLowerCase()),
      );

      // 【補足】Promise.allSettled は全マーケットプレイスのマニフェスト読み込みを並列に実行し、一部が失敗しても
      // 全結果（fulfilled/rejected）を返す（Promise.all と違い 1 件の失敗で全体が失敗しない）。
      // 失敗したものは manifest: null として「not loaded」表示になる。
      const manifests = await Promise.allSettled(
        entries.map(([name]) => getMarketplace(name)),
      );
      const states: MarketplaceState[] = entries.map(([name, known], i) => ({
        name,
        known,
        manifest:
          manifests[i]?.status === 'fulfilled' ? manifests[i].value : null,
      }));

      // Sort: official marketplace first, then alphabetical
      // 公式のマーケットプレイスを先頭に置き、残りは名前のアルファベット順に並べる。
      states.sort((a, b) => {
        const aOfficial = a.name.includes('plugin-directory') ? 0 : 1;
        const bOfficial = b.name.includes('plugin-directory') ? 0 : 1;
        if (aOfficial !== bOfficial) return aOfficial - bOfficial;
        return a.name.localeCompare(b.name);
      });

      if (mountedRef.current) {
        setMarketplaces(states);
        setLoading(false);
      }
    } catch (err) {
      if (mountedRef.current) {
        setStatusMessage(
          `Failed to load marketplaces: ${getErrorMessage(err)}`,
        );
        setLoading(false);
      }
    }
  }, [blockedMarketplaceSet]);

  useEffect(() => {
    void loadMarketplaces();
  }, [loadMarketplaces]);

  // ---------------------------------------------------------------------------
  // Convert to SettingsDialogItem for list view
  // ---------------------------------------------------------------------------
  // 一覧表示用の SettingsDialogItem に変換する。

  const listItems: SettingsDialogItem[] = useMemo(
    () => [
      {
        key: ADD_MARKETPLACE_KEY,
        label: '+ Add marketplace...',
        description: 'Add a new marketplace source',
        type: 'string' as const,
        displayValue: '',
        rawValue: '',
      },
      ...marketplaces.map((mp) => {
        const pluginCount = mp.manifest
          ? `${mp.manifest.plugins.length} plugins`
          : 'not loaded';
        const autoUpdate = mp.known.autoUpdate !== false ? '↻' : '';
        const lastUpdated = mp.known.lastUpdated
          ? new Date(mp.known.lastUpdated).toLocaleDateString()
          : 'never';

        return {
          key: mp.name,
          label: mp.name,
          description: `${pluginCount} · Updated: ${lastUpdated}`,
          type: 'boolean' as const,
          displayValue: `${autoUpdate} ${mp.manifest ? '✓' : '○'}`.trim(),
          rawValue: mp.manifest !== null,
        };
      }),
    ],
    [marketplaces],
  );

  // ---------------------------------------------------------------------------
  // List actions
  // ---------------------------------------------------------------------------
  // 一覧での操作

  const openDetails = useCallback(
    (name: string) => {
      const mp = marketplaces.find((m) => m.name === name);
      if (!mp) return;
      setSelectedMarketplace(mp);
      setDetailFieldIndex(0);
      setStatusMessage(null);
      setView('details');
    },
    [marketplaces],
  );

  // 【補足】マーケットプレイスの更新（Git の取得など時間がかかる処理）。
  // 1 秒ごとに残り時間を表示するカウントダウンを setInterval で回し、進捗メッセージが来るたびに
  // startedAt をリセットする（進捗がある限りタイムアウトまでの残り時間を延長して表示する）。
  // unref() は「このタイマーだけのために Node.js プロセスを終了させずに待たない」指定。
  // finally で必ずタイマーを止める。
  const handleRefresh = useCallback(
    async (name: string) => {
      setProcessing(true);
      const timeoutMs = getMarketplaceOperationTimeoutMs();
      let startedAt = Date.now();
      let detail: string | undefined;
      const updateStatus = () => {
        setStatusMessage(
          formatMarketplaceOperationStatus('Refreshing', {
            target: name,
            detail,
            remainingSeconds: getRemainingOperationSeconds(startedAt, timeoutMs),
          }),
        );
      };
      updateStatus();
      const countdownTimer = setInterval(updateStatus, 1000);
      countdownTimer.unref?.();
      try {
        await updateMarketplaceForCommand(name, (message) => {
          startedAt = Date.now();
          detail = message;
          updateStatus();
        });
        setStatusMessage(`✓ Refreshed ${name}`);
        await loadMarketplaces();
      } catch (err) {
        setStatusMessage(
          `✗ Failed to refresh ${name}: ${getErrorMessage(err)}`,
        );
      } finally {
        clearInterval(countdownTimer);
      }
      if (mountedRef.current) setProcessing(false);
    },
    [loadMarketplaces],
  );

  // 【補足】マーケットプレイスの削除。core 側の removeMarketplaceForCommand は、そのマーケットプレイスから
  // インストール済みのプラグインもアンインストールする（確認画面で件数を事前に表示している）。
  const handleRemove = useCallback(
    async (name: string) => {
      setProcessing(true);
      setStatusMessage(`Removing ${name}...`);
      try {
        const message = await removeMarketplaceForCommand({
          settings,
          name,
          manager,
        });
        setStatusMessage(`✓ ${message}`);
        setView('list');
        setSelectedMarketplace(null);
        await loadMarketplaces();
      } catch (err) {
        setStatusMessage(`✗ Failed to remove ${name}: ${getErrorMessage(err)}`);
      }
      if (mountedRef.current) setProcessing(false);
    },
    [loadMarketplaces, settings, manager],
  );

  const handleToggleAutoUpdate = useCallback(
    async (name: string, current: boolean) => {
      try {
        setMarketplaceAutoUpdate(name, !current);
        setStatusMessage(
          `Auto-update ${!current ? 'enabled' : 'disabled'} for ${name}`,
        );
        await loadMarketplaces();
      } catch (err) {
        setStatusMessage(
          `Failed to toggle auto-update: ${getErrorMessage(err)}`,
        );
      }
    },
    [loadMarketplaces],
  );

  // 【補足】選択中マーケットプレイス由来でインストール済みのプラグイン ID 一覧。詳細画面の「Installed」件数と、
  // 削除確認画面の「これらがアンインストールされます」表示に使う。
  const selectedInstalledPluginIds = useMemo(
    () =>
      selectedMarketplace
        ? manager.getInstalledPluginsForMarketplace(selectedMarketplace.name)
            .pluginIds
        : [],
    [selectedMarketplace, manager],
  );

  const handleListKeyPress = useCallback(
    (key: Key, currentItem: SettingsDialogItem | undefined): boolean => {
      if (keyMatchers[Command.RETURN](key) && currentItem) {
        if (currentItem.key === ADD_MARKETPLACE_KEY) {
          setView('add');
          return true;
        }
        openDetails(currentItem.key);
        return true;
      }
      return false;
    },
    [keyMatchers, openDetails],
  );

  // ---------------------------------------------------------------------------
  // Details view fields
  // ---------------------------------------------------------------------------
  // 詳細画面のフィールド

  // 【補足】詳細画面の行定義。情報行（action なし）、区切り行（label が '──' で始まる）、操作行（action あり）がある。
  // 区切り行は上下キーの移動で飛ばされる（下の detailActionHandlers 参照）。
  interface DetailField {
    label: string;
    value: string;
    action?: 'refresh' | 'remove' | 'toggle-auto-update';
    disabled?: boolean;
  }

  const detailFields = useMemo<DetailField[]>(() => {
    if (!selectedMarketplace) return [];
    const mp = selectedMarketplace;
    const fields: DetailField[] = [
      { label: 'Name', value: mp.name },
      {
        label: 'Source',
        value:
          typeof mp.known.source === 'string'
            ? mp.known.source
            : JSON.stringify(mp.known.source),
      },
      {
        label: 'Plugins',
        value: mp.manifest ? `${mp.manifest.plugins.length}` : 'Not loaded',
      },
      {
        label: 'Installed',
        value: `${selectedInstalledPluginIds.length}`,
      },
      {
        label: 'Last Updated',
        value: mp.known.lastUpdated
          ? new Date(mp.known.lastUpdated).toLocaleString()
          : 'Never',
      },
      {
        label: 'Auto-Update',
        value: `${mp.known.autoUpdate !== false ? 'Enabled' : 'Disabled'} · marketplace data + installed plugins`,
      },
      {
        label: 'Source Reconcile',
        value: 'Settings source changes still apply',
      },
      { label: '──────────', value: '' },
      { label: '↻ Refresh', value: '', action: 'refresh' },
      {
        label: '⟳ Toggle Auto-Update',
        value: '',
        action: 'toggle-auto-update',
      },
      { label: '✗ Remove', value: '', action: 'remove' },
    ];
    return fields;
  }, [selectedMarketplace, selectedInstalledPluginIds.length]);

  // Detail keyboard
  // 詳細画面のキー入力
  const detailActionHandlers = useMemo(
    () => ({
      'dialog:navigate:up': () => {
        setDetailFieldIndex((i) => {
          let next = i - 1;
          // Skip separator
          // 区切り行は飛ばす。
          while (next >= 0 && detailFields[next]?.label.startsWith('──')) {
            next--;
          }
          return Math.max(0, next);
        });
        return true;
      },
      'dialog:navigate:down': () => {
        setDetailFieldIndex((i) => {
          let next = i + 1;
          while (
            next < detailFields.length &&
            detailFields[next]?.label.startsWith('──')
          ) {
            next++;
          }
          return Math.min(detailFields.length - 1, next);
        });
        return true;
      },
      'dialog:confirm': () => {
        const field = detailFields[detailFieldIndex];
        if (!field?.action || !selectedMarketplace || processing) return true;
        switch (field.action) {
          case 'refresh':
            void handleRefresh(selectedMarketplace.name);
            break;
          case 'remove':
            setView('confirm-remove');
            break;
          case 'toggle-auto-update':
            void handleToggleAutoUpdate(
              selectedMarketplace.name,
              selectedMarketplace.known.autoUpdate !== false,
            );
            break;
          default:
            break;
        }
        return true;
      },
      'dialog:escape': () => {
        setView('list');
        setSelectedMarketplace(null);
        setStatusMessage(null);
        return true;
      },
    }),
    [
      detailFields,
      detailFieldIndex,
      selectedMarketplace,
      processing,
      handleRefresh,
      handleToggleAutoUpdate,
    ],
  );

  useRegisterActionHandlers('Dialog', detailActionHandlers, view === 'details');

  // ---------------------------------------------------------------------------
  // Confirm-remove keyboard — handles y/n character input
  // ---------------------------------------------------------------------------
  // 削除の確認画面で y/n の入力を処理する。

  const confirmRemoveActionHandlers = useMemo(
    () => ({
      'dialog:escape': () => {
        setView('details');
        return true;
      },
    }),
    [],
  );

  // 【補足】y/n は「アクション」として定義されていない通常の文字入力なので、フォールバックハンドラー
  // （どのアクションにも当たらなかったキーを受け取る処理）で拾う。修飾キー付きの入力は無視する。
  const confirmRemoveFallbackHandler = useCallback(
    (key: Key): boolean | void => {
      if (key.insertable && !key.ctrl && !key.alt && !key.cmd) {
        const ch = key.sequence.toLowerCase();
        if (ch === 'y' && selectedMarketplace && !processing) {
          void handleRemove(selectedMarketplace.name);
          return true;
        }
        if (ch === 'n') {
          setView('details');
          return true;
        }
      }
      return false;
    },
    [selectedMarketplace, processing, handleRemove],
  );

  useRegisterActionHandlers(
    'Dialog',
    confirmRemoveActionHandlers,
    view === 'confirm-remove',
  );

  useRegisterFallbackHandler(
    'Dialog',
    confirmRemoveFallbackHandler,
    view === 'confirm-remove',
  );

  // List view fallback: handle 'a' key when SettingsListPanel is not rendered
  // 一覧に SettingsListPanel を描画していない場合も、代替ハンドラーで a キーを受け付ける。
  const listFallbackHandler = useCallback(
    (key: Key): boolean | void => {
      if (
        key.insertable &&
        key.sequence === 'a' &&
        !key.ctrl &&
        !key.alt &&
        !key.cmd
      ) {
        setView('add');
        return true;
      }
      return false;
    },
    [],
  );

  useRegisterFallbackHandler(
    'Dialog',
    listFallbackHandler,
    view === 'list' && marketplaces.length === 0,
  );

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  // 描画の処理（view の値ごとに画面を切り替える）

  if (loading) {
    return (
      <Box paddingX={1}>
        <Text color="cyan">Loading marketplaces...</Text>
      </Box>
    );
  }

  // --- Add View ---
  // 追加画面の表示
  if (view === 'add') {
    return (
      <AddMarketplace
        settings={settings}
        initialSource={addSource}
        onAdded={(message) => {
          setStatusMessage(`✓ ${message}`);
          setView('list');
          void loadMarketplaces();
        }}
        onCancel={() => {
          setView('list');
        }}
      />
    );
  }

  // --- Confirm Remove ---
  // 削除の確認
  if (view === 'confirm-remove' && selectedMarketplace) {
    const installedPreview = selectedInstalledPluginIds.slice(0, 3).join(', ');
    const remainingInstalled = selectedInstalledPluginIds.length - 3;
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text color={theme.status.error} bold>
          Remove Marketplace
        </Text>
        <Box marginTop={1}>
          <Text>
            Are you sure you want to remove{' '}
            <Text bold>{selectedMarketplace.name}</Text>?
          </Text>
        </Box>
        <Text dimColor>
          {selectedInstalledPluginIds.length > 0
            ? `This will uninstall ${selectedInstalledPluginIds.length} installed ${
                selectedInstalledPluginIds.length === 1 ? 'plugin' : 'plugins'
              } from this marketplace${
                installedPreview
                  ? `: ${installedPreview}${remainingInstalled > 0 ? ` and ${remainingInstalled} more` : ''}`
                  : ''
              }.`
            : 'No installed plugins will be removed.'}
        </Text>
        <Box marginTop={1}>
          <Text dimColor>Press </Text>
          <Text color={theme.status.error}>y</Text>
          <Text dimColor> to confirm, </Text>
          <Text>n</Text>
          <Text dimColor> to cancel</Text>
        </Box>
        {processing && (
          <Box marginTop={1}>
            <Text color="cyan">Removing...</Text>
          </Box>
        )}
      </Box>
    );
  }

  // --- Details View ---
  // 詳細画面の表示
  if (view === 'details' && selectedMarketplace) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text color="cyan" bold>
          {selectedMarketplace.name}
        </Text>

        <Box marginTop={1} flexDirection="column">
          {detailFields.map((field, idx) => {
            const isActive = idx === detailFieldIndex;
            const isSeparator = field.label.startsWith('──');
            const isAction = !!field.action;

            if (isSeparator) {
              return (
                <Text key={idx} dimColor>
                  {'  '}
                  {field.label}
                </Text>
              );
            }

            const prefix = isActive ? '❯ ' : '  ';
            const labelColor = isActive ? theme.ui.focus : theme.text.primary;
            const valueColor = isAction
              ? isActive
                ? field.action === 'remove'
                  ? theme.status.error
                  : theme.ui.focus
                : theme.text.secondary
              : isActive
                ? theme.ui.focus
                : theme.text.secondary;

            return (
              <Box key={field.label} flexDirection="row">
                <Text color={labelColor}>{prefix}</Text>
                <Box width={22}>
                  <Text color={labelColor} bold={isActive}>
                    {field.label}
                  </Text>
                </Box>
                {field.value && <Text color={valueColor}>{field.value}</Text>}
              </Box>
            );
          })}
        </Box>

        {statusMessage && (
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>{statusMessage}</Text>
          </Box>
        )}

        <Box marginTop={1}>
          <Text dimColor>↑↓ navigate · Enter: select · Esc: back</Text>
        </Box>
      </Box>
    );
  }

  // --- List View ---
  // --- 一覧の表示 ---
  return (
    <Box flexDirection="column">
      <SettingsListPanel
        items={listItems}
        maxItemsToShow={8}
        onItemToggle={noop}
        onEditCommit={noop}
        onItemClear={noop}
        onClose={onClose}
        readOnly={true}
        onKeyPress={handleListKeyPress}
      />

      {statusMessage && (
        <Box paddingX={1}>
          <Text color={theme.text.secondary}>{statusMessage}</Text>
        </Box>
      )}

      <Box paddingX={1}>
        <Text dimColor>Enter: Select · Esc: close</Text>
      </Box>
    </Box>
  );
}
