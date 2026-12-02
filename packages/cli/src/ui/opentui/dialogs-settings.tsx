/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/settings` dialog
 * (ui/components/SettingsDialog.tsx): the Settings/Status/Stats top tab
 * bar, the search box, the windowed settings list (toggle booleans, cycle
 * enums, inline-edit numbers/strings, sub-dialog rows like ui.theme), the
 * Tab scope-mode selector, description line, restart prompt, and every
 * original key binding and footer string. Settings data and side effects
 * reuse the framework-neutral utils/settingsUtils helpers, so the rows are
 * sourced from the same schema as the ink dialog.
 *
 * 日本語
 * ink 版 `/settings` ダイアログ（ui/components/SettingsDialog.tsx）の OpenTUI 版: Settings/Status/Stats の
 * 上部タブバー、検索ボックス、窓表示される設定リスト（真偽値のトグル、列挙値の巡回、数値/文字列の
 * インライン編集、ui.theme のようなサブダイアログ行）、Tab で切り替えるスコープ選択モード、説明行、
 * 再起動の案内、そして元のすべてのキー割り当てとフッター文言を備える。設定データと副作用は
 * フレームワーク非依存の utils/settingsUtils ヘルパーを再利用するので、行は ink 版ダイアログと
 * 同じスキーマから生成される。
 */

// 【補足】このファイルの役割: `/settings` ダイアログの OpenTUI 版。前半は export された純粋関数
// （タブ名、行の生成・検索フィルター、トグル値の計算、編集値の解析、編集バッファ操作）で、
// 単体テスト dialogs-settings.test.ts から直接検証される。後半の OpenTuiSettingsDialog が本体で、
// 3 つのタブ（settings: 設定一覧 / status: `/status` と同じシステム情報 / stats: OpenTuiStatsDialog を埋め込み）と、
// settings タブ内の 3 つのフォーカス領域（tabs / search / list）、およびスコープ選択モードを持つ。
// 設定の保存は config/settingsUtils.ts の saveModifiedSettings で LoadedSettings に書き込み、
// 再起動が必要な設定（requiresRestart）は再起動案内を出して `r` キーで onRestartRequest を呼ぶ。
// 呼び出し元: opentui-dialog-mount.tsx。

import { useEffect, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings, Settings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import {
  getScopeItems,
  getScopeMessageForSetting,
} from '../../config/dialogScopeUtils.js';
import {
  getDialogSettingKeys,
  getSettingDefinition,
  getEffectiveValue,
  nextBooleanSettingValue,
  setPendingSettingValueAny,
  saveModifiedSettings,
  getDisplayValue,
  isDefaultValue,
  requiresRestart,
  getRestartRequiredFromModified,
  getDefaultValue,
  getNestedValue,
  validateSettingValue,
} from '../../config/settingsUtils.js';
import {
  isNumericSettingType,
  TOGGLE_TYPES,
  type SettingsType,
  type SettingsValue,
} from '../../config/settingsSchema.js';
import { formatSettingRowValue } from '../../utils/aux-model-selector.js';
import { isAutoLanguage } from '../../i18n/languageUtils.js';
import {
  getExtendedSystemInfo,
  type ExtendedSystemInfo,
} from '../systemInfo.js';
import { getSystemInfoFields } from '../systemInfoFields.js';
import { ICON } from '../constants.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { toOriginalKey } from './key-map.js';
import { useBatchSafeCursor } from './batch-cursor.js';
import {
  DialogFrame,
  DialogSelect,
  dialogContentWidth,
  FooterHint,
  useDialogSelect,
} from './dialogs-shared.js';

import { getCachedStringWidth, truncateToWidth } from '../utils/textUtils.js';
import { OpenTuiStatsDialog } from './dialogs-stats-skills.js';
import { followScrollOffset, wrappedRows } from './dialogs-core.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';

// 【補足】上部タブの種類（文字列リテラルのユニオン型）と、Tab キーで巡回する順序。
export type SettingsTab = 'settings' | 'status' | 'stats';

export const SETTINGS_TAB_ORDER: readonly SettingsTab[] = [
  'settings',
  'status',
  'stats',
];

// 【補足】設定リストで一度に表示する最大行数。
export const SETTINGS_LIST_MAX_ITEMS = 8;

// Rows the dialog spends outside the settings list: the frame's border and
// padding (4), the tab bar and its spacer (2), the bordered search box and
// its spacer (4), the description row and its margin (2), and the footer
// hint's (2) — ink's SettingsDialog charges the same items (its footer is
// one row; this port's FooterHint carries a margin row) before windowing
// its list to what is left. The scroll arrows are not in the flat charge:
// they paint only when the window is a strict subset with rows to spare, so
// the budget pays them out of the list rows at exactly those sizes (the rule
// the mode list's budget ports) — charging them flat showed one row fewer
// than ink at every size the arrows never paint. The description and the
// footer hint are clipped to the frame's content width at paint time, the
// way ink's wrap="truncate" keeps them to the charged row; the restart
// prompt stays wrapped, so its rows are measured and charged on top.
//
// 日本語
// ダイアログが設定リスト以外に使う行数: 枠の線とパディング（4）、タブバーとその下の空行（2）、
// 枠付き検索ボックスとその下の空行（4）、説明行とその余白（2）、フッターヒント（2）。ink の
// SettingsDialog も同じ項目を差し引いてから、残りにリストを窓表示する（ink のフッターは 1 行だが、
// この移植版の FooterHint は余白行を持つ）。スクロール矢印は一律の計上には含めない: 矢印は窓が
// リストの真部分集合で、かつ行に余裕があるときだけ描画されるので、予算はちょうどその大きさのときだけ
// リスト行から矢印分を支払う（モード選択リストの予算から移植した規則）。一律に計上すると、矢印が
// 描画されないすべての大きさで ink より 1 行少なく表示されてしまった。説明とフッターヒントは、ink の
// wrap="truncate" が計上した 1 行に収めるのと同様に、描画時に枠の内容幅へ切り詰める。再起動の案内は
// 折り返したままなので、その行数は計測して上乗せで計上する。
const SETTINGS_LIST_CHROME_ROWS = 14;
// The scope step beside it has no search box, arrows, description or restart
// prompt: its chrome is the frame (4), the tab bar and its spacer (2), the
// `> Apply To` title and its spacer (2), and the footer hint (2), which this
// step paints unconditionally. Leaving the hint out granted the list two
// rows the region could not pay — measured at region ten, where one down
// moved the highlight onto a row nothing painted and onHighlight retargeted
// every later write.
// 日本語: その隣のスコープ選択ステップには検索ボックス・矢印・説明・再起動案内がない。装飾は
// 枠（4）、タブバーとその空行（2）、`> Apply To` のタイトルとその空行（2）、そしてこのステップが
// 常に描画するフッターヒント（2）。ヒントを計上し忘れていたときは、領域が払えない 2 行をリストに
// 与えてしまっていた（領域の高さ 10 で実測。↓ を 1 回押すとハイライトが何も描画されていない行へ移り、
// onHighlight がその後のすべての書き込み先を変えてしまった）。
const SETTINGS_SCOPE_CHROME_ROWS = 10;

/** Parity of configTabLabel in SettingsDialog.tsx. （SettingsDialog.tsx の configTabLabel と同等。タブの表示名を i18n で翻訳して返す） */
export function settingsTabLabel(tab: SettingsTab): string {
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

// 【補足】Enter でその場の編集ではなく別ダイアログ（テーマ選択、エディター選択、モデル選択）を開く設定キー。
// `as const` を付けると配列が readonly のタプル型になり、要素が string ではなくリテラル型として推論される。
export const SUB_DIALOG_SETTING_KEYS = [
  'ui.theme',
  'general.preferredEditor',
  'fastModel',
  'visionModel',
] as const;

// 【補足】リテラル型のタプルに任意の string で includes を呼ぶため、`readonly string[]` にキャストしている。
export function isSubDialogSetting(key: string): boolean {
  return (SUB_DIALOG_SETTING_KEYS as readonly string[]).includes(key);
}

// The rule itself lives in `utils/aux-model-selector.ts` next to the rest of
// the selector-scrub surface, so the ink and OpenTUI `/settings` rows cannot
// drift apart. Re-exported here for this dialog's existing unit test.
// 日本語: この規則自体は、セレクター関連の他の処理と並べて `utils/aux-model-selector.ts` に置いている。
// そうすることで ink 版と OpenTUI 版の `/settings` の行表示が食い違わない。ここでは、このダイアログの
// 既存の単体テストのために再エクスポートしている。
export { formatSettingRowValue };

// 【補足】設定リストの 1 行。key は 'ui.theme' のようなドット区切りの設定パス、type はスキーマ上の型。
export interface SettingsListItem {
  key: string;
  label: string;
  description?: string;
  type?: SettingsType;
}

/** The settings rows, sourced from the same schema as the ink dialog. （設定リストの行。ink 版ダイアログと同じスキーマから生成する） */
// 【補足】excludeWorkspaceRestricted: Workspace スコープ選択時は、ワークスペース単位で変更できない設定を除外する。
// ラベルと説明は i18n の t() で翻訳し、翻訳が空なら元の文字列を使う。
export function buildSettingsListItems(options?: {
  excludeWorkspaceRestricted?: boolean;
}): SettingsListItem[] {
  return getDialogSettingKeys(options).map((key) => {
    const definition = getSettingDefinition(key);
    return {
      key,
      label: definition?.label ? t(definition.label) || definition.label : key,
      description: definition?.description
        ? t(definition.description) || definition.description
        : undefined,
      type: definition?.type,
    };
  });
}

/** Parity of the settings-list search filter (label, key, desc, scope msg). （設定リストの検索フィルターと同等。ラベル・キー・説明・スコープメッセージのいずれかに部分一致すれば残す） */
export function filterSettingsItems(
  items: readonly SettingsListItem[],
  query: string,
  scopeMessageOf: (key: string) => string | undefined,
): SettingsListItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) => {
    const scopeMsg = scopeMessageOf(item.key);
    return (
      item.label.toLowerCase().includes(normalized) ||
      item.key.toLowerCase().includes(normalized) ||
      (item.description?.toLowerCase().includes(normalized) ?? false) ||
      (scopeMsg?.toLowerCase().includes(normalized) ?? false)
    );
  });
}

/**
 * Parity of the toggle action's value computation: booleans flip, enums
 * advance to the next option and loop back to the first.
 *
 * 日本語
 * トグル操作の値計算と同等: 真偽値は反転し、列挙値は次の選択肢へ進み、最後の次は最初に戻る。
 * 【補足】トグル対象外の型（数値・文字列など）や定義がない場合は undefined を返し、呼び出し側は何もしない。
 * 真偽値の反転は nextBooleanSettingValue（settingsUtils.ts）に任せ、未設定時の既定値（unsetToggleValue）も考慮する。
 */
export function nextToggleValue(
  definition:
    | {
        type?: SettingsType;
        options?: ReadonlyArray<{ value: SettingsValue }>;
        default?: SettingsValue;
        unsetToggleValue?: boolean;
      }
    | undefined,
  currentValue: SettingsValue,
): SettingsValue | undefined {
  if (!definition || !TOGGLE_TYPES.has(definition.type)) return undefined;
  if (definition.type === 'boolean') {
    return nextBooleanSettingValue(
      currentValue,
      definition.default,
      definition.unsetToggleValue,
    );
  }
  if (definition.type === 'enum' && definition.options) {
    const options = definition.options;
    const currentIndex = options.findIndex((opt) => opt.value === currentValue);
    if (currentIndex !== -1 && currentIndex < options.length - 1) {
      return options[currentIndex + 1].value;
    }
    return options[0].value;
  }
  return undefined;
}

/**
 * Parity of commitEdit's value parsing. Numbers must parse (empty or NaN
 * cancels the edit, returned as null); outputLanguage commits the trimmed
 * value with empty meaning 'auto'; other string keys keep the raw buffer.
 *
 * 日本語
 * commitEdit の値解析と同等。数値は解析できなければならない（空または NaN なら編集をキャンセルし、
 * null を返す）。outputLanguage は前後の空白を除いた値を確定し、空は 'auto' を意味する。
 * その他の文字列キーは入力バッファをそのまま使う。
 */
export function parseEditCommit(
  key: string,
  type: SettingsType | undefined,
  buffer: string,
): string | number | null | undefined {
  const trimmed = buffer.trim();
  if (isNumericSettingType(type)) {
    if (trimmed === '') return null;
    const numParsed = Number(trimmed);
    return Number.isNaN(numParsed) ? null : numParsed;
  }
  if (key === 'general.outputLanguage') {
    return trimmed === '' ? 'auto' : trimmed;
  }
  return buffer;
}

// 【補足】インライン編集中の文字列と、カーソル位置（文字単位のインデックス）。
export interface EditBufferState {
  buffer: string;
  cursor: number;
}

/** Inline-edit buffer operations (grapheme-counted like the ink editor). （インライン編集バッファの操作。ink のエディターと同様に書記素単位で数える） */
// 【補足】`[...state.buffer]` は文字列をコードポイント単位の配列に分解する（サロゲートペアの絵文字などを
// 1 文字として扱える。Java の String.codePoints() に近い）。どの関数も元の state を変更せず新しいオブジェクトを返す。
// 【注意: 実装との差異】コメントは「書記素（grapheme）単位」とあるが、実装はスプレッド構文による
// コードポイント単位であり、結合文字（濁点の合成など）は複数に数えられる（ink 版も cpSlice/cpLen によるコードポイント単位）。
export function editInsert(
  state: EditBufferState,
  ch: string,
): EditBufferState {
  const chars = [...state.buffer];
  chars.splice(state.cursor, 0, ch);
  return { buffer: chars.join(''), cursor: state.cursor + 1 };
}

export function editBackspace(state: EditBufferState): EditBufferState {
  if (state.cursor <= 0) return state;
  const chars = [...state.buffer];
  chars.splice(state.cursor - 1, 1);
  return { buffer: chars.join(''), cursor: state.cursor - 1 };
}

export function editDelete(state: EditBufferState): EditBufferState {
  const chars = [...state.buffer];
  if (state.cursor >= chars.length) return state;
  chars.splice(state.cursor, 1);
  return { buffer: chars.join(''), cursor: state.cursor };
}

export function editMoveCursor(
  state: EditBufferState,
  movement: 'left' | 'right' | 'home' | 'end',
): EditBufferState {
  const len = [...state.buffer].length;
  switch (movement) {
    case 'left':
      return { ...state, cursor: Math.max(0, state.cursor - 1) };
    case 'right':
      return { ...state, cursor: Math.min(len, state.cursor + 1) };
    case 'home':
      return { ...state, cursor: 0 };
    case 'end':
      return { ...state, cursor: len };
    default:
      return state;
  }
}

// 【補足】onSelect: Esc で閉じるとき（undefined）と、サブダイアログ設定を Enter/→ で選んだとき（設定キー）に呼ばれる。
// onRestartRequest: 再起動案内で `r` を押したときに呼ばれる。
export interface OpenTuiSettingsDialogProps {
  settings: LoadedSettings;
  onSelect: (settingName: string | undefined, scope: SettingScope) => void;
  onRestartRequest?: () => void;
  /** Backend seam for runtime side effects (vim sync, approval mode). （実行時の副作用（vim モードの同期、承認モード）をバックエンドに伝えるための接続点） */
  onSettingApplied?: (key: string, value: SettingsValue) => void;
  config?: Config;
  availableTerminalHeight?: number;
}

export function OpenTuiSettingsDialog(props: OpenTuiSettingsDialogProps) {
  const {
    settings,
    onSelect,
    onRestartRequest,
    onSettingApplied,
    config,
    availableTerminalHeight,
  } = props;

  // 【補足】主な状態:
  //  - mode: 設定一覧 / スコープ選択
  //  - activeSettingIndex(+Ref) / scrollOffset: 設定リストのカーソルとスクロール位置（このリストは
  //    useDialogSelect を使わず独自に管理する。トグル・編集など行ごとの操作が多いため【推測】）
  //  - activeTab / focusZone: 上部タブと、settings タブ内でキー入力を受ける領域
  //  - pendingSettings: 選択中スコープの設定のコピー（表示用の作業コピー）
  //  - modifiedSettings / restartRequiredSettings: 変更済み・再起動が必要な設定キーの集合
  //  - editingKey / edit: インライン編集中の設定キーと入力バッファ
  //  - systemInfo / statusError / statusReloadNonce: Status タブのデータと再読み込み用カウンター
  const [mode, setMode] = useState<'settings' | 'scope'>('settings');
  const [selectedScope, setSelectedScope] = useState<SettingScope>(
    SettingScope.User,
  );
  const {
    cursor: activeSettingIndex,
    cursorRef: activeSettingIndexRef,
    setCursor: setActiveSettingIndex,
  } = useBatchSafeCursor();
  const [scrollOffset, setScrollOffset] = useState(0);
  const [activeTab, setActiveTab] = useState<SettingsTab>('settings');
  const [focusZone, setFocusZone] = useState<'tabs' | 'search' | 'list'>(
    'list',
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingSettings, setPendingSettings] = useState<Settings>(() =>
    structuredClone(settings.forScope(SettingScope.User).settings),
  );
  const [modifiedSettings, setModifiedSettings] = useState<Set<string>>(
    new Set(),
  );
  const [restartRequiredSettings, setRestartRequiredSettings] = useState<
    Set<string>
  >(new Set());
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [edit, setEdit] = useState<EditBufferState>({ buffer: '', cursor: 0 });
  const [systemInfo, setSystemInfo] = useState<ExtendedSystemInfo | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [statusReloadNonce, setStatusReloadNonce] = useState(0);

  const showRestartPrompt = restartRequiredSettings.size > 0;
  const restartText = t(
    'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.',
  );

  // Rebase the pending snapshot on scope switches, mirroring the ink effect.
  // 日本語: スコープを切り替えたら、保留中のスナップショットをそのスコープの設定で作り直す（ink のエフェクトと同じ）。
  // 【補足】structuredClone はディープコピーを作る標準 API。元の設定オブジェクトを直接変更しないため。
  useEffect(() => {
    setPendingSettings(
      structuredClone(settings.forScope(selectedScope).settings),
    );
    setModifiedSettings(new Set());
  }, [selectedScope, settings]);

  // Status tab data (same source as `/status`).
  // 日本語: Status タブのデータ（`/status` と同じ取得元）。
  // 【補足】Status タブが表示されたときだけ getExtendedSystemInfo を非同期に呼ぶ。他のタブに移ると破棄する。
  // statusReloadNonce を依存配列に含めているので、この値を増やすと再取得される（エラー時の再試行用）。
  useEffect(() => {
    if (activeTab !== 'status') {
      setSystemInfo(null);
      setStatusError(false);
      return;
    }
    let cancelled = false;
    setStatusError(false);
    const ctx = { services: { config, settings } };
    getExtendedSystemInfo(ctx)
      .then((info) => {
        if (!cancelled) setSystemInfo(info);
      })
      .catch(() => {
        if (!cancelled) setStatusError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, config, settings, statusReloadNonce]);

  // Keep the selection valid as the search query narrows the list (ink has
  // the same [searchQuery] reset effect).
  // 日本語: 検索語でリストが絞り込まれても選択が有効なままになるようにする（ink にも同じ [searchQuery] の
  // リセット用エフェクトがある）。
  useEffect(() => {
    setActiveSettingIndex(0);
    setScrollOffset(0);
  }, [searchQuery, setActiveSettingIndex]);

  const allItems = buildSettingsListItems({
    excludeWorkspaceRestricted: selectedScope === SettingScope.Workspace,
  });
  const items = filterSettingsItems(allItems, searchQuery, (key) =>
    getScopeMessageForSetting(key, selectedScope, settings),
  );

  // Window the list to the region the mount hands over, like ink's
  // SettingsDialog does with the same charge-out: an unsized frame inside the
  // fixed-height region is squeezed, and a list that still asks for eight
  // rows there overpaints its neighbours into illegibility while Enter keeps
  // committing the row under the cursor.
  // 日本語: ink の SettingsDialog が同じ差し引き方で行うように、マウント側から渡された領域に合わせて
  // リストを窓表示する。高さ固定の領域の中で大きさ未指定の枠は押しつぶされ、それでも 8 行を要求する
  // リストは隣の要素に重ねて描画して判読不能になる。その間も Enter はカーソル下の行を確定し続けてしまう。
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  // The prompt renders as wrapping text, so the flat one-row charge ink pays
  // is short a row at any content width under 83 columns — and the list is
  // granted a row the region cannot pay for. Charge the rows the text
  // actually takes, measured at the frame's content width.
  // 日本語: 再起動の案内は折り返すテキストとして描画されるので、ink が払う一律 1 行の計上では、
  // 内容幅が 83 桁未満のときに 1 行足りない。その結果、領域が払えない 1 行がリストに与えられてしまう。
  // そこで、枠の内容幅で計測した実際の行数を計上する。
  const restartRows = showRestartPrompt
    ? wrappedRows(restartText, contentWidth)
    : 0;
  const listRows =
    regionHeight === undefined
      ? undefined
      : regionHeight - SETTINGS_LIST_CHROME_ROWS - restartRows;
  // The arrows cost two rows and exist only when the window can scroll, so a
  // window of one or two rows spends them on items instead.
  // 日本語: 矢印は 2 行を使い、窓がスクロールできるときだけ存在する。そのため 1〜2 行の窓では
  // その 2 行を項目の表示に回す。
  const arrowsPaint =
    listRows === undefined
      ? true
      : listRows > 2 &&
        Math.min(SETTINGS_LIST_MAX_ITEMS, listRows) < items.length;
  const maxItemsToShow =
    listRows === undefined
      ? SETTINGS_LIST_MAX_ITEMS
      : Math.max(
          0,
          Math.min(SETTINGS_LIST_MAX_ITEMS, listRows - (arrowsPaint ? 2 : 0)),
        );
  // Re-follow the highlight when the window's own size changes — a resize,
  // or the restart prompt taking a row — the way useDialogSelect's
  // scroll-follow effect does. A window left stale strands the highlight on
  // a row nothing paints while Enter still commits it. A zero-row window has
  // no anchor to follow to — the rule would walk the offset off the top row
  // and back on every list change — so it is left alone until the budget
  // paints rows again, the rule the shared hook keeps.
  // 日本語: 窓自体の大きさが変わったとき（画面サイズの変更や、再起動案内が 1 行を取ったとき）には、
  // useDialogSelect のスクロール追従エフェクトと同様にハイライトへ追従し直す。窓が古いままだと、
  // ハイライトが何も描画されていない行に取り残されたまま、Enter はそれを確定し続けてしまう。
  // 0 行の窓には追従先の基準がない（規則がリストの変化のたびにオフセットを先頭行の外へ動かしては
  // 戻すことになる）ので、予算が再び行を描画できるまでそのままにする。共通フックと同じ規則。
  useEffect(() => {
    if (maxItemsToShow < 1) return;
    setScrollOffset((prev) =>
      followScrollOffset(
        activeSettingIndexRef.current,
        // The follow rule leaves the offset alone while the highlight stays
        // inside the window, so a grown window would inherit the smaller
        // window's offset and paint fewer rows than the budget grants; clamp
        // to the last full start first, the same bound selectionWindow
        // derives at paint time.
        // 日本語: 追従規則はハイライトが窓の中にある間はオフセットを動かさない。そのため窓が大きくなると
        // 小さい窓のときのオフセットを引き継ぎ、予算が許すより少ない行しか描画しなくなる。そこでまず、
        // 「最後まで埋まる窓の開始位置」に制限する。selectionWindow が描画時に導くのと同じ上限。
        Math.min(prev, Math.max(0, items.length - maxItemsToShow)),
        items.length,
        maxItemsToShow,
      ),
    );
  }, [activeSettingIndexRef, items.length, maxItemsToShow]);

  // A collapse to a zero-row window unpaints the row an in-flight edit is
  // open on, and the edit's commit path sits above the zero-row guard — left
  // open it would still write on Escape, a value the frame no longer shows.
  // 日本語: 窓が 0 行に縮むと、編集中の行が描画されなくなる。しかも編集の確定処理は 0 行ガードより
  // 前にあるので、編集を開いたままにすると Esc で（枠にもう表示されていない）値を書き込んでしまう。
  useEffect(() => {
    if (maxItemsToShow < 1) setEditingKey(null);
  }, [maxItemsToShow]);

  const visibleItems = items.slice(scrollOffset, scrollOffset + maxItemsToShow);
  const showScrollUp = arrowsPaint && maxItemsToShow > 0 && scrollOffset > 0;
  const showScrollDown =
    arrowsPaint &&
    maxItemsToShow > 0 &&
    scrollOffset + maxItemsToShow < items.length;

  // 【補足】1 つの設定値を適用する中心処理。どちらの分岐でも saveModifiedSettings で即座に保存する:
  //  - 再起動不要: 保存後、必要なら実行時の副作用を反映（ワークフローキーワードの有効化、onSettingApplied）し、
  //    変更済み/再起動必要の集合からキーを外す
  //  - 再起動必要: 保存し、restartRequiredSettings に追加して再起動案内を表示させる
  // `{} as Settings` は空オブジェクトを Settings 型とみなす型アサーション（Java のキャストに近いが実行時検査なし）。
  const applySettingValue = (key: string, value: SettingsValue) => {
    setPendingSettings((prev) => setPendingSettingValueAny(key, value, prev));
    if (!requiresRestart(key)) {
      saveModifiedSettings(
        new Set([key]),
        setPendingSettingValueAny(key, value, {} as Settings),
        settings,
        selectedScope,
      );
      if (key === 'ui.disableWorkflowKeywordTrigger') {
        config?.setWorkflowKeywordTriggerEnabled(
          settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
        );
      }
      onSettingApplied?.(key, value);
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
    } else {
      saveModifiedSettings(
        new Set([key]),
        setPendingSettingValueAny(key, value, {} as Settings),
        settings,
        selectedScope,
      );
      setRestartRequiredSettings((prev) => new Set(prev).add(key));
    }
  };

  // 【補足】トグル（Enter/Space）: 現在の実効値から次の値を計算して適用する。
  const toggleCurrent = (key: string) => {
    const definition = getSettingDefinition(key);
    const currentValue = getEffectiveValue(key, pendingSettings, {});
    const newValue = nextToggleValue(definition, currentValue);
    if (newValue === undefined) return;
    applySettingValue(key, newValue);
  };

  const startEditing = (key: string, initial?: string) => {
    setEditingKey(key);
    const initialValue = initial ?? '';
    setEdit({ buffer: initialValue, cursor: [...initialValue].length });
  };

  // 【補足】インライン編集の確定。解析失敗（null）や検証エラー（validateSettingValue がエラーを返す）なら
  // 保存せずに編集を終了する。いずれの場合も最後に編集状態をクリアする。
  const commitEdit = (key: string) => {
    const definition = getSettingDefinition(key);
    const parsed = parseEditCommit(key, definition?.type, edit.buffer);
    if (parsed === null) {
      setEditingKey(null);
      setEdit({ buffer: '', cursor: 0 });
      return;
    }
    if (definition && validateSettingValue(definition, parsed)) {
      setEditingKey(null);
      setEdit({ buffer: '', cursor: 0 });
      return;
    }
    if (parsed !== undefined) applySettingValue(key, parsed);
    setEditingKey(null);
    setEdit({ buffer: '', cursor: 0 });
  };

  // 【補足】選択中の設定をスキーマの既定値に戻す。カーソル位置の行が key と一致する場合だけ実行する。
  const resetCurrentToDefault = (key: string) => {
    const currentSetting = items[activeSettingIndexRef.current];
    if (!currentSetting || currentSetting.key !== key) return;
    const defaultValue = getDefaultValue(key);
    applySettingValue(key, defaultValue);
    setModifiedSettings((prev) => {
      const updated = new Set(prev);
      updated.delete(key);
      return updated;
    });
  };

  // 【補足】再起動案内で `r` を押したときの処理: 未保存の再起動必要な変更があれば保存し、
  // 案内を消して onRestartRequest（プロセス終了・再起動の要求）を呼ぶ。
  const applyRestart = () => {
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
    }
    setRestartRequiredSettings(new Set());
    if (onRestartRequest) onRestartRequest();
  };

  const scopeItems = getScopeItems().map((item) => ({
    label: t(item.label),
    key: item.value,
    value: item.value,
  }));
  const initialScopeIndex = scopeItems.findIndex(
    (item) => item.value === selectedScope,
  );
  // Decision 70's rule for the mode dialog's Tab step, applied here: a
  // region too short for even one scope row must not leave the keys a row
  // nothing painted — onHighlight alone retargets every later write.
  // 日本語: モード選択ダイアログの Tab ステップに対する Decision 70 の規則をここでも適用する:
  // スコープ行を 1 行も表示できないほど低い領域では、キー操作が何も描画されていない行を
  // 指したままにしてはならない。onHighlight だけでその後のすべての書き込み先が変わってしまうため。
  const scopeMaxItemsToShow =
    regionHeight === undefined
      ? scopeItems.length
      : Math.max(
          0,
          Math.min(
            scopeItems.length,
            regionHeight - SETTINGS_SCOPE_CHROME_ROWS,
          ),
        );
  const scopeList = useDialogSelect({
    items: scopeItems,
    initialIndex: initialScopeIndex >= 0 ? initialScopeIndex : 0,
    focused: activeTab === 'settings' && mode === 'scope',
    maxItemsToShow: scopeMaxItemsToShow,
    onSelect: (scope) => {
      setSelectedScope(scope);
      setMode('settings');
    },
    onHighlight: (scope) => setSelectedScope(scope),
  });

  // 【補足】ダイアログ全体のキー処理。上から順に判定して早期 return する優先順位付きの分岐:
  //  1. Status タブでエラー表示中の `r` → 再取得
  //  2. focusZone === 'tabs' → ←/→/Tab でタブ切り替え、↓/Enter で本体へ、Esc で閉じる
  //  3. settings 以外のタブ → ↑ でタブバーへ。Stats タブのキーは埋め込みダイアログに任せる
  //  4. スコープ選択モード → Esc/Tab で設定一覧に戻る（↑/↓/Enter は scopeList が処理）
  //  5. focusZone === 'search' → 検索文字の入力・削除、↑/↓ でフォーカス移動、Tab でスコープ選択へ
  //  6. 設定リスト → Tab でスコープ選択、編集中なら編集キー、そうでなければ移動/確定/リセット/検索開始
  // `1 | -1` は数値リテラルのユニオン型で、1 か -1 しか渡せない。
  useKeyboard((key) => {
    const original = toOriginalKey(key);
    const { name, ctrl } = original;

    const cycleTab = (direction: 1 | -1) => {
      setActiveTab((current) => {
        const index = SETTINGS_TAB_ORDER.indexOf(current);
        const next =
          (index + direction + SETTINGS_TAB_ORDER.length) %
          SETTINGS_TAB_ORDER.length;
        return SETTINGS_TAB_ORDER[next];
      });
    };

    // Status-tab retry affordance works from any focus zone.
    // 日本語: Status タブの再試行操作は、どのフォーカス領域からでも使える。
    if (activeTab === 'status' && statusError && name === 'r') {
      setStatusError(false);
      setStatusReloadNonce((n) => n + 1);
      return;
    }

    if (focusZone === 'tabs') {
      if (name === 'left' || (name === 'tab' && original.shift)) cycleTab(-1);
      else if (name === 'right' || (name === 'tab' && !original.shift))
        cycleTab(1);
      else if (name === 'down' || name === 'return') {
        setFocusZone(activeTab === 'settings' ? 'search' : 'list');
      } else if (name === 'escape') {
        onSelect(undefined, selectedScope);
      }
      return;
    }

    if (activeTab !== 'settings') {
      if (name === 'up') {
        setFocusZone('tabs');
        return;
      }
      // The Stats tab embeds OpenTuiStatsDialog whose own handlers drive
      // Tab and Esc (Esc defocuses to the tab bar via onClose) — don't
      // double-handle them here.
      // 日本語: Stats タブは OpenTuiStatsDialog を埋め込んでおり、Tab と Esc はそのダイアログ自身の
      // ハンドラーが処理する（Esc は onClose 経由でフォーカスをタブバーに戻す）。ここで二重に処理しない。
      if (activeTab === 'stats') return;
      if (name === 'escape') onSelect(undefined, selectedScope);
      return;
    }

    if (activeTab === 'settings' && mode === 'scope') {
      if (name === 'escape') {
        setMode('settings');
        return;
      }
      if (name === 'tab') {
        setMode('settings');
        return;
      }
      // List keys (↑/↓/Enter/digits) handled by the scope useDialogSelect.
      // 日本語: リストのキー（↑/↓/Enter/数字）はスコープ用の useDialogSelect が処理する。
      return;
    }

    if (focusZone === 'search') {
      if (name === 'up') {
        setFocusZone('tabs');
      } else if (name === 'down' || name === 'return') {
        setFocusZone('list');
      } else if (name === 'tab') {
        setMode('scope');
        setFocusZone('list');
      } else if (name === 'escape') {
        if (searchQuery) setSearchQuery('');
        else onSelect(undefined, selectedScope);
      } else if (name === 'backspace' || name === 'delete') {
        setSearchQuery((q) => [...q].slice(0, -1).join(''));
      } else if (
        !ctrl &&
        original.sequence.length === 1 &&
        original.sequence >= ' '
      ) {
        setSearchQuery((q) => q + original.sequence);
      }
      return;
    }

    // Settings tab, list focused. Tab toggles the scope selector (ink
    // parity: setMode from the previous value — a fixed 'settings' would be
    // a no-op, since mode is always 'settings' in this branch).
    // 日本語: settings タブでリストにフォーカスがある場合。Tab でスコープ選択を切り替える（ink と同等:
    // 直前の値から setMode する。この分岐では mode は常に 'settings' なので、固定で 'settings' を
    // 設定すると何も起きない）。
    if (name === 'tab') {
      setMode((prev) => (prev === 'settings' ? 'scope' : 'settings'));
      return;
    }
    // 【補足】インライン編集中: Backspace/Delete/←/→/Home/End でバッファを操作し、Esc と Enter はどちらも確定する。
    // 数値型の設定では数字と `-+.` だけ、文字列型では制御文字以外の 1 文字を受け付ける。
    if (editingKey) {
      if (name === 'backspace') {
        setEdit((s) => editBackspace(s));
        return;
      }
      if (name === 'delete') {
        setEdit((s) => editDelete(s));
        return;
      }
      if (name === 'escape' || name === 'return') {
        commitEdit(editingKey);
        return;
      }
      if (name === 'left') {
        setEdit((s) => editMoveCursor(s, 'left'));
        return;
      }
      if (name === 'right') {
        setEdit((s) => editMoveCursor(s, 'right'));
        return;
      }
      if (name === 'home') {
        setEdit((s) => editMoveCursor(s, 'home'));
        return;
      }
      if (name === 'end') {
        setEdit((s) => editMoveCursor(s, 'end'));
        return;
      }
      const definition = getSettingDefinition(editingKey);
      const ch = original.sequence;
      let isValidChar = false;
      if (isNumericSettingType(definition?.type)) {
        isValidChar = /^[0-9\-+.]$/.test(ch);
      } else {
        isValidChar = ch.length === 1 && ch >= ' ' && !ctrl;
      }
      if (isValidChar) {
        setEdit((s) => editInsert(s, ch));
      }
      return;
    }
    // A zero-row budget paints no list row; the row under the cursor is one
    // nothing paints, so the keys that move or commit it stay refused. The
    // keys that address no row keep working: Tab (handled above), Escape,
    // the restart prompt's `r`, up from the top row into the search box
    // (thence the tab bar), and type-to-search. Three printable shapes stay
    // refused because the chain reads them as row keys first: the space bar
    // (its sequence is a printable blank, but the commit branch reads its
    // name — hence the strict `> ' '` below), the k/j highlight aliases, and
    // a digit on a numeric row, which opens an edit on a row nothing paints.
    // 日本語: 行数予算が 0 行ならリスト行は 1 行も描画されない。カーソル下の行は何も描画されていない行
    // なので、それを移動・確定するキーは拒否したままにする。行を対象としないキーは引き続き使える:
    // Tab（上で処理済み）、Escape、再起動案内の `r`、先頭行からの ↑ による検索ボックスへの移動
    // （そこからタブバーへ）、そして入力による検索開始。ただし印字可能な文字のうち 3 種類は、処理の流れが
    // 先に行操作のキーとして解釈するため拒否したままにする: スペースバー（シーケンスは印字可能な空白だが、
    // 確定の分岐は name で判定する。そのため下では厳密に `> ' '` としている）、ハイライト移動の別名である
    // k/j、そして数値型の行での数字（何も描画されていない行で編集を開いてしまう）。
    const typeToSearchKey =
      !ctrl &&
      original.sequence.length === 1 &&
      original.sequence > ' ' &&
      !keyMatchers[Command.SELECTION_UP](original) &&
      !keyMatchers[Command.SELECTION_DOWN](original) &&
      !(
        /^[0-9]$/.test(original.sequence) &&
        isNumericSettingType(items[activeSettingIndexRef.current]?.type)
      );
    if (
      maxItemsToShow < 1 &&
      name !== 'escape' &&
      !(showRestartPrompt && name === 'r') &&
      !(
        keyMatchers[Command.SELECTION_UP](original) &&
        activeSettingIndexRef.current === 0
      ) &&
      !typeToSearchKey
    )
      return;
    // 【補足】通常時のリスト操作:
    //  - ↑: 先頭行なら検索ボックスへ、そうでなければ 1 行上へ（窓の上端を越えたらスクロール）
    //  - ↓: 1 行下へ（末尾なら先頭に戻る）
    //  - Enter/Space: サブダイアログ設定なら Enter で onSelect(key) に委ねる、数値/文字列なら編集開始、
    //    それ以外（真偽値/列挙値）はトグル
    //  - →: サブダイアログ設定を開く
    //  - 数字: 数値型の行なら編集開始（その数字を初期値に）、それ以外は検索に入力
    //  - Ctrl+C / Ctrl+L: 既定値に戻す
    //  - `r`（再起動案内表示中）: 再起動
    //  - その他の印字可能文字: 検索ボックスへフォーカスを移して入力
    //  - Esc: 検索文字があればクリア、なければ onSelect(undefined) でダイアログを閉じる（末尾の判定）
    if (keyMatchers[Command.SELECTION_UP](original)) {
      if (activeSettingIndexRef.current === 0) {
        setFocusZone('search');
        setScrollOffset(0);
      } else {
        const newIndex = activeSettingIndexRef.current - 1;
        setActiveSettingIndex(newIndex);
        if (newIndex < scrollOffset) setScrollOffset(newIndex);
      }
    } else if (keyMatchers[Command.SELECTION_DOWN](original)) {
      const newIndex =
        activeSettingIndexRef.current < items.length - 1
          ? activeSettingIndexRef.current + 1
          : 0;
      setActiveSettingIndex(newIndex);
      if (newIndex === 0) setScrollOffset(0);
      else if (newIndex >= scrollOffset + maxItemsToShow)
        setScrollOffset(newIndex - maxItemsToShow + 1);
    } else if (name === 'return' || name === 'space') {
      const currentItem = items[activeSettingIndexRef.current];
      if (!currentItem) return;
      if (isSubDialogSetting(currentItem.key)) {
        if (name === 'return') onSelect(currentItem.key, selectedScope);
        return;
      }
      if (
        isNumericSettingType(currentItem.type) ||
        currentItem.type === 'string'
      ) {
        startEditing(currentItem.key);
      } else {
        toggleCurrent(currentItem.key);
      }
    } else if (name === 'right') {
      const currentItem = items[activeSettingIndexRef.current];
      if (currentItem && isSubDialogSetting(currentItem.key)) {
        onSelect(currentItem.key, selectedScope);
      }
    } else if (/^[0-9]$/.test(original.sequence)) {
      const currentItem = items[activeSettingIndexRef.current];
      if (isNumericSettingType(currentItem?.type)) {
        startEditing(currentItem.key, original.sequence);
      } else {
        setFocusZone('search');
        setSearchQuery((q) => q + original.sequence);
      }
    } else if (ctrl && (name === 'c' || name === 'l')) {
      const currentItem = items[activeSettingIndexRef.current];
      if (currentItem) resetCurrentToDefault(currentItem.key);
    } else if (showRestartPrompt && name === 'r') {
      applyRestart();
      return;
    } else if (
      !ctrl &&
      original.sequence.length === 1 &&
      original.sequence >= ' '
    ) {
      setFocusZone('search');
      setSearchQuery((q) => q + original.sequence);
    }

    if (name === 'escape') {
      if (searchQuery) setSearchQuery('');
      else onSelect(undefined, selectedScope);
    }
  });

  const activeDescription =
    activeTab === 'settings' &&
    mode === 'settings' &&
    focusZone === 'list' &&
    items[activeSettingIndex]?.description;

  // The bar is charged as one row; the hint gets the columns the tabs leave
  // rather than wrapping onto a second.
  // 日本語: タブバーは 1 行として計上しているので、ヒントは 2 行目に折り返さず、タブが残した桁数に収める。
  const settingsTabsWidth = SETTINGS_TAB_ORDER.reduce(
    (total, tab) =>
      total + getCachedStringWidth(` ${settingsTabLabel(tab)} `) + 2,
    0,
  );

  // 【補足】描画の構成: タブバー → 空行 → タブ別の本体（status: システム情報 / stats: 統計ダイアログを埋め込み /
  // settings かつスコープ選択: Apply To リスト / settings: 検索ボックス + 設定リスト）→ 説明行 → フッターヒント → 再起動案内。
  // 設定リストの各行は「● ラベル [スコープメッセージ]   値」の形で、値の末尾 `*` は既定値から変更されていること、
  // `▸` はサブダイアログを開く行であることを示す。
  return (
    <DialogFrame>
      <box flexDirection="row">
        {SETTINGS_TAB_ORDER.map((tab) => {
          const isActive = tab === activeTab;
          return (
            <box key={tab} marginRight={2}>
              <text
                fg={isActive ? '#000000' : C.dim}
                bg={isActive ? C.accent : undefined}
                attributes={isActive ? 1 : undefined}
              >
                {` ${settingsTabLabel(tab)} `}
              </text>
            </box>
          );
        })}
        <text fg={C.dim}>
          {' '}
          {truncateToWidth(
            focusZone === 'tabs'
              ? t('(←/→ to switch, ↓ to return)')
              : t('(↑ to switch tabs)'),
            Math.max(0, contentWidth - settingsTabsWidth - 1),
          )}
        </text>
      </box>
      <box height={1} />

      {activeTab === 'status' ? (
        systemInfo ? (
          <box flexDirection="column">
            <text fg={C.accent} attributes={1}>
              {t('Status')}
            </text>
            {getSystemInfoFields(systemInfo).map((field) => (
              <box key={field.label} flexDirection="row">
                <box width="35%" flexShrink={0}>
                  <text fg={C.accent} attributes={1}>
                    {field.label}
                  </text>
                </box>
                <text fg={C.text}>{field.value}</text>
              </box>
            ))}
          </box>
        ) : statusError ? (
          <text fg={C.red}>
            {t('Failed to load status. Press r to retry.')}
          </text>
        ) : (
          <text fg={C.dim}>{t('Loading status…')}</text>
        )
      ) : activeTab === 'stats' ? (
        <OpenTuiStatsDialog
          config={config}
          isFocused={focusZone === 'list'}
          onClose={() => setFocusZone('tabs')}
        />
      ) : mode === 'scope' ? (
        <box flexDirection="column">
          <text fg={C.text} attributes={1}>
            {'> '}
            {t('Apply To')}
          </text>
          <box height={1} />
          <DialogSelect
            items={scopeItems}
            activeIndex={scopeList.activeIndex}
            scrollOffset={scopeList.scrollOffset}
            maxItemsToShow={scopeMaxItemsToShow}
            showNumbers={true}
            focused={true}
            onHover={scopeList.setActiveIndex}
            onSelectIndex={scopeList.selectIndex}
            onWheel={(direction) =>
              scopeList.setActiveIndex(
                scopeList.activeIndexRef.current +
                  (direction === 'down' ? 1 : -1),
              )
            }
            renderLabel={(item, { titleColor }) => (
              <text fg={titleColor}>{item.label}</text>
            )}
          />
        </box>
      ) : (
        <box flexDirection="column">
          <box
            borderStyle="rounded"
            borderColor={focusZone === 'search' ? C.accent : C.dim}
            paddingX={1}
            flexDirection="row"
          >
            <text fg={C.dim}>⌕ </text>
            {searchQuery ? (
              <text fg={C.text}>
                {truncateToWidth(searchQuery, contentWidth - 6)}
              </text>
            ) : (
              <text fg={C.dim}>{t('Search settings…')}</text>
            )}
          </box>
          <box height={1} />
          {showScrollUp && <text fg={C.dim}>▲</text>}
          {items.length === 0 && (
            <text fg={C.dim}>{t('No settings match your search.')}</text>
          )}
          {visibleItems.map((item, idx) => {
            const itemIndex = scrollOffset + idx;
            const isActive =
              focusZone === 'list' && activeSettingIndex === itemIndex;
            const isEditing = editingKey === item.key;

            let displayValue: string;
            if (isEditing) {
              displayValue = edit.buffer;
            } else if (
              isNumericSettingType(item.type) ||
              item.type === 'string'
            ) {
              const path = item.key.split('.');
              const currentValue = getNestedValue(pendingSettings, path);
              const defaultValue = getDefaultValue(item.key);
              const effectiveCurrentValue =
                currentValue !== undefined && currentValue !== null
                  ? currentValue
                  : defaultValue;
              if (
                item.key === 'general.outputLanguage' &&
                isAutoLanguage(
                  effectiveCurrentValue as string | null | undefined,
                )
              ) {
                displayValue = t('Auto (follow user input)');
              } else if (
                effectiveCurrentValue !== undefined &&
                effectiveCurrentValue !== null
              ) {
                displayValue = formatSettingRowValue(
                  item.key,
                  effectiveCurrentValue,
                );
              } else {
                displayValue = '';
              }
              const isModified = modifiedSettings.has(item.key);
              if (isModified || effectiveCurrentValue !== defaultValue) {
                displayValue += '*';
              }
              if (isSubDialogSetting(item.key)) {
                displayValue = displayValue ? `${displayValue} ▸` : '▸';
              }
            } else {
              displayValue = getDisplayValue(
                item.key,
                settings.forScope(selectedScope).settings,
                settings.merged,
                modifiedSettings,
                pendingSettings,
              );
            }
            const greyedOut = isDefaultValue(
              item.key,
              settings.forScope(selectedScope).settings,
            );
            const scopeMessage = getScopeMessageForSetting(
              item.key,
              selectedScope,
              settings,
            );

            // ink truncates the label and the value (wrap="truncate"); an
            // unclipped label would wrap the row into a second physical row
            // the window charged as one. The value box keeps its natural
            // width (flexShrink 0); the label box gets what the indicator,
            // the margin and the value leave.
            // 日本語: ink はラベルと値を切り詰める（wrap="truncate"）。ラベルを切り詰めないと行が 2 行目に
            // 折り返され、窓が 1 行として計上した行が物理的に 2 行になってしまう。値の箱は自然な幅を保ち
            // （flexShrink 0）、ラベルの箱はインジケーター・余白・値が残した桁数を使う。
            // 【補足】スコープメッセージ（例: 「Workspace でも変更されています」）は、ラベルと一緒に全体が
            // 収まるときだけ表示する。
            const labelBudget = Math.max(
              0,
              contentWidth - 3 - getCachedStringWidth(displayValue),
            );
            const labelFitsWhole =
              getCachedStringWidth(item.label) <= labelBudget;
            const scopeMessageFits =
              scopeMessage !== undefined &&
              labelFitsWhole &&
              getCachedStringWidth(item.label) +
                1 +
                getCachedStringWidth(scopeMessage) <=
                labelBudget;

            return (
              <box
                key={item.key}
                flexDirection="row"
                onMouseUp={() => {
                  setActiveSettingIndex(itemIndex);
                  setFocusZone('list');
                }}
              >
                <box width={2} flexShrink={0}>
                  <text fg={isActive ? C.green : C.dim}>
                    {isActive ? ICON.CIRCLE_FILLED : ''}
                  </text>
                </box>
                <box flexGrow={1} flexShrink={1}>
                  <box flexDirection="row">
                    <text fg={isActive ? C.green : C.text}>
                      {truncateToWidth(item.label, labelBudget)}
                    </text>
                    {scopeMessageFits ? (
                      <text fg={C.dim}>{` ${scopeMessage}`}</text>
                    ) : null}
                  </box>
                </box>
                <box marginLeft={1} flexShrink={0}>
                  <text
                    fg={
                      isActive
                        ? C.green
                        : greyedOut && !isEditing
                          ? C.dim
                          : C.text
                    }
                  >
                    {displayValue}
                  </text>
                </box>
              </box>
            );
          })}
          {showScrollDown && <text fg={C.dim}>▼</text>}
        </box>
      )}

      {activeDescription && mode === 'settings' && activeTab === 'settings' ? (
        <box marginTop={1}>
          <text fg={C.dim}>
            {truncateToWidth(activeDescription, contentWidth)}
          </text>
        </box>
      ) : null}

      {activeTab === 'settings' && (
        <FooterHint
          text={truncateToWidth(
            mode === 'settings'
              ? t('(Use Enter to select, Tab to configure scope)')
              : t('(Use Enter to apply scope, Tab to go back)'),
            contentWidth,
          )}
        />
      )}
      {showRestartPrompt &&
        activeTab === 'settings' &&
        mode === 'settings' &&
        focusZone === 'list' && <text fg={C.yellow}>{restartText}</text>}
    </DialogFrame>
  );
}
