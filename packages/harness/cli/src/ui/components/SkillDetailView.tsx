/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル一覧（SkillBrowser.tsx）で 1 つのスキルを選んで Enter を押すと開く「スキル詳細画面」。
// 説明・配置場所・プラグイン名・隠された（shadowed）情報・同名の別定義の場所・読み込み警告を表示し、
// 次の 3 つの操作ができる: 1. 有効/無効の切り替え（←/→）、2. エディターで SKILL.md を開いて編集、3. スキルの削除（確認付き）。
// - 描画元: DialogManager.tsx（uiState.isSkillDetailViewOpen かつ selectedSkillInfo があるとき）
// - キー入力: ActionHandlerRegistry（contexts/ActionHandlerRegistry.tsx）の 'Dialog' コンテキストにハンドラーを登録して受け取る
// - 組み込み・プラグイン・企業管理（managed）のスキルは編集・削除できない（canModify）
import type React from 'react';
import { useState, useCallback, useMemo } from 'react';
import { Box, Text, useStdin } from 'ink';
import { theme } from '../semantic-colors.js';
import { Colors } from '../colors.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import type { ShortcutHint } from '../hooks/useContainerKeyboard.js';
import type { Config, EditorType } from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import { enableSkill, disableSkill } from '../../utils/skillSettings.js';
import { getScopeForAgentSource } from '../../utils/scopeUtils.js';
import { openFileInEditor } from '../utils/editorUtils.js';
import { DeleteConfirmation } from './shared/DeleteConfirmation.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import type { SkillDisplayInfo } from './SkillBrowser.js';
import {
  SKILL_SOURCE_LABELS,
  safeDeleteSkill,
} from '../../utils/skillUtils.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { figures } from '../utils/figures.js';

// ─── Types ───────────────────────────────────────────────────────────────────
// ─── 型 ───────────────────────────────────────────────────────────────────

// 【補足】詳細画面の 1 行分の操作項目。type が 'select' なら options の中から ←/→ で値を選ぶ行（Enabled: Yes/No）、
// 'action' なら Enter で実行するボタン行（編集・削除）。`Array<{...}>` は Java の List<匿名型> に近い書き方。
interface ConfigField {
  key: string;
  label: string;
  type: 'select' | 'action';
  options?: Array<{ label: string; value: unknown }>;
  actionLabel?: string;
}

export interface SkillDetailViewProps {
  skill: SkillDisplayInfo;
  config: Config;
  settings: LoadedSettings;
  onClose: () => void;
  onSave?: () => void;
  /** Warning from a tolerated load error (e.g. YAML fallback to simple parser) */
  // 許容した読み込みエラーによる警告。
  // YAML の解析を簡易パーサーに切り替えた場合など。
  // 【補足】`import('@qwen-code/core').ConfigLoadError` は「型だけをその場で import して参照する」TypeScript の書き方（import 型）。
  loadWarning?: import('@qwen-code/core').ConfigLoadError;
}

// ─── Constants ──────────────────────────────────────────────────────────────
// ─── 定数の定義 ──────────────────────────────────────────────────────────────
// 【注意: 実装との差異】見出しは「Constants」だが、実際に置かれているのは設定フィールド一覧を作る関数 buildConfigFields。

function buildConfigFields(skill: SkillDisplayInfo): ConfigField[] {
  // Shadowed skills cannot be toggled, edited, or deleted
  // 優先順位の高い同名スキルに隠されたスキルは、切り替え、編集、削除ができない。
  if (skill.shadowedBy) {
    return [];
  }
  // Plugin skills are read-only — show no interactive fields
  // プラグインのスキルは読み取り専用なので、操作可能なフィールドを表示しない。
  if (skill.source === 'plugin') {
    return [];
  }
  const fields: ConfigField[] = [
    {
      key: 'enabled',
      label: 'Enabled',
      type: 'select',
      options: [
        { label: 'Yes', value: true },
        { label: 'No', value: false },
      ],
    },
    {
      key: 'editSkill',
      label: 'Edit Source',
      type: 'action',
      actionLabel: `⏎ ${SHORTCUT_HINTS.ENTER_EDIT}`,
    },
    {
      key: 'deleteSkill',
      label: 'Delete Skill',
      type: 'action',
      actionLabel: `⏎ ${SHORTCUT_HINTS.ENTER_DELETE_ITEM}`,
    },
  ];
  return fields;
}

// ─── Config Field Row ────────────────────────────────────────────────────────
// 設定フィールドの行

// 【補足】操作項目 1 行を描画する。表示値の決め方:
// - action 行: 無効なら「(built-in skill, cannot edit)」等の理由、有効なら「⏎ Enter」等の操作ラベル
// - select 行: 現在値のラベルを「◀ Yes ▶」の形で表示（端の選択肢では片側の矢印を空白にする）
// 選択中の action 行はエラー色（赤系）で強調し、削除などの破壊的操作であることを目立たせる。
const ConfigFieldRow = ({
  field,
  value,
  isActive,
  disabled,
  disabledLabel,
}: {
  field: ConfigField;
  value: unknown;
  isActive: boolean;
  disabled?: boolean;
  disabledLabel?: string;
}): React.JSX.Element => {
  const isDisabled = disabled === true;
  const labelColor = isDisabled
    ? theme.text.secondary
    : isActive
      ? theme.ui.focus
      : theme.text.primary;
  const prefix = isActive ? figures.pointer : '-';

  let displayValue: string;
  if (field.type === 'action') {
    displayValue = isDisabled
      ? (disabledLabel ??
        (field.key === 'editSkill'
          ? '(built-in skill, cannot edit)'
          : '(built-in skill, cannot delete)'))
      : (field.actionLabel ?? '⏎ Enter');
  } else if (field.type === 'select' && field.options) {
    const match = field.options.find((o) => o.value === value);
    if (match) {
      const idx = field.options.indexOf(match);
      const prev = idx > 0 ? '◀' : ' ';
      const next = idx < field.options.length - 1 ? figures.play : ' ';
      displayValue = `${prev} ${match.label} ${next}`;
    } else {
      displayValue = value !== undefined ? String(value) : '(default)';
    }
  } else {
    displayValue = value !== undefined ? String(value) : '(default)';
  }

  const valueColor = isDisabled
    ? theme.text.secondary
    : field.type === 'action'
      ? isActive
        ? theme.status.error
        : theme.text.secondary
      : isActive
        ? theme.ui.focus
        : theme.text.secondary;

  return (
    <Box flexDirection="row">
      <Text color={labelColor} bold={isActive}>
        {` ${prefix} `}
      </Text>
      <Box width={22}>
        <Text color={labelColor} bold={isActive}>
          {field.label}
        </Text>
      </Box>
      <Text color={valueColor} bold={isActive}>
        {displayValue}
      </Text>
    </Box>
  );
};

// ─── Main Component ─────────────────────────────────────────────────────────
// ─── メインコンポーネント ─────────────────────────────────────────────────────────

export function SkillDetailView({
  skill,
  config,
  settings,
  onClose,
  onSave,
  loadWarning,
}: SkillDetailViewProps): React.JSX.Element {
  const { columns: terminalWidth } = useTerminalSize();

  // 【補足】画面の状態: detailFieldIndex=カーソル位置、isEnabled=画面上の有効/無効（保存成功後に更新）、
  // isDeleteConfirmMode=削除確認を表示中か、statusMessage=切り替え失敗時のエラー文。
  // useStdin から取る stdin / setRawMode は、外部エディターを起動する間、Ink のキー入力処理（raw モード）を一時停止するために使う。
  const [detailFieldIndex, setDetailFieldIndex] = useState(0);
  const [isEnabled, setIsEnabled] = useState(skill.enabled);
  const [isDeleteConfirmMode, setIsDeleteConfirmMode] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>();
  const { stdin, setRawMode } = useStdin();

  const configFields = useMemo(() => buildConfigFields(skill), [skill]);

  const canModify =
    !skill.isBuiltin && skill.source !== 'plugin' && skill.source !== 'managed';

  // ─── Detail Operations ─────────────────────────────────────────────────────
  // ─── 詳細画面の操作 ─────────────────────────────────────────────────────

  // 【補足】有効/無効の保存処理。SkillBrowser.tsx の handleItemToggle と同じ考え方で、企業管理スキルは
  // config.setManagedSkillEnabled、それ以外は設定ファイルの無効化リストを書き換えて config.reloadSkills() で反映する。
  // onSave は親（DialogManager 経由）に「変更があった」ことを知らせるコールバック。
  const handleToggleEnabled = useCallback(
    async (newEnabled: boolean) => {
      // Plugin skills are read-only — cannot toggle individually
      // プラグインのスキルは読み取り専用で、個別には有効・無効を切り替えられない。
      if (skill.source === 'plugin') return;
      if (skill.source === 'managed') {
        await config.setManagedSkillEnabled(skill.name, newEnabled);
        setIsEnabled(newEnabled);
        onSave?.();
        return;
      }
      const scope = getScopeForAgentSource(skill.source);
      const result = newEnabled
        ? enableSkill(settings, skill.name, scope)
        : disableSkill(settings, skill.name, scope);
      if (result.status === 'error') return;
      setIsEnabled(newEnabled);
      await config.reloadSkills();
      onSave?.();
    },
    [skill.name, skill.source, settings, config, onSave],
  );

  // 【補足】←/→ で select 行の値を 1 つ前/後へ動かす（direction は -1 か 1 のリテラル型）。端で止まり、循環はしない。
  // 現在値が選択肢に無い場合は、→ なら先頭、← なら末尾を選ぶ。保存は非同期で行い、失敗したらエラー文を表示する。
  const handleDetailCycle = useCallback(
    (direction: 1 | -1) => {
      const field = configFields[detailFieldIndex];
      if (!field || !field.options || field.key !== 'enabled') return;

      const currentValue = isEnabled;
      const idx = field.options.findIndex((o) => o.value === currentValue);
      let newIdx: number;
      if (idx === -1) {
        newIdx = direction === 1 ? 0 : field.options.length - 1;
      } else {
        newIdx = Math.max(
          0,
          Math.min(field.options.length - 1, idx + direction),
        );
      }
      const newValue = field.options[newIdx].value as boolean;
      setStatusMessage(undefined);
      handleToggleEnabled(newValue).catch((error: unknown) => {
        setStatusMessage(
          error instanceof Error ? error.message : String(error),
        );
      });
    },
    [configFields, detailFieldIndex, isEnabled, handleToggleEnabled],
  );

  // 【補足】削除確認で「はい」を選んだときに呼ばれる。safeDeleteSkill（utils/skillUtils.ts）でスキルの
  // ディレクトリを消し、スキルを再読み込みしてから詳細画面を閉じる。削除に失敗しても再読み込みと close は行う。
  const handleDeleteSkill = useCallback(async () => {
    if (!canModify) return;

    try {
      await safeDeleteSkill(skill.location);
    } catch {
      // Directory may already be gone
      // ディレクトリは既に削除されている場合がある。
    }

    await config.reloadSkills();
    onClose();
  }, [skill, config, onClose, canModify]);

  // ─── Keyboard Handler ─────────────────────────────────────────────────────
  // ─── キー入力の処理 ─────────────────────────────────────────────────────

  // 【補足】アクション名（'dialog:escape' 等）→ 処理関数 の対応表。キーとアクションの対応はキーバインド定義側にあり、
  // この画面は「アクションが起きたら何をするか」だけを書く。戻り値 true は「処理した（他へ伝えない）」、
  // false は「処理しない」の意味。削除確認中は上下・Enter を false で見送り、確認ダイアログ側に処理させる。
  // Enter の動作: 編集行なら設定の preferredEditor でファイルを開き、閉じたら再読み込み。削除行なら削除確認へ切り替え。
  const actionHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'dialog:escape': () => {
        if (isDeleteConfirmMode) {
          setIsDeleteConfirmMode(false);
        } else {
          onClose();
        }
        return true;
      },
      'dialog:navigate:up': () => {
        if (isDeleteConfirmMode) return false;
        setDetailFieldIndex((i) => Math.max(0, i - 1));
        return true;
      },
      'dialog:navigate:down': () => {
        if (isDeleteConfirmMode) return false;
        setDetailFieldIndex((i) => Math.min(configFields.length - 1, i + 1));
        return true;
      },
      'dialog:confirm': () => {
        if (isDeleteConfirmMode) return false;
        const field = configFields[detailFieldIndex];
        if (field?.key === 'editSkill' && canModify) {
          const editorType = settings.merged.general?.preferredEditor as
            | EditorType
            | undefined;
          openFileInEditor(skill.location, stdin, setRawMode, editorType)
            .then(async () => {
              await config.reloadSkills();
              onSave?.();
            })
            .catch(() => {});
          return true;
        }
        if (field?.key === 'deleteSkill' && canModify) {
          setIsDeleteConfirmMode(true);
          return true;
        }
        return true;
      },
      'dialog:navigate:left': () => {
        const field = configFields[detailFieldIndex];
        if (field?.type === 'select') {
          handleDetailCycle(-1);
        }
        return true;
      },
      'dialog:navigate:right': () => {
        const field = configFields[detailFieldIndex];
        if (field?.type === 'select') {
          handleDetailCycle(1);
        }
        return true;
      },
    }),
    [
      onClose,
      configFields,
      detailFieldIndex,
      handleDetailCycle,
      isDeleteConfirmMode,
      canModify,
      skill,
      stdin,
      setRawMode,
      settings,
      config,
      onSave,
    ],
  );

  useRegisterActionHandlers('Dialog', actionHandlers, true);

  // 【補足】どのアクションにも当たらなかったキーの受け皿（フォールバック）。`q` で詳細画面を閉じられるようにしている。
  const fallbackHandler = useCallback(
    (key: { sequence?: string }) => {
      if (isDeleteConfirmMode) return false;
      if (key.sequence === 'q') {
        onClose();
        return true;
      }
      return false;
    },
    [isDeleteConfirmMode, onClose],
  );

  useRegisterFallbackHandler('Dialog', fallbackHandler, true);

  const extraHints = useMemo<ShortcutHint[]>(
    () => [
      { label: SHORTCUT_HINTS.GO_BACK, order: 5 },
      { label: SHORTCUT_HINTS.NAVIGATE, order: 10 },
      { label: SHORTCUT_HINTS.ARROW_CYCLE, order: 40 },
    ],
    [],
  );

  // ─── Render ───────────────────────────────────────────────────────────────
  // ─── 描画する部分 ───────────────────────────────────────────────────────────────

  const sourceLabel =
    skill.source === 'managed'
      ? 'Enterprise'
      : SKILL_SOURCE_LABELS[skill.source];
  const detailTitle = `Skills > ${sourceLabel} > ${skill.name}`;

  // 【補足】画面構成: 上部にスキル情報（説明・場所・プラグイン名・shadowed 情報・同名定義の場所・警告）、
  // 中央に削除確認中なら DeleteConfirmation、それ以外は操作項目の一覧（action 行の前には区切り線）を表示する。
  // 編集・削除ができないスキルでは、その理由（plugin / enterprise / built-in）を値の欄に表示する。

  return (
    <BaseTabDialog title={detailTitle} isActive={true} extraHints={extraHints}>
      <Box flexDirection="column" marginBottom={1}>
        {skill.description ? (
          <Text color={theme.text.secondary}>{skill.description}</Text>
        ) : null}
        <Text color={theme.text.secondary}>Location: {skill.location}</Text>
        {skill.pluginName ? (
          <Text color={theme.text.secondary}>Plugin: {skill.pluginName}</Text>
        ) : null}
        {skill.shadowedBy ? (
          <Text color={theme.status.warning}>
            Shadowed by:{' '}
            {skill.shadowedBy === 'managed'
              ? 'Enterprise'
              : SKILL_SOURCE_LABELS[skill.shadowedBy]}
          </Text>
        ) : null}
        {skill.alsoDefinedAt && skill.alsoDefinedAt.length > 0 ? (
          <Box flexDirection="column">
            <Text color={theme.text.secondary}>Also defined at:</Text>
            <Box flexDirection="column" marginLeft={2}>
              {skill.alsoDefinedAt.map((loc) => (
                <Text key={loc} color={theme.text.secondary}>
                  {`${figures.bullet} ${loc}`}
                </Text>
              ))}
            </Box>
          </Box>
        ) : null}
        {loadWarning ? (
          <Text color={theme.status.warning}>⚠ {loadWarning.message}</Text>
        ) : null}
      </Box>

      {isDeleteConfirmMode ? (
        <DeleteConfirmation
          itemLabel={`skill "${skill.name}"`}
          onConfirm={() => {
            handleDeleteSkill().catch(() => {});
          }}
          onCancel={() => setIsDeleteConfirmMode(false)}
        />
      ) : (
        <Box flexDirection="column">
          {configFields.map((field, idx) => {
            const value = field.key === 'enabled' ? isEnabled : undefined;
            const isActionDisabled =
              (field.key === 'deleteSkill' || field.key === 'editSkill') &&
              !canModify;
            const actionDisabledLabel =
              isActionDisabled && skill.source === 'plugin'
                ? field.key === 'editSkill'
                  ? '(plugin skill, cannot edit)'
                  : '(plugin skill, cannot delete)'
                : isActionDisabled && skill.source === 'managed'
                  ? field.key === 'editSkill'
                    ? '(enterprise skill, cannot edit)'
                    : '(enterprise skill, cannot delete)'
                  : undefined;
            return (
              <Box key={field.key} flexDirection="column">
                {field.type === 'action' && (
                  <Box marginTop={1} marginBottom={0}>
                    <Text color={Colors.Gray}>
                      {'─'.repeat(Math.min(50, terminalWidth - 4))}
                    </Text>
                  </Box>
                )}
                <ConfigFieldRow
                  field={field}
                  value={value}
                  isActive={idx === detailFieldIndex}
                  disabled={isActionDisabled}
                  disabledLabel={actionDisabledLabel}
                />
              </Box>
            );
          })}
        </Box>
      )}

      {statusMessage ? (
        <Text color={theme.status.error}>{statusMessage}</Text>
      ) : null}
      <Box marginTop={1}>
        <Text color={Colors.Gray}>
          {'─'.repeat(Math.min(50, terminalWidth - 4))}
        </Text>
      </Box>
      <Text color={theme.text.secondary}>Changes saved automatically.</Text>
    </BaseTabDialog>
  );
}
