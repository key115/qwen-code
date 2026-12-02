/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/extensions` で開く拡張機能管理ダイアログの最上位コンポーネント。
// - Installed / Discover / Sources の 3 タブを切り替え、各タブ（tabs/*.tsx）へ状態更新用コールバックを渡す。
// - インストール処理中に発生する対話要求（同意 ConsentPrompt・設定入力 SettingInputPrompt・
//   プラグイン選択 PluginChoicePrompt）もダイアログ内で描画し、タブの状態を保ったまま応答させる。
// - 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（uiState.isExtensionsManagerDialogOpen のとき描画）。
//   ダイアログを開くのは slashCommandProcessor.ts の openExtensionsManagerDialog() アクション。
// - 関連: TabBar.tsx（タブ見出し）、types.ts（タブ定数・props 型）。
import { useState, useCallback } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { t } from '../../../i18n/index.js';
import { stripUnsafeCharacters } from '../../utils/textUtils.js';
import type { ExtensionUpdateState } from '../../state/extensions.js';
import {
  EXTENSIONS_TABS,
  type ExtensionsTab,
  type ExtensionsTabDef,
  type ExtensionsManagerDialogProps,
} from './types.js';
import { TabBar } from './TabBar.js';
import { DiscoverTab } from './tabs/DiscoverTab.js';
import { InstalledTab } from './tabs/InstalledTab.js';
import { SourcesTab } from './tabs/SourcesTab.js';
import { ConsentPrompt } from '../ConsentPrompt.js';
import { SettingInputPrompt } from '../SettingInputPrompt.js';
import { PluginChoicePrompt } from '../PluginChoicePrompt.js';

// 【補足】ダイアログ下部に 1 行表示するステータスメッセージ。各タブが onStatus コールバック経由で設定する。
// type は文字列リテラルのユニオン型で、Java の enum のように取りうる値を限定している（描画時の色分けに使う）。
export interface StatusMessage {
  type: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

// 【補足】タブの表示順（左から）。cycleTab() はこの配列の並びで前後に移動する。
const TABS: ExtensionsTabDef[] = [
  { id: EXTENSIONS_TABS.INSTALLED, label: 'Installed' },
  { id: EXTENSIONS_TABS.DISCOVER, label: 'Discover' },
  { id: EXTENSIONS_TABS.SOURCES, label: 'Sources' },
];

// Literal t() calls keep the footer hints extractable for translation.
// t() を文字列リテラルで直接呼ぶことで、フッターのヒント文を翻訳用に（静的解析で）抽出できるようにしている。
// 【補足】キーを変数で組み立てると抽出ツールが拾えないため、タブごとに switch で書き分けている【推測】。
function footerHint(tab: ExtensionsTab): string {
  switch (tab) {
    case EXTENSIONS_TABS.DISCOVER:
      return t(
        'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back',
      );
    case EXTENSIONS_TABS.INSTALLED:
      return t(
        '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close',
      );
    case EXTENSIONS_TABS.SOURCES:
      return t('↑↓ navigate · Enter select · d remove marketplace · Esc close');
    default:
      return '';
  }
}

export function ExtensionsManagerDialog({
  onClose,
  config,
  initialTab,
}: ExtensionsManagerDialogProps) {
  const {
    extensionsUpdateState,
    confirmUpdateExtensionRequests,
    settingInputRequests,
    pluginChoiceRequests,
    commandContext,
  } = useUIState();
  const { columns } = useTerminalSize();
  // Cap the width to the app's main content area (AppContainer caps it at 100).
  // Without this the dialog grows to the full terminal width on wide terminals
  // and overflows its container, clipping the right-aligned status column.
  // 幅をアプリのメインコンテンツ領域に合わせて上限を設ける（AppContainer は 100 で上限を設けている）。
  // これがないと、幅の広い端末ではダイアログが端末幅いっぱいまで広がってコンテナからはみ出し、
  // 右寄せのステータス列が切れてしまう。
  const boxWidth = Math.min(columns - 4, 100);

  // Install flows raise interactive requests (consent, setting input, plugin
  // choice). They are rendered here, inside the dialog, so the dialog stays
  // mounted and keeps its tab/list state; DialogManager skips them while this
  // dialog is open. (Unmounting would reset the active tab and drop the
  // reload signal that refreshes the Installed tab after an install.)
  // インストール処理は対話的な要求（同意、設定値の入力、プラグインの選択）を発生させる。
  // それらをここ（ダイアログの内側）で描画することで、ダイアログはマウントされたままになり
  // タブや一覧の状態が保たれる。このダイアログが開いている間、DialogManager はそれらの要求を描画しない。
  // （アンマウントすると、アクティブなタブがリセットされ、インストール後に Installed タブを
  // 再読み込みさせるためのリロード信号も失われてしまう。）
  // 【補足】各要求は配列（キュー）で保持されており、先頭の 1 件だけを表示する。
  // `?.[0]` はオプショナルチェーンで、配列が undefined でも例外にならず undefined を返す。
  const consentRequest = confirmUpdateExtensionRequests?.[0];
  const settingRequest = settingInputRequests?.[0];
  const pluginChoiceRequest = pluginChoiceRequests?.[0];
  const hasPendingRequest =
    !!consentRequest || !!settingRequest || !!pluginChoiceRequest;

  const [activeTab, setActiveTab] = useState<ExtensionsTab>(
    initialTab ?? EXTENSIONS_TABS.INSTALLED,
  );
  // 【補足】tabLocked: タブが詳細画面などのサブビューを開いている間 true。タブ切替と Esc での終了を無効化する。
  const [tabLocked, setTabLocked] = useState(false);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  // Bumped to force tabs to re-load when a cross-tab change happens
  // (e.g. installing from Discover should refresh Installed).
  // タブをまたぐ変更が起きたとき、各タブに再読み込みを強制するためにインクリメントする値
  // （例: Discover からインストールしたら Installed を更新すべき）。
  // 【補足】値そのものに意味はなく、各タブの useEffect の依存配列に入れて「変化したら再取得」させるためのカウンター。
  const [reloadSignal, setReloadSignal] = useState(0);
  // When set, the Discover tab is restricted to this marketplace (set by the
  // Marketplaces tab's "Browse plugins" action; cleared on manual tab switch).
  // 設定されている間、Discover タブはこのマーケットプレイスだけに絞り込まれる
  // （Marketplaces タブの「Browse plugins」操作で設定され、手動でタブを切り替えるとクリアされる）。
  // 【補足】コメント中の「Marketplaces タブ」は現在の Sources タブ（SourcesTab.tsx の onBrowse）を指す。
  const [discoverFilter, setDiscoverFilter] = useState<string | null>(null);
  // Optional context-aware footer hint provided by the active tab.
  // アクティブなタブが提供する、状況に応じたフッターのヒント（任意）。
  const [tabFooter, setTabFooter] = useState<string | null>(null);

  // 【補足】タブを前後に巡回切替する。切替時にステータス・Discover の絞り込み・フッターをリセットする。
  // `(index + direction + TABS.length) % TABS.length` は負の剰余を避けて先頭⇔末尾をループさせる計算。
  // useCallback は関数の参照を再レンダー間で固定する React フック（依存配列が空なので初回の関数を使い続ける）。
  const cycleTab = useCallback((direction: 1 | -1) => {
    setStatus(null);
    setDiscoverFilter(null);
    setTabFooter(null);
    setActiveTab((current) => {
      const index = TABS.findIndex((tab) => tab.id === current);
      const next = (index + direction + TABS.length) % TABS.length;
      return TABS[next].id;
    });
  }, []);

  // 【補足】Sources タブで「Browse plugins」が選ばれたときの処理（SourcesTab の onBrowse から呼ばれる）。
  // 指定マーケットプレイスで絞り込んだ状態の Discover タブへ移動する。
  const handleBrowseSource = useCallback((marketplaceName: string) => {
    setStatus(null);
    setTabLocked(false);
    // The marketplace name is untrusted (it originates from a remote
    // marketplace.json). Scrub terminal escapes before it becomes the Discover
    // filter: it is rendered as a hint AND compared against the
    // already-sanitized DiscoveredPlugin.marketplaceName, so sanitizing here
    // both blocks ANSI injection and keeps the filter comparison matching.
    // マーケットプレイス名は信頼できない入力である（リモートの marketplace.json 由来）。
    // Discover の絞り込み条件にする前に端末エスケープシーケンスを除去する。この値はヒントとして描画され、
    // さらに既にサニタイズ済みの DiscoveredPlugin.marketplaceName と比較されるので、ここでサニタイズすると
    // ANSI インジェクションを防ぐと同時に、絞り込みの比較も一致し続けるようにできる。
    setDiscoverFilter(stripUnsafeCharacters(marketplaceName));
    setActiveTab(EXTENSIONS_TABS.DISCOVER);
  }, []);

  const bumpReload = useCallback(() => {
    setReloadSignal((value) => value + 1);
  }, []);

  // Keeps the app's update-state map honest after an in-dialog update: the
  // extension is current again, so a stale "update available" entry must not
  // come back when the detail view is re-entered.
  // ダイアログ内で更新した後も、アプリ全体の更新状態マップを正しく保つ。拡張機能は再び最新になったので、
  // 詳細ビューに入り直したときに古い「update available（更新あり）」の記録が復活してはならない。
  // 【補足】dispatchExtensionStateUpdate は packages/cli/src/ui/state/extensions.ts の reducer に
  // SET_STATE アクションを送る。InstalledTab の onUpdateStateChange として渡される。
  const handleUpdateStateChange = useCallback(
    (name: string, state: ExtensionUpdateState) => {
      commandContext.ui.dispatchExtensionStateUpdate({
        type: 'SET_STATE',
        payload: { name, state },
      });
    },
    [commandContext],
  );

  const handleLockChange = useCallback((locked: boolean) => {
    setTabLocked(locked);
  }, []);

  // Tab switching + close. Inactive while a tab owns a sub-view (locked).
  // タブ切替とダイアログを閉じる処理。タブがサブビューを持っている（ロック中の）間は無効。
  // 【補足】isActive が false の間はこのハンドラーはキー入力を受け取らない。対話要求（同意など）の表示中も無効化し、
  // キー入力をそちらのプロンプトに任せる。
  useKeypress(
    (key) => {
      if (key.name === 'tab') {
        // On Discover with an active marketplace filter, Tab clears the filter
        // in place (revealing all extensions) instead of leaving the tab — this
        // is what the "(Tab to clear)" hint promises. Otherwise it cycles tabs.
        // Discover タブでマーケットプレイス絞り込みが有効なとき、Tab はタブを離れずにその場で
        // 絞り込みを解除する（全拡張機能が表示される）。これが「(Tab to clear)」ヒントの約束する動作。
        // それ以外の場合は Tab でタブを巡回する（Shift+Tab で逆方向）。
        if (activeTab === EXTENSIONS_TABS.DISCOVER && discoverFilter) {
          setStatus(null);
          setDiscoverFilter(null);
        } else {
          cycleTab(key.shift ? -1 : 1);
        }
      } else if (key.name === 'right') {
        cycleTab(1);
      } else if (key.name === 'left') {
        cycleTab(-1);
      } else if (key.name === 'escape') {
        onClose();
      }
    },
    { isActive: !tabLocked && !hasPendingRequest },
  );

  // 【補足】Config が無い（拡張機能を扱えない実行環境）場合はエラー表示のみを返す。
  if (!config) {
    return (
      <Box flexDirection="column" width={boxWidth}>
        <Box
          borderStyle="single"
          borderColor={theme.border.default}
          padding={1}
          width={boxWidth}
        >
          <Text color={theme.status.error}>
            {t('Extensions are not available in this environment.')}
          </Text>
        </Box>
      </Box>
    );
  }

  // 【補足】描画構成:
  // 1. 対話要求があれば先頭 1 件を優先順（同意 → 設定入力 → プラグイン選択）で表示する。
  // 2. 本体（タブバー・アクティブなタブ・ステータス・フッター）は要求表示中も display="none" で
  //    隠すだけでアンマウントしない。これにより各タブの内部状態（選択位置など）が保たれる。
  // 3. フッターの既存 JSX コメントの訳: タブが提供するヒントは、サブビューでロック中であっても優先される。
  //    そのため、ロック中のビュー（例: マーケットプレイスの読み込みに失敗して R で再試行を促す画面）が、
  //    汎用のロック中テキストの代わりに独自のフッターを表示できる。
  //    （`??` は左辺が null/undefined のときだけ右辺を使う Null 合体演算子。）
  return (
    <Box flexDirection="column" width={boxWidth}>
      {consentRequest ? (
        <ConsentPrompt
          prompt={consentRequest.prompt}
          onConfirm={consentRequest.onConfirm}
          terminalWidth={boxWidth}
        />
      ) : settingRequest ? (
        <SettingInputPrompt
          key={settingRequest.settingName}
          settingName={settingRequest.settingName}
          settingDescription={settingRequest.settingDescription}
          sensitive={settingRequest.sensitive}
          onSubmit={settingRequest.onSubmit}
          onCancel={settingRequest.onCancel}
          terminalWidth={boxWidth}
        />
      ) : pluginChoiceRequest ? (
        <PluginChoicePrompt
          key={pluginChoiceRequest.marketplaceName}
          marketplaceName={pluginChoiceRequest.marketplaceName}
          plugins={pluginChoiceRequest.plugins}
          onSelect={pluginChoiceRequest.onSelect}
          onCancel={pluginChoiceRequest.onCancel}
          terminalWidth={boxWidth}
        />
      ) : null}
      <Box
        display={hasPendingRequest ? 'none' : 'flex'}
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        paddingLeft={1}
        paddingRight={1}
        width={boxWidth}
        gap={1}
      >
        <TabBar tabs={TABS} activeTab={activeTab} canSwitch={!tabLocked} />

        <Box flexDirection="column">
          {activeTab === EXTENSIONS_TABS.DISCOVER && (
            <DiscoverTab
              config={config}
              isActive={
                activeTab === EXTENSIONS_TABS.DISCOVER && !hasPendingRequest
              }
              onLockChange={handleLockChange}
              onStatus={setStatus}
              onInstalled={bumpReload}
              marketplaceFilter={discoverFilter ?? undefined}
              reloadSignal={reloadSignal}
            />
          )}
          {activeTab === EXTENSIONS_TABS.INSTALLED && (
            <InstalledTab
              config={config}
              isActive={
                activeTab === EXTENSIONS_TABS.INSTALLED && !hasPendingRequest
              }
              onLockChange={handleLockChange}
              onStatus={setStatus}
              extensionsUpdateState={extensionsUpdateState}
              reloadSignal={reloadSignal}
              onUpdateStateChange={handleUpdateStateChange}
            />
          )}
          {activeTab === EXTENSIONS_TABS.SOURCES && (
            <SourcesTab
              config={config}
              isActive={
                activeTab === EXTENSIONS_TABS.SOURCES && !hasPendingRequest
              }
              onLockChange={handleLockChange}
              onStatus={setStatus}
              onChanged={bumpReload}
              onBrowse={handleBrowseSource}
              onFooter={setTabFooter}
              reloadSignal={reloadSignal}
            />
          )}
        </Box>

        {status && (
          <Text
            color={
              status.type === 'error'
                ? theme.status.error
                : status.type === 'warning'
                  ? theme.status.warning
                  : status.type === 'success'
                    ? theme.status.success
                    : theme.text.secondary
            }
          >
            {status.text}
          </Text>
        )}

        <Text color={theme.text.secondary}>
          {/* A tab-provided hint wins even while a sub-view is locked, so a
              locked view (e.g. a failed marketplace load offering R to retry)
              can surface its own footer instead of the generic locked text. */}
          {tabFooter ??
            (tabLocked
              ? t('Enter to select · Esc to go back')
              : footerHint(activeTab))}
        </Text>
      </Box>
    </Box>
  );
}
