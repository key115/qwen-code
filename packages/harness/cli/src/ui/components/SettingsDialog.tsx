/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import type React from 'react';
import { Box, Text, useStdout } from 'ink';
import { AsyncFzf } from 'fzf';
import { type Key } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import {
  SettingScope,
  type LoadableSettingScope,
  type Settings,
} from '../../config/settings.js';
import {
  getDialogSettingKeys,
  getDisplayValue,
  getSettingDefinition,
  getDialogRestartRequiredSettings,
  getEffectiveValue,
  getFlattenedSchema,
  isInSettingsScope,
  getEditValue,
  getDialogInputType,
  getDialogSettingOptions,
  getSettingOption,
  parseEditedValue,
} from '../../utils/settingsUtils.js';
import {
  useSettingsStore,
  type SettingsState,
} from '../contexts/SettingsContext.js';
import { getCachedStringWidth, toCodePoints } from '../utils/textUtils.js';
import {
  getConfiguredSettingsSchema,
  type SettingsType,
  type SettingsValue,
  TOGGLE_TYPES,
} from '../../config/settingsSchema.js';
import { runLogger } from '@qwen-code/core';
import { getRuntimeDefaultValue } from '../../utils/runtimeSettingsUtils.js';

import { useSearchBuffer } from '../hooks/useSearchBuffer.js';
import {
  SettingsListPanel,
  type SettingsDialogItem,
} from './shared/SettingsListPanel.js';
import { BaseTabDialog, type TabItem } from './shared/BaseTabDialog.js';
import { useConfig } from '../contexts/ConfigContext.js';
import {
  formatLocalizedShortcutHint,
  getLocalizedScopeDescription,
  getLocalizedScopeLabel,
  getLocalizedScopeMessageForSetting,
  getLocalizedSettingOption,
  getLocalizedSettingText,
  useI18nService,
} from '../i18n/index.js';

/**
 * Truncate `text` so its visual width fits within `maxLines` lines of
 * `usableWidth` columns, appending `…` when clipped. Ink can `truncate-end`
 * a single line but not a wrapped multi-line block, so we approximate the
 * wrap capacity ourselves. Uses the same visual-width helpers the rest of
 * this dialog family relies on for column padding.
 */
// 表示幅 usableWidth、最大 maxLines 行に収まるように本文を切り、切り詰めた末尾に省略記号を付ける。
// Ink の truncate-end は複数行に折り返した全体を切り詰められないため、他のダイアログと同じ表示幅計算で収まる量を見積もる。
function truncateToLines(
  text: string,
  maxLines: number,
  usableWidth: number,
): string {
  if (!text || maxLines <= 0 || usableWidth <= 0) return text;
  const capacity = maxLines * usableWidth;
  if (getCachedStringWidth(text) <= capacity) return text;
  // Reserve 1 column for the trailing `…`.
  // 末尾に省略記号を置くために1桁を残しておく。
  const target = Math.max(0, capacity - 1);
  let acc = 0;
  let out = '';
  for (const cp of toCodePoints(text)) {
    const w = getCachedStringWidth(cp);
    if (acc + w > target) break;
    acc += w;
    out += cp;
  }
  return `${out}…`;
}

interface FzfResult {
  item: string;
  start: number;
  end: number;
  score: number;
  positions?: number[];
}

/**
 * Decides whether a toggle may change the setting `key`:
 * - `undefined`: the guard does not cover `key`; any notice stays as it is;
 * - `null`: the guard covers `key` and allows the change; clears the notice;
 * - a promise: the change is blocked and the promise resolves to a built-in or
 *   host-registered translation key shown in place of the setting description.
 */
// key の設定を切り替えてよいかを判定する。
// undefined ならこの設定は判定の対象外で、既存の通知を残す。
// null なら変更を許可して通知を消す。
// Promise が返った場合は変更を止め、解決時に得た組み込みまたはホスト登録の翻訳キーの文言を設定の説明に代えて表示する。
export type SettingChangeGuard = (
  key: string,
) => Promise<string> | null | undefined;

interface SettingsDialogProps {
  onSelect: (settingName: string | undefined, scope: SettingScope) => void;
  onRestartRequest?: () => void;
  availableTerminalHeight?: number;
  /** Product rules that block changing particular settings. */
  // 特定の設定の変更を制限する、製品固有のルール。
  settingChangeGuard?: SettingChangeGuard;
}

const MAX_ITEMS_TO_SHOW = 20;

// CC-style height budget: 80% of terminal, clamped to [15, 30] rows so the
// panel never feels cramped on short terminals nor drowns out huge ones.
// CC に合わせ、端末の高さの80%を目安に、最小15行、最大30行を割り当てる。
// 低い端末でも窮屈になりすぎず、高い端末も画面全体を占有しない。
const PANEL_HEIGHT_RATIO = 0.8;
const PANEL_HEIGHT_MIN = 15;
const PANEL_HEIGHT_MAX = 30;

// Bottom detail bar: 1 blank separator line + up to 2 description lines.
// Long descriptions are truncated to fit via `truncateToLines` (appends `…`).
// 一覧下部は区切りの空行1行と最大2行の説明欄に使う。
// 長い説明を truncateToLines で収め、末尾に省略記号を付ける。
const DESC_FOOTER_HEIGHT = 3;
const DESC_MAX_LINES = 2;
// Prompt-only footer (restart / privacy) when there's no description slot.
// 説明欄を確保できないときは、フッターに再起動やプライバシーに関する案内だけを表示する。
const PROMPT_FOOTER_HEIGHT = 2;
// Approximate horizontal chrome around the description text (row indent +
// container margins). Used to derive the wrap capacity from terminal width.
// 説明の字下げとコンテナの余白が使う横幅の概算。
// 端末幅から説明を折り返す位置を求めるのに使う。
const DESC_HORIZONTAL_PADDING = 4;

// Rows consumed by BaseTabDialog chrome that SettingsListPanel's own height
// math does not model: the tab/title bar, the separator under it, and the
// footer-hint line's `marginTop`. SLP only reserves 1 row for that hint while
// BaseTabDialog actually renders 2. Subtracting these keeps the dialog inside
// its height budget instead of overflowing the terminal.
// SettingsListPanel の高さ計算に含まれない BaseTabDialog の分を引く。
// タブまたは見出しの行、その下の区切り、フッターのヒントの上余白が該当する。
// パネル側はヒントに1行しか見込まないがダイアログ側では2行使うので、この差も考慮して画面内に収める。
const BASE_DIALOG_CHROME_HEIGHT = 3;

// Create a snapshot of the initial per-scope state of Restart Required Settings
// This creates a nested map of the form
// restartRequiredSetting -> Map { scopeName -> value }
// 再起動が必要な設定の初期値を設定範囲ごとに保存する。
// 各設定キーに対し、範囲名と値の対応を持つ入れ子のマップを作る。
function getActiveRestartRequiredSettings(
  settings: SettingsState,
  definitions: ReturnType<typeof getFlattenedSchema>,
): Map<string, Map<string, string>> {
  const snapshot = new Map<string, Map<string, string>>();
  const scopes: Array<[string, Settings]> = [
    ['User', settings.user.settings],
    ['Project', settings.project.settings],
  ];

  for (const key of getDialogRestartRequiredSettings(definitions)) {
    const scopeMap = new Map<string, string>();
    for (const [scopeName, scopeSettings] of scopes) {
      // Raw per-scope value (undefined if not in file)
      // この範囲のファイルに実際にある値。
      // ファイルに設定がなければ undefined。
      const value = isInSettingsScope(key, scopeSettings)
        ? getEffectiveValue(key, scopeSettings, definitions)
        : undefined;
      scopeMap.set(scopeName, JSON.stringify(value));
    }
    snapshot.set(key, scopeMap);
  }
  return snapshot;
}

export function SettingsDialog({
  onSelect,
  onRestartRequest,
  availableTerminalHeight,
  settingChangeGuard,
}: SettingsDialogProps): React.JSX.Element {
  // Reactive settings from store (re-renders on any settings change)
  // ストアから最新の設定を読み、どの設定が変わっても再描画する。
  const { settings, setSetting } = useSettingsStore();
  const config = useConfig();
  const definitions = getFlattenedSchema(
    getConfiguredSettingsSchema(config.getSettingsService?.()),
  );
  const i18n = useI18nService();
  const getUiText = i18n.get;
  const { locale } = i18n;
  const codeModeFeatureGateEnabled = config.isCodeModeFeatureGateEnabled();
  const visibleSettingKeys = useMemo(
    () =>
      getDialogSettingKeys(definitions).filter(
        (key) => key !== 'codeMode.mode' || codeModeFeatureGateEnabled,
      ),
    [codeModeFeatureGateEnabled, definitions],
  );

  const [selectedScope, setSelectedScope] = useState<LoadableSettingScope>(
    SettingScope.User,
  );

  const [blockedNotice, setBlockedNotice] = useState<string | null>(null);

  const scopeTabs: TabItem[] = useMemo(
    () =>
      (
        [
          SettingScope.User,
          SettingScope.Project,
        ] satisfies LoadableSettingScope[]
      ).map((scope) => ({
        key: scope,
        label: getLocalizedScopeLabel(scope, getUiText),
      })),
    [getUiText],
  );

  // Snapshot restart-required values at mount time for diff tracking
  // 再起動が必要な設定の値を初回表示時に記録し、後の変更との比較に使う。
  const [activeRestartRequiredSettings] = useState(() =>
    getActiveRestartRequiredSettings(settings, definitions),
  );

  // Search state
  // 検索の状態
  const [searchQuery, setSearchQuery] = useState('');
  const [filteredKeys, setFilteredKeys] = useState<string[]>(
    () => visibleSettingKeys,
  );
  const { fzfInstance, searchMap } = useMemo(() => {
    const map = new Map<string, string>();
    const searchItems: string[] = [];

    visibleSettingKeys.forEach((key) => {
      const def = getSettingDefinition(key, definitions);
      if (!def) return;
      const text = getLocalizedSettingText(key, def, getUiText, locale);
      const searchItem = `${text.label} ${text.description ?? ''} ${key}`;
      searchItems.push(searchItem);
      map.set(searchItem.toLowerCase(), key);
    });

    const fzf = new AsyncFzf(searchItems, {
      fuzzy: 'v2',
      casing: 'case-insensitive',
    });
    return { fzfInstance: fzf, searchMap: map };
  }, [visibleSettingKeys, definitions, locale, getUiText]);

  // Perform search
  // 検索を実行する。
  useEffect(() => {
    let active = true;
    if (!searchQuery.trim() || !fzfInstance) {
      setFilteredKeys(visibleSettingKeys);
      return;
    }

    const doSearch = async () => {
      const results = await fzfInstance.find(searchQuery);

      if (!active) return;

      const matchedKeys = new Set<string>();
      results.forEach((res: FzfResult) => {
        const key = searchMap.get(res.item.toLowerCase());
        if (key) matchedKeys.add(key);
      });
      setFilteredKeys(Array.from(matchedKeys));
    };

    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    doSearch();

    return () => {
      active = false;
    };
  }, [searchQuery, fzfInstance, searchMap, visibleSettingKeys]);

  // Track whether a restart is required to apply the changes in the Settings json file
  // This does not care for inheritance
  // It checks whether a proposed change from this UI to a settings.json file requires a restart to take effect in the app
  // この画面から settings.json に加えた変更をアプリに反映するために再起動が必要かを追跡する。
  // 設定の継承関係は判定に含めない。
  const pendingRestartRequiredSettings = useMemo(() => {
    const changed = new Set<string>();
    const scopes: Array<[string, Settings]> = [
      ['User', settings.user.settings],
      ['Project', settings.project.settings],
    ];

    // Iterate through the nested map snapshot in activeRestartRequiredSettings, diff with current settings
    // activeRestartRequiredSettings に保存した範囲別の初期値をたどり、現在の設定と比較する。
    for (const [key, initialScopeMap] of activeRestartRequiredSettings) {
      for (const [scopeName, scopeSettings] of scopes) {
        const currentValue = isInSettingsScope(key, scopeSettings)
          ? getEffectiveValue(key, scopeSettings, definitions)
          : undefined;
        const initialJson = initialScopeMap.get(scopeName);
        if (JSON.stringify(currentValue) !== initialJson) {
          changed.add(key);
          break; // one scope changed is enough（どれか1つの範囲に変更があればよい。）
        }
      }
    }
    return changed;
  }, [settings, activeRestartRequiredSettings, definitions]);

  const showRestartPrompt = pendingRestartRequiredSettings.size > 0;

  // Calculate max width for the left column (Label/Description) to keep values aligned or close
  // 値の位置ができるだけそろうように、左側にあるラベルと説明の欄の最大幅を求める。
  const maxLabelOrDescriptionWidth = useMemo(() => {
    let max = 0;
    for (const key of visibleSettingKeys) {
      const def = getSettingDefinition(key, definitions);
      if (!def) continue;

      const scopeMessage = getLocalizedScopeMessageForSetting(
        key,
        selectedScope,
        settings,
        getUiText,
      );
      const text = getLocalizedSettingText(key, def, getUiText, locale);
      const label = text.label;
      const labelFull = label + (scopeMessage ? ` ${scopeMessage}` : '');
      const lWidth = getCachedStringWidth(labelFull);
      const dWidth = text.description
        ? getCachedStringWidth(text.description)
        : 0;

      max = Math.max(max, lWidth, dWidth);
    }
    return max;
  }, [
    visibleSettingKeys,
    selectedScope,
    settings,
    definitions,
    locale,
    getUiText,
  ]);

  // Search input buffer
  // 検索語の入力バッファ
  const searchBuffer = useSearchBuffer({
    initialText: '',
    onChange: setSearchQuery,
  });

  // Generate items for SettingsListPanel
  // SettingsListPanel に渡す項目を作る。
  const settingKeys = searchQuery ? filteredKeys : visibleSettingKeys;
  const items: SettingsDialogItem[] = useMemo(() => {
    const scopeSettings = settings.forScope(selectedScope).settings;
    const mergedSettings = settings.merged;

    return settingKeys.map((key) => {
      const definition = getSettingDefinition(key, definitions);
      const type: SettingsType = getDialogInputType(definition);

      // Get the display value (with * indicator if modified)
      // 変更済みならアスタリスクを添えた表示用の値を取得する。
      const runtimeDefaultValue = getRuntimeDefaultValue(key, config);
      const usesRuntimeDefault =
        runtimeDefaultValue !== undefined &&
        !isInSettingsScope(key, scopeSettings);
      let displayValue = usesRuntimeDefault
        ? String(runtimeDefaultValue)
        : getDisplayValue(key, scopeSettings, mergedSettings, definitions);

      // Get the scope message (e.g., "(Modified in Project)")
      // 「(Modified in Project)」のように、どの範囲で変更されたかを示す文言を取得する。
      const scopeMessage = getLocalizedScopeMessageForSetting(
        key,
        selectedScope,
        settings,
        getUiText,
      );

      // Grey out values that defer to defaults
      // 既定値に従う項目は薄く表示する。
      const isGreyedOut = !isInSettingsScope(key, scopeSettings);

      // Some settings can be edited by an inline editor
      // 一部の設定は一覧内のエディターで直接編集できる。
      const rawValue = usesRuntimeDefault
        ? runtimeDefaultValue
        : getEffectiveValue(key, scopeSettings, definitions);
      // An unset Code Mode shows the mode the next start resolves to.
      // Code Mode が未設定なら、次回の起動時に選ばれるモードを表示する。
      const displayedValue =
        key === 'codeMode.mode' && rawValue === undefined
          ? (mergedSettings.codeMode?.mode ?? config.getCodeModeDefaultMode())
          : rawValue;
      const localizedOption = getLocalizedSettingOption(
        key,
        getSettingOption(definition, displayedValue),
        getUiText,
        locale,
      );
      if (localizedOption !== undefined) {
        displayValue = `${localizedOption}${isInSettingsScope(key, scopeSettings) ? '*' : ''}`;
      }
      // The inline editor needs a string but non primitive settings like Arrays and Objects exist
      // 一覧内のエディターには文字列を渡す。
      // 設定には配列やオブジェクトのように、文字列以外の値もある。
      const editValue = getEditValue(type, rawValue);

      const text = getLocalizedSettingText(key, definition, getUiText, locale);
      return {
        key,
        label: text.label,
        description: text.description,
        type,
        displayValue,
        isGreyedOut,
        scopeMessage,
        rawValue,
        editValue,
      };
    });
  }, [
    settingKeys,
    selectedScope,
    settings,
    config,
    definitions,
    locale,
    getUiText,
  ]);

  const handleScopeChange = useCallback((scope: string) => {
    if (scope === SettingScope.User || scope === SettingScope.Project) {
      setSelectedScope(scope as LoadableSettingScope);
    }
  }, []);

  // Toggle handler for boolean/enum settings
  // 真偽値または列挙型の選択肢を切り替える処理。
  const handleItemToggle = useCallback(
    (key: string, item: SettingsDialogItem) => {
      const definition = getSettingDefinition(key, definitions);
      const inputType = getDialogInputType(definition);
      if (!TOGGLE_TYPES.has(inputType)) {
        return;
      }

      const decision = settingChangeGuard?.(key);
      if (decision) {
        void decision.then(setBlockedNotice);
        return;
      }
      if (decision === null) setBlockedNotice(null);

      const currentValue = item.rawValue;
      let newValue: SettingsValue;

      if (inputType === 'boolean') {
        if (typeof currentValue !== 'boolean') {
          return;
        }
        newValue = !currentValue;
      } else if (inputType === 'enum' && definition?.options) {
        const options = getDialogSettingOptions(definition);
        if (options.length === 0) {
          return;
        }
        const currentOption = getSettingOption(definition, currentValue);
        const currentIndex = options.findIndex(
          (option) => option.value === currentOption?.value,
        );
        if (currentIndex !== -1 && currentIndex < options.length - 1) {
          newValue = options[currentIndex + 1].value;
        } else {
          newValue = options[0].value; // loop back to start.（最後の選択肢を越えたら先頭へ戻る。）
        }
      } else {
        return;
      }

      runLogger.log(
        `[DEBUG SettingsDialog] Saving ${key} immediately with value:`,
        newValue,
      );
      setSetting(selectedScope, key, newValue);
    },
    [selectedScope, setSetting, settingChangeGuard, definitions],
  );

  // For inline editor
  // 一覧内のエディターで使う。
  const handleEditCommit = useCallback(
    (key: string, newValue: string, _item: SettingsDialogItem) => {
      const definition = getSettingDefinition(key, definitions);
      const type: SettingsType = definition?.type ?? 'string';
      const parsed = parseEditedValue(type, newValue);

      if (parsed === null) {
        return false;
      }

      return setSetting(selectedScope, key, parsed);
    },
    [selectedScope, setSetting, definitions],
  );

  // Clear/reset handler - removes the value from settings.json so it falls back to default
  // 設定をリセットすると settings.json から値を取り除き、既定値が使われるようにする。
  const handleItemClear = useCallback(
    (key: string, _item: SettingsDialogItem) => {
      setSetting(selectedScope, key, undefined);
    },
    [selectedScope, setSetting],
  );

  const handleClose = useCallback(() => {
    onSelect(undefined, selectedScope as SettingScope);
  }, [onSelect, selectedScope]);

  // Custom key handler for restart key
  // 再起動のショートカットを処理する。
  const handleKeyPress = useCallback(
    (key: Key, _currentItem: SettingsDialogItem | undefined): boolean => {
      // 'r' key for restart
      // r キーで再起動する。
      if (showRestartPrompt && key.sequence === 'r') {
        if (onRestartRequest) onRestartRequest();
        return true;
      }
      return false;
    },
    [showRestartPrompt, onRestartRequest],
  );

  // Decisions on what features to enable
  // 有効にする機能を決める。
  const hasProject = settings.project.path !== undefined;

  // CC-style effective height: min(terminal budget passed by DialogManager,
  // clamp(rows * 0.8, 15, 30)). This keeps the list tall enough to show many
  // items on tall terminals without swallowing the whole screen.
  // CC と同じく、端末の行数の80%を15〜30行に収めた値と、DialogManager が渡した利用可能な高さのうち、小さい方を使う。
  // 高い端末で多くの項目を表示でき、画面全体を占有しない。
  const { stdout } = useStdout();
  const terminalRows = stdout?.rows ?? 40;
  const terminalCols = stdout?.columns ?? 80;
  const clampedIdealHeight = Math.max(
    PANEL_HEIGHT_MIN,
    Math.min(Math.floor(terminalRows * PANEL_HEIGHT_RATIO), PANEL_HEIGHT_MAX),
  );
  const heightBudget =
    availableTerminalHeight !== undefined
      ? Math.min(availableTerminalHeight, clampedIdealHeight)
      : clampedIdealHeight;
  // The scope blurb above the list is part of this dialog's own chrome.
  // 一覧上部にある設定範囲の説明も、このダイアログの高さに含める。
  const scopeDescription = getLocalizedScopeDescription(
    selectedScope,
    i18n.get,
  );
  const scopeBlurbHeight = scopeDescription ? 1 : 0;
  const effectiveAvailableHeight = Math.max(
    1,
    heightBudget - BASE_DIALOG_CHROME_HEIGHT - scopeBlurbHeight,
  );

  const hasPromptFooter = showRestartPrompt || Boolean(blockedNotice);
  const footerHeight = hasPromptFooter
    ? PROMPT_FOOTER_HEIGHT
    : DESC_FOOTER_HEIGHT;

  return (
    <BaseTabDialog
      title={i18n.get('settings.title')}
      tabs={hasProject ? scopeTabs : []}
      activeKey={selectedScope}
      onTabChange={handleScopeChange}
      onClose={handleClose}
      isActive={hasProject}
      showSeparator={hasProject}
      footer={formatLocalizedShortcutHint(
        i18n.get,
        ...(hasProject ? (['TAB_SWITCH'] as const) : []),
        'NAVIGATE',
        'ENTER_TOGGLE',
        'GO_BACK',
      )}
    >
      {scopeDescription && (
        <Box marginBottom={0}>
          <Text color={theme.text.secondary}>{scopeDescription}</Text>
        </Box>
      )}
      <SettingsListPanel
        searchEnabled={true}
        searchPlaceholder={i18n.get('settings.search')}
        emptyMessage={i18n.get('settings.noMatches')}
        searchFocused={!showRestartPrompt}
        searchBuffer={searchBuffer}
        items={items}
        maxItemsToShow={MAX_ITEMS_TO_SHOW}
        availableHeight={effectiveAvailableHeight}
        heightCapRatio={1.0}
        maxLabelWidth={maxLabelOrDescriptionWidth}
        itemHeight={1}
        valueAlign="left"
        onItemToggle={handleItemToggle}
        onEditCommit={handleEditCommit}
        onItemClear={handleItemClear}
        onClose={handleClose}
        onKeyPress={handleKeyPress}
        reservedFooterHeight={footerHeight}
        footer={{
          height: footerHeight,
          content: (currentItem) => {
            if (showRestartPrompt) {
              return (
                <Box marginTop={1}>
                  <Text color={theme.status.warning} bold>
                    {i18n.get('settings.restartRequired', {
                      shortcut: formatLocalizedShortcutHint(
                        i18n.get,
                        'R_EXIT_APPLY',
                      ),
                    })}
                  </Text>
                </Box>
              );
            }
            if (blockedNotice) {
              return (
                <Box marginTop={1}>
                  <Text color={theme.status.warning}>
                    {i18n.get(blockedNotice)}
                  </Text>
                </Box>
              );
            }
            const desc = currentItem?.description ?? '';
            const usableWidth = Math.max(
              1,
              terminalCols - DESC_HORIZONTAL_PADDING,
            );
            const displayDesc = truncateToLines(
              desc,
              DESC_MAX_LINES,
              usableWidth,
            );
            return (
              <Box flexDirection="column" marginTop={1}>
                <Box height={DESC_MAX_LINES} overflow="hidden">
                  <Text color={theme.text.secondary} wrap="wrap">
                    {displayDesc}
                  </Text>
                </Box>
              </Box>
            );
          },
        }}
      />
    </BaseTabDialog>
  );
}
