/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import type { LoadedSettings, Settings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { getScopeMessageForSetting } from '../../config/dialogScopeUtils.js';
import { formatSettingRowValue } from '../../utils/aux-model-selector.js';
import { ScopeSelector } from './shared/ScopeSelector.js';
import { t } from '../../i18n/index.js';
import { ICON } from '../constants.js';
import {
  getDialogSettingKeys,
  setPendingSettingValue,
  getDisplayValue,
  saveModifiedSettings,
  getSettingDefinition,
  isDefaultValue,
  requiresRestart,
  getRestartRequiredFromModified,
  getDefaultValue,
  setPendingSettingValueAny,
  getNestedValue,
  getEffectiveValue,
  nextBooleanSettingValue,
  validateSettingValue,
} from '../../config/settingsUtils.js';
import {
  isAutoLanguage,
  writeOutputLanguageAndRegisterPath,
} from '../../i18n/languageUtils.js';
import {
  useVimModeState,
  useVimModeActions,
} from '../contexts/VimModeContext.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { useKeypress } from '../hooks/useKeypress.js';
import {
  isDeletionKey,
  isPrintableSearchChar,
  removeLastGrapheme,
} from '../hooks/useSessionSearchInput.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { cpSlice, cpLen, stripUnsafeCharacters } from '../utils/textUtils.js';
import { renderSoftwareCursor } from '../utils/software-cursor.js';
import {
  isNumericSettingType,
  type SettingsValue,
  TOGGLE_TYPES,
} from '../../config/settingsSchema.js';
import { AboutBox } from './AboutBox.js';
import { StatsDialog } from './StatsDialog.js';
import {
  getExtendedSystemInfo,
  type ExtendedSystemInfo,
} from '../systemInfo.js';

// 【補足】このファイルの役割: `/settings` で開く設定ダイアログ（`/config` は別物で、引数でキーを指定して読み書きするテキスト版）。
// 上部にタブバー（Settings / Status / Stats）を持ち、
//   - Settings タブ: 設定項目の一覧・検索・値の切り替え/編集と、保存先スコープ（User / Workspace）の選択
//   - Status タブ: `/status` と同じシステム情報（AboutBox）
//   - Stats タブ: `/stats` と同じ統計（StatsDialog を埋め込み）
// を表示する。描画は packages/cli/src/ui/components/DialogManager.tsx から行われる。
// 設定の定義（ラベル・型・既定値・再起動要否）は packages/cli/src/config/settingsSchema.ts、
// 値の読み書きヘルパーは packages/cli/src/config/settingsUtils.ts にある。
// 保存方針: 値を変えると即座に設定ファイルへ保存する。再起動が必要な設定だけは
// 「再起動してください」プロンプトを出し、r キーで onRestartRequest を呼ぶ。
// キー入力は「フォーカスゾーン」（tabs / search / list）と mode（settings / scope）で振り分ける。

// 【補足】onSelect: ダイアログを閉じるとき（settingName は undefined）などに呼ばれる。
// onRestartRequest: 再起動が必要な設定の変更後、ユーザーが r を押したときに呼ばれる。
// config: 実行中セッションへ即時反映したい設定（承認モード等）のために使う。
interface SettingsDialogProps {
  settings: LoadedSettings;
  onSelect: (settingName: string | undefined, scope: SettingScope) => void;
  onRestartRequest?: () => void;
  availableTerminalHeight?: number;
  width?: number;
  config?: Config;
}

const debugLogger = createDebugLogger('SETTINGS_DIALOG');

// 【補足】設定一覧に同時表示する最大項目数（端末の高さが足りなければさらに減らす）。
const maxItemsToShow = 8;

// Top tab bar for the settings dialog, mirroring Claude Code's /config layout.
// The "Settings" tab hosts the editable settings list; the others surface the
// data shown by the matching slash commands (/status, /stats).
// 設定ダイアログ上部のタブバー。Claude Code の /config のレイアウトにならっている。
// "Settings" タブは編集可能な設定一覧を持ち、他のタブは対応するスラッシュコマンド
// （/status, /stats）が表示するデータを見せる。
type ConfigTab = 'settings' | 'status' | 'stats';

const CONFIG_TAB_ORDER: ConfigTab[] = ['settings', 'status', 'stats'];

// Literal t() calls keep the labels extractable for translation.
// t() を文字列リテラルで呼ぶことで、ラベルを翻訳用に（静的解析で）抽出できるようにしている。
function configTabLabel(tab: ConfigTab): string {
  switch (tab) {
    case 'settings':
      return t('Settings');
    case 'status':
      return t('Status');
    case 'stats':
      return t('Stats');
    default:
      return tab;
  }
}

// 【補足】タブバーの描画。アクティブなタブは背景色で強調し、右側にフォーカス状態に応じた操作ヒントを出す。
function ConfigTabBar({
  activeTab,
  focused,
}: {
  activeTab: ConfigTab;
  focused: boolean;
}): React.JSX.Element {
  return (
    <Box>
      {CONFIG_TAB_ORDER.map((tab) => {
        const isActive = tab === activeTab;
        return (
          <Box key={tab} marginRight={2}>
            {isActive ? (
              <Text
                bold
                backgroundColor={theme.text.accent}
                color={theme.background.primary}
              >
                {` ${configTabLabel(tab)} `}
              </Text>
            ) : (
              <Text color={theme.text.secondary}>
                {` ${configTabLabel(tab)} `}
              </Text>
            )}
          </Box>
        );
      })}
      <Text color={theme.text.secondary} dimColor={!focused}>
        {focused ? t('(←/→ to switch, ↓ to return)') : t('(↑ to switch tabs)')}
      </Text>
    </Box>
  );
}

export function SettingsDialog({
  settings,
  onSelect,
  onRestartRequest,
  availableTerminalHeight,
  width,
  config,
}: SettingsDialogProps): React.JSX.Element {
  // Get vim mode context to sync vim mode changes
  // Vim モードの変更を同期するため、Vim モードの Context を取得する
  const { vimEnabled } = useVimModeState();
  const { toggleVimEnabled } = useVimModeActions();

  // Mode state: 'settings' or 'scope' (view switching like ThemeDialog)
  // 表示モード: 'settings'（設定一覧）か 'scope'（スコープ選択）。ThemeDialog と同様のビュー切り替え
  const [mode, setMode] = useState<'settings' | 'scope'>('settings');
  // Scope selector state (User by default)
  // スコープ選択の状態（既定は User）
  const [selectedScope, setSelectedScope] = useState<SettingScope>(
    SettingScope.User,
  );
  // Active indices
  // 選択中の項目インデックス
  const [activeSettingIndex, setActiveSettingIndex] = useState(0);
  // Scroll offset for settings
  // 設定一覧のスクロール位置
  const [scrollOffset, setScrollOffset] = useState(0);

  // Top tab bar state (Settings / Status / Stats).
  // 上部タブバーの状態（Settings / Status / Stats）。
  const [activeTab, setActiveTab] = useState<ConfigTab>('settings');
  // Which region currently holds keyboard focus. On the Settings tab the focus
  // moves vertically: tab bar -> search box -> settings list. Other tabs only
  // have the tab bar and their content view.
  // 現在キーボードフォーカスを持つ領域。Settings タブではフォーカスは縦に移動する:
  // タブバー -> 検索ボックス -> 設定一覧。他のタブはタブバーと内容ビューだけを持つ。
  const [focusZone, setFocusZone] = useState<'tabs' | 'search' | 'list'>(
    'list',
  );
  // Free-text query backing the "Search settings…" box.
  // 「Search settings…」ボックスに入力された自由テキストのクエリ。
  const [searchQuery, setSearchQuery] = useState('');
  // Lazily-loaded system info for the Status tab (mirrors `/status`).
  // Status タブ用に遅延読み込みするシステム情報（`/status` と同じ内容）。
  const [systemInfo, setSystemInfo] = useState<ExtendedSystemInfo | null>(null);
  // Set when the Status tab's info fetch rejects, so the tab can render a
  // visible failure line instead of an indefinite "Loading status…" spinner.
  // Status タブの情報取得が失敗（reject）したときに立てるフラグ。いつまでも
  // 「Loading status…」を出し続けるのではなく、失敗したことを示す行を表示できるようにする。
  const [statusError, setStatusError] = useState(false);
  // Bumped by the `r` retry affordance on the Status tab to re-run the fetch.
  // Status タブで `r`（再試行）が押されるとインクリメントされ、取得処理を再実行させる。
  const [statusReloadNonce, setStatusReloadNonce] = useState(0);

  // Local pending settings state for the selected scope
  // 選択中のスコープについての、ローカルな未確定設定（pending settings）の state
  const [pendingSettings, setPendingSettings] = useState<Settings>(() =>
    // Deep clone to avoid mutation
    // 元のオブジェクトを書き換えないようディープコピーする（structuredClone は標準の深いコピー関数）
    structuredClone(settings.forScope(selectedScope).settings),
  );

  // Track which settings have been modified by the user
  // ユーザーが変更した設定を追跡する
  const [modifiedSettings, setModifiedSettings] = useState<Set<string>>(
    new Set(),
  );

  // Preserve pending changes across scope switches
  // スコープを切り替えても未保存の変更を保持する
  type PendingValue = boolean | number | string | undefined;
  const [globalPendingChanges, setGlobalPendingChanges] = useState<
    Map<string, PendingValue>
  >(new Map());

  // Track restart-required settings across scope changes
  // スコープ変更をまたいで、再起動が必要な設定を追跡する
  const [restartRequiredSettings, setRestartRequiredSettings] = useState<
    Set<string>
  >(new Set());

  const showRestartPrompt = restartRequiredSettings.size > 0;

  // 【補足】スコープや設定、保持中の未保存変更が変わるたびに、表示用の pendingSettings を作り直す。
  // 値の型が設定定義の型と一致する場合だけ上書きする（型の食い違った値で壊さないため）。
  useEffect(() => {
    // Base settings for selected scope
    // 選択中スコープの設定をベースにする
    let updated = structuredClone(settings.forScope(selectedScope).settings);
    // Overlay globally pending (unsaved) changes so user sees their modifications in any scope
    // どのスコープでも自分の変更が見えるよう、全体で保持している未保存の変更を上に重ねる
    const newModified = new Set<string>();
    for (const [key, value] of globalPendingChanges.entries()) {
      const def = getSettingDefinition(key);
      if (value === undefined) {
        updated = setPendingSettingValueAny(key, value, updated);
      } else if (def?.type === 'boolean' && typeof value === 'boolean') {
        updated = setPendingSettingValue(key, value, updated);
      } else if (
        (isNumericSettingType(def?.type) && typeof value === 'number') ||
        (def?.type === 'string' && typeof value === 'string') ||
        (def?.type === 'enum' &&
          (typeof value === 'string' || typeof value === 'number'))
      ) {
        updated = setPendingSettingValueAny(key, value, updated);
      }
      newModified.add(key);
    }
    setPendingSettings(updated);
    setModifiedSettings(newModified);
  }, [selectedScope, settings, globalPendingChanges]);

  // 【補足】設定一覧の各行（ラベル・説明・型・toggle 関数）を生成する。toggle は boolean/enum を
  // 「次の値」に切り替え、その場で設定ファイルへ保存する（再起動が必要なら再起動プロンプトを出す）。
  const generateSettingsItems = () => {
    // Workspace-restricted settings are stripped before the merge, so offering
    // them under Workspace scope is a trap: the dialog renders from the raw
    // scope file, so a toggle here would keep displaying the value it wrote
    // while the feature stayed at its merged value, leaving a dead entry in
    // the repo's .qwen/settings.json. They stay listed under the scopes that
    // do honor them.
    // Workspace スコープでは指定できない設定（workspace-restricted）はマージ前に取り除かれるため、
    // Workspace スコープで選べるようにすると罠になる: ダイアログは生のスコープ別ファイルから描画するので、
    // ここで切り替えると書き込んだ値が表示され続ける一方、機能自体はマージ後の値のままとなり、
    // リポジトリの .qwen/settings.json に効かない項目が残ってしまう。こうした設定は、それを
    // 尊重するスコープでは引き続き一覧に表示される。
    const settingKeys = getDialogSettingKeys({
      excludeWorkspaceRestricted: selectedScope === SettingScope.Workspace,
    });

    return settingKeys.map((key: string) => {
      const definition = getSettingDefinition(key);

      return {
        label: definition?.label
          ? t(definition.label) || definition.label
          : key,
        value: key,
        type: definition?.type,
        description: definition?.description
          ? t(definition.description) || definition.description
          : undefined,
        toggle: () => {
          if (!TOGGLE_TYPES.has(definition?.type)) {
            return;
          }
          const currentValue = getEffectiveValue(key, pendingSettings, {});
          let newValue: SettingsValue;
          if (definition?.type === 'boolean') {
            newValue = nextBooleanSettingValue(
              currentValue,
              definition.default,
              definition.unsetToggleValue,
            );
            setPendingSettings((prev) =>
              setPendingSettingValue(key, newValue as boolean, prev),
            );
          } else if (definition?.type === 'enum' && definition.options) {
            const options = definition.options;
            const currentIndex = options?.findIndex(
              (opt) => opt.value === currentValue,
            );
            if (currentIndex !== -1 && currentIndex < options.length - 1) {
              newValue = options[currentIndex + 1].value;
            } else {
              newValue = options[0].value; // loop back to start. （最後の選択肢の次は先頭に戻る）
            }
            setPendingSettings((prev) =>
              setPendingSettingValueAny(key, newValue, prev),
            );
          }

          if (!requiresRestart(key)) {
            const immediateSettings = new Set([key]);
            const immediateSettingsObject = setPendingSettingValueAny(
              key,
              newValue,
              {} as Settings,
            );

            debugLogger.debug(
              `[DEBUG SettingsDialog] Saving ${key} immediately with value:`,
              newValue,
            );
            saveModifiedSettings(
              immediateSettings,
              immediateSettingsObject,
              settings,
              selectedScope,
            );

            // Special handling for vim mode to sync with VimModeContext
            // Vim モードは VimModeContext と同期させるため特別扱いする
            if (key === 'general.vimMode' && newValue !== vimEnabled) {
              // Call toggleVimEnabled to sync the VimModeContext local state
              // toggleVimEnabled を呼び、VimModeContext 側のローカル state を同期する
              toggleVimEnabled().catch((error) => {
                debugLogger.error('Failed to toggle vim mode:', error);
              });
            }

            // Special handling for approval mode to apply to current session
            // 承認モード（approval mode）は現在のセッションにも適用するため特別扱いする
            if (
              key === 'tools.approvalMode' &&
              settings.merged.tools?.approvalMode
            ) {
              try {
                config?.setApprovalMode(settings.merged.tools.approvalMode);
              } catch (error) {
                debugLogger.error(
                  'Failed to apply approval mode to current session:',
                  error,
                );
              }
            }

            if (key === 'ui.disableWorkflowKeywordTrigger') {
              config?.setWorkflowKeywordTriggerEnabled(
                settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
              );
            }

            // Remove from modifiedSettings since it's now saved
            // 保存済みになったので modifiedSettings から取り除く
            setModifiedSettings((prev) => {
              const updated = new Set(prev);
              updated.delete(key);
              return updated;
            });

            // Also remove from restart-required settings if it was there
            // 再起動が必要な設定の一覧にあれば、そこからも取り除く
            setRestartRequiredSettings((prev) => {
              const updated = new Set(prev);
              updated.delete(key);
              return updated;
            });

            // Remove from global pending changes if present
            // 全体の未保存変更にあれば取り除く
            setGlobalPendingChanges((prev) => {
              if (!prev.has(key)) return prev;
              const next = new Map(prev);
              next.delete(key);
              return next;
            });

            // Refresh pending settings from the saved state
            // 保存後の状態から pendingSettings を更新する
            setPendingSettings(
              structuredClone(settings.forScope(selectedScope).settings),
            );
          } else {
            // For restart-required settings, save immediately but show restart prompt
            // 再起動が必要な設定も即座に保存するが、再起動プロンプトを表示する
            const immediateSettings = new Set([key]);
            const immediateSettingsObject = setPendingSettingValueAny(
              key,
              newValue,
              {} as Settings,
            );
            saveModifiedSettings(
              immediateSettings,
              immediateSettingsObject,
              settings,
              selectedScope,
            );

            // Mark as needing restart and show prompt
            // 再起動が必要と記録し、プロンプトを表示する
            setRestartRequiredSettings((prev) => new Set(prev).add(key));
          }
        },
      };
    });
  };

  const allItems = generateSettingsItems();
  // Filter the visible settings by the search query (case-insensitive,
  // matched against the localized label, the setting key, or its description)
  // so users who recall a key name (e.g. `general.vimMode`) or a word from the
  // description still get hits.
  // 検索クエリで表示する設定を絞り込む（大文字小文字を区別せず、翻訳後のラベル・設定キー・
  // 説明文のいずれかに一致すればよい）。キー名（例: `general.vimMode`）や説明文中の単語を
  // 覚えているユーザーでもヒットするようにするため。
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const items = normalizedQuery
    ? allItems.filter((item) => {
        // Each row also shows a scope qualifier (e.g. "workspace only"), so
        // include it in the predicate — otherwise typing "workspace" returns
        // nothing despite the word being visible on the row.
        // 各行にはスコープの注記（例: "workspace only"）も表示されるので、それも判定に含める —
        // そうしないと、行にその単語が見えているのに "workspace" と打っても何もヒットしない。
        const scopeMsg = getScopeMessageForSetting(
          item.value,
          selectedScope,
          settings,
        );
        return (
          item.label.toLowerCase().includes(normalizedQuery) ||
          item.value.toLowerCase().includes(normalizedQuery) ||
          (item.description?.toLowerCase().includes(normalizedQuery) ??
            false) ||
          (scopeMsg?.toLowerCase().includes(normalizedQuery) ?? false)
        );
      })
    : allItems;

  // Generic edit state
  // テキスト/数値設定を編集するための汎用の state
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editBuffer, setEditBuffer] = useState<string>('');
  const [editCursorPos, setEditCursorPos] = useState<number>(0); // Cursor position within edit buffer （編集バッファ内のカーソル位置）
  const [cursorVisible, setCursorVisible] = useState<boolean>(true);

  // 【補足】編集中は 500ms ごとにカーソルの表示/非表示を切り替えて点滅させる。
  // クリーンアップで clearInterval し、タイマーが残らないようにする。
  useEffect(() => {
    if (!editingKey) {
      setCursorVisible(true);
      return;
    }
    const id = setInterval(() => setCursorVisible((v) => !v), 500);
    return () => clearInterval(id);
  }, [editingKey]);

  // Scope mode applies only to the Settings tab. If the active tab changes
  // while the scope selector is open, collapse back to the settings list so a
  // stale <ScopeSelector> can't render while the keypress router (which routes
  // by activeTab/focusZone) treats the tab as a data view.
  // スコープモードは Settings タブにだけ適用される。スコープ選択が開いたままアクティブタブが
  // 変わった場合は設定一覧の表示に戻し、古い <ScopeSelector> が描画される一方で、キー入力の
  // 振り分け（activeTab/focusZone で判断）がそのタブをデータビューとして扱う、という状態を防ぐ。
  useEffect(() => {
    if (activeTab !== 'settings') {
      setMode('settings');
      // The 'search' zone only exists on the Settings tab. If focus was in the
      // search box when the user cycled to another tab, drop it to 'list' so the
      // embedded data view (which receives isFocused={focusZone === 'list'})
      // actually reacts to keys instead of becoming a silent dead zone.
      // 'search' ゾーンは Settings タブにしか存在しない。検索ボックスにフォーカスがある状態で
      // 別タブに切り替えた場合は 'list' に落とし、埋め込みのデータビュー（isFocused={focusZone === 'list'}
      // を受け取る）が実際にキーに反応するようにする。そうしないと何も反応しない領域になってしまう。
      setFocusZone((z) => (z === 'search' ? 'list' : z));
    }
  }, [activeTab]);

  // An in-progress edit only makes sense in the settings list (Settings tab,
  // settings mode). If the user leaves that context — e.g. Tab into scope mode
  // while editing, or switches tabs — discard the edit buffer so the keystrokes
  // it captured can't resurface and later be committed against the wrong field.
  // 編集中の状態は設定一覧（Settings タブ、settings モード）でのみ意味を持つ。ユーザーがその
  // 文脈を離れたら — 例: 編集中に Tab でスコープモードへ移った、あるいはタブを切り替えた —
  // 編集バッファを破棄し、入力済みのキーが後で復活して別の項目に確定されることがないようにする。
  useEffect(() => {
    if (editingKey && (activeTab !== 'settings' || mode !== 'settings')) {
      setEditingKey(null);
      setEditBuffer('');
      setEditCursorPos(0);
    }
  }, [editingKey, activeTab, mode]);

  // Keep the selection valid as the search query narrows the list.
  // 検索クエリで一覧が絞り込まれても選択位置が有効であるよう、先頭に戻す。
  useEffect(() => {
    setActiveSettingIndex(0);
    setScrollOffset(0);
  }, [searchQuery]);

  // Load system info for the Status tab the same way `/status` does. We only
  // need config + settings from the command context, both available as props.
  // Status タブ用のシステム情報を `/status` と同じ方法で読み込む。コマンドのコンテキストから
  // 必要なのは config と settings だけで、どちらも props として受け取っている。
  useEffect(() => {
    if (activeTab !== 'status') {
      // Clear stale info when leaving so a revisit shows the loading line and
      // refetches, rather than briefly flashing the previous visit's data.
      // タブを離れるときに古い情報を消しておき、再訪時には読み込み中の行を出して取得し直す。
      // 前回のデータが一瞬表示されるのを防ぐため。
      setSystemInfo(null);
      setStatusError(false);
      return;
    }
    let cancelled = false;
    setStatusError(false);
    const ctx = {
      services: { config, settings },
    };
    getExtendedSystemInfo(ctx)
      .then((info) => {
        if (!cancelled) {
          setSystemInfo(info);
        }
      })
      .catch((err) => {
        // Surface the failure so the tab shows an error line with a retry hint
        // instead of an indefinite loading spinner.
        // 失敗を表に出し、いつまでも読み込み中を表示する代わりに、再試行の案内付きエラー行を表示させる。
        debugLogger.error('Failed to load system info:', err);
        if (!cancelled) {
          setStatusError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, config, settings, statusReloadNonce]);

  const startEditing = (key: string, initial?: string) => {
    setEditingKey(key);
    const initialValue = initial ?? '';
    setEditBuffer(initialValue);
    setEditCursorPos(cpLen(initialValue)); // Position cursor at end of initial value （カーソルを初期値の末尾に置く。cpLen はコードポイント単位の長さ）
  };

  // 【補足】編集の確定処理:
  // 1. 数値型で空入力・数値でない入力なら編集を取り消す
  // 2. 文字列はそのまま（outputLanguage の空入力は 'auto' 扱い）
  // 3. validateSettingValue で検証し、不正なら取り消す
  // 4. pendingSettings を更新し、設定ファイルへ即時保存（再起動が必要なら再起動プロンプト）
  const commitEdit = (key: string) => {
    const definition = getSettingDefinition(key);
    const type = definition?.type;

    if (editBuffer.trim() === '' && isNumericSettingType(type)) {
      // Nothing entered for a number; cancel edit
      // 数値設定に何も入力されていない。編集を取り消す
      setEditingKey(null);
      setEditBuffer('');
      setEditCursorPos(0);
      return;
    }

    let parsed: string | number | undefined;
    if (isNumericSettingType(type)) {
      const numParsed = Number(editBuffer.trim());
      if (Number.isNaN(numParsed)) {
        // Invalid number; cancel edit
        // 不正な数値。編集を取り消す
        setEditingKey(null);
        setEditBuffer('');
        setEditCursorPos(0);
        return;
      }
      parsed = numParsed;
    } else {
      // For strings, use the buffer as is.
      // Special handling for outputLanguage: empty input means 'auto'
      // 文字列はバッファをそのまま使う。
      // outputLanguage は特別扱い: 空入力は 'auto' を意味する
      if (key === 'general.outputLanguage') {
        const trimmed = editBuffer.trim();
        parsed = trimmed === '' ? 'auto' : trimmed;
      } else {
        parsed = editBuffer;
      }
    }

    if (definition) {
      const validationError = validateSettingValue(definition, parsed);
      if (validationError) {
        setEditingKey(null);
        setEditBuffer('');
        setEditCursorPos(0);
        return;
      }
    }

    // Update pending
    // 未確定の設定値を更新する
    setPendingSettings((prev) =>
      parsed === undefined
        ? setPendingSettingValueAny(
            key,
            undefined as unknown as SettingsValue,
            prev,
          )
        : setPendingSettingValueAny(key, parsed, prev),
    );

    if (!requiresRestart(key)) {
      const immediateSettings = new Set([key]);
      const immediateSettingsObject =
        parsed === undefined
          ? ({} as Settings)
          : setPendingSettingValueAny(key, parsed, {} as Settings);
      saveModifiedSettings(
        immediateSettings,
        immediateSettingsObject,
        settings,
        selectedScope,
      );

      // Remove from modified sets if present
      // 変更済みの集合にあれば取り除く
      setModifiedSettings((prev) => {
        const updated = new Set(prev);
        updated.delete(key);
        return updated;
      });
      setRestartRequiredSettings((prev) => {
        const updated = new Set(prev);
        updated.delete(key);
        return updated;
      });

      // Remove from global pending since it's immediately saved
      // 即座に保存したので、全体の未保存変更からも取り除く
      setGlobalPendingChanges((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    } else {
      // For restart-required settings, save immediately but show restart prompt
      // 再起動が必要な設定も即座に保存するが、再起動プロンプトを表示する
      const immediateSettings = new Set([key]);
      const immediateSettingsObject =
        parsed === undefined
          ? ({} as Settings)
          : setPendingSettingValueAny(key, parsed, {} as Settings);
      saveModifiedSettings(
        immediateSettings,
        immediateSettingsObject,
        settings,
        selectedScope,
      );

      // Update output language rule file immediately (no restart needed for LLM effect)
      // 出力言語のルールファイルは即座に更新する（LLM への効果に再起動は不要）
      // 【補足】出力言語はルールファイル（output-language.md）として書き出され、コンテキストファイルとして
      // モデルへの指示に読み込まれる（../../i18n/languageUtils.ts、core の Config.getExtensionContextFilePaths()）。
      if (key === 'general.outputLanguage' && typeof parsed === 'string') {
        writeOutputLanguageAndRegisterPath(parsed, config);
      }

      // Mark as needing restart and show prompt
      // 再起動が必要と記録し、プロンプトを表示する
      setRestartRequiredSettings((prev) => new Set(prev).add(key));
    }

    setEditingKey(null);
    setEditBuffer('');
    setEditCursorPos(0);
  };

  // 【補足】スコープ選択画面で項目にカーソルが乗った時点でスコープを切り替え（プレビュー）、
  // 確定（Enter）で設定一覧へ戻る。
  const handleScopeHighlight = (scope: SettingScope) => {
    setSelectedScope(scope);
  };

  const handleScopeSelect = (scope: SettingScope) => {
    handleScopeHighlight(scope);
    setMode('settings');
  };

  // Get the description for the currently active setting (only while the list
  // itself is focused, so nothing looks "active" from the tabs/search zones).
  // 現在選択中の設定の説明文を取得する（一覧自体にフォーカスがあるときだけ。タブ/検索ゾーンに
  // いるときに何かが「選択中」に見えないようにするため）。
  const activeDescription =
    activeTab === 'settings' &&
    mode === 'settings' &&
    focusZone === 'list' &&
    items[activeSettingIndex]?.description
      ? items[activeSettingIndex].description
      : undefined;

  // Height constraint calculations similar to ThemeDialog
  // ThemeDialog と同様の、高さ制約の計算
  const DIALOG_PADDING = 2;
  const TAB_BAR_HEIGHT = 2; // Top tab bar + spacing below it （上部タブバー + その下の余白）
  const SEARCH_BOX_HEIGHT = 4; // Bordered search box (3 rows) + spacing （枠付き検索ボックス（3 行）+ 余白）
  const SCROLL_ARROWS_HEIGHT = 2; // Up and down arrows （上下のスクロール矢印）
  const DESCRIPTION_HEIGHT = 2; // Description line + margin （説明文の行 + マージン）
  const BOTTOM_HELP_TEXT_HEIGHT = 1; // Help text （操作ヘルプのテキスト）
  const RESTART_PROMPT_HEIGHT = showRestartPrompt ? 1 : 0;

  let currentAvailableTerminalHeight =
    availableTerminalHeight ?? Number.MAX_SAFE_INTEGER;
  currentAvailableTerminalHeight -= 2; // Top and bottom borders （上下の枠線）

  // Calculate fixed height (scope selection is now in a separate view, not included here)
  // 固定部分の高さを計算する（スコープ選択は別ビューになったので、ここには含めない）
  const totalFixedHeight =
    DIALOG_PADDING +
    TAB_BAR_HEIGHT +
    SEARCH_BOX_HEIGHT +
    SCROLL_ARROWS_HEIGHT +
    DESCRIPTION_HEIGHT +
    BOTTOM_HELP_TEXT_HEIGHT +
    RESTART_PROMPT_HEIGHT;

  // Calculate how much space we have for settings
  // 設定一覧に使える高さを計算する
  const availableHeightForSettings = Math.max(
    1,
    currentAvailableTerminalHeight - totalFixedHeight,
  );

  // Each setting item takes 1 line
  // 各設定項目は 1 行を使う
  const maxVisibleItems = Math.max(1, availableHeightForSettings);

  // Use the calculated maxVisibleItems or fall back to the original maxItemsToShow
  // 計算した maxVisibleItems を使う。高さ指定が無ければ元の maxItemsToShow にフォールバックする
  const effectiveMaxItemsToShow = availableTerminalHeight
    ? Math.min(maxVisibleItems, items.length)
    : maxItemsToShow;

  // Scroll logic for settings
  // 設定一覧のスクロール処理（表示範囲を切り出す）
  const visibleItems = items.slice(
    scrollOffset,
    scrollOffset + effectiveMaxItemsToShow,
  );
  // Show each arrow only when there are items hidden in that direction, so the
  // affordance matches what a keypress would actually do (no misleading up
  // arrow at the top, where ↑ exits to the search box, or down arrow at the
  // bottom).
  // 各矢印は、その方向に隠れた項目があるときだけ表示する。これにより表示がキー操作の実際の
  // 挙動と一致する（↑ で検索ボックスへ抜ける先頭位置で上矢印を出したり、末尾で下矢印を出したりして
  // 誤解させない）。
  const showScrollUp = scrollOffset > 0;
  const showScrollDown = scrollOffset + effectiveMaxItemsToShow < items.length;

  // 【補足】ダイアログ全体のキーハンドラー（1 つの関数で全状態を振り分ける）。判定の順序:
  // 1. Status タブでの r（再試行）
  // 2. フォーカスがタブバー: ←/→/Tab でタブ切り替え、↓/Enter で中身へ、Esc で閉じる
  // 3. Status / Stats タブの中身: ↑ でタブバーへ（Stats は埋め込みの StatsDialog に任せる）
  // 4. Settings タブの検索ボックス: 文字入力で絞り込み、↑↓で移動、Tab でスコープ選択
  // 5. Settings タブの一覧: 編集中ならテキスト編集、そうでなければ移動・切り替え・リセット・
  //    暗黙の検索入力・再起動（r）
  // 6. 最後に Esc の共通処理（編集確定 → スコープ選択を閉じる → 検索クリア → ダイアログを閉じる）
  useKeypress(
    (key) => {
      const { name, ctrl } = key;

      const cycleTab = (direction: 1 | -1) => {
        setActiveTab((current) => {
          const index = CONFIG_TAB_ORDER.indexOf(current);
          const next =
            (index + direction + CONFIG_TAB_ORDER.length) %
            CONFIG_TAB_ORDER.length;
          return CONFIG_TAB_ORDER[next];
        });
      };

      // Apply restart-required settings and ask the host to restart. Shared so
      // the `r` affordance fires from the settings list, where a bare `r` is
      // otherwise consumed by the implicit-search branch before the restart
      // handler below can run.
      // 再起動が必要な設定を適用し、ホスト側に再起動を依頼する。共通関数にしているのは、
      // 設定一覧から `r` で発火できるようにするため。一覧では素の `r` は、下にある再起動ハンドラーが
      // 動く前に「暗黙の検索入力」の分岐に消費されてしまう。
      const applyRestart = () => {
        // Only save settings that require restart (non-restart settings were
        // already saved immediately).
        // 再起動が必要な設定だけを保存する（再起動不要の設定は既に即時保存済み）。
        const restartRequiredSet = new Set(
          getRestartRequiredFromModified(modifiedSettings),
        );

        if (restartRequiredSet.size > 0) {
          saveModifiedSettings(
            restartRequiredSet,
            pendingSettings,
            settings,
            selectedScope,
          );

          // Remove saved keys from global pending changes
          // 保存したキーを全体の未保存変更から取り除く
          setGlobalPendingChanges((prev) => {
            if (prev.size === 0) return prev;
            const next = new Map(prev);
            for (const key of restartRequiredSet) {
              next.delete(key);
            }
            return next;
          });
        }

        setRestartRequiredSettings(new Set()); // Clear restart-required settings （再起動が必要な設定の一覧をクリアする）
        if (onRestartRequest) onRestartRequest();
      };

      // The Status tab advertises `r` to retry a failed info fetch. Handle it
      // before the tab-bar early return so the shortcut works from either focus
      // zone — otherwise pressing `r` right after switching to Status (focus
      // still on the tab bar) does nothing despite the on-screen hint.
      // Status タブは、取得失敗時の再試行に `r` を案内している。タブバーでの早期 return より前に
      // 処理し、どちらのフォーカスゾーンからでもショートカットが効くようにする — そうしないと、
      // Status に切り替えた直後（フォーカスがまだタブバー）に `r` を押しても、画面の案内に反して何も起きない。
      if (activeTab === 'status' && statusError && name === 'r') {
        setStatusError(false);
        setStatusReloadNonce((n) => n + 1);
        return;
      }

      // While the top tab bar has focus, keys only drive tab switching.
      // 上部タブバーにフォーカスがある間、キーはタブの切り替えだけに使う。
      if (focusZone === 'tabs') {
        if (name === 'left' || (name === 'tab' && key.shift)) {
          // Left / Shift+Tab cycles backwards, matching the embedded Stats
          // sub-tabs.
          // 左 / Shift+Tab は逆方向に循環する。埋め込みの Stats のサブタブと同じ操作。
          cycleTab(-1);
        } else if (name === 'right' || (name === 'tab' && !key.shift)) {
          // Right / Tab cycles forwards.
          // 右 / Tab は順方向に循環する。
          cycleTab(1);
        } else if (name === 'down' || name === 'return') {
          // Move down into the tab's content: the search box on the Settings
          // tab, otherwise the data view.
          // タブの中身へ下りる: Settings タブなら検索ボックス、それ以外はデータビュー。
          setFocusZone(activeTab === 'settings' ? 'search' : 'list');
        } else if (name === 'escape') {
          onSelect(undefined, selectedScope);
        }
        return;
      }

      // Status / Stats tabs render their own data view.
      // Status / Stats タブは独自のデータビューを描画する。
      if (activeTab !== 'settings') {
        if (name === 'up') {
          // Climb back to the tab bar from any data view.
          // どのデータビューからでもタブバーへ戻る。
          setFocusZone('tabs');
          return;
        }
        // The Stats tab embeds StatsDialog, which handles Tab/Esc/r/←→ itself
        // while focused; don't double-handle those keys here. (Its Escape is
        // wired to defocus to the tab bar rather than close — see onClose below.)
        // Stats タブは StatsDialog を埋め込んでおり、フォーカス中は Tab/Esc/r/←→ を自分で処理する。
        // ここで二重に処理しないこと。（その Esc は、閉じるのではなくタブバーへフォーカスを戻すよう
        // 配線されている — 下の onClose を参照。）
        if (activeTab === 'stats') {
          return;
        }
        // Status tab: `r` retry is handled ahead of the tab-bar early return
        // above so it fires from either focus zone.
        // Status タブ: `r` による再試行は上のタブバー早期 return より前で処理しているので、
        // どちらのフォーカスゾーンからでも発火する。
        if (name === 'escape') {
          onSelect(undefined, selectedScope);
        }
        return;
      }

      // Settings tab, search box focused: type to filter; ↑ to tabs, ↓ to list.
      // Settings タブで検索ボックスにフォーカス: 入力で絞り込み、↑ でタブへ、↓ で一覧へ。
      if (focusZone === 'search') {
        if (name === 'up') {
          setFocusZone('tabs');
        } else if (name === 'down' || name === 'return') {
          setFocusZone('list');
        } else if (name === 'tab') {
          // Keep the state updater pure: compute the next mode from the current
          // render's value and apply both setters as side effects here, rather
          // than calling setFocusZone from inside the setMode updater.
          // state 更新関数（updater）は純粋に保つ: 次のモードは現在の描画時の値から計算し、
          // 2 つの setter はここで副作用として呼ぶ。setMode の updater の中から setFocusZone を呼ぶことはしない。
          // 【補足】React の updater 関数は複数回呼ばれうるので、中で他の state を変える副作用は避けるのが原則。
          const nextMode = mode === 'settings' ? 'scope' : 'settings';
          setMode(nextMode);
          // Move focus out of the search box so the search-zone handler stops
          // intercepting keys while the ScopeSelector is focused.
          // 検索ボックスからフォーカスを外し、ScopeSelector にフォーカスがある間に
          // 検索ゾーンのハンドラーがキーを横取りしないようにする。
          if (nextMode === 'scope') setFocusZone('list');
        } else if (name === 'escape') {
          if (searchQuery) {
            setSearchQuery('');
          } else {
            onSelect(undefined, selectedScope);
          }
        } else if (isDeletionKey(key)) {
          // Grapheme-aware so Backspace deletes a whole emoji / surrogate pair
          // rather than leaving a dangling code unit. Uses the shared deletion
          // predicate so terminals that emit raw DEL/BS bytes (no normalized
          // `name`) can still delete.
          // 書記素（grapheme）単位で削除するので、Backspace で絵文字やサロゲートペアを丸ごと消せ、
          // 半端なコードユニットが残らない。共通の削除判定を使うので、生の DEL/BS バイトを送る端末
          // （正規化された `name` が無い）でも削除できる。
          setSearchQuery((q) => removeLastGrapheme(q));
        } else if (isPrintableSearchChar(key) || (!ctrl && name === 'space')) {
          // Reuse the shared printable predicate (excludes DEL/C1/pastes and
          // multi-grapheme sequences) so the search box stays in sync with the
          // list zone's filter. Space is additionally allowed here (unlike the
          // list zone, where it toggles a setting) so multi-word queries like
          // "vim mode" can be typed.
          // 共通の「印字可能文字」判定（DEL/C1 制御文字/ペースト/複数書記素のシーケンスを除外）を
          // 再利用し、検索ボックスと一覧ゾーンのフィルター動作を揃える。Space はここでは追加で許可する
          // （Space で設定を切り替える一覧ゾーンとは異なる）ので、"vim mode" のような複数語のクエリも打てる。
          setSearchQuery((q) => q + key.sequence);
        }
        return;
      }

      // Settings tab, list focused (focusZone === 'list').
      // Settings タブで一覧にフォーカス（focusZone === 'list'）。
      if (name === 'tab') {
        setMode((prev) => (prev === 'settings' ? 'scope' : 'settings'));
      }
      if (mode === 'settings') {
        // If editing, capture input and control keys
        // 編集中なら、入力と制御キーをここで捕まえる
        if (editingKey) {
          const definition = getSettingDefinition(editingKey);
          const type = definition?.type;

          // 【補足】ペースト時は文字列をカーソル位置に挿入する。数値設定なら数字と符号・小数点以外を除去する。
          // cpSlice / cpLen はコードポイント単位の slice / length（サロゲートペア対策）。
          if (key.paste && key.sequence) {
            let pasted = key.sequence;
            if (isNumericSettingType(type)) {
              pasted = key.sequence.replace(/[^0-9\-+.]/g, '');
            }
            if (pasted) {
              setEditBuffer((b) => {
                const before = cpSlice(b, 0, editCursorPos);
                const after = cpSlice(b, editCursorPos);
                return before + pasted + after;
              });
              setEditCursorPos((pos) => pos + cpLen(pasted));
            }
            return;
          }
          if (name === 'backspace' || name === 'delete') {
            if (name === 'backspace' && editCursorPos > 0) {
              setEditBuffer((b) => {
                const before = cpSlice(b, 0, editCursorPos - 1);
                const after = cpSlice(b, editCursorPos);
                return before + after;
              });
              setEditCursorPos((pos) => pos - 1);
            } else if (name === 'delete' && editCursorPos < cpLen(editBuffer)) {
              setEditBuffer((b) => {
                const before = cpSlice(b, 0, editCursorPos);
                const after = cpSlice(b, editCursorPos + 1);
                return before + after;
              });
              // Cursor position stays the same for delete
              // Delete ではカーソル位置は変わらない
            }
            return;
          }
          // 【補足】編集中は Esc でも破棄ではなく確定（commitEdit）になる点に注意。
          if (name === 'escape') {
            commitEdit(editingKey);
            return;
          }
          if (name === 'return') {
            commitEdit(editingKey);
            return;
          }

          let ch = key.sequence;
          let isValidChar = false;
          if (isNumericSettingType(type)) {
            // Allow digits, minus, plus, and dot.
            // 数字・マイナス・プラス・ドットを許可する。
            isValidChar = /[0-9\-+.]/.test(ch);
          } else {
            ch = stripUnsafeCharacters(ch);
            // For strings, allow any single character that isn't a control
            // sequence.
            // 文字列では、制御シーケンスでない任意の 1 文字を許可する（stripUnsafeCharacters で危険な文字は除去済み）。
            isValidChar = ch.length === 1;
          }

          if (isValidChar) {
            setEditBuffer((currentBuffer) => {
              const beforeCursor = cpSlice(currentBuffer, 0, editCursorPos);
              const afterCursor = cpSlice(currentBuffer, editCursorPos);
              return beforeCursor + ch + afterCursor;
            });
            setEditCursorPos((pos) => pos + 1);
            return;
          }
          // Arrow key navigation
          // 矢印キーでのカーソル移動
          if (name === 'left') {
            setEditCursorPos((pos) => Math.max(0, pos - 1));
            return;
          }
          if (name === 'right') {
            setEditCursorPos((pos) => Math.min(cpLen(editBuffer), pos + 1));
            return;
          }
          // Home and End keys
          // Home キーと End キー
          if (name === 'home') {
            setEditCursorPos(0);
            return;
          }
          if (name === 'end') {
            setEditCursorPos(cpLen(editBuffer));
            return;
          }
          // Block other keys while editing
          // 編集中はその他のキーを無視する
          return;
        }
        if (keyMatchers[Command.SELECTION_UP](key)) {
          // ↑/k/Ctrl+P all move selection up. If editing, commit first.
          // ↑/k/Ctrl+P はいずれも選択を上へ移動する。編集中なら先に確定する。
          if (editingKey) {
            commitEdit(editingKey);
          }
          // At the top of the list, ↑ moves focus up to the search box.
          // 一覧の先頭では、↑ でフォーカスを検索ボックスへ移す。
          if (activeSettingIndex === 0) {
            setFocusZone('search');
            // scrollOffset is already 0 here (it never exceeds
            // activeSettingIndex), but reset defensively so the viewport can
            // never be left scrolled past a top-of-list selection.
            // ここでは scrollOffset は既に 0 のはず（activeSettingIndex を超えることはない）だが、
            // 先頭を選択しているのに表示範囲がスクロールしたまま残ることが決してないよう、防御的にリセットする。
            setScrollOffset(0);
          } else {
            const newIndex = activeSettingIndex - 1;
            setActiveSettingIndex(newIndex);
            if (newIndex < scrollOffset) {
              setScrollOffset(newIndex);
            }
          }
        } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
          // ↓/j/Ctrl+N all move selection down. If editing, commit first.
          // ↓/j/Ctrl+N はいずれも選択を下へ移動する（末尾の次は先頭へ折り返す）。編集中なら先に確定する。
          if (editingKey) {
            commitEdit(editingKey);
          }
          const newIndex =
            activeSettingIndex < items.length - 1 ? activeSettingIndex + 1 : 0;
          setActiveSettingIndex(newIndex);
          // Adjust scroll offset for wrap-around
          // 折り返しに合わせてスクロール位置を調整する
          if (newIndex === 0) {
            setScrollOffset(0);
          } else if (newIndex >= scrollOffset + effectiveMaxItemsToShow) {
            setScrollOffset(newIndex - effectiveMaxItemsToShow + 1);
          }
        } else if (name === 'return' || name === 'space') {
          // 【補足】Enter / Space の処理: テーマ・エディター・fastModel・visionModel は専用の
          // サブダイアログを持つので、Enter で onSelect(キー) を呼び親（DialogManager 側）に開かせる。
          // 数値・文字列は編集モードに入り、boolean / enum は toggle() で次の値へ切り替える。
          const currentItem = items[activeSettingIndex];
          if (currentItem?.value === 'ui.theme') {
            if (name === 'return') {
              onSelect('ui.theme', selectedScope);
            }
            return;
          }
          if (currentItem?.value === 'general.preferredEditor') {
            if (name === 'return') {
              onSelect('general.preferredEditor', selectedScope);
            }
            return;
          }
          if (currentItem?.value === 'fastModel') {
            if (name === 'return') {
              onSelect('fastModel', selectedScope);
            }
            return;
          }
          if (currentItem?.value === 'visionModel') {
            if (name === 'return') {
              onSelect('visionModel', selectedScope);
            }
            return;
          }
          if (
            isNumericSettingType(currentItem?.type) ||
            currentItem?.type === 'string'
          ) {
            startEditing(currentItem.value);
          } else {
            currentItem?.toggle();
          }
        } else if (name === 'right') {
          // Right arrow opens sub-dialog settings (like a sub-menu)
          // 右矢印はサブダイアログを持つ設定を開く（サブメニューのように）
          const currentItem = items[activeSettingIndex];
          if (
            currentItem?.value === 'ui.theme' ||
            currentItem?.value === 'general.preferredEditor' ||
            currentItem?.value === 'fastModel' ||
            currentItem?.value === 'visionModel'
          ) {
            onSelect(currentItem.value, selectedScope);
          }
        } else if (/^[0-9]$/.test(key.sequence || '') && !editingKey) {
          const currentItem = items[activeSettingIndex];
          if (isNumericSettingType(currentItem?.type)) {
            startEditing(currentItem.value, key.sequence);
          } else {
            // Non-number setting: route the digit into the search box instead
            // of swallowing it, so queries like "8080" can be typed.
            // 数値でない設定: 数字を握りつぶさずに検索ボックスへ回し、"8080" のようなクエリも打てるようにする。
            setFocusZone('search');
            setSearchQuery((q) => q + key.sequence);
          }
        } else if (ctrl && (name === 'c' || name === 'l')) {
          // Ctrl+C or Ctrl+L: Clear current setting and reset to default
          // Ctrl+C または Ctrl+L: 現在の設定をクリアして既定値に戻す
          // 【補足】流れ: 既定値を pendingSettings に反映 → 保存済みの値と比べて実際に変化するか
          // （resetChangesValue）を判定 → 再起動不要なら即保存、必要なら未保存変更として保持する。
          const currentSetting = items[activeSettingIndex];
          if (currentSetting) {
            const defaultValue = getDefaultValue(currentSetting.value);
            const defType = currentSetting.type;
            if (defType === 'boolean' || defaultValue === undefined) {
              setPendingSettings((prev) =>
                setPendingSettingValueAny(
                  currentSetting.value,
                  defaultValue,
                  prev,
                ),
              );
            } else if (
              isNumericSettingType(defType) ||
              defType === 'string' ||
              defType === 'enum'
            ) {
              if (
                typeof defaultValue === 'number' ||
                typeof defaultValue === 'string'
              ) {
                setPendingSettings((prev) =>
                  setPendingSettingValueAny(
                    currentSetting.value,
                    defaultValue,
                    prev,
                  ),
                );
              }
            }

            const scopeSettings = settings.forScope(selectedScope).settings;
            const resetChangesValue =
              !isDefaultValue(currentSetting.value, scopeSettings) &&
              getEffectiveValue(currentSetting.value, scopeSettings, {}) !==
                defaultValue;
            setModifiedSettings((prev) => {
              const updated = new Set(prev);
              if (resetChangesValue) updated.add(currentSetting.value);
              else updated.delete(currentSetting.value);
              return updated;
            });

            setRestartRequiredSettings((prev) => {
              const updated = new Set(prev);
              if (resetChangesValue && requiresRestart(currentSetting.value)) {
                updated.add(currentSetting.value);
              } else {
                updated.delete(currentSetting.value);
              }
              return updated;
            });

            // If this setting doesn't require restart, save it immediately
            // この設定が再起動不要なら、即座に保存する
            if (resetChangesValue && !requiresRestart(currentSetting.value)) {
              const immediateSettings = new Set([currentSetting.value]);
              const toSaveValue =
                currentSetting.type === 'boolean'
                  ? defaultValue
                  : typeof defaultValue === 'number' ||
                      typeof defaultValue === 'string'
                    ? defaultValue
                    : undefined;
              const immediateSettingsObject =
                toSaveValue !== undefined
                  ? setPendingSettingValueAny(
                      currentSetting.value,
                      toSaveValue,
                      {} as Settings,
                    )
                  : ({} as Settings);

              saveModifiedSettings(
                immediateSettings,
                immediateSettingsObject,
                settings,
                selectedScope,
              );

              // Special handling for approval mode to apply to current session
              // 承認モード（approval mode）は現在のセッションにも適用するため特別扱いする
              if (
                currentSetting.value === 'tools.approvalMode' &&
                settings.merged.tools?.approvalMode
              ) {
                try {
                  config?.setApprovalMode(settings.merged.tools.approvalMode);
                } catch (error) {
                  debugLogger.error(
                    'Failed to apply approval mode to current session:',
                    error,
                  );
                }
              }

              // Remove from global pending changes if present
              // 全体の未保存変更にあれば取り除く
              setGlobalPendingChanges((prev) => {
                if (!prev.has(currentSetting.value)) return prev;
                const next = new Map(prev);
                next.delete(currentSetting.value);
                return next;
              });
            } else if (
              resetChangesValue &&
              requiresRestart(currentSetting.value)
            ) {
              // Track default reset as a pending change if restart required
              // 再起動が必要なら、既定値へのリセットを未保存の変更として記録する
              setGlobalPendingChanges((prev) => {
                const next = new Map(prev);
                next.set(currentSetting.value, defaultValue as PendingValue);
                return next;
              });
            } else {
              setGlobalPendingChanges((prev) => {
                if (!prev.has(currentSetting.value)) return prev;
                const next = new Map(prev);
                next.delete(currentSetting.value);
                return next;
              });
            }
          }
        } else if (isDeletionKey(key) && searchQuery.length > 0) {
          // Editing the query moves focus up into the search box. Uses the
          // shared deletion predicate so raw DEL/BS bytes (terminals that don't
          // normalize the key name) also delete rather than being swallowed.
          // 検索クエリの編集はフォーカスを検索ボックスへ移す。共通の削除判定を使うので、生の DEL/BS バイト
          // （キー名を正規化しない端末）でも握りつぶされずに削除される。
          setFocusZone('search');
          setSearchQuery((q) => removeLastGrapheme(q));
          // Consume the keypress, mirroring the isPrintableSearchChar branch
          // below, so a handler added after this else-if chain never runs on
          // deletion keys.
          // 下の isPrintableSearchChar の分岐と同様にキー入力を消費し、この else-if 連鎖の
          // 後に追加されたハンドラーが削除キーで動くことがないようにする。
          return;
        } else if (showRestartPrompt && name === 'r') {
          // Restart must win over the implicit-search-entry gesture: handle it
          // here, before isPrintableSearchChar consumes `r`. Without this, the
          // "Press r to exit" affordance shown while a restart prompt is active
          // would only filter the list instead of restarting.
          // 再起動は「暗黙の検索入力」より優先しなければならない: isPrintableSearchChar が `r` を
          // 消費する前に、ここで処理する。これが無いと、再起動プロンプト表示中の「Press r to exit」の
          // 案内が、再起動せずに一覧を絞り込むだけになってしまう。
          applyRestart();
          return;
        } else if (isPrintableSearchChar(key)) {
          // Typing a printable key jumps to the search box and filters.
          // (Digits are handled by the number-edit branch above, which routes
          // them here when the current setting is not a number.) Using the
          // shared predicate excludes DEL (0x7F) — Backspace's sequence byte —
          // which an empty-query Backspace would otherwise append as an
          // invisible character (space toggles a setting via the branch above,
          // so it never reaches here).
          // 印字可能なキーを打つと検索ボックスへ移って絞り込む。（数字は上の数値編集の分岐で処理され、
          // 現在の設定が数値でない場合にここへ回される。）共通の判定を使うことで DEL（0x7F）—
          // Backspace が送るバイト — を除外する。これを除外しないと、クエリが空のときの Backspace が
          // 見えない文字として追加されてしまう（Space は上の分岐で設定の切り替えに使われるので、ここには来ない）。
          setFocusZone('search');
          setSearchQuery((q) => q + key.sequence);
          // Consume the keypress so a printable char in the list zone only
          // filters. (When a restart prompt is showing, `r` is handled by the
          // dedicated branch above before reaching here.)
          // キー入力を消費し、一覧ゾーンでの印字可能文字は絞り込みだけに使う。（再起動プロンプト表示中の
          // `r` は、ここに来る前に上の専用分岐で処理される。）
          return;
        }
      }
      if (name === 'escape') {
        if (editingKey) {
          commitEdit(editingKey);
        } else if (mode === 'scope') {
          // Esc backs out of the scope selector to the settings list rather
          // than dismissing the whole dialog.
          // Esc はダイアログ全体を閉じるのではなく、スコープ選択から設定一覧へ戻る。
          setMode('settings');
        } else if (
          activeTab === 'settings' &&
          mode === 'settings' &&
          searchQuery
        ) {
          // First Esc clears an active search; a second Esc closes the dialog.
          // 1 回目の Esc は検索をクリアし、2 回目の Esc でダイアログを閉じる。
          setSearchQuery('');
        } else {
          onSelect(undefined, selectedScope);
        }
      }
    },
    { isActive: true },
  );

  // 【補足】JSX 末尾付近の英語コメント（Status / Stats tabs surface their own hints...）の訳:
  // Status / Stats タブは独自の操作ヒントを出し（タブバーにも「↑ to switch tabs」が出る）、
  // 下部のフッターが必要なのは Settings タブだけ。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <ConfigTabBar activeTab={activeTab} focused={focusZone === 'tabs'} />
      <Box height={1} />
      {activeTab !== 'settings' ? (
        <Box flexDirection="column" flexGrow={1}>
          {activeTab === 'status' ? (
            systemInfo ? (
              // Outer Box: border (2) + padding (2) = 4 columns of chrome,
              // matching the embedded StatsDialog width below.
              // 外側の Box: 枠線 (2) + パディング (2) = 4 列分の装飾。下の埋め込み StatsDialog の幅と揃える。
              <AboutBox {...systemInfo} width={width ? width - 4 : undefined} />
            ) : statusError ? (
              <Text color={theme.status.error}>
                {t('Failed to load status. Press r to retry.')}
              </Text>
            ) : (
              <Text color={theme.text.secondary}>{t('Loading status…')}</Text>
            )
          ) : (
            // The Stats tab embeds the full /stats dashboard (Session /
            // Activity / Efficiency sub-tabs). It only consumes keyboard input
            // while this tab's content is focused.
            // Stats タブは /stats のダッシュボード全体（Session / Activity / Efficiency のサブタブ）を
            // 埋め込む。キーボード入力を受け取るのは、このタブの中身にフォーカスがある間だけ。
            <StatsDialog
              // StatsDialog fires onClose only on Escape. Embedded, we want the
              // Stats tab to mirror the other tabs: the first Escape defocuses
              // back to the tab bar (both this parent and StatsDialog have live
              // keypress handlers, so intercepting Escape here alone wouldn't
              // stop StatsDialog from closing — redirecting its onClose does).
              // A second Escape from the tab bar then closes the dialog.
              // StatsDialog は Escape でのみ onClose を呼ぶ。埋め込み時は Stats タブを他のタブと揃えたい:
              // 1 回目の Escape はタブバーへフォーカスを戻す（この親と StatsDialog の両方が有効なキーハンドラーを
              // 持つので、ここで Escape を横取りするだけでは StatsDialog が閉じるのを止められない —
              // onClose の向き先を変えることで止められる）。タブバーでもう一度 Escape を押すとダイアログが閉じる。
              onClose={() => setFocusZone('tabs')}
              isFocused={focusZone === 'list'}
              // Outer Box: border (2) + padding (2) = 4 columns of chrome.
              // 外側の Box: 枠線 (2) + パディング (2) = 4 列分の装飾。
              width={width ? width - 4 : undefined}
              availableHeight={
                availableTerminalHeight != null
                  ? // Outer Box: border (2) + padding (2) = 4 rows, plus the
                    // ConfigTabBar (1) and the height-1 spacer (1) above the
                    // embedded dashboard = 6 rows of chrome in total. Clamp at
                    // the source so a very short terminal can't pass a negative
                    // height down through StatsDialog.
                    // 外側の Box: 枠線 (2) + パディング (2) = 4 行、さらに ConfigTabBar (1) と埋め込みダッシュボード
                    // 上の高さ 1 のスペーサー (1) で、合計 6 行の装飾。非常に低い端末で負の高さが StatsDialog に
                    // 渡らないよう、ここ（発生源）で下限を設ける。
                    Math.max(3, availableTerminalHeight - 6)
                  : undefined
              }
            />
          )}
        </Box>
      ) : mode === 'settings' ? (
        <Box flexDirection="column" flexGrow={1}>
          <Box
            borderStyle="round"
            borderColor={
              focusZone === 'search'
                ? theme.border.focused
                : theme.border.default
            }
            paddingX={1}
            width="100%"
          >
            <Text color={theme.text.secondary}>{'⌕ '}</Text>
            {searchQuery ? (
              <Text color={theme.text.primary} wrap="truncate">
                {searchQuery}
              </Text>
            ) : (
              <Text color={theme.text.secondary}>{t('Search settings…')}</Text>
            )}
          </Box>
          <Box height={1} />
          {showScrollUp && <Text color={theme.text.secondary}>▲</Text>}
          {items.length === 0 && (
            <Text color={theme.text.secondary}>
              {t('No settings match your search.')}
            </Text>
          )}
          {visibleItems.map((item, idx) => {
            const isActive =
              mode === 'settings' &&
              focusZone === 'list' &&
              activeSettingIndex === idx + scrollOffset;

            const scopeSettings = settings.forScope(selectedScope).settings;
            const mergedSettings = settings.merged;

            let displayValue: string;
            if (editingKey === item.value) {
              // Show edit buffer with advanced cursor highlighting
              // 編集バッファを、カーソル位置を強調して表示する
              if (cursorVisible && editCursorPos < cpLen(editBuffer)) {
                // Cursor is in the middle or at start of text
                // カーソルがテキストの途中または先頭にある
                const beforeCursor = cpSlice(editBuffer, 0, editCursorPos);
                const atCursor = cpSlice(
                  editBuffer,
                  editCursorPos,
                  editCursorPos + 1,
                );
                const afterCursor = cpSlice(editBuffer, editCursorPos + 1);
                displayValue =
                  beforeCursor + renderSoftwareCursor(atCursor) + afterCursor;
              } else if (cursorVisible && editCursorPos >= cpLen(editBuffer)) {
                // Cursor is at the end - show software cursor space
                // カーソルが末尾にある - ソフトウェアカーソルとして空白を表示する
                displayValue = editBuffer + renderSoftwareCursor(' ');
              } else {
                // Cursor not visible
                // カーソル非表示（点滅の消灯中）
                displayValue = editBuffer;
              }
            } else if (
              isNumericSettingType(item.type) ||
              item.type === 'string'
            ) {
              // Settings that open a sub-dialog on Enter
              // Enter でサブダイアログを開く設定
              const isSubDialogSetting =
                item.value === 'ui.theme' ||
                item.value === 'general.preferredEditor' ||
                item.value === 'fastModel' ||
                item.value === 'visionModel';

              // For numbers/strings, get the actual current value from pending settings
              // 数値/文字列は、pendingSettings から実際の現在値を取得する
              const path = item.value.split('.');
              const currentValue = getNestedValue(pendingSettings, path);

              const defaultValue = getDefaultValue(item.value);

              const effectiveCurrentValue =
                currentValue !== undefined && currentValue !== null
                  ? currentValue
                  : defaultValue;

              if (
                item.value === 'general.outputLanguage' &&
                isAutoLanguage(
                  effectiveCurrentValue as string | null | undefined,
                )
              ) {
                displayValue = t('Auto (follow user input)');
              } else if (
                effectiveCurrentValue !== undefined &&
                effectiveCurrentValue !== null
              ) {
                // Aux-model selectors persist as `authType:id\0baseUrl`; the
                // suffix can embed userinfo credentials, so the row value goes
                // through the shared scrub-aware formatter instead of a
                // dialog-local copy of the rule.
                // 補助モデル（aux model）のセレクターは `authType:id\0baseUrl` 形式で保存される。末尾部分に
                // ユーザー情報（認証情報）が埋め込まれうるので、行の値はダイアログ独自にルールを複製するのではなく、
                // 秘匿化に対応した共通のフォーマッターを通す。
                displayValue = formatSettingRowValue(
                  item.value,
                  effectiveCurrentValue,
                );
              } else {
                displayValue = '';
              }

              // Add * if value differs from default OR if currently being modified
              // 既定値と異なる、または現在変更中なら * を付ける
              const isModified = modifiedSettings.has(item.value);
              const isDifferentFromDefault =
                effectiveCurrentValue !== defaultValue;

              if (isDifferentFromDefault || isModified) {
                displayValue += '*';
              }

              // Append ▸ for sub-dialog settings to hint Enter opens a picker
              // サブダイアログを持つ設定には ▸ を付け、Enter で選択画面が開くことを示す
              if (isSubDialogSetting) {
                displayValue = displayValue ? displayValue + ' ▸' : '▸';
              }
            } else {
              // For booleans and other types, use existing logic
              // boolean などその他の型は既存のロジック（getDisplayValue）を使う
              displayValue = getDisplayValue(
                item.value,
                scopeSettings,
                mergedSettings,
                modifiedSettings,
                pendingSettings,
              );
            }
            const shouldBeGreyedOut = isDefaultValue(item.value, scopeSettings);

            // Generate scope message for this setting
            // この設定のスコープ注記（例: 他スコープで上書きされている旨）を生成する
            const scopeMessage = getScopeMessageForSetting(
              item.value,
              selectedScope,
              settings,
            );

            return (
              <Box key={item.value} flexDirection="row" alignItems="center">
                <Box minWidth={2} flexShrink={0}>
                  <Text
                    color={
                      isActive ? theme.status.success : theme.text.secondary
                    }
                  >
                    {isActive ? ICON.CIRCLE_FILLED : ''}
                  </Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  <Text
                    color={isActive ? theme.status.success : theme.text.primary}
                    wrap="truncate"
                  >
                    {item.label}
                    {scopeMessage && (
                      <Text color={theme.text.secondary}> {scopeMessage}</Text>
                    )}
                  </Text>
                </Box>
                <Box marginLeft={1} flexShrink={0}>
                  <Text
                    color={
                      isActive
                        ? theme.status.success
                        : shouldBeGreyedOut
                          ? theme.text.secondary
                          : theme.text.primary
                    }
                    wrap="truncate"
                  >
                    {displayValue}
                  </Text>
                </Box>
              </Box>
            );
          })}
          {showScrollDown && <Text color={theme.text.secondary}>▼</Text>}
        </Box>
      ) : (
        <ScopeSelector
          onSelect={handleScopeSelect}
          onHighlight={handleScopeHighlight}
          isFocused={mode === 'scope'}
          initialScope={selectedScope}
        />
      )}
      {activeDescription && mode === 'settings' && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} wrap="truncate-end" italic>
            {activeDescription}
          </Text>
        </Box>
      )}
      {/* Status / Stats tabs surface their own hints (and the tab bar shows
          "↑ to switch tabs"), so only the Settings tab needs this footer. */}
      {activeTab === 'settings' && (
        <Box marginTop={activeDescription && mode === 'settings' ? 0 : 1}>
          <Text color={theme.text.secondary} wrap="truncate">
            {mode === 'settings'
              ? t('(Use Enter to select, Tab to configure scope)')
              : t('(Use Enter to apply scope, Tab to go back)')}
          </Text>
        </Box>
      )}
      {activeTab === 'settings' &&
        mode === 'settings' &&
        focusZone === 'list' &&
        showRestartPrompt && (
          <Text color={theme.status.warning}>
            {t(
              'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.',
            )}
          </Text>
        )}
    </Box>
  );
}
