/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログの「Sources」タブ（コメント中では旧称の「Marketplaces」タブとも呼ばれる）。
// - 一覧: 「+ 拡張機能を直接インストール」「+ マーケットプレイスを追加」の 2 つの操作行と、登録済みマーケットプレイスの行。
// - マーケットプレイスの詳細: ExtensionManager.loadSource() で marketplace.json を読み、プラグイン数とインストール済みの
//   プラグインを表示。「Browse」（Discover タブへ絞り込み付きで移動）/「Update」（再取得）/「Remove」（登録解除）を選べる。
// - 呼び出す core API（packages/core/src/extension/extensionManager.ts）: addSource / removeSource / loadSource /
//   markSourceUpdated / installExtension、およびインストール元の解析 parseInstallSource。
// - マーケットプレイス名・URL は信頼できない外部入力なので、表示時に stripUnsafeCharacters / redactUrlCredentials を通す。
// - 呼び出し元: ExtensionsManagerDialog.tsx（activeTab が SOURCES のとき描画）。
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { ICON } from '../../../constants.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import { TextInput } from '../../shared/TextInput.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import {
  type Config,
  type Extension,
  type ExtensionSource,
  type ClaudeMarketplaceConfig,
  parseInstallSource,
  redactUrlCredentials,
  createDebugLogger,
  isExtensionCommittedWithWarningsError,
} from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../../../utils/errors.js';
import { stripUnsafeCharacters } from '../../../utils/textUtils.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

const debugLogger = createDebugLogger('SOURCES_TAB');

// How many installed plugins to list in the marketplace detail before
// collapsing the rest into a "… and N more" summary (keeps the view short).
// マーケットプレイスの詳細で、インストール済みプラグインを何件まで列挙するか。それを超えた分は
// 「… and N more」という要約にまとめる（画面を短く保つため）。
const INSTALLED_PREVIEW_LIMIT = 5;

// 【補足】タブ内の画面状態: 一覧 / 拡張機能の直接インストール入力 / マーケットプレイス追加入力 /
// マーケットプレイス詳細 / 削除確認。SourceDetailAction は詳細画面で選べる操作。
type SourcesView =
  | 'list'
  | 'install-extension'
  | 'add'
  | 'detail'
  | 'remove-confirm';
type SourceDetailAction = 'browse' | 'update' | 'remove';

// Flat, navigable entries shown on the Marketplaces tab list. Installed
// extensions are not listed here — they live on the Installed tab.
// Marketplaces タブ（現 Sources タブ）の一覧に表示する、平坦で移動可能な項目。
// インストール済みの拡張機能はここには並べない（それらは Installed タブにある）。
// 【補足】kind を判別子とする判別可能ユニオン。'marketplace' の場合だけ source プロパティを持つ。
type Entry =
  | { kind: 'install-extension' }
  | { kind: 'add-marketplace' }
  | { kind: 'marketplace'; source: ExtensionSource };

interface SourcesTabProps {
  config: Config;
  isActive: boolean;
  onLockChange: (locked: boolean) => void;
  onStatus: (status: StatusMessage | null) => void;
  // 【補足】onChanged: ソースやインストール状態が変わったことをダイアログへ通知する（reloadSignal を増やし他タブを再読み込みさせる）。
  onChanged: () => void;
  /** Switch to the Discover tab filtered to the given marketplace. （指定したマーケットプレイスで絞り込んだ Discover タブに切り替える） */
  onBrowse: (marketplaceName: string) => void;
  /** Provide a context-aware footer hint for the list (null = default). （一覧用に、状況に応じたフッターのヒントを提供する（null = 既定のヒント）） */
  onFooter: (hint: string | null) => void;
  reloadSignal: number;
}

// 【補足】ISO 8601 形式の日時文字列を、実行環境のロケールに合わせた日付表記に変換する（解析できなければ null）。
function formatDate(iso?: string): string | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return new Date(time).toLocaleDateString();
}

export const SourcesTab = ({
  config,
  isActive,
  onLockChange,
  onStatus,
  onChanged,
  onBrowse,
  onFooter,
  reloadSignal,
}: SourcesTabProps) => {
  const [sources, setSources] = useState<ExtensionSource[]>([]);
  const [extensions, setExtensions] = useState<Extension[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [view, setView] = useState<SourcesView>('list');
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [detailConfig, setDetailConfig] =
    useState<ClaudeMarketplaceConfig | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // The marketplace currently being viewed or confirmed.
  // 現在表示中、または削除確認中のマーケットプレイス。
  // 【補足】detailConfig は読み込んだ marketplace.json の内容（読み込み失敗時は null）、
  // input はテキスト入力欄の値、busy は追加/インストール処理の実行中フラグ。
  const [detailSource, setDetailSource] = useState<ExtensionSource | null>(
    null,
  );

  const extensionManager = config.getExtensionManager();

  // 【補足】インストール済み拡張機能（詳細画面で「インストール済み」を判定するため）と、登録済みソースを読み直す。
  // refreshCache() が失敗してもログを出すだけで、手元の情報で一覧を更新する。
  const load = useCallback(async () => {
    if (!extensionManager) return;
    try {
      await extensionManager.refreshCache();
    } catch (error) {
      debugLogger.error('Failed to refresh extensions:', error);
    }
    setExtensions(extensionManager.getLoadedExtensions());
    setSources(extensionManager.getSources());
  }, [extensionManager]);

  useEffect(() => {
    load();
  }, [load, reloadSignal]);

  // Entries: two action rows, then the configured marketplaces.
  // 項目: 2 つの操作行の後に、登録済みのマーケットプレイスを並べる。
  // 【補足】`'marketplace' as const` は kind を string ではなくリテラル型にして Entry 型に合わせるための指定。
  const entries = useMemo<Entry[]>(
    () => [
      { kind: 'install-extension' },
      { kind: 'add-marketplace' },
      ...sources.map((source) => ({ kind: 'marketplace' as const, source })),
    ],
    [sources],
  );

  // Keep the cursor in range as the list changes.
  // 一覧が変わってもカーソルが範囲内に収まるようにする。
  useEffect(() => {
    if (selectedIndex >= entries.length) {
      setSelectedIndex(0);
    }
  }, [entries.length, selectedIndex]);

  const selectedEntry = entries[selectedIndex];

  // Context-aware footer hint. Mostly list-view only, but the marketplace
  // detail surfaces an R-to-retry hint when its load failed.
  // 状況に応じたフッターのヒント。ほぼ一覧画面専用だが、マーケットプレイスの詳細で読み込みに失敗したときは
  // 「R で再試行」のヒントを表示する。
  // 【補足】onFooter はダイアログの setTabFooter。useEffect の戻り値（クリーンアップ関数）で null に戻すので、
  // 依存値が変わるときやアンマウント時にヒントが残らない。
  useEffect(() => {
    if (!isActive) {
      onFooter(null);
      return;
    }
    if (view === 'detail') {
      // R re-fetches in the detail view either way; advertise it in the
      // footer (as a retry on failure, a refresh once loaded).
      // 詳細画面ではどちらの場合も R で再取得できるので、それをフッターで知らせる
      // （失敗時は再試行として、読み込み済みなら更新として）。
      if (detailLoading) {
        onFooter(null);
      } else if (!detailConfig) {
        onFooter(t('Press R to retry · Esc to go back'));
      } else {
        onFooter(t('Enter to select · R refresh · Esc to go back'));
      }
      return () => onFooter(null);
    }
    if (view !== 'list') {
      onFooter(null);
      return;
    }
    const kind = selectedEntry?.kind;
    if (kind === 'marketplace') {
      onFooter(
        t('↑↓ navigate · Enter open · d remove marketplace · Esc close'),
      );
    } else {
      onFooter(t('↑↓ navigate · Enter select · Esc close'));
    }
    return () => onFooter(null);
  }, [
    isActive,
    view,
    selectedEntry?.kind,
    onFooter,
    detailLoading,
    detailConfig,
  ]);

  const goToList = useCallback(() => {
    setView('list');
    setInput('');
    setDetailConfig(null);
    setDetailSource(null);
    onLockChange(false);
  }, [onLockChange]);

  // 【補足】マーケットプレイス追加の確定（入力欄で Enter）。addSource() はソースを解決して名前を得て登録する。
  // エラーメッセージには URL が含まれ得るため redactUrlCredentials で認証情報を伏せて表示する。
  const submitAdd = useCallback(async () => {
    if (!extensionManager || !input.trim()) return;
    setBusy(true);
    try {
      const entry = await extensionManager.addSource(input.trim());
      onStatus({
        type: 'success',
        text: t('Added marketplace "{{name}}".', { name: entry.name }),
      });
      await load();
      onChanged();
      goToList();
    } catch (error) {
      onStatus({
        type: 'error',
        text: redactUrlCredentials(getErrorMessage(error)),
      });
    } finally {
      setBusy(false);
    }
  }, [extensionManager, input, onStatus, load, onChanged, goToList]);

  // 【補足】拡張機能の直接インストールの確定。parseInstallSource() で入力（GitHub の owner/repo、SSH、npm、
  // ローカルパスなど）を解析し、installExtension() を既定の引数（user スコープ）で呼ぶ。
  // 「コミット済みだが警告あり」の例外は失敗ではなく警告として扱い、成功時と同様に一覧へ戻る。
  const submitInstall = useCallback(async () => {
    if (!extensionManager || !input.trim()) return;
    setBusy(true);
    try {
      const metadata = await parseInstallSource(input.trim());
      const ext = await extensionManager.installExtension(metadata);
      onStatus({
        type: 'success',
        text: t('Installed extension "{{name}}".', { name: ext.name }),
      });
      await load();
      onChanged();
      goToList();
    } catch (error) {
      if (isExtensionCommittedWithWarningsError(error)) {
        onStatus({
          type: 'warning',
          text: redactUrlCredentials(getErrorMessage(error)),
        });
        await load();
        onChanged();
        goToList();
        return;
      }
      onStatus({
        type: 'error',
        text: redactUrlCredentials(getErrorMessage(error)),
      });
    } finally {
      setBusy(false);
    }
  }, [extensionManager, input, onStatus, load, onChanged, goToList]);

  // 【補足】マーケットプレイスの詳細を開く。先に画面を切り替えてロックし、loadSource() の完了を待つ間は
  // 「Loading...」を表示する。失敗時は detailConfig が null のままになり、再試行/削除の画面が表示される。
  const openSourceDetail = useCallback(
    async (source: ExtensionSource) => {
      onStatus(null);
      setDetailSource(source);
      setView('detail');
      onLockChange(true);
      setDetailLoading(true);
      setDetailConfig(null);
      try {
        const cfg = await extensionManager?.loadSource(source.source);
        setDetailConfig(cfg ?? null);
      } catch (error) {
        debugLogger.error('Failed to load marketplace detail:', error);
      } finally {
        setDetailLoading(false);
      }
    },
    [extensionManager, onLockChange, onStatus],
  );

  // Re-fetch the marketplace config for the currently-open detail. Used by the
  // R key so a failed load can be retried without leaving the detail view.
  // 現在開いている詳細のマーケットプレイス設定を再取得する。R キーで使われ、詳細画面を離れずに
  // 読み込みの失敗を再試行できるようにする。
  const refetchDetail = useCallback(async () => {
    if (!extensionManager || !detailSource) return;
    setDetailLoading(true);
    setDetailConfig(null);
    try {
      const cfg = await extensionManager.loadSource(detailSource.source);
      setDetailConfig(cfg ?? null);
    } catch (error) {
      debugLogger.error('Failed to load marketplace detail:', error);
    } finally {
      setDetailLoading(false);
    }
  }, [extensionManager, detailSource]);

  const removeSource = useCallback(() => {
    if (!extensionManager || !detailSource) return;
    // removeSource() -> atomicWriteFileSync can throw (EACCES/EROFS/ENOSPC, or
    // a Windows lock on marketplaces.json). Unlike the async sibling handlers,
    // this runs synchronously inside the keypress broadcast loop, so an
    // unguarded throw would tear down the whole TUI session. Degrade to an
    // error toast instead.
    // removeSource() → atomicWriteFileSync は例外を投げ得る（EACCES/EROFS/ENOSPC や、Windows での
    // marketplaces.json のロック）。非同期の兄弟ハンドラーと違って、この処理はキー入力のブロードキャストループ内で
    // 同期的に実行されるため、捕捉しない例外は TUI セッション全体を落としてしまう。代わりにエラー表示へ格下げする。
    try {
      const removed = extensionManager.removeSource(detailSource.name);
      if (removed) {
        onStatus({
          type: 'success',
          text: t('Removed marketplace "{{name}}".', {
            name: detailSource.name,
          }),
        });
        void load();
        onChanged();
      }
    } catch (error) {
      onStatus({ type: 'error', text: getErrorMessage(error) });
    }
    goToList();
  }, [extensionManager, detailSource, onStatus, load, onChanged, goToList]);

  // 【補足】詳細画面の「Update marketplace」。marketplace.json を再取得し、成功時だけ最終更新日時を記録する
  // （markSourceUpdated() は探索キャッシュも無効化するので、次の Discover 表示で再取得される）。
  const updateSource = useCallback(async () => {
    if (!extensionManager || !detailSource) return;
    setDetailLoading(true);
    try {
      const cfg = await extensionManager.loadSource(detailSource.source);
      setDetailConfig(cfg ?? null);
      // loadSource returns null when the marketplace is unreachable / invalid.
      // Only advance the lastUpdated timestamp and report success on a real
      // refresh — otherwise a failed update would show "Updated marketplace X".
      // loadSource はマーケットプレイスに到達できない/内容が不正なときに null を返す。
      // 実際に更新できたときだけ lastUpdated の日時を進めて成功を報告する。そうしないと、
      // 失敗した更新でも「Updated marketplace X」と表示されてしまう。
      if (cfg === null) {
        onStatus({
          type: 'error',
          text: t('Could not update marketplace "{{name}}".', {
            name: detailSource.name,
          }),
        });
        await load();
        return;
      }
      extensionManager.markSourceUpdated(detailSource.name);
      await load();
      onChanged();
      onStatus({
        type: 'success',
        text: t('Updated marketplace "{{name}}".', { name: detailSource.name }),
      });
    } catch (error) {
      onStatus({
        type: 'error',
        text: redactUrlCredentials(getErrorMessage(error)),
      });
    } finally {
      setDetailLoading(false);
    }
  }, [extensionManager, detailSource, load, onChanged, onStatus]);

  // 【補足】詳細画面の操作選択（RadioButtonSelect の onSelect）。browse は親の handleBrowseSource()
  // （ExtensionsManagerDialog.tsx）を呼んで Discover タブへ移動し、remove は削除確認画面へ進む。
  const handleSourceDetailAction = useCallback(
    (action: SourceDetailAction) => {
      if (!detailSource) return;
      if (action === 'browse') {
        onBrowse(detailSource.name);
      } else if (action === 'update') {
        void updateSource();
      } else if (action === 'remove') {
        setView('remove-confirm');
      }
    },
    [detailSource, onBrowse, updateSource],
  );

  // List keyboard: navigate entries, Enter dispatches by kind, d removes.
  // 一覧のキー操作: 項目間を移動し、Enter は項目の種類に応じて処理を振り分け、d で削除する。
  // 【補足】削除はマーケットプレイス行でのみ有効で、x キーでも同じ動作になる。
  useKeypress(
    (key) => {
      if (entries.length === 0) return;
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : entries.length - 1));
        return;
      }
      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => (prev < entries.length - 1 ? prev + 1 : 0));
        return;
      }
      if (key.name === 'return') {
        if (!selectedEntry) return;
        onStatus(null);
        switch (selectedEntry.kind) {
          case 'install-extension':
            setView('install-extension');
            onLockChange(true);
            break;
          case 'add-marketplace':
            setView('add');
            onLockChange(true);
            break;
          case 'marketplace':
            void openSourceDetail(selectedEntry.source);
            break;
          default:
            break;
        }
        return;
      }
      if (
        (key.sequence === 'd' || key.sequence === 'x') &&
        !key.ctrl &&
        !key.meta &&
        selectedEntry?.kind === 'marketplace'
      ) {
        setDetailSource(selectedEntry.source);
        setView('remove-confirm');
        onLockChange(true);
      }
    },
    { isActive: isActive && view === 'list' },
  );

  // Input views: Escape cancels.
  // 入力画面: Esc で取り消す（処理の実行中は無視する）。
  useKeypress(
    (key) => {
      if (key.name === 'escape' && !busy) {
        goToList();
      }
    },
    {
      isActive: isActive && (view === 'add' || view === 'install-extension'),
    },
  );

  // Marketplace detail: Escape goes back; R re-fetches (retry on load failure);
  // the selector owns Enter.
  // マーケットプレイスの詳細: Esc で戻り、R で再取得する（読み込み失敗時の再試行）。Enter は操作選択側が処理する。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        goToList();
      } else if (
        (key.name === 'r' || key.sequence === 'r') &&
        !key.ctrl &&
        !key.meta &&
        !detailLoading
      ) {
        void refetchDetail();
      }
    },
    { isActive: isActive && view === 'detail' },
  );

  // Remove-marketplace confirmation.
  // マーケットプレイス削除の確認（y / Enter で削除、n / Esc で取り消し）。
  useKeypress(
    (key) => {
      if (key.name === 'return' || key.sequence === 'y') {
        removeSource();
      } else if (key.name === 'escape' || key.sequence === 'n') {
        goToList();
      }
    },
    { isActive: isActive && view === 'remove-confirm' },
  );

  if (view === 'install-extension') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color={theme.text.primary} bold>
          {t('Install Extension')}
        </Text>

        <Box flexDirection="column">
          <Text color={theme.text.primary}>{t('Enter extension source:')}</Text>
          <Text color={theme.text.secondary}>{t('Examples:')}</Text>
          <Text color={theme.text.secondary}>{' · owner/repo (GitHub)'}</Text>
          <Text color={theme.text.secondary}>
            {' · git@github.com:owner/repo.git (SSH)'}
          </Text>
          <Text color={theme.text.secondary}>{' · @scope/name (npm)'}</Text>
          <Text color={theme.text.secondary}>{' · ./path/to/extension'}</Text>
        </Box>

        {busy ? (
          <Text color={theme.text.secondary}>{t('Installing...')}</Text>
        ) : (
          <TextInput
            value={input}
            onChange={setInput}
            onSubmit={() => void submitInstall()}
            isActive={isActive}
          />
        )}
      </Box>
    );
  }

  if (view === 'add') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color={theme.text.primary} bold>
          {t('Add Marketplace')}
        </Text>

        <Box flexDirection="column">
          <Text color={theme.text.primary}>
            {t('Enter marketplace source (Claude format):')}
          </Text>
          <Text color={theme.text.secondary}>{t('Examples:')}</Text>
          <Text color={theme.text.secondary}>{' · owner/repo (GitHub)'}</Text>
          <Text color={theme.text.secondary}>
            {' · git@github.com:owner/repo.git (SSH)'}
          </Text>
          <Text color={theme.text.secondary}>
            {' · https://example.com/marketplace.json'}
          </Text>
          <Text color={theme.text.secondary}>{' · ./path/to/marketplace'}</Text>
        </Box>

        {busy ? (
          <Text color={theme.text.secondary}>{t('Adding...')}</Text>
        ) : (
          <TextInput
            value={input}
            onChange={setInput}
            onSubmit={() => void submitAdd()}
            isActive={isActive}
          />
        )}
      </Box>
    );
  }

  // 【補足】詳細画面: マーケットプレイス名と取得元、プラグイン数、このマーケットプレイスのうちインストール済みの
  // プラグイン（名前一致で判定、最大 INSTALLED_PREVIEW_LIMIT 件）と操作一覧を表示する。
  // 読み込みに失敗した場合は、エラーと「削除」だけを選べる操作一覧を表示する。
  if (view === 'detail' && detailSource) {
    const plugins = detailConfig?.plugins ?? [];
    const availableCount = plugins.length;
    const installedNames = new Set(extensions.map((ext) => ext.name));
    const installedHere = plugins.filter((p) => installedNames.has(p.name));
    const lastUpdated = formatDate(
      detailSource.lastUpdatedAt ?? detailSource.addedAt,
    );

    const actions: Array<{
      key: string;
      label: string;
      value: SourceDetailAction;
    }> = [
      {
        key: 'browse',
        label: t('Browse extensions ({{count}})', {
          count: String(availableCount),
        }),
        value: 'browse',
      },
      {
        key: 'update',
        label: lastUpdated
          ? t('Update marketplace (last updated {{date}})', {
              date: lastUpdated,
            })
          : t('Update marketplace'),
        value: 'update',
      },
      { key: 'remove', label: t('Remove marketplace'), value: 'remove' },
    ];

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={theme.text.primary} bold>
            {stripUnsafeCharacters(detailSource.name)}
          </Text>
          <Text color={theme.text.secondary}>
            {redactUrlCredentials(detailSource.source)}
          </Text>
        </Box>

        {detailLoading ? (
          <Text color={theme.text.secondary}>{t('Loading...')}</Text>
        ) : detailConfig ? (
          <Box flexDirection="column" gap={1}>
            <Text color={theme.text.primary}>
              {t('{{count}} available extensions', {
                count: String(availableCount),
              })}
            </Text>

            {installedHere.length > 0 ? (
              <Box flexDirection="column">
                <Text color={theme.text.primary} bold>
                  {t('Installed extensions ({{count}}):', {
                    count: String(installedHere.length),
                  })}
                </Text>
                {installedHere.slice(0, INSTALLED_PREVIEW_LIMIT).map((p) => (
                  <Box key={p.name}>
                    <Box minWidth={2} flexShrink={0}>
                      <Text color={theme.status.success}>
                        {ICON.CIRCLE_FILLED}
                      </Text>
                    </Box>
                    <Text color={theme.text.primary}>
                      {stripUnsafeCharacters(p.name)}
                    </Text>
                  </Box>
                ))}
                {installedHere.length > INSTALLED_PREVIEW_LIMIT ? (
                  <Text color={theme.text.secondary}>
                    {t('... and {{count}} more', {
                      count: String(
                        installedHere.length - INSTALLED_PREVIEW_LIMIT,
                      ),
                    })}
                  </Text>
                ) : null}
              </Box>
            ) : null}

            <RadioButtonSelect
              items={actions}
              isFocused={isActive}
              showNumbers={false}
              onSelect={handleSourceDetailAction}
            />
          </Box>
        ) : (
          <Box flexDirection="column" gap={1}>
            <Text color={theme.status.error}>
              {t('Could not load this marketplace.')}
            </Text>
            <Text color={theme.text.secondary}>
              {t('Press R to retry · Esc to go back')}
            </Text>
            <RadioButtonSelect
              items={[
                {
                  key: 'remove',
                  label: t('Remove marketplace'),
                  value: 'remove' as SourceDetailAction,
                },
              ]}
              isFocused={isActive}
              showNumbers={false}
              onSelect={handleSourceDetailAction}
            />
          </Box>
        )}
      </Box>
    );
  }

  if (view === 'remove-confirm') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color={theme.status.warning}>
          {t('Remove marketplace "{{name}}"?', {
            name: stripUnsafeCharacters(detailSource?.name ?? ''),
          })}
        </Text>
        <Text color={theme.text.secondary}>
          {t('Y/Enter to confirm · N/Esc to cancel')}
        </Text>
      </Box>
    );
  }

  // List view.
  // 一覧画面。
  // 【補足】renderRow は 1 行分の描画ヘルパー。index は entries 上の位置で、選択判定に使う。
  // 操作行（isAction）はリンク色で表示する。
  const renderRow = (
    index: number,
    label: string,
    rightText?: string,
    isAction = false,
  ) => {
    const isSelected = index === selectedIndex;
    const labelColor = isSelected
      ? theme.text.accent
      : isAction
        ? theme.text.link
        : theme.text.primary;
    return (
      <Box key={`row-${index}`}>
        <Box minWidth={2} flexShrink={0}>
          <Text color={isSelected ? theme.text.accent : theme.text.primary}>
            {isSelected ? ICON.CIRCLE_FILLED : ' '}
          </Text>
        </Box>
        <Box flexGrow={1}>
          <Text color={labelColor}>{label}</Text>
        </Box>
        {rightText ? (
          <Text color={theme.text.secondary}>{rightText}</Text>
        ) : null}
      </Box>
    );
  };

  // 【補足】entries の先頭 2 件は操作行なので、マーケットプレイス行のインデックスは 2 から始まる。
  const sourcesStart = 2;

  return (
    <Box flexDirection="column">
      <Box flexDirection="column">
        <Text color={theme.text.accent} bold>
          {t('Add new')}
        </Text>
        {renderRow(0, t('+ Install a new extension'), undefined, true)}
        {renderRow(
          1,
          t('+ Add new marketplace'),
          t('Claude plugin marketplace'),
          true,
        )}
      </Box>

      {sources.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.accent} bold>
            {t('Marketplaces')} ({sources.length})
          </Text>
          {sources.map((source, j) =>
            renderRow(
              sourcesStart + j,
              // Persisted marketplace name is stored raw from untrusted config;
              // scrub it at the render site (also defends already-persisted
              // entries) like the detail header does.
              // 永続化されたマーケットプレイス名は、信頼できない設定から未加工のまま保存されている。
              // 詳細画面の見出しと同様に描画箇所で除去する（既に永続化済みの項目への防御にもなる）。
              stripUnsafeCharacters(source.name),
              `${redactUrlCredentials(source.source)} (${source.type})`,
            ),
          )}
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('No marketplaces added yet.')}
          </Text>
        </Box>
      )}
    </Box>
  );
};
