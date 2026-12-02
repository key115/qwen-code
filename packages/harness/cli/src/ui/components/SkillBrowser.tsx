/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState, useCallback, useMemo, useEffect } from 'react';
import { Box, Text } from 'ink';
import { Colors } from '../colors.js';
import { theme } from '../semantic-colors.js';
import type { Config, ConfigLoadError } from '@qwen-code/core';
import { Storage, CONFIG_DIR, getUserConfigDisplayPath } from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import { enableSkill, disableSkill } from '../../utils/skillSettings.js';
import { getScopeForAgentSource } from '../../utils/scopeUtils.js';
import { SKILL_SOURCE_LABELS } from '../../utils/skillUtils.js';
import { figures } from '../utils/figures.js';
import {
  SettingsListPanel,
  type SettingsDialogItem,
} from './shared/SettingsListPanel.js';
import { BaseTabDialog, type TabItem } from './shared/BaseTabDialog.js';
import type { ShortcutHint } from '../hooks/useContainerKeyboard.js';
import { Command } from '../key/keyMatchers.js';
import { useKeyMatchers } from '../hooks/useKeyMatchers.js';
import type { Key } from '../hooks/useKeypress.js';
import { InputField } from './shared/InputField.js';
import { useTextBuffer } from './shared/text-buffer.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import {
  buildWarningsByName,
  buildErrorListItems,
  handleErrorItemKeyPress,
} from './shared/configErrorItems.js';

// ─── Types ───────────────────────────────────────────────────────────────────
// ─── 型 ───────────────────────────────────────────────────────────────────

export type SkillSourceTabKey =
  | 'project'
  | 'user'
  | 'built-in'
  | 'plugin'
  | 'managed';

export interface SkillDisplayInfo {
  name: string;
  displayName?: string;
  description: string;
  enabled: boolean;
  isBuiltin?: boolean;
  pluginName?: string;
  location: string;
  source: SkillSourceTabKey;
  model?: string;
  /** When set, this skill is shadowed by a higher-priority skill from the given source. */
  // 値が設定されている場合、その提供元にある優先順位の高い同名スキルが使われる。
  shadowedBy?: SkillSourceTabKey;
  /**
   * Locations of same-named skills this one superseded during discovery
   * (both same-source dedup and cross-source shadowing land here). Exposed
   * by the detail view as "Also defined at:".
   */
  // 検出時にこのスキルが優先されたため使われなくなった、同名スキルの配置先。
  // 同じ提供元にある重複と、別の提供元にある重複の両方を含む。
  // 詳細画面の「Also defined at:」に表示する。
  alsoDefinedAt?: string[];
}

export interface SkillBrowserProps {
  config: Config;
  settings: LoadedSettings;
  onOpenConfig: (skill: SkillDisplayInfo) => void;
  onCreateSkill?: (prompt: string) => void;
  onExit: () => void;
}

// ─── Constants ──────────────────────────────────────────────────────────────
// ─── 定数 ──────────────────────────────────────────────────────────────

const MAX_ITEMS_TO_SHOW = 8;

// Bottom detail bar: 1 blank separator row + 1 line carrying either a transient
// status message or the focused skill's description.
// 一覧下部の詳細欄は2行を使う。
// 1行目は区切りの空行、2行目は一時的な状態メッセージか、選択中のスキルの説明を表示する。
const LIST_FOOTER_HEIGHT = 2;
const CREATE_SKILL_KEY = '__create_new_skill__';

/** Scope metadata for skill creation */
// スキルを作成する範囲ごとの表示名と保存先。
const SCOPE_META: Record<'project' | 'user', { label: string; path: string }> =
  {
    project: { label: 'project', path: `${CONFIG_DIR}/skills/` },
    user: { label: 'user', path: `${getUserConfigDisplayPath('skills')}/` },
  };

// ─── Helpers ─────────────────────────────────────────────────────────────────
// ─── 補助関数 ─────────────────────────────────────────────────────────────────

function inferSkillSource(skill: {
  source?: string;
  isBuiltin?: boolean;
  pluginName?: string;
  location: string;
  managed?: unknown;
}): SkillSourceTabKey {
  if (skill.managed) return 'managed';
  // Prefer the explicit source field tagged by SkillManager
  // SkillManager が source に明示した提供元を優先する。
  if (
    skill.source === 'built-in' ||
    skill.source === 'user' ||
    skill.source === 'project' ||
    skill.source === 'plugin'
  ) {
    return skill.source;
  }

  // Fallback heuristic for skills loaded before source tagging
  // 提供元を記録する仕組みの導入前に読み込まれたスキルは、属性と配置先から提供元を推定する。
  if (skill.isBuiltin) return 'built-in';
  if (skill.pluginName) return 'plugin';

  const userDirs = [
    Storage.getUserSkillsDir(),
    Storage.getUserCommandsDir(),
    Storage.getUserAgentSkillsDir(),
  ];
  if (userDirs.some((dir) => skill.location.startsWith(dir))) return 'user';
  return 'project';
}

function loadSkillDisplayInfo(config: Config): SkillDisplayInfo[] {
  const skillManager = config.getSkillManager();
  if (!skillManager) return [];

  // Use getAllDiscoveredSkills() to include shadowed duplicates,
  // but filter out unactivated conditional skills (those with `paths`
  // that haven't been triggered yet). Aligns with upstream: conditional
  // skills are invisible until a matching file is touched.
  // getAllDiscoveredSkills() で優先順位の低い同名スキルも取得する。
  // 上流の挙動に合わせ、paths に一致するファイルを扱うまでは、条件付きスキルを一覧から除く。
  const allDiscovered = skillManager
    .getAllDiscoveredSkills()
    .filter((s) => skillManager.isConditionallyVisible(s));

  // Build a map of active skills (the winning skill for each name)
  // 各スキル名について、優先順位が最も高く実際に使われるスキルをマップにする。
  const activeSkills = new Map<
    string,
    { location: string; source: SkillSourceTabKey }
  >();
  for (const skill of skillManager.getAllSkills()) {
    activeSkills.set(skill.managed ? skill.name.toLowerCase() : skill.name, {
      location: skill.location,
      source: inferSkillSource(skill),
    });
  }

  return allDiscovered.map((skill) => {
    const source = inferSkillSource(skill);
    const active =
      activeSkills.get(skill.name) ??
      activeSkills.get(skill.name.toLowerCase());
    // Shadowed if there's an active skill with a different location
    // 同じ名前で保存場所の異なるスキルが有効なら、このスキルはそちらに隠されている。
    const isShadowed = active != null && active.location !== skill.location;

    return {
      name: skill.name,
      displayName: skill.displayName,
      description: skill.description,
      enabled: isShadowed ? false : !skill.disabled,
      isBuiltin: skill.isBuiltin,
      pluginName: skill.pluginName,
      location: skill.location,
      source,
      model: skill.model,
      shadowedBy: isShadowed ? active.source : undefined,
      alsoDefinedAt: skill.alsoDefinedAt,
    };
  });
}

// ─── Main Component ─────────────────────────────────────────────────────────
// ─── メインコンポーネント ─────────────────────────────────────────────────────────

export function SkillBrowser({
  config,
  settings,
  onOpenConfig,
  onCreateSkill,
  onExit,
}: SkillBrowserProps): React.JSX.Element {
  const keyMatchers = useKeyMatchers();
  const { columns: terminalWidth } = useTerminalSize();
  const { openConfigErrorDetail } = useUIActions();

  const [skills, setSkills] = useState<SkillDisplayInfo[]>([]);
  const [settingsNonce, setSettingsNonce] = useState(0);
  const [activeSourceTab, setActiveSourceTab] =
    useState<SkillSourceTabKey>('project');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Create skill input mode
  // 新しいスキルの入力モード
  const [isCreateMode, setIsCreateMode] = useState(false);
  const createQueryBuffer = useTextBuffer({
    initialText: '',
    initialCursorOffset: 0,
    viewport: { width: Math.max(20, terminalWidth - 12), height: 5 },
  });

  useEffect(() => {
    const data = loadSkillDisplayInfo(config);
    setSkills(data);
  }, [config, settingsNonce]);

  // Collect skill load errors from the manager (must be above sourceTabs so counts include errors)
  // タブの件数にエラーも含められるよう、sourceTabs を作る前にマネージャーからスキルの読み込みエラーを集める。
  /* eslint-disable react-hooks/exhaustive-deps -- settingsNonce intentionally triggers re-read */
  const skillErrors: readonly ConfigLoadError[] = useMemo(
    () => config.getSkillManager()?.getLoadErrors() ?? [],
    [config, settingsNonce],
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  // Single-pass derivation: source tabs, filtered skills, and max cross-tab count
  // 取得元別のタブ、絞り込み後のスキル、全タブのうち最大の件数を１回の走査で求める。
  const { sourceTabs, filteredSkills, maxSkillsAcrossTabs } = useMemo(() => {
    const counts = {
      project: 0,
      user: 0,
      'built-in': 0,
      plugin: 0,
      managed: 0,
    };
    const filtered: SkillDisplayInfo[] = [];
    for (const s of skills) {
      counts[s.source]++;
      if (s.source === activeSourceTab) filtered.push(s);
    }
    // Include fatal error items in tab counts (not warnings — those attach to normal items)
    // タブの件数には致命的なエラーの項目も含める。
    // 警告は通常の項目に付けるため別には数えない。
    for (const err of skillErrors) {
      if (err.severity === 'warning') continue;
      const errSource = (err.source ?? 'built-in') as keyof typeof counts;
      if (errSource in counts) counts[errSource]++;
    }

    const tabs: TabItem[] = [
      { key: 'project', label: `Project (${counts.project})` },
      { key: 'user', label: `User (${counts.user})` },
      { key: 'built-in', label: `Built-in (${counts['built-in']})` },
    ];
    if (counts.managed > 0) {
      tabs.unshift({ key: 'managed', label: `Enterprise (${counts.managed})` });
    }
    if (counts.plugin > 0) {
      tabs.push({
        key: 'plugin',
        label: `Plugin (${counts.plugin})`,
      });
    }

    return {
      sourceTabs: tabs,
      filteredSkills: filtered,
      maxSkillsAcrossTabs: Math.max(
        counts.project,
        counts.user,
        counts['built-in'],
        counts.plugin,
        counts.managed,
      ),
    };
  }, [skills, activeSourceTab, skillErrors]);

  const skillItems: SettingsDialogItem[] = useMemo(() => {
    const warningsByName = buildWarningsByName(skillErrors);

    const items: SettingsDialogItem[] = filteredSkills.map((skill) => {
      const tagStr = skill.shadowedBy
        ? ` [shadowed by ${skill.shadowedBy === 'managed' ? 'Enterprise' : SKILL_SOURCE_LABELS[skill.shadowedBy]}]`
        : '';
      const statusStr = skill.shadowedBy
        ? '◌ shadowed'
        : skill.enabled
          ? `${figures.bullet} enabled`
          : `${figures.circle} disabled`;
      const hasWarning = warningsByName.has(skill.name);
      const warningTag = hasWarning ? ' ⚠' : '';
      const displayBase = skill.displayName || skill.name;
      const label = skill.model
        ? `${displayBase} · ${skill.model}`
        : displayBase;

      return {
        key: `${skill.name}:${skill.source}:${skill.location}`,
        label,
        description: skill.description || undefined,
        type: 'boolean' as const,
        displayValue: `${statusStr}${tagStr}${warningTag}`,
        isGreyedOut: !skill.enabled || !!skill.shadowedBy,
        isWarning: hasWarning,
        rawValue: skill.enabled && !skill.shadowedBy,
      };
    });

    // Append fatal load-error items (not warnings) for the active source tab
    // 選択中の取得元のタブに、警告を除いた致命的な読み込みエラーの項目を追加する。
    items.push(
      ...buildErrorListItems(
        skillErrors,
        activeSourceTab,
        (source) => (source as SkillSourceTabKey) ?? 'built-in',
      ),
    );

    // Add "+ New Skill" entry for project and user tabs
    // プロジェクトとユーザーのタブに、新しいスキルを作るための項目を追加する。
    if (activeSourceTab === 'project' || activeSourceTab === 'user') {
      const scopeMeta = SCOPE_META[activeSourceTab];
      const scopeLabel =
        activeSourceTab === 'project' ? 'Project Skill' : 'User Skill';
      items.unshift({
        key: CREATE_SKILL_KEY,
        label:
          activeSourceTab === 'project'
            ? `[+] New ${scopeLabel} (this project only)`
            : `[+] New ${scopeLabel} (all projects on this machine)`,
        description: `Create a new skill · saved to ${scopeMeta.path}`,
        type: 'boolean' as const,
        displayValue: '',
        isGreyedOut: false,
        rawValue: false,
      });
    }

    return items;
  }, [filteredSkills, activeSourceTab, skillErrors]);

  // ─── List Operations ─────────────────────────────────────────────────────
  // ─── 一覧の操作 ─────────────────────────────────────────────────────

  const findSkillByKey = useCallback(
    (key: string) =>
      filteredSkills.find((s) => `${s.name}:${s.source}:${s.location}` === key),
    [filteredSkills],
  );

  const handleItemToggle = useCallback(
    async (key: string, _item: SettingsDialogItem) => {
      if (key === CREATE_SKILL_KEY) return;
      // Plugin skills are read-only — toggle disabled
      // プラグインのスキルは読み取り専用なので、有効・無効の切り替えを許可しない。
      if (activeSourceTab === 'plugin') {
        setStatusMessage('Plugin skills cannot be toggled individually.');
        return;
      }
      const skill = findSkillByKey(key);
      if (!skill || skill.shadowedBy) return;
      const managed = config.getManagedSkillResource(skill.name);
      if (managed) {
        try {
          await config.setManagedSkillEnabled(skill.name, !skill.enabled);
          setSettingsNonce((n) => n + 1);
        } catch (error) {
          setStatusMessage(
            error instanceof Error ? error.message : String(error),
          );
        }
        return;
      }
      if (skill.source === 'managed') return;
      const scope = getScopeForAgentSource(skill.source);
      const result = skill.enabled
        ? disableSkill(settings, skill.name, scope)
        : enableSkill(settings, skill.name, scope);
      if (result.status === 'error') return;
      await config.reloadSkills();
      setSettingsNonce((n) => n + 1);
    },
    [findSkillByKey, config, settings, activeSourceTab],
  );

  const handleItemClear = useCallback(
    (_key: string, _item: SettingsDialogItem) => {
      // No-op for skill list
      // スキル一覧では何もしない。
    },
    [],
  );

  const handleEditCommit = useCallback(
    (_key: string, _newValue: string, _item: SettingsDialogItem) => {
      // No-op for skill list - boolean items use toggle, not edit
      // スキル一覧では何もしない。
      // 真偽値の項目は編集せず、その場で切り替える。
    },
    [],
  );

  const openSkillConfig = useCallback(
    (key: string) => {
      const skill = findSkillByKey(key);
      if (!skill) return;
      onOpenConfig(skill);
    },
    [findSkillByKey, onOpenConfig],
  );

  const handleListKeyPress = useCallback(
    (key: Key, currentItem: SettingsDialogItem | undefined): boolean => {
      if (keyMatchers[Command.RETURN](key) && currentItem) {
        if (currentItem.key === CREATE_SKILL_KEY) {
          setIsCreateMode(true);
          return true;
        }
        // Open error detail view for load-error items
        // 読み込みエラーの項目では、エラーの詳細画面を開く。
        if (
          handleErrorItemKeyPress(
            currentItem.key,
            skillErrors,
            openConfigErrorDetail,
            'skill',
          )
        ) {
          return true;
        }
        openSkillConfig(currentItem.key);
        return true;
      }
      return false;
    },
    [keyMatchers, openSkillConfig, skillErrors, openConfigErrorDetail],
  );

  const listExtraHints = useMemo(
    (): ShortcutHint[] => [{ label: SHORTCUT_HINTS.ENTER_DETAILS, order: 30 }],
    [],
  );

  const exitCreateMode = useCallback(() => {
    setIsCreateMode(false);
    createQueryBuffer.setText('');
  }, [createQueryBuffer]);

  // ─── Render ───────────────────────────────────────────────────────────────
  // ─── 描画 ───────────────────────────────────────────────────────────────

  if (skills.length === 0) {
    return (
      <BaseTabDialog title="Skills" onClose={onExit}>
        <Text color={Colors.Gray}>No skills available.</Text>
      </BaseTabDialog>
    );
  }

  // ─── Create Mode (input skill description) ─────────────────────────────────
  // 作成モード。
  // スキルの説明を入力する。

  if (isCreateMode) {
    const scopeKey = activeSourceTab === 'project' ? 'project' : 'user';
    const { label: scopeLabel, path: scopePath } = SCOPE_META[scopeKey];
    const scopeTitle = scopeKey === 'project' ? 'Project' : 'User';

    return (
      <BaseTabDialog
        title={`Skills > New ${scopeTitle} Skill`}
        onClose={exitCreateMode}
        extraHints={[{ label: SHORTCUT_HINTS.SUBMIT, order: 10 }]}
      >
        <Box flexDirection="column">
          <Box marginBottom={1}>
            <Text color={theme.status.success} bold>
              Describe the skill you want to create:
            </Text>
          </Box>
          <Box marginBottom={1}>
            <Text color={theme.text.secondary}>
              Scope: {scopeLabel} ({scopePath})
            </Text>
          </Box>
          <Box height={7} flexDirection="column">
            <InputField
              buffer={createQueryBuffer}
              onSubmit={(value: string) => {
                if (!value.trim()) return;
                const prompt = `/skill-creator Create a new ${scopeLabel}-level skill (in ${scopePath}).\n\nUser requirement: ${value.trim()}`;
                onCreateSkill?.(prompt);
              }}
              onCancel={exitCreateMode}
              placeholder="e.g. A data analysis skill that processes CSV files..."
            />
          </Box>
        </Box>
      </BaseTabDialog>
    );
  }

  // ─── List View (SettingsListPanel with source tabs) ────────────────────────
  // 一覧画面。
  // 取得元のタブを備えた SettingsListPanel を表示する。

  return (
    <BaseTabDialog
      title="Skills"
      tabs={sourceTabs}
      activeKey={activeSourceTab}
      onTabChange={(key: string) => {
        setStatusMessage(null);
        if (
          key === 'project' ||
          key === 'user' ||
          key === 'built-in' ||
          key === 'plugin' ||
          key === 'managed'
        ) {
          setActiveSourceTab(key);
        }
      }}
      isActive={true}
      showSeparator={true}
      showContent={true}
      onClose={onExit}
      extraHints={listExtraHints}
    >
      <SettingsListPanel
        searchEnabled={true}
        searchPlaceholder={
          activeSourceTab === 'project'
            ? 'Search project skills'
            : activeSourceTab === 'user'
              ? 'Search user skills'
              : 'Search skills'
        }
        items={skillItems}
        maxItemsToShow={MAX_ITEMS_TO_SHOW}
        minItemSlots={maxSkillsAcrossTabs}
        itemHeight={1}
        valueAlign="left"
        onItemToggle={(key, item) => {
          handleItemToggle(key, item).catch(() => {});
        }}
        onEditCommit={handleEditCommit}
        onItemClear={handleItemClear}
        onClose={onExit}
        onKeyPress={handleListKeyPress}
        reservedFooterHeight={LIST_FOOTER_HEIGHT}
        footer={{
          height: LIST_FOOTER_HEIGHT,
          content: (currentItem) => (
            <Box marginTop={1}>
              <Text color={theme.text.secondary} wrap="truncate-end">
                {statusMessage ?? currentItem?.description ?? ''}
              </Text>
            </Box>
          ),
        }}
      />
    </BaseTabDialog>
  );
}
