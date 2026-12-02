/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { I18nService } from '@qwen-code/core';

import type React from 'react';
import {
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  useReducer,
} from 'react';
import { Text, Box, useStdout } from 'ink';
import { theme } from '../semantic-colors.js';
import { SelectionText } from './SelectionText.js';
import { figures } from '../utils/figures.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import {
  SettingsListPanel,
  type SettingsDialogItem,
  type SettingsSuffixSegment,
} from './shared/SettingsListPanel.js';

import type {
  Config,
  Model,
  ReasoningEffortLevel,
  CustomProviderModelEdit,
} from '@qwen-code/core';

import {
  QODER_PROVIDER_ID,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
} from '@qwen-code/core';
import {
  useModelSelectionEntries,
  type ModelEntry,
} from '../hooks/useModelSelectionEntries.js';
import { getLocalModelEdit } from '../utils/localCustomModels.js';
import { LocalCustomModelForm } from './shared/LocalCustomModelForm.js';
import { CustomModelDeleteDialog } from './shared/CustomModelDeleteDialog.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { CustomModelWizard } from './shared/CustomModelWizard.js';
import {
  useKeyMatchers,
  useKeyBindingConfig,
} from '../hooks/useKeyMatchers.js';
import { Command } from '../key/keyBindings.js';
import {
  useRegisterActionHandlers,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import type { Key } from '../hooks/useKeypress.js';
import {
  ORDERED_EFFORT_LEVELS,
  formatEffortMeter,
  getDefaultReasoningEffort,
  getModelEfforts,
  getOrderedModelEfforts,
  supportsCurrentReasoningEffort,
} from '../utils/reasoningEffort.js';
import {
  formatContextWindowValueLabel,
  getEffectiveDefaultContextWindow,
  getModelContextWindows,
  type ContextWindowCapableModel,
} from '../utils/contextWindow.js';
import { getCachedStringWidth } from '../utils/textUtils.js';
import { formatLocalizedShortcutHint, useI18nService } from '../i18n/index.js';
import type { UiMessageKey } from '../i18n/types.js';

type ModelIdentity = {
  key: string;
  display_name: string;
};

function modelMatchesCurrentModel(
  model: ModelIdentity,
  currentModel: string | undefined,
): boolean {
  return (
    currentModel !== undefined &&
    (model.key === currentModel || model.display_name === currentModel)
  );
}

function resolveCurrentModelKey<T extends ModelIdentity>(
  modelList: readonly T[],
  currentModel: string | undefined,
): string | undefined {
  return modelList.find((model) =>
    modelMatchesCurrentModel(model, currentModel),
  )?.key;
}

const ADD_CUSTOM_MODEL_KEY = '__add_custom_model__';

/**
 * One row's in-dialog edits. Sparse: a field is present only while it differs
 * from what the row showed before the user touched it.
 */
// 画面内で1行に加えた編集。
// 編集前に表示されていた値と異なる項目だけを保持する。
export interface RowDraft {
  effort?: ReasoningEffortLevel;
  contextWindow?: number;
}

/** Row edits keyed by model key. */
// モデルのキーごとにまとめた行の変更内容。
export type RowDrafts = Record<string, RowDraft>;

interface ModelSelectorProps {
  config?: Config;
  /** Initial provider-manager catalog, used until the live query completes. */
  // 最新の問い合わせが完了するまで、プロバイダーマネージャーの初期カタログを使う。
  listedModels?: readonly Model[];
  currentModel?: string;
  currentReasoningEffort?: ReasoningEffortLevel;
  currentContextWindow?: number;
  onSelect: (
    modelKey: string,
    reasoningEffort?: ReasoningEffortLevel,
    contextWindow?: number,
    /**
     * `persist: false` applies the model to the running session without
     * writing it to settings (the `s` shortcut). Omitted means persist, which
     * is what Enter does.
     */
    // persist が false なら、s キーの操作と同じく、設定ファイルに書かず実行中のセッションにだけモデルを適用する。
    // 省略すると Enter と同じく保存する。
    options?: {
      persist?: boolean;
      /**
       * Rows the user tuned besides the one being selected, keyed by model.
       * The caller writes them as preferences with the same `persist` scope.
       */
      // 選択対象以外にも調整した行があれば、モデルのキーごとに渡す。
      // 呼び出し側は同じ persist の範囲で各モデルの設定を保存する。
      otherModelPreferences?: RowDrafts;
    },
  ) => void;
  onClose: () => void;
  /**
   * Reads a model's stored effort / context-window preference so each row can
   * open on what the user last chose for *that* model rather than its default.
   *
   * Injected by the caller so the UI does not need to interpret the stored
   * `model.preferences` shape.
   */
  // モデルごとに保存した推論の強度とコンテキストウィンドウを読み、各行の初期表示に前回の選択を反映する。
  // 画面側で model.preferences の保存形式を解釈せずに済むよう、読み取り関数を呼び出し元から渡す。
  readModelPreference?: (modelId: string) => {
    effort?: ReasoningEffortLevel;
    contextWindow?: number;
  };
}

/**
 * Cells in a row's effort gauge. Fixed rather than per-model: models expose
 * between two and six levels, and a gauge that changed width row to row would
 * leave every column after it ragged.
 *
 * Five is enough for six levels because `none` is not a rung on the ladder —
 * see `formatEffortMeter`.
 */
// 行の推論強度のゲージに使う桁数。
// モデルごとに2〜6段階と異なるが、右に続く列をそろえるため幅は共通にする。
// none はゲージの1段に数えないので5桁で6段階を表せる。
// formatEffortMeter を参照。
const EFFORT_METER_WIDTH = 5;
/** Cells the caret occupies on each side of a column, lit or not. */
// 列の両側で操作用の矢印が占める桁数。
// 強調表示の有無によらず確保する。
const CARET_WIDTH = 2;
/** Cells reserved at the start of an adjustable row for its changed mark. */
// 調整可能な行の先頭に、変更済みの印のために確保する桁数。
const MODIFIED_MARK_WIDTH = 2;
/** Floor for the model-name column, so short lists still line up. */
// 項目が少ない一覧でも列をそろえるための、モデル名欄の最小幅。
const MIN_MODEL_LABEL_WIDTH = 12;
/** Ceiling for the name column, as a share of the terminal. */
// 端末幅に対する割合で定めるモデル名欄の最大幅。
const MODEL_LABEL_WIDTH_RATIO = 0.4;

function padRight(value: string, width: number): string {
  const length = getCachedStringWidth(value);
  return length >= width ? value : value + ' '.repeat(width - length);
}

/**
 * The width one row's label occupies, matching exactly what SettingsListPanel
 * will render: the label, then a single space, then the badge.
 *
 * The space is not decoration — SLP emits it as part of the badge run and
 * `labelSuffixPad` subtracts it when padding out to the column width. Leaving
 * it out here makes the longest badged row render one cell wider than every
 * other row, which is the alignment bug this exists to prevent.
 */
// 行のラベル幅には、SettingsListPanel の実際の描画に合わせ、名前、空白1桁、バッジを含める。
// パネルはバッジの前に空白を出力し、labelSuffixPad は列幅を補う際にその1桁を引く。
// ここで数えないと、バッジ付きの最長行が他の行より1桁広くなる。
function measureRowLabelWidth(label: string): number {
  return getCachedStringWidth(label);
}

/**
 * The next value in `list`, or `undefined` when the step would not move.
 *
 * Shared by the key handler and the caret renderer on purpose: "this arrow is
 * lit" and "this arrow does something" have to be the same predicate, or the
 * list ends up with bright arrows that do nothing.
 *
 * Clamped rather than wrapping — jumping from the cheapest effort straight to
 * `max` on one keypress is an expensive surprise.
 */
// 指定した方向の次の値を list から返し、移動先がなければ undefined を返す。
// キー処理と矢印の描画で同じ判定を使い、操作できない方向を強調しない。
// 両端では止め、1回の操作で最も安い強度から最大の強度に回り込むのを防ぐ。
export function stepValue<T>(
  list: readonly T[],
  current: T | undefined,
  delta: number,
): T | undefined {
  if (list.length === 0) return undefined;
  const index = current === undefined ? -1 : list.indexOf(current);
  const base = index < 0 ? 0 : index;
  const next = list[Math.min(list.length - 1, Math.max(0, base + delta))];
  return next === current ? undefined : next;
}

/**
 * Which column the arrows drive on this row: the focused one, unless the row
 * doesn't have it, in which case the other one — so the arrows stay useful
 * without the user first pressing Space. `undefined` when the row has neither.
 */
// 矢印で操作するのはフォーカス中の列。
// 行にその列がなければもう一方を使い、Space を先に押さなくても操作できるようにする。
// どちらもない場合は undefined。
function resolveActiveColumn(
  efforts: readonly unknown[],
  windows: readonly unknown[],
  focusedColumn: 'effort' | 'context',
): 'effort' | 'context' | undefined {
  if (efforts.length === 0 && windows.length === 0) return undefined;
  if (focusedColumn === 'effort') {
    return efforts.length > 0 ? 'effort' : 'context';
  }
  return windows.length > 0 ? 'context' : 'effort';
}

/**
 * The options bag for `onSelect`, or `undefined` when it would carry nothing —
 * so a plain Enter keeps calling `onSelect` with exactly four arguments.
 *
 * Every tuned row except the selected one rides along: confirming a model
 * saves the edits made anywhere in the dialog. The selected key is always left
 * out (its draft travels in the positional arguments), which also keeps a
 * key that collides with another configured model key from being written twice.
 */
// onSelect に渡す追加オプション。
// 内容がなければ省略して、通常の Enter では従来どおり4引数で呼ぶ。
// モデル確定時には、選択行以外で調整したモデルの設定もまとめて保存する。
// 選択行の変更は位置引数で渡しているので追加オプションから除き、設定上の別のモデルキーと衝突しても二重に書き込まない。
export function buildSelectOptions(
  drafts: RowDrafts,
  selectedKey: string,
  options: { persist?: boolean } | undefined,
): { persist?: boolean; otherModelPreferences?: RowDrafts } | undefined {
  const others: RowDrafts = {};
  for (const [key, draft] of Object.entries(drafts)) {
    if (key !== selectedKey) others[key] = draft;
  }
  const hasOthers = Object.keys(others).length > 0;
  if (!options && !hasOthers) return undefined;
  return {
    ...options,
    ...(hasOthers ? { otherModelPreferences: others } : {}),
  };
}

export interface EffortCapableModel {
  source?: string;
  context_window_is_estimate?: boolean;
  key: string;
  display_name: string;
  efforts?: readonly string[] | null;
  supports_disabled?: boolean | null;
  supportsDisabled?: boolean | null;
  default_effort?: string | null;
  defaultEffort?: string | null;
}

const EFFORT_LABEL_KEYS: Record<ReasoningEffortLevel, UiMessageKey> = {
  none: 'models.effort.none.label',
  low: 'models.effort.low.label',
  medium: 'models.effort.medium.label',
  high: 'models.effort.high.label',
  xhigh: 'models.effort.xhigh.label',
  max: 'models.effort.max.label',
};

function isDisableOnlyEffortToggle(
  model: EffortCapableModel,
  efforts: readonly ReasoningEffortLevel[],
): boolean {
  const supportsDisabled =
    model.supports_disabled === true || model.supportsDisabled === true;
  return (
    supportsDisabled &&
    efforts.length > 0 &&
    efforts.every((effort) => effort === 'none')
  );
}

function formatLocalizedEffortLabel(
  effort: ReasoningEffortLevel,
  t: I18nService['get'],
): string {
  return t(EFFORT_LABEL_KEYS[effort]);
}

type ModelOptionsCapableModel = EffortCapableModel & ContextWindowCapableModel;

interface ModelOptionChoice<T> {
  key: string;
  value: T;
  label: string;
}

interface ModelOptionRow {
  key: string;
  label: string;
  /** Leading icon shown before the label, matching the model-list footer. */
  // モデル一覧のフッターと同じ、ラベルの前に表示するアイコン。
  icon?: string;
  valueLabel: string;
  description?: string;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  move: (direction: -1 | 1) => void;
}

/** One icon-prefixed setting shown in the model list footer. */
// モデル一覧のフッターに、アイコンを添えて表示する設定1件。
interface FocusedSettingsSegment {
  icon: string;
  /** Defaults to the success color the settings icons share. */
  // 既定では他の設定アイコンと共通の成功色を使う。
  iconColor?: string;
  label: string;
}

/**
 * Footer hint for the focused model in the model list: icon-prefixed settings
 * only. The "use /effort to change …" line that used to ride along here moved
 * out — the arrow keys now say what they do in the dialog's shortcut row.
 */
// 選択中のモデルについて、フッターにはアイコン付きの設定だけを示す。
// 以前の /effort を使った変更案内は外し、矢印でできることを画面のキー操作欄に示す。
type FocusedModelSettingsHint = FocusedSettingsSegment[];

type ModelOptionsEffortSelection =
  | ReasoningEffortLevel
  | 'ultracode'
  | undefined;

interface ModelOptionsSelectorProps {
  model: ModelOptionsCapableModel;
  currentReasoningEffort?: ReasoningEffortLevel;
  currentUltracode?: boolean;
  ultracodeAvailable?: boolean;
  currentContextWindow?: number;
  initialFocusKey?: string;
  onSelect: (
    reasoningEffort: ReasoningEffortLevel | undefined,
    contextWindow: number | undefined,
    ultracode?: boolean,
  ) => void | Promise<void>;
  onCancel: () => void;
}

function wrapOptionIndex(current: number, direction: -1 | 1, length: number) {
  return (current + direction + length) % length;
}

export function ModelOptionsSelector({
  model,
  currentReasoningEffort,
  currentUltracode = false,
  ultracodeAvailable = false,
  currentContextWindow,
  initialFocusKey,
  onSelect,
  onCancel,
}: ModelOptionsSelectorProps): React.JSX.Element {
  const i18n = useI18nService();
  const getUiText = i18n.get;
  const efforts = useMemo(() => getOrderedModelEfforts(model), [model]);
  const contextWindows = useMemo(() => getModelContextWindows(model), [model]);
  const hasEffortOptions = efforts.length > 0;
  const supportsUltracode = ultracodeAvailable && efforts.includes('xhigh');
  const hasContextWindowOptions = contextWindows.length > 1;
  const disableOnlyEffortToggle = isDisableOnlyEffortToggle(model, efforts);
  const defaultEffort = getDefaultReasoningEffort(model);
  const defaultContextWindow = getEffectiveDefaultContextWindow(model);

  const effortChoices = useMemo<
    Array<ModelOptionChoice<ModelOptionsEffortSelection>>
  >(
    () =>
      hasEffortOptions
        ? [
            {
              key: 'default',
              value: undefined,
              label: disableOnlyEffortToggle
                ? getUiText(
                    model.source === 'custom'
                      ? 'models.local.providerDefault'
                      : 'models.options.enabledDefault',
                  )
                : defaultEffort !== undefined
                  ? `${formatLocalizedEffortLabel(defaultEffort, getUiText)} (${getUiText('models.options.default')})`
                  : getUiText('models.options.default'),
            },
            ...efforts.map((effort) => ({
              key: effort,
              value: effort,
              label:
                disableOnlyEffortToggle && effort === 'none'
                  ? getUiText('models.options.disabled')
                  : formatLocalizedEffortLabel(effort, getUiText),
            })),
            ...(supportsUltracode
              ? [
                  {
                    key: 'ultracode',
                    value: 'ultracode' as const,
                    label: 'Ultracode',
                  },
                ]
              : []),
          ]
        : [],
    [
      defaultEffort,
      disableOnlyEffortToggle,
      efforts,
      hasEffortOptions,
      supportsUltracode,
      getUiText,
      model.source,
    ],
  );

  const contextWindowChoices = useMemo<
    Array<ModelOptionChoice<number | undefined>>
  >(
    () =>
      hasContextWindowOptions
        ? [
            {
              key: 'default',
              value: undefined,
              label:
                defaultContextWindow !== undefined
                  ? formatContextWindowValueLabel(defaultContextWindow)
                  : getUiText('models.options.defaultLower'),
            },
            ...contextWindows
              .filter((value) => value !== defaultContextWindow)
              .map((value) => ({
                key: String(value),
                value,
                label: formatContextWindowValueLabel(value),
              })),
          ]
        : [],
    [contextWindows, defaultContextWindow, hasContextWindowOptions, getUiText],
  );

  const [selectedEffortIndex, setSelectedEffortIndex] = useState(() =>
    Math.max(
      0,
      effortChoices.findIndex(
        (choice) =>
          choice.value ===
          (currentUltracode && supportsUltracode
            ? 'ultracode'
            : currentReasoningEffort),
      ),
    ),
  );
  const [selectedContextWindowIndex, setSelectedContextWindowIndex] = useState(
    () =>
      Math.max(
        0,
        contextWindowChoices.findIndex(
          (choice) => choice.value === currentContextWindow,
        ),
      ),
  );
  // Track explicit effort selection, even when it returns to the same value.
  // 推論強度を明示的に選択したことを、元と同じ値に戻った場合も記録する。
  const [effortTouched, setEffortTouched] = useState(false);

  const moveEffort = useCallback(
    (direction: -1 | 1) => {
      if (effortChoices.length === 0) return;
      setEffortTouched(true);
      setSelectedEffortIndex((current) =>
        wrapOptionIndex(current, direction, effortChoices.length),
      );
    },
    [effortChoices.length],
  );

  const moveContextWindow = useCallback(
    (direction: -1 | 1) => {
      if (contextWindowChoices.length === 0) return;
      setSelectedContextWindowIndex((current) =>
        wrapOptionIndex(current, direction, contextWindowChoices.length),
      );
    },
    [contextWindowChoices.length],
  );

  const rows = useMemo<ModelOptionRow[]>(() => {
    const nextRows: ModelOptionRow[] = [];
    const noop = () => {};
    const contextWindowDescription = getUiText(
      model.context_window_is_estimate
        ? 'models.local.budgetDescription'
        : 'models.options.contextDescription',
    );
    // Wording adapts to the control: on/off toggle vs graded effort levels.
    // オン・オフの選択か、推論強度を段階的に選ぶかに合わせて説明文を変える。
    const effortDescription =
      model.source === 'custom' && !hasEffortOptions
        ? getUiText('models.local.thinkingUnknown')
        : disableOnlyEffortToggle
          ? getUiText('models.options.effortToggleDescription')
          : getUiText('models.options.effortDescription');

    // Context Window — always shown. Falls back to the model's default value,
    // non-switchable, when there is nothing to choose from.
    // コンテキストウィンドウは常に表示する。
    // 選択肢がなければモデルの既定値を表示し、切り替えはできない。
    const selectedContextWindow =
      contextWindowChoices[selectedContextWindowIndex];
    if (selectedContextWindow) {
      nextRows.push({
        key: 'context-window',
        label: getUiText('models.options.context'),
        icon: figures.contextWindow,
        valueLabel: selectedContextWindow.label,
        description: contextWindowDescription,
        canMoveLeft: contextWindowChoices.length > 1,
        canMoveRight: contextWindowChoices.length > 1,
        move: moveContextWindow,
      });
    } else {
      nextRows.push({
        key: 'context-window',
        label: getUiText('models.options.context'),
        icon: figures.contextWindow,
        valueLabel:
          defaultContextWindow !== undefined
            ? formatContextWindowValueLabel(defaultContextWindow)
            : getUiText('models.options.default'),
        description: contextWindowDescription,
        canMoveLeft: false,
        canMoveRight: false,
        move: noop,
      });
    }

    // Thinking Effort — always shown. Falls back to "Default", non-switchable.
    // 推論強度は常に表示する。
    // 選択肢がなければ「Default」を表示し、切り替えはできない。
    const selectedEffort = effortChoices[selectedEffortIndex];
    if (selectedEffort) {
      nextRows.push({
        key: 'effort',
        label: getUiText('models.options.effort'),
        icon: figures.thinkingEffort,
        valueLabel: selectedEffort.label,
        description:
          selectedEffort.value === 'ultracode'
            ? getUiText('models.options.ultracodeDescription')
            : effortDescription,
        canMoveLeft: effortChoices.length > 1,
        canMoveRight: effortChoices.length > 1,
        move: moveEffort,
      });
    } else {
      nextRows.push({
        key: 'effort',
        label: getUiText('models.options.effort'),
        icon: figures.thinkingEffort,
        valueLabel: getUiText('models.options.default'),
        description: effortDescription,
        canMoveLeft: false,
        canMoveRight: false,
        move: noop,
      });
    }

    return nextRows;
  }, [
    contextWindowChoices,
    defaultContextWindow,
    disableOnlyEffortToggle,
    hasEffortOptions,
    model,
    moveContextWindow,
    moveEffort,
    selectedContextWindowIndex,
    selectedEffortIndex,
    effortChoices,
    getUiText,
  ]);
  const optionValueWidth = useMemo(() => {
    const labels = [
      // Fallback value used for non-provided rows.
      // 対応する値が指定されていない行に表示する既定値。
      getUiText('models.options.default'),
      ...contextWindowChoices.map((choice) => choice.label),
      ...effortChoices.map((choice) => choice.label),
    ];
    return Math.max(1, ...labels.map((label) => getCachedStringWidth(label)));
  }, [contextWindowChoices, effortChoices, getUiText]);
  // Column width for titles so the inline descriptions line up across rows.
  // 各行で説明の開始位置をそろえるための見出し欄の幅。
  const labelColumnWidth = useMemo(
    () =>
      Math.max(1, ...rows.map((row) => getCachedStringWidth(row.label))) + 2,
    [rows],
  );
  const selectionSummary = useMemo(
    () =>
      [...rows]
        .sort((left, right) => {
          const summaryOrder: Record<string, number> = {
            'context-window': 0,
            effort: 1,
          };
          return (
            (summaryOrder[left.key] ?? 100) - (summaryOrder[right.key] ?? 100)
          );
        })
        .map((row) => ({
          key: row.key,
          icon: row.icon,
          // Icon-bearing rows show "<icon> <value>"; others keep their label.
          // アイコン付きの行はアイコンの後に値を表示し、その他の行はラベルを残す。
          text: row.icon ? row.valueLabel : `${row.label}: ${row.valueLabel}`,
        })),
    [rows],
  );
  const [selectedRowIndex, setSelectedRowIndex] = useState(() => {
    if (!initialFocusKey) return 0;
    const index = rows.findIndex((row) => row.key === initialFocusKey);
    return Math.max(0, index);
  });

  useEffect(() => {
    setSelectedRowIndex((current) =>
      rows.length === 0 ? 0 : Math.min(current, rows.length - 1),
    );
  }, [rows.length]);

  const submit = useCallback(() => {
    const effort = hasEffortOptions
      ? effortChoices[selectedEffortIndex]?.value
      : undefined;
    void onSelect(
      effort === 'ultracode' ? 'xhigh' : effort,
      hasContextWindowOptions
        ? contextWindowChoices[selectedContextWindowIndex]?.value
        : undefined,
      effortTouched
        ? effort === 'ultracode'
        : currentUltracode && supportsUltracode
          ? true
          : undefined,
    );
  }, [
    contextWindowChoices,
    currentUltracode,
    effortChoices,
    effortTouched,
    hasContextWindowOptions,
    hasEffortOptions,
    onSelect,
    selectedContextWindowIndex,
    selectedEffortIndex,
    supportsUltracode,
  ]);

  const focusHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'dialog:navigate:up': () => {
        if (rows.length === 0) return true;
        setSelectedRowIndex(
          (current) => (current - 1 + rows.length) % rows.length,
        );
        return true;
      },
      'dialog:navigate:down': () => {
        if (rows.length === 0) return true;
        setSelectedRowIndex((current) => (current + 1) % rows.length);
        return true;
      },
      'dialog:navigate:left': () => {
        rows[selectedRowIndex]?.move(-1);
        return true;
      },
      'dialog:navigate:right': () => {
        rows[selectedRowIndex]?.move(1);
        return true;
      },
      'dialog:confirm': () => {
        submit();
        return true;
      },
    }),
    [rows, selectedRowIndex, submit],
  );
  useRegisterActionHandlers('Dialog', focusHandlers, rows.length > 0);

  return (
    <BaseTabDialog
      title={i18n.get('models.options.title')}
      onClose={onCancel}
      footer={`${i18n.get('models.options.selectHint')} · ${i18n.get(
        'shortcut.arrowSwitch',
      )} · ${i18n.get('models.options.applyHint')} · ${i18n.get('shortcut.back')}`}
    >
      <Box flexDirection="column" minWidth={62}>
        <Box marginBottom={1}>
          <Text color={theme.text.secondary}>
            {i18n.get('models.options.model')}
            <Text color={theme.text.primary}>{model.display_name}</Text>
          </Text>
        </Box>
        <Box flexDirection="column">
          {rows.map((row, index) => {
            const isSelected = index === selectedRowIndex;
            // A row with no movable choices (e.g. a fixed context window, or a
            // default-only effort/fast row) hides its arrows entirely; a blank
            // placeholder keeps the value column aligned with switchable rows.
            // 固定のコンテキストウィンドウや既定値だけの強度・高速モードの行など、次の選択肢に移れないものは矢印を出さない。
            // 空白を残し、切り替え可能な行と値の位置をそろえる。
            const isSwitchable = row.canMoveLeft || row.canMoveRight;
            return (
              <Box key={row.key} flexDirection="column">
                {/* Title line: black label + its description inline; only the
                    focus pointer marks the active row.（見出し行には黒いラベルと説明を横に並べる。どの行が選択されているかはフォーカス位置の記号だけで示す。） */}
                <Box flexDirection="row">
                  <Text
                    color={isSelected ? theme.ui.focus : theme.text.primary}
                  >
                    {isSelected ? '❯ ' : '  '}
                  </Text>
                  <Box width={labelColumnWidth}>
                    <Text color={theme.text.primary}>{row.label}</Text>
                  </Box>
                  {row.description ? (
                    <Text color={theme.text.secondary} dimColor>
                      {row.description}
                    </Text>
                  ) : null}
                </Box>
                {/* Value line below the title — the highlighted part when the
                    row is selected. Switchable rows use triangle controls.（見出しの下に値を置き、選択中はその部分を強調する。切り替え可能な行には操作用の三角記号を置く。） */}
                <Box paddingLeft={4} flexDirection="row" alignItems="center">
                  <Text
                    color={
                      isSelected && row.canMoveLeft
                        ? theme.ui.focus
                        : theme.text.secondary
                    }
                    dimColor={!isSelected || !row.canMoveLeft}
                  >
                    {isSwitchable ? figures.triangleLeft : ' '}
                  </Text>
                  <Box
                    width={optionValueWidth}
                    marginX={1}
                    justifyContent="center"
                  >
                    <Text
                      color={isSelected ? theme.ui.focus : theme.text.primary}
                      bold={isSelected}
                    >
                      {row.valueLabel}
                    </Text>
                  </Box>
                  <Text
                    color={
                      isSelected && row.canMoveRight
                        ? theme.ui.focus
                        : theme.text.secondary
                    }
                    dimColor={!isSelected || !row.canMoveRight}
                  >
                    {isSwitchable ? figures.triangleRight : ' '}
                  </Text>
                </Box>
              </Box>
            );
          })}
          {selectionSummary.length > 0 && (
            <Box marginTop={1}>
              <Text color={theme.text.secondary} dimColor>
                {i18n.get('models.options.selected')}
                {selectionSummary.map((segment, index) => (
                  <Text key={segment.key}>
                    {index > 0 ? (
                      <Text color={theme.text.secondary}>{' · '}</Text>
                    ) : null}
                    {segment.icon ? (
                      <SelectionText bold>{segment.icon} </SelectionText>
                    ) : null}
                    <Text color={theme.text.primary}>{segment.text}</Text>
                  </Text>
                ))}
              </Text>
            </Box>
          )}
        </Box>
      </Box>
    </BaseTabDialog>
  );
}

// Stable no-op callbacks required by SettingsListPanel interface (model
// selection uses onItemToggle; edit/clear are not applicable here).
// SettingsListPanel のインターフェースで必要とされる、何もしない固定のコールバック。
// モデル選択には onItemToggle を使い、編集と消去の操作は使わない。
const noopEditCommit = (
  _key: string,
  _value: string,
  _item: SettingsDialogItem,
) => {};
const noopItemClear = (_key: string, _item: SettingsDialogItem) => {};

/**
 * Interactive model selector matching the original CLI UI layout:
 *
 * ```
 * Model:  [Default]  New  Custom
 *
 *   Available Models:
 *    - Auto        1.00x cost
 *      Smartly select the optimal model, balancing performance and cost
 *    → Ultimate    1.60x cost
 *      Expert-level deep reasoning and thinking with peak output quality
 * ```
 */
// 元の CLI と同じレイアウトでモデルを選ぶ対話画面。
// 表示例ではタブの下にモデル名、コスト倍率、説明を並べ、現在選んでいる行を矢印で示す。
export function ModelSelector({
  config,
  listedModels,
  currentModel,
  currentReasoningEffort,
  currentContextWindow,
  onSelect,
  onClose,
  readModelPreference,
}: ModelSelectorProps): React.JSX.Element {
  const i18n = useI18nService();
  const getUiText = i18n.get;
  const keyMatchers = useKeyMatchers();
  const keyBindingConfig = useKeyBindingConfig();
  const [deleteItem, setDeleteItem] = useState<SettingsDialogItem>();
  const [customWizard, setCustomWizard] = useState(false);
  const [editModel, setEditModel] = useState<CustomProviderModelEdit>();
  const localEditorOpen = customWizard || editModel !== undefined;
  const [preferredCustomKey, setPreferredCustomKey] = useState<string>();
  const [, setAccessRevision] = useState(0);
  const [modelListRevision, refreshModelList] = useReducer(
    (value: number) => value + 1,
    0,
  );
  const providerSettings = config?.getLoadedSettings().merged.providers;
  const { models, customProviderModels, selectableModels } =
    useModelSelectionEntries(config, modelListRevision, listedModels);
  const customAccessAllowed = config?.canUseCustomProviders() === true;
  const canManageCustom =
    config?.getCustomProviderAccessMode() === 'local' && customAccessAllowed;
  // Local Custom Provider entry/edit gates must mirror the save gate in
  // createLocalProviderFromTui, otherwise unentitled accounts reach a save
  // that is always rejected. Until the access check settles the gates stay
  // closed, matching the save gate.
  // ローカルのカスタムプロバイダーの追加と編集には createLocalProviderFromTui で保存するときと同じ権限判定を使う。
  // 権限のないアカウントを必ず失敗する保存画面に進ませないよう、権限の確認が完了するまでは保存処理と同じく操作を許可しない。
  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    void config.ensureCustomProvidersAccess().then(
      () => {
        if (!cancelled) setAccessRevision((revision) => revision + 1);
      },
      () => {
        // Keep manage actions gated if access preparation fails.
        // 利用権限の確認を準備できなかった場合は、管理操作を無効にしておく。
      },
    );
    return () => {
      cancelled = true;
    };
  }, [config]);
  const [searchState, setSearchState] = useState({
    active: false,
    hasQuery: false,
  });
  const searchActive = searchState.active;
  const [rowDrafts, setRowDrafts] = useState<RowDrafts>({});
  const rowDraftsRef = useRef<RowDrafts>({});
  const commitRowDrafts = useCallback((next: RowDrafts) => {
    rowDraftsRef.current = next;
    setRowDrafts(next);
  }, []);
  const [focusedColumn, setFocusedColumn] = useState<'effort' | 'context'>(
    'effort',
  );
  const focusedColumnRef = useRef<'effort' | 'context'>('effort');
  const [focusedModelKey, setFocusedModelKey] = useState<string | undefined>();
  const visibleDrafts = rowDrafts;
  const changedModelCount = Object.keys(visibleDrafts).length;
  const hasChanges = changedModelCount > 0;
  const { stdout } = useStdout();
  const columnLayout: 'full' | 'compact' | 'minimal' = useMemo(() => {
    const width = stdout?.columns ?? 80;
    if (width >= 100) return 'full';
    if (width >= 80) return 'compact';
    return 'minimal';
  }, [stdout?.columns]);

  const refreshActionHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'dialog:escape': () => {
        if (editModel) setEditModel(undefined);
        else if (customWizard) setCustomWizard(false);
        else if (deleteItem) setDeleteItem(undefined);
        else onClose();
        return true;
      },
    }),
    [customWizard, editModel, deleteItem, onClose],
  );
  useRegisterActionHandlers('Dialog', refreshActionHandlers, true);

  const currentModelDisplay =
    models.find((model) => modelMatchesCurrentModel(model, currentModel))
      ?.display_name ??
    currentModel ??
    'Auto';

  /**
   * Rows this picker can adjust inline. Disable-only models are excluded on
   * purpose: their "Enabled" state is spelled `undefined`, which is also how
   * `setModelAndLog` spells "leave it alone", so the inline control could
   * switch such a model off but never back on. They stay read-only here and
   * keep `/effort` as the way to change them.
   */
  // この一覧で直接調整できるモデルを選ぶ。
  // 無効化だけを指定できるモデルでは「有効」を undefined で表すが、setModelAndLog は同じ値を「変更しない」と解釈する。
  // そのまま操作可能にすると無効にした後で元に戻せないため、ここは読み取り専用にし、変更には引き続き /effort を使う。
  const rowEfforts = useCallback(
    (model: ModelEntry): ReasoningEffortLevel[] => {
      const efforts = getOrderedModelEfforts(model as EffortCapableModel);
      // One level is a fact, not a choice: no arrows, and the focused-row hint
      // keeps reporting it the way it always has.
      // 段階が1つだけなら切り替えの余地がないため、矢印を表示せず、選択中の行のヒントにはこれまでどおりその値を示す。
      if (efforts.length <= 1) return [];
      if (isDisableOnlyEffortToggle(model as EffortCapableModel, efforts)) {
        return [];
      }
      return efforts;
    },
    [],
  );

  /**
   * Context tiers this row can cycle. `getModelContextWindows` already returns
   * an empty list when the context-window feature gate is off, so this single
   * check covers both a gated-off build and a model with one fixed tier.
   */
  // この行で切り替えられるコンテキストウィンドウの選択肢。
  // 機能が無効なら getModelContextWindows は空配列を返すので、1つの判定で機能が無効な場合と固定の1種類しかない場合を扱える。
  const rowContextWindows = useCallback((model: ModelEntry): number[] => {
    const windows = getModelContextWindows(model);
    // One tier is a fact, not a choice — and the helper already returns [] when
    // the context-window feature gate is off, so this covers both.
    // 使えるサイズが1つなら切り替え操作は不要。
    // 機能が無効な場合もヘルパーが空配列を返すので、同じ条件で扱える。
    if (windows.length <= 1) return [];
    // Sorted because the server's order is not guaranteed: the
    // `available_context_windows` path runs through `normalizeContextWindows`,
    // which dedupes but never sorts, so a payload of [1M, 128K, 200K] would
    // make Left/Right jump around and clamp at the wrong ends.
    // サーバーから届く順序は保証されないので並べ替える。
    // available_context_windows を処理する normalizeContextWindows は重複だけを除き、順序は変えない。
    // たとえば 1M、128K、200K の順だと、左右キーで飛び飛びに移動し、意図しない端で止まってしまう。
    return [...windows].sort((a, b) => a - b);
  }, []);

  /**
   * What a row shows before the user touches it: the active model's live value,
   * else what is stored for that model, else the model's own default. A draft
   * that lands back here is no draft at all.
   */
  // 変更前に行が表示する値は、使用中のモデルなら現在値、次にモデル別の保存値、それもなければモデルの既定値。
  // この値に戻した時点で下書きの変更を取り消す。
  const resolveBaselineEffort = useCallback(
    (model: ModelEntry): ReasoningEffortLevel | undefined => {
      const efforts = rowEfforts(model);
      if (efforts.length === 0) return undefined;
      const isCurrent = modelMatchesCurrentModel(model, currentModel);
      // The active model's live value beats anything stored on disk.
      // 使用中のモデルでは、ディスクの保存値より現在の実行値を優先する。
      if (isCurrent && currentReasoningEffort !== undefined) {
        return efforts.includes(currentReasoningEffort)
          ? currentReasoningEffort
          : getDefaultReasoningEffort(model);
      }
      const stored = readModelPreference?.(model.key)?.effort;
      if (stored !== undefined && efforts.includes(stored)) return stored;
      return getDefaultReasoningEffort(model);
    },
    [currentModel, currentReasoningEffort, readModelPreference, rowEfforts],
  );

  const resolveBaselineContextWindow = useCallback(
    (model: ModelEntry): number | undefined => {
      const windows = rowContextWindows(model);
      if (windows.length === 0) return undefined;
      const isCurrent = modelMatchesCurrentModel(model, currentModel);
      if (isCurrent && currentContextWindow !== undefined) {
        return windows.includes(currentContextWindow)
          ? currentContextWindow
          : getEffectiveDefaultContextWindow(model);
      }
      const stored = readModelPreference?.(model.key)?.contextWindow;
      if (stored !== undefined && windows.includes(stored)) return stored;
      // `getEffectiveDefaultContextWindow` hands back `default_context_window`
      // verbatim, without checking it against the tier list. Left alone, a
      // model advertising tiers [128K, 200K, 1M] with a 256K default would
      // display 256K and then *shrink* to 200K on the first Right press. Snap
      // onto a real tier so every rendered value is one the arrows can walk.
      // getEffectiveDefaultContextWindow は default_context_window が選択肢に含まれるか調べずに返す。
      // たとえば候補が128K、200K、1Mなのに既定値が256Kだと、右キーなのに最初の操作で200Kへ縮んでしまう。
      // 実在する候補に合わせ、表示するすべての値に矢印で移動できるようにする。
      const fallback = getEffectiveDefaultContextWindow(model);
      if (fallback === undefined) return undefined;
      if (windows.includes(fallback)) return fallback;
      return windows.reduce((best, tier) =>
        Math.abs(tier - fallback) < Math.abs(best - fallback) ? tier : best,
      );
    },
    [
      currentContextWindow,
      currentModel,
      readModelPreference,
      rowContextWindows,
    ],
  );

  /**
   * What a row displays and Enter applies: its draft if any, else its baseline.
   * Key handlers pass `rowDraftsRef.current`, which can be ahead of the render.
   */
  // 行に表示し、Enter で適用する値。
  // 編集中なら下書き、それ以外なら変更前の値を使う。
  // キー処理は描画より先に更新され得る rowDraftsRef.current を渡す。
  const resolveRowEffort = useCallback(
    (
      model: ModelEntry,
      drafts: RowDrafts = rowDrafts,
    ): ReasoningEffortLevel | undefined =>
      rowEfforts(model).length === 0
        ? undefined
        : (drafts[model.key]?.effort ?? resolveBaselineEffort(model)),
    [resolveBaselineEffort, rowDrafts, rowEfforts],
  );

  const resolveRowContextWindow = useCallback(
    (model: ModelEntry, drafts: RowDrafts = rowDrafts): number | undefined =>
      rowContextWindows(model).length === 0
        ? undefined
        : (drafts[model.key]?.contextWindow ??
          resolveBaselineContextWindow(model)),
    [resolveBaselineContextWindow, rowContextWindows, rowDrafts],
  );

  /**
   * Step the focused column of `model` by one notch, clamped at both ends.
   *
   * Clamped rather than wrapping: wrapping from the cheapest effort straight to
   * `max` on one keypress is an expensive surprise.
   *
   * Returns true whenever the key belonged to this list — including when the
   * row has nothing to step. Declining would let the arrow fall through to the
   * dialog and switch tabs, which is exactly the surprise this consumes.
   */
  // フォーカス中の列を1段階だけ切り替え、両端で止める。
  // 最も安い設定から1回で最大まで回り込むのを防ぐ。
  // 動かせる値がなくても、一覧に属するキーは処理済みとして true を返す。
  // そうしないと、矢印が親画面に伝わってタブまで切り替わってしまう。
  const stepFocusedColumn = useCallback(
    (modelKey: string, delta: number): boolean => {
      const model = selectableModels.find((m) => m.key === modelKey);
      if (!model) return true;
      // An unavailable model can never be applied, so a draft on it is dead
      // state. Still consume the key, or it would fall through to the dialog.
      // 利用できないモデルには適用できる変更がないので、下書きを作らない。
      // 矢印が親画面まで伝わらないよう、キー自体は処理済みにする。
      if (model.enable === false) return true;
      const efforts = rowEfforts(model);
      const windows = rowContextWindows(model);
      // Read the refs, not the state: Space and an arrow, or two arrows, can
      // arrive in one stdin chunk before React commits the first of them.
      // Space と矢印、または2回の矢印入力が同じ標準入力のまとまりで届き、最初の更新を React が反映する前に次を処理することがある。
      // 最新の値を読むため ref を参照する。
      const column = resolveActiveColumn(
        efforts,
        windows,
        focusedColumnRef.current,
      );
      if (!column) return true;
      const drafts = rowDraftsRef.current;
      const draft: RowDraft = { ...drafts[model.key] };

      // Landing back on the baseline undoes the edit instead of recording a
      // "change" to the value the row already had — Enter would otherwise
      // write a preference for an edit the user took back.
      // 編集前の値に戻したら下書きを取り消す。
      // 変更として残すと、取り消したはずのモデル別の設定が Enter で保存されてしまう。
      if (column === 'effort') {
        const next = stepValue(efforts, resolveRowEffort(model, drafts), delta);
        if (next === undefined) return true;
        if (next === resolveBaselineEffort(model)) {
          delete draft.effort;
        } else {
          draft.effort = next;
        }
      } else {
        const next = stepValue(
          windows,
          resolveRowContextWindow(model, drafts),
          delta,
        );
        if (next === undefined) return true;
        if (next === resolveBaselineContextWindow(model)) {
          delete draft.contextWindow;
        } else {
          draft.contextWindow = next;
        }
      }

      const nextDrafts: RowDrafts = { ...drafts };
      if (draft.effort === undefined && draft.contextWindow === undefined) {
        delete nextDrafts[model.key];
      } else {
        nextDrafts[model.key] = draft;
      }
      commitRowDrafts(nextDrafts);
      return true;
    },
    [
      commitRowDrafts,
      selectableModels,
      resolveBaselineContextWindow,
      resolveBaselineEffort,
      resolveRowContextWindow,
      resolveRowEffort,
      rowContextWindows,
      rowEfforts,
    ],
  );

  /**
   * Move the arrows to the other column, if that would actually change which
   * column they drive.
   *
   * The guard matters because the switch is otherwise invisible: pressing Space
   * on a row with only one adjustable column does nothing on screen but still
   * flips the state, so the *next* two-column row the user scrolls to would
   * come up driving a different column than the one they last saw.
   */
  // 矢印の操作先が実際に変わる場合だけ、もう一方の列に移す。
  // 調整できる列が1つだけの行で Space を押して内部状態だけを変えると、次に2列ある行に移動した際、最後に見たものとは別の列が予期せず選ばれてしまう。
  const toggleFocusedColumn = useCallback(
    (model: ModelEntry | undefined): boolean => {
      if (!model) return true;
      const efforts = rowEfforts(model);
      const windows = rowContextWindows(model);
      if (efforts.length === 0 || windows.length === 0) return true;
      const next = focusedColumnRef.current === 'effort' ? 'context' : 'effort';
      focusedColumnRef.current = next;
      setFocusedColumn(next);
      return true;
    },
    [rowContextWindows, rowEfforts],
  );

  /**
   * Drop draft fields that the current local configuration no longer supports or that now
   * match the row's baseline, and whole drafts for models that disappeared or
   * became unavailable. Otherwise an edit made before a background refresh
   * could be written back as a value `setModelPreference` rejects, or saved for
   * a model the user can no longer pick.
   */
  // 現在の設定で使えなくなった値や、変更前の値と一致したものを下書きから除く。
  // 消えたモデルや利用できなくなったモデルの下書きも破棄する。
  // 背景で更新された後に setModelPreference が拒否する値を書き戻したり、もう選べないモデルの設定を保存したりするのを防ぐ。
  useEffect(() => {
    const prev = rowDraftsRef.current;
    const keys = Object.keys(prev);
    if (keys.length === 0) return;
    let changed = false;
    const next: RowDrafts = {};
    for (const key of keys) {
      const model = selectableModels.find((m) => m.key === key);
      if (!model || model.enable === false) {
        changed = true;
        continue;
      }
      const draft = prev[key];
      const effort =
        draft.effort !== undefined &&
        rowEfforts(model).includes(draft.effort) &&
        draft.effort !== resolveBaselineEffort(model)
          ? draft.effort
          : undefined;
      const contextWindow =
        draft.contextWindow !== undefined &&
        rowContextWindows(model).includes(draft.contextWindow) &&
        draft.contextWindow !== resolveBaselineContextWindow(model)
          ? draft.contextWindow
          : undefined;
      if (effort !== draft.effort || contextWindow !== draft.contextWindow) {
        changed = true;
      }
      if (effort === undefined && contextWindow === undefined) continue;
      next[key] = {
        ...(effort !== undefined ? { effort } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    }
    if (changed) commitRowDrafts(next);
  }, [
    commitRowDrafts,
    selectableModels,
    resolveBaselineContextWindow,
    resolveBaselineEffort,
    rowContextWindows,
    rowEfforts,
  ]);

  const getFocusedModelSettingsHint = useCallback(
    (model: ModelEntry): FocusedModelSettingsHint | undefined => {
      const isCurrentModel = modelMatchesCurrentModel(model, currentModel);
      const segments: FocusedSettingsSegment[] = [];

      // Leads the line: it is the one segment that changes while the user
      // works, and the line truncates from the end. It also stands on its own —
      // a row whose effort and context both sit in the columns often has
      // nothing else to report.
      // 操作中に変わるのはこの項目だけなので、末尾が切り詰められても見えるように先頭に置く。
      // 強度とコンテキストの両方を列内に表示する行では、これが唯一の補足となる場合もある。
      if (changedModelCount > 0) {
        segments.push({
          icon: figures.modified,
          iconColor: theme.status.warning,
          label: getUiText('models.inline.changedCount', {
            count: changedModelCount,
          }),
        });
      }

      if (model.context_window_is_estimate)
        segments.push({
          icon: figures.contextWindow,
          label: getUiText('models.local.budgetValue', {
            value: formatContextWindowValueLabel(model.max_input_tokens),
          }),
        });
      if (model.source === 'custom' && getModelEfforts(model).length === 0)
        segments.push({
          icon: figures.thinkingEffort,
          label: getUiText('models.local.thinkingUnknown'),
        });
      // Effort and the context tier are columns on the row now, so the hint
      // stops repeating them — but only where the row actually shows them. A
      // fixed single-tier model, or the narrow layout that drops the column,
      // still reports the value here rather than losing it.
      // 強度とコンテキストウィンドウを値の列に表示する行では、ヒントで繰り返さない。
      // 固定サイズ1つのモデルや、狭い端末で列を省いた場合は、値が見えなくならないようここで表示する。
      const contextAdjustable = rowContextWindows(model).length > 0;
      const contextShownInRow = contextAdjustable && columnLayout !== 'minimal';
      if (!contextShownInRow) {
        // An adjustable row resolves through the draft first. Reading the live
        // prop ahead of it would freeze this line at the model's current value
        // while Space+Right silently moved the draft underneath — and Enter
        // would then apply a tier the user never saw.
        // 直接調整できる行は先に下書きの値を読む。
        // 現在の実行値を優先すると、この表示が変わらないまま Space と右キーで下書きだけが進み、ユーザーが確認できない値を Enter で適用してしまう。
        const contextWindow = contextAdjustable
          ? resolveRowContextWindow(model)
          : isCurrentModel && currentContextWindow !== undefined
            ? currentContextWindow
            : (resolveRowContextWindow(model) ??
              getEffectiveDefaultContextWindow(model));
        if (contextWindow !== undefined) {
          segments.push({
            icon: figures.contextWindow,
            label: getUiText('models.options.contextSummary', {
              value: formatContextWindowValueLabel(contextWindow),
            }),
          });
        }
      }

      const efforts = getModelEfforts(model);
      const effortShownInRow = rowEfforts(model).length > 0;
      if (efforts.length > 0 && !effortShownInRow) {
        const effortModel = model as EffortCapableModel;
        let effortValue: string | undefined;
        if (isDisableOnlyEffortToggle(effortModel, efforts)) {
          const explicitDefault =
            effortModel.default_effort ?? effortModel.defaultEffort;
          const disabled =
            (isCurrentModel && currentReasoningEffort === 'none') ||
            explicitDefault === 'none';
          effortValue = disabled
            ? getUiText('models.options.disabled')
            : getUiText('models.options.enabled');
        } else if (
          isCurrentModel &&
          currentReasoningEffort &&
          supportsCurrentReasoningEffort(model, currentReasoningEffort)
        ) {
          effortValue = formatLocalizedEffortLabel(
            currentReasoningEffort,
            getUiText,
          );
        } else {
          const effort = getDefaultReasoningEffort(model);
          if (effort)
            effortValue = formatLocalizedEffortLabel(effort, getUiText);
        }
        if (effortValue !== undefined) {
          segments.push({
            icon: figures.thinkingEffort,
            label: getUiText('models.options.effortSummary', {
              value: effortValue,
            }),
          });
        }
      }

      // Vision is a capability, not a setting, but this is the only place it
      // can report now that it no longer rides in the name column.
      // 画像対応は設定項目ではなくモデルの能力を示す。
      // 名前の列から外したため、ここが唯一の表示箇所になる。
      if (model.is_vl) {
        segments.push({
          icon: figures.vision,
          label: getUiText('models.tag.vision'),
        });
      }

      return segments.length > 0 ? segments : undefined;
    },
    [
      changedModelCount,
      columnLayout,
      currentContextWindow,
      currentModel,
      currentReasoningEffort,
      resolveRowContextWindow,
      rowContextWindows,
      rowEfforts,
      getUiText,
    ],
  );

  /**
   * Which keys act on the focused row, named only where they do something.
   *
   * Lives here rather than in the row footer because it belongs in the dialog's
   * shortcut line with the other keys. It has to read `focusedColumn`: the
   * arrows drive whichever column has focus, and a hint that always claimed
   * "effort" went stale the moment Space moved it.
   */
  // 選択中の行で実際に動作するキーを、他のショートカットと同じ欄に表示する。
  // 矢印の対象は focusedColumn を参照する。
  // 常に強度の変更と案内すると、Space でコンテキスト列に移った時点で説明が食い違う。
  const getFocusedRowKeyHint = useCallback(
    (model: ModelEntry): string | undefined => {
      // An unavailable model can't be selected, so nothing it drafts matters.
      // 利用できないモデルは選べないので、下書きにしても適用できない。
      if (model.enable === false) return undefined;
      const efforts = rowEfforts(model);
      const windows = rowContextWindows(model);
      const activeColumn = resolveActiveColumn(efforts, windows, focusedColumn);
      if (!activeColumn) return undefined;

      const keys = `${figures.arrowLeft}${figures.arrowRight}`;
      const parts = [
        activeColumn === 'effort'
          ? getUiText('models.inline.effortKey', { keys })
          : getUiText('models.inline.contextKeyOnly', { keys }),
      ];
      // Space only has somewhere to go when the row has both columns.
      // Space で操作対象の列を切り替えられるのは、両方の列がある行だけ。
      if (efforts.length > 0 && windows.length > 0) {
        parts.push(
          activeColumn === 'effort'
            ? getUiText('models.inline.contextKey')
            : getUiText('models.inline.effortKeySwitch'),
        );
      }
      return parts.join(' · ');
    },
    [focusedColumn, rowContextWindows, rowEfforts, getUiText],
  );

  /**
   * The one guarded way to apply a model from this dialog. Enter (persist) and
   * `s` (this session only) differ solely in `persist`, so the availability
   * rules can never drift between them.
   *
   * Returns whether the model was applied.
   */
  // この画面からモデルを適用する処理を一箇所にまとめる。
  // Enter で保存する場合と s でこのセッションだけに適用する場合は persist だけが異なり、使用可否の判定は共通。
  // 適用できたかどうかを返す。
  const applyModel = useCallback(
    (modelKey: string, options?: { persist?: boolean }) => {
      const selectedModel = selectableModels.find(
        (model) => model.key === modelKey,
      );
      if (selectedModel?.enable === false) {
        return false;
      }
      const resolvedKey = selectedModel?.key ?? modelKey;
      // Read the ref: Right and Enter can arrive in one stdin chunk, and Enter
      // must apply the step that came first. An absent draft sends `undefined`,
      // which setModelAndLog reads as "leave the stored preference alone".
      // 右キーと Enter が標準入力の同じまとまりに含まれても、先の入力で変えた値を Enter で適用できるよう ref から読む。
      // 下書きがない場合に渡す undefined は、setModelAndLog に保存済みの値を保持するよう伝える。
      const drafts = rowDraftsRef.current;
      const draft = drafts[resolvedKey];
      const effort = draft?.effort;
      const contextWindow = draft?.contextWindow;
      const selectOptions = buildSelectOptions(drafts, resolvedKey, options);
      // Only pass the options bag when it carries something, so a plain Enter
      // keeps calling onSelect exactly as it always has.
      // 追加オプションに値があるときだけ渡し、通常の Enter では従来と同じ引数で onSelect を呼ぶ。
      if (selectOptions) {
        onSelect(resolvedKey, effort, contextWindow, selectOptions);
      } else {
        onSelect(resolvedKey, effort, contextWindow);
      }
      onClose();
      return true;
    },
    [selectableModels, onSelect, onClose],
  );

  const handleItemToggle = useCallback(
    (key: string, _item: SettingsDialogItem) => {
      if (key === ADD_CUSTOM_MODEL_KEY) {
        setPreferredCustomKey(key);
        setCustomWizard(true);
      } else applyModel(key);
    },
    [applyModel],
  );

  /**
   * The model list's bare-letter shortcuts are scoped to the list so printable
   * input continues to belong to the search field while it is open.
   */
  // 検索欄が開いている間の文字入力を妨げないよう、修飾キーなしのモデル操作は一覧内でのみ扱う。
  const handleModelListKeyPress = useCallback(
    (key: Key, currentItem: SettingsDialogItem | undefined): boolean => {
      if (
        // A paste arrives as one key whose sequence is the pasted text, so
        // pasting the single letter "s" would otherwise switch models.
        // 貼り付けでは文字列全体が1回のキーイベントの sequence に入る。
        // 貼り付けを区別しないと、「s」を1文字貼り付けただけでモデルが切り替わってしまう。
        key.name === 'paste'
      ) {
        return false;
      }
      if (canManageCustom && keyMatchers[Command.MODEL_ADD](key)) {
        setPreferredCustomKey(currentItem?.key);
        setCustomWizard(true);
        return true;
      }
      if (
        canManageCustom &&
        currentItem &&
        customProviderModels.some((model) => model.key === currentItem.key) &&
        keyMatchers[Command.MODEL_DELETE](key)
      ) {
        setDeleteItem(currentItem);
        return true;
      }
      if (
        config &&
        customAccessAllowed &&
        currentItem &&
        keyMatchers[Command.MODEL_EDIT](key)
      ) {
        const editable = getLocalModelEdit(config, currentItem.key);
        if (editable) {
          setPreferredCustomKey(currentItem.key);
          setEditModel(editable);
        }
        return true;
      }
      if (key.ctrl || key.alt || key.cmd) return false;
      // Left/Right adjust the focused column of the focused row. They only
      // reach here when the filter is closed: SettingsListPanel consumes them
      // while it is open so they can never leak into tab navigation.
      // 左右キーで、選択行のうちフォーカス中の列を調整する。
      // 検索欄が開いていれば SettingsListPanel が左右キーを先に受け取るため、タブ移動には伝わらない。
      if (key.name === 'left' || key.name === 'right') {
        if (!currentItem) return true;
        return stepFocusedColumn(currentItem.key, key.name === 'left' ? -1 : 1);
      }
      // Space swaps which column the arrows drive. Printable, so the filter
      // takes it first when open — leaving model names with spaces searchable.
      // Space で矢印の操作対象の列を切り替える。
      // 検索欄が開いている間は通常の文字としてそちらを優先し、空白を含むモデル名も検索できるようにする。
      if (key.name === 'space' || key.sequence === ' ') {
        return toggleFocusedColumn(
          currentItem
            ? selectableModels.find((m) => m.key === currentItem.key)
            : undefined,
        );
      }
      if (
        key.sequence !== 's' ||
        !currentItem ||
        currentItem.key === ADD_CUSTOM_MODEL_KEY
      ) {
        return false;
      }
      return applyModel(currentItem.key, { persist: false });
    },
    [
      config,
      customAccessAllowed,
      canManageCustom,
      customProviderModels,
      keyMatchers,
      applyModel,
      selectableModels,
      stepFocusedColumn,
      toggleFocusedColumn,
    ],
  );

  // Previously, navigation commands were disabled on the Custom tab to avoid
  // conflict with CustomTabContent's own keymap. Now that child components
  // register their own Dialog context action handlers (which take priority
  // over BTD's fallback), this is no longer needed — BTD no longer registers
  // navigation up/down/confirm handlers at all.
  // 以前は CustomTabContent のキー割り当てとの競合を避けるため Custom タブで移動操作を無効にしていた。
  // 現在は子が Dialog コンテキストにハンドラーを登録し、BaseTabDialog のフォールバックより先に処理する。
  // BaseTabDialog 自体は上下移動と確定のハンドラーを登録しなくなったので、無効化する必要はなくなった。

  const activeTabHasModels = selectableModels.length > 0;

  // Empty lists still render the panel so the add action remains available.
  // 一覧が空でも追加操作を使えるよう、パネルは表示する。
  const renderModelListPanel = (modelList: ModelEntry[]) => {
    const grouped = false;
    const groupFor = (_model: ModelEntry) => i18n.get('models.local.local');
    const groupCounts = new Map<string, number>();
    if (grouped) {
      for (const model of modelList) {
        const group = groupFor(model);
        groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
      }
    }
    const registryModelsByKey = new Map(
      (config?.getCustomProviderRegistry().getPublicModels() ?? []).map(
        (model) => [model.key, model] as const,
      ),
    );
    const modelIdOf = (model: ModelEntry): string => {
      const registryModel = registryModelsByKey.get(model.key);
      if (registryModel) return registryModel.modelId;
      if (model.source === QODER_PROVIDER_ID) return model.key;
      const separator = model.key.indexOf('/');
      return separator > 0 ? model.key.slice(separator + 1) : model.key;
    };
    const protocolOf = (model: ModelEntry): string => {
      if (model.source === QODER_PROVIDER_ID) return 'Qoder';
      if (model.source === QWEN_SUBSCRIPTION_PROVIDER_ID)
        return 'qwen-subscription';
      const adapter = registryModelsByKey.get(model.key)?.adapter;
      if (adapter === 'openai-responses') return 'openai-responses';
      if (adapter === 'anthropic-compatible') return 'anthropic';
      if (adapter === 'gemini') return 'gemini';
      return 'openai';
    };
    const providerLabelOf = (model: ModelEntry): string | undefined => {
      if (
        model.source === QODER_PROVIDER_ID ||
        model.source === QWEN_SUBSCRIPTION_PROVIDER_ID
      ) {
        return undefined;
      }
      const descriptor = registryModelsByKey.get(model.key);
      const providerId =
        descriptor?.providerId ??
        (model.key.includes('/')
          ? model.key.slice(0, model.key.indexOf('/'))
          : model.source);
      // Manually added custom providers are identified by their generated id;
      // unlike platform presets they do not add a provider tag.
      // 手動で追加したカスタムプロバイダーは生成した ID で識別する。
      // プラットフォームのプリセットと異なり、プロバイダータグは付けない。
      if (providerId.startsWith('custom-')) return undefined;
      return (
        descriptor?.providerDisplayName ?? model.model_provider ?? model.source
      );
    };
    const modelLabelSegments = (model: ModelEntry): SettingsSuffixSegment[] => {
      const id = modelIdOf(model);
      const provider = providerLabelOf(model);
      const segments: SettingsSuffixSegment[] = [
        {
          text: `[${protocolOf(model)}] `,
          color: theme.text.accent,
          bold: true,
        },
      ];
      if (provider) segments.push({ text: `[${provider}] ` });
      segments.push({ text: model.display_name });
      // Platform presets render `[prefix] id` as the label, so the raw id is
      // shown separately even when the display name equals it. Custom models
      // without a provider tag keep the shorter `id` form.
      // プラットフォームのプリセットは接頭辞を付けた ID をラベルに使うため、表示名と元の ID が同じ場合も生の ID を別に表示する。
      // プロバイダータグがないカスタムモデルでは ID だけの短い表示を使う。
      if (id !== model.display_name || provider !== undefined) {
        segments.push({ text: ` (${id})`, color: theme.text.secondary });
      }
      if (modelMatchesCurrentModel(model, currentModel)) {
        segments.push({ text: ' ✓' });
      }
      return segments;
    };
    const modelLabel = (model: ModelEntry): string =>
      modelLabelSegments(model)
        .map((segment) => segment.text)
        .join('');

    // Widths are per rendered list, not global. A single custom-provider model
    // carrying a long "(provider)" suffix used to widen the name column on
    // every other tab too, because the old memo scanned all models at once.
    // Plain functions rather than hooks: this runs during render and more than
    // once per pass, so a hook here would break call order.
    // 幅は表示中の一覧ごとに求める。
    // 以前は全モデルをまとめて調べたため、提供元名が長いカスタムモデルが1つあるだけで、他のタブまで名前欄が広がった。
    // 1回の描画中に複数回呼ばれるので、フックの呼び出し順を崩さないよう通常の関数にする。
    const labelWidth = (() => {
      const natural = Math.max(
        MIN_MODEL_LABEL_WIDTH,
        ...modelList.map((model) => measureRowLabelWidth(modelLabel(model))),
      );
      // Nothing else bounds this: SLP's own terminal cap only applies to
      // left-aligned values, and this panel is right-aligned. A provider name
      // is server-controlled and has no length limit, so cap it here and let
      // SLP's overflow:hidden clip the rest.
      // パネルは値を右寄せにするため、左寄せでのみ効く SettingsListPanel の幅制限では収まらない。
      // 長さ制限のないサーバー提供の名前にはここで上限を付け、残りはパネルのはみ出し非表示で切る。
      const cap = Math.max(
        MIN_MODEL_LABEL_WIDTH,
        Math.floor((stdout?.columns ?? 80) * MODEL_LABEL_WIDTH_RATIO),
      );
      return Math.min(natural, cap);
    })();

    // Sized for the longest label that can actually appear, not a hardcoded
    // guess. The old constant was 8 "for Disabled", but rows never show
    // Disabled — they show effort names, and "Extra High" is 10. Localized:
    // zh-CN levels are one or two CJK characters, so measuring beats guessing.
    // 実際に表示し得る最長の強度名を測る。
    // 以前の固定幅8は表示されない「Disabled」に合わせたもので、「Extra High」は10桁ある。
    // 簡体字中国語では1〜2文字など翻訳によって長さが違うため、実測する。
    const effortLabelWidth = Math.max(
      1,
      ...ORDERED_EFFORT_LEVELS.map((effort) =>
        getCachedStringWidth(formatLocalizedEffortLabel(effort, i18n.get)),
      ),
    );
    // Same treatment for the context tier, so the right caret doesn't slide two
    // columns between a "1M" row and a "200K" row.
    // コンテキストのサイズも同じように幅をそろえ、「1M」と「200K」の行で右の矢印が2桁ずれないようにする。
    const contextLabelWidth = Math.max(
      1,
      ...modelList.flatMap((model) =>
        rowContextWindows(model).map((value) =>
          getCachedStringWidth(formatContextWindowValueLabel(value)),
        ),
      ),
    );

    /** Cells the whole effort group occupies, carets included. */
    // 矢印を含む推論強度欄全体の幅。
    const effortGroupWidth =
      CARET_WIDTH * 2 +
      effortLabelWidth +
      (columnLayout === 'full' ? EFFORT_METER_WIDTH + 1 : 0);

    /**
     * The inline effort / context columns for one row.
     *
     * Multi-segment because only the column the arrows currently drive is
     * highlighted, and a single `suffix` string renders in one color. Widths
     * are padded to a common size so the columns stay flush down the list even
     * though models support different numbers of effort levels.
     */
    // 1行内の推論強度とコンテキストウィンドウの欄。
    // 1つの suffix 文字列では全体が同じ色になるため、複数の部分に分けて現在操作する列だけを強調する。
    // モデルによって選択肢の数が違っても列がそろうよう、共通の幅まで余白を加える。
    const buildColumnSegments = (
      model: ModelEntry,
      isFocused: boolean,
    ): SettingsSuffixSegment[] | undefined => {
      const efforts = rowEfforts(model);
      const windows = rowContextWindows(model);
      if (efforts.length === 0 && windows.length === 0) return undefined;

      const activeColumn = resolveActiveColumn(efforts, windows, focusedColumn);

      const segments: SettingsSuffixSegment[] = [];
      const dim = theme.text.secondary;
      const focus = theme.ui.focus;
      const changedColor = theme.status.warning;
      const draft = visibleDrafts[model.key];

      // One fixed-width slot per row rather than one per column: the narrow
      // layout drops the context column, and a context-only edit still needs a
      // mark. Blank when clean so nothing after it shifts.
      // 変更済みの印は列ごとではなく、行ごとに固定幅を確保する。
      // 狭い画面でコンテキスト欄を省略しても、その値だけを変えたことを示せる。
      // 未変更なら空白にし、その後の列位置を保つ。
      segments.push({
        text: draft ? `${figures.modified} ` : ' '.repeat(MODIFIED_MARK_WIDTH),
        color: changedColor,
      });

      // An unavailable model can't be selected, so a draft on it would never be
      // applied; the search box owns the arrows while it has focus. In both
      // cases the arrows are inert, and a lit caret would be a lie.
      // 使用不可のモデルでは選択ができず、検索欄にフォーカスがあれば矢印は欄内の操作に使う。
      // どちらの場合も行の値は変更できないので、矢印を強調しない。
      const rowEditable = model.enable !== false && !searchActive;

      const caret = (
        column: 'effort' | 'context',
        side: 'left' | 'right',
        canMove: boolean,
      ): SettingsSuffixSegment => {
        const show = isFocused && activeColumn === column;
        const live = show && canMove;
        const glyph = side === 'left' ? figures.arrowLeft : figures.arrowRight;
        // Always CARET_WIDTH cells, lit or not, so the columns do not shift as
        // focus moves down the list.
        // 矢印が強調されているかにかかわらず CARET_WIDTH 桁を確保する。
        // フォーカスを別の行へ移しても列がずれない。
        return {
          text:
            side === 'left'
              ? `${show ? glyph : ' '} `
              : ` ${show ? glyph : ' '}`,
          // Greyed at the end of the range, and not bold either — a bold dim
          // arrow still reads as "press me".
          // 範囲の端では矢印を薄い色にして太字も外し、まだ操作できるように見せない。
          color: live ? focus : dim,
          bold: live,
          dimColor: show && !live,
        };
      };

      if (efforts.length > 0) {
        const effort = resolveRowEffort(model, visibleDrafts);
        const isActive = isFocused && activeColumn === 'effort';
        const changed = draft?.effort !== undefined;
        segments.push(
          caret(
            'effort',
            'left',
            rowEditable && stepValue(efforts, effort, -1) !== undefined,
          ),
        );
        if (columnLayout === 'full') {
          segments.push({
            text: formatEffortMeter(efforts, effort, EFFORT_METER_WIDTH),
            color: changed ? changedColor : isActive ? focus : dim,
          });
          segments.push({ text: ' ', color: dim });
        }
        segments.push({
          text: padRight(
            effort ? formatLocalizedEffortLabel(effort, i18n.get) : '',
            effortLabelWidth,
          ),
          color: changed ? changedColor : isActive ? focus : dim,
          bold: isActive,
        });
        segments.push(
          caret(
            'effort',
            'right',
            rowEditable && stepValue(efforts, effort, 1) !== undefined,
          ),
        );
      } else {
        // Keep the columns aligned for rows with no adjustable effort. Derived
        // from the same parts the branch above renders, so the two can't drift.
        // 推論強度を調整できない行でも列位置をそろえる。
        // 上の分岐で実際に表示する各部分と同じ値から幅を求め、両者のずれを防ぐ。
        segments.push({ text: ' '.repeat(effortGroupWidth) });
      }

      if (columnLayout === 'full' || columnLayout === 'compact') {
        if (windows.length > 0) {
          const contextWindow = resolveRowContextWindow(model, visibleDrafts);
          const isActive = isFocused && activeColumn === 'context';
          const changed = draft?.contextWindow !== undefined;
          segments.push({ text: ' ' });
          segments.push(
            caret(
              'context',
              'left',
              rowEditable &&
                stepValue(windows, contextWindow, -1) !== undefined,
            ),
          );
          segments.push({
            text: `${figures.contextWindow} ${padRight(
              contextWindow === undefined
                ? ''
                : formatContextWindowValueLabel(contextWindow),
              contextLabelWidth,
            )}`,
            color: changed ? changedColor : isActive ? focus : dim,
            bold: isActive,
          });
          segments.push(
            caret(
              'context',
              'right',
              rowEditable && stepValue(windows, contextWindow, 1) !== undefined,
            ),
          );
        }
      }

      return segments;
    };

    const panelItems: SettingsDialogItem[] = modelList.map((model) => {
      const unavailable = model.enable === false;
      const currentModelColor = theme.ui.selection ?? theme.status.success;
      // The active model always carries a check mark after its name, shown
      // regardless of which row currently has keyboard focus (the `❯` pointer
      // is a separate, focus-driven indicator rendered by SettingsListPanel).
      // 使用中のモデルには、キーボードのフォーカス位置にかかわらず名前の後にチェック印を付ける。
      // SettingsListPanel が描く「❯」は、それとは別にフォーカス位置を示す。
      const isCurrentModel = modelMatchesCurrentModel(model, currentModel);

      return {
        key: model.key,
        label: modelLabel(model),
        labelSegments: modelLabelSegments(model),
        labelGradient: isCurrentModel ? theme.ui.selectionGradient : undefined,
        groupLabel: grouped
          ? `${groupFor(model)} (${groupCounts.get(groupFor(model))})`
          : undefined,
        labelColor: isCurrentModel
          ? currentModelColor
          : unavailable
            ? theme.text.secondary
            : undefined,
        type: 'enum' as const,
        suffixSegments: buildColumnSegments(model, false),
        focusedSuffixSegments: buildColumnSegments(model, true),
        displayValue:
          grouped && model.source === 'custom'
            ? (() => {
                const adapter = config
                  ?.getCustomProviderRegistry()
                  .getPublicModels()
                  .find((entry) => entry.key === model.key)?.adapter;
                return adapter === 'openai-responses'
                  ? 'Responses'
                  : adapter === 'anthropic-compatible'
                    ? 'Anthropic'
                    : adapter === 'gemini'
                      ? 'Gemini'
                      : 'Chat';
              })()
            : '',
        highlightValueOnFocus: false,
        isGreyedOut: unavailable,
      };
    });

    if (canManageCustom)
      panelItems.unshift({
        key: ADD_CUSTOM_MODEL_KEY,
        label: i18n.get('models.local.add'),
        displayValue: '',
        type: 'enum',
      });

    return (
      <Box flexDirection="column">
        <SettingsListPanel
          selectionColor={theme.ui.selection ?? theme.status.success}
          selectionGradient={theme.ui.selectionGradient}
          searchEnabled={true}
          searchTrigger="slash"
          onSearchStateChange={setSearchState}
          emptyMessage={i18n.get('models.noneInGroup')}
          onKeyPress={handleModelListKeyPress}
          onActiveKeyChange={setFocusedModelKey}
          searchPlaceholder={
            searchActive
              ? i18n.get('models.search')
              : i18n.get('models.searchHint')
          }
          searchResetKey="models"
          items={panelItems}
          filterFn={(item, query) => {
            const model = modelList.find((entry) => entry.key === item.key);
            const provider = config
              ?.getCustomProviderRegistry()
              .getPublicModels()
              .find((entry) => entry.key === item.key);
            const settingsProvider =
              providerSettings?.[model?.model_provider ?? ''];
            return [
              item.label,
              item.displayValue,
              item.key,
              model?.model_provider,
              provider?.providerDisplayName,
              provider?.modelId,
              settingsProvider?.displayName,
              settingsProvider?.baseUrl,
            ].some((value) =>
              value?.toLowerCase().includes(query.toLowerCase()),
            );
          }}
          pinnedItemKey={canManageCustom ? ADD_CUSTOM_MODEL_KEY : undefined}
          maxItemsToShow={10}
          labelWidth={labelWidth}
          onItemToggle={handleItemToggle}
          onEditCommit={noopEditCommit}
          onItemClear={noopItemClear}
          onClose={onClose}
          initialActiveKey={
            preferredCustomKey ??
            resolveCurrentModelKey(modelList, currentModel) ??
            currentModel
          }
          itemHeight={1}
          footer={{
            height: 2,
            content: (focusedItem) => {
              const focusedModel = modelList.find(
                (model) => model.key === focusedItem?.key,
              );
              const focusedHint = focusedModel
                ? getFocusedModelSettingsHint(focusedModel)
                : undefined;
              // Truncate rather than wrap: the footer reserves a fixed number
              // of rows and clips the overflow.
              // フッターは行数が固定され、はみ出した内容は隠れるので、折り返さず切り詰める。
              const settingsLine = focusedHint ? (
                <Box paddingLeft={1}>
                  <Text wrap="truncate-end">
                    {focusedHint.map((segment, index) => (
                      <Text key={segment.label}>
                        {index > 0 ? (
                          <Text color={theme.text.secondary}>{'  '}</Text>
                        ) : null}
                        <SelectionText
                          color={
                            segment.iconColor ??
                            theme.ui.selection ??
                            theme.status.success
                          }
                        >
                          {segment.icon}{' '}
                        </SelectionText>
                        <Text color={theme.text.primary}>{segment.label}</Text>
                      </Text>
                    ))}
                  </Text>
                </Box>
              ) : null;
              if (focusedModel?.enable === false) {
                // Unavailable models can't be selected, but their capabilities
                // still belong in this footer.
                // 利用できないモデルでも能力は確認できるよう、フッターに表示する。
                return (
                  <Box flexDirection="column">
                    <Box paddingLeft={1}>
                      <Text color={theme.text.secondary}>
                        ⚠ {i18n.get('models.unavailable')}
                      </Text>
                    </Box>
                    {settingsLine}
                  </Box>
                );
              }
              if (!settingsLine) return null;
              return (
                <Box flexDirection="column">
                  <Box height={1} />
                  {/* paddingLeft 1 aligns the icon with the list's `❯`
                      pointer column (1 leading space + pointer).（左余白を1桁にし、アイコンの位置を一覧の「❯」の列（先頭の空白1桁の次）にそろえる。） */}
                  {settingsLine}
                </Box>
              );
            },
          }}
        />
      </Box>
    );
  };

  // Row-edit hints are hidden while an add/delete subdialog owns the keys.
  // 追加や削除の子画面がキー操作を受け取っている間は、行の編集に関するヒントを隠す。
  const focusedRowKeyHint =
    localEditorOpen || deleteItem || !focusedModelKey
      ? undefined
      : (() => {
          const model = selectableModels.find((m) => m.key === focusedModelKey);
          return model ? getFocusedRowKeyHint(model) : undefined;
        })();

  const editableFocused =
    config &&
    customAccessAllowed &&
    focusedModelKey &&
    getLocalModelEdit(config, focusedModelKey);
  const deletableFocused =
    canManageCustom &&
    customProviderModels.some((model) => model.key === focusedModelKey);
  return (
    <BaseTabDialog
      title={i18n.get('models.title')}
      isActive={!localEditorOpen && !deleteItem}
      onClose={onClose}
      footer={
        deleteItem
          ? formatLocalizedShortcutHint(
              i18n.get,
              'NAVIGATE',
              'SELECT',
              'GO_BACK',
            )
          : localEditorOpen
            ? undefined
            : searchActive
              ? // While the filter has focus: Enter and the arrows hand focus
                // back rather than selecting, Esc cancels the filter rather than
                // closing, `s` is a plain character, and ←→ move the cursor
                // instead of switching tabs.
                // 検索欄にフォーカスがある場合、Enter や矢印で項目を選択せず、フォーカスを戻す。
                // Esc はダイアログを閉じずに検索を取り消し、s は文字として入力される。
                // 左右キーではタブでなく入力カーソルを移動する。
                formatLocalizedShortcutHint(
                  i18n.get,
                  'ENTER_TO_LIST',
                  'ESC_CANCEL_SEARCH',
                )
              : // Row keys are spliced into the same dynamic list rather than
                // replacing it, so empty-group and active-filter branches above
                // keep working.
                // 空のグループや検索中の場合も上の分岐を生かせるよう、行に固有のキーを既存の動的な一覧に差し込む。
                [
                  // An empty group has nothing to select or apply.
                  // 空のグループには選択・適用できる項目がない。
                  ...(activeTabHasModels
                    ? [
                        hasChanges
                          ? i18n.get('models.inline.selectAndSave')
                          : formatLocalizedShortcutHint(i18n.get, 'SELECT'),
                        formatLocalizedShortcutHint(i18n.get, 'S_SESSION_ONLY'),
                      ]
                    : []),
                  focusedRowKeyHint,
                  editableFocused
                    ? i18n.get('models.local.editHint', {
                        edit: formatCommand(
                          Command.MODEL_EDIT,
                          keyBindingConfig,
                        ).toLowerCase(),
                      })
                    : undefined,
                  canManageCustom
                    ? i18n.get('models.local.addHint', {
                        add: formatCommand(
                          Command.MODEL_ADD,
                          keyBindingConfig,
                        ).toLowerCase(),
                      })
                    : undefined,
                  deletableFocused
                    ? i18n.get('models.local.deleteHint', {
                        delete: formatCommand(
                          Command.MODEL_DELETE,
                          keyBindingConfig,
                        ).toLowerCase(),
                      })
                    : undefined,
                  formatLocalizedShortcutHint(
                    i18n.get,
                    ...(searchState.hasQuery ? (['SEARCH'] as const) : []),
                    hasChanges ? 'CANCEL' : 'GO_BACK',
                  ),
                ]
                  .filter(Boolean)
                  .join(' · ')
      }
      defaultHintLabels={{
        // The Custom tab builds its hints from these labels, and Esc discards
        // pending edits from every tab.
        // Custom タブもこれらのラベルからヒントを作る。
        // Esc を押すと、どのタブにある未確定の編集もまとめて破棄する。
        goBack: hasChanges
          ? i18n.get('shortcut.cancel')
          : i18n.get('shortcut.back'),
        tabSwitch: i18n.get('shortcut.tabOnlySwitch'),
      }}
      // The model list drives the focused row's effort / context with the
      // arrows, so they can no longer double as tab navigation. Tab and
      // Shift+Tab still switch tabs.
      // モデル一覧の左右キーは選択行の強度またはコンテキストの変更に使うため、タブ移動と兼用しない。
      // Tab と Shift+Tab で引き続きタブを移動できる。
      arrowTabNavigation={false}
      // The shortcut line grows and shrinks with the focused row, and it wraps
      // rather than truncating — so without a reserved floor the whole dialog
      // would gain and lose a row on every Up/Down. Two rows unconditionally:
      // the widest variant (with `/ search` appended) reaches 104 columns, so
      // gating this on terminal width just moves the jitter to another band.
      // 選択行に応じてショートカット欄の長さが変わり、長いときは折り返す。
      // 上下移動のたびに画面全体の高さが揺れないよう常に2行確保する。
      // 検索の案内を含む最長の表示は104桁になるため、端末幅で予約行数を変えると別の幅で同じ揺れが起きる。
      footerMinHeight={2}
      equalizeTabHeight
    >
      <Box flexDirection="column" marginBottom={1}>
        <Text color={theme.text.primary} bold>
          {i18n.get('models.overview.title')}
        </Text>
        <Box paddingLeft={1}>
          <Text color={theme.text.secondary}>
            {i18n.get('models.overview.current')}
            <Text color={theme.text.primary}>{currentModelDisplay}</Text>
          </Text>
        </Box>
      </Box>
      {deleteItem && canManageCustom ? (
        <CustomModelDeleteDialog
          config={config}
          modelKey={deleteItem.key}
          isLocalProvider={customProviderModels.some(
            (model) => model.key === deleteItem.key,
          )}
          name={deleteItem.label}
          currentModel={
            resolveCurrentModelKey(selectableModels, currentModel) ??
            currentModel
          }
          onDeleteLegacy={() => {}}
          onDeleted={() => {
            setDeleteItem(undefined);
            refreshModelList();
          }}
          onClose={() => setDeleteItem(undefined)}
        />
      ) : editModel && config ? (
        <LocalCustomModelForm
          config={config}
          protocol={editModel.protocol}
          edit={editModel}
          onClose={() => setEditModel(undefined)}
          onSaved={(modelKey) => {
            setEditModel(undefined);
            setPreferredCustomKey(modelKey);
            refreshModelList();
          }}
        />
      ) : customWizard && canManageCustom ? (
        <CustomModelWizard
          config={config}
          onSaved={(modelKey) => {
            setCustomWizard(false);
            setPreferredCustomKey(modelKey);
            refreshModelList();
          }}
          onClose={() => setCustomWizard(false)}
        />
      ) : (
        renderModelListPanel(selectableModels)
      )}
    </BaseTabDialog>
  );
}
