/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/model` dialog
 * (ui/components/ModelDialog.tsx): model list with `[authType]` tags, the
 * highlighted-entry detail panel (Modality / Context Window / Base URL /
 * API Key), runtime/discontinued markers, the empty state, error box, and
 * the original footer hint. Esc closes; in auxiliary modes (fast/voice/
 * vision/compaction/image) ← closes too — both straight from the original.
 * Model switching/persisting is the backend's job: `onSelect` receives the
 * row's selection key unchanged.
 *
 * 日本語
 * ink 版 `/model` ダイアログ（ui/components/ModelDialog.tsx）の OpenTUI 互換実装。
 * `[authType]` タグ付きのモデル一覧、ハイライト中の項目の詳細パネル（入力モダリティ /
 * コンテキストウィンドウ / Base URL / API Key）、Runtime / 提供終了（Discontinued）の印、
 * モデルが無いときの表示、エラーボックス、元と同じフッターのヒントを描画する。
 * Esc で閉じる。補助モード（fast/voice/vision/compaction/image）では ← でも閉じる（どちらも元実装どおり）。
 * モデルの切り替えや永続化はバックエンド側の仕事で、`onSelect` には行の選択キーがそのまま渡される。
 */

// 【補足】このファイルの役割:
//  - OpenTUI（ink とは別の端末 UI レンダラー）版のモデル選択ダイアログ OpenTuiModelDialog を提供する。
//  - 選択キーの組み立て/分解（buildModelSelectionKey / parseModelSelectionKey）や、
//    補助モデル用セレクター文字列への変換（encodeAuxModelSelector）など、表示とは独立した純粋関数も export する。
//  - 主な利用元: opentui-dialog-mount.tsx（<OpenTuiModelDialog> をマウント）、
//    dialog-data.ts（一覧データの組み立てと選択結果の処理でヘルパー関数を利用）。
//  - 「Parity of ...」とあるものは ink 版 ui/components/ModelDialog.tsx の同名ロジックの移植で、
//    両レンダラーで挙動を揃えることが設計方針。
// 冒頭（2 行目）の `@jsxImportSource @opentui/react` は JSX を OpenTUI の要素（<box>/<text>）として
// 変換させるためのプラグマ（コンパイラ指示コメント）。

import { useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import { toOriginalKey } from './key-map.js';
import type {
  InputModalities,
  AuthType,
  AvailableModel,
} from '@qwen-code/qwen-code-core';
import {
  DialogFrame,
  DialogSelect,
  FooterHint,
  dialogContentWidth,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';
import { useDialogFrameKeys } from './dialogs-shared.js';

// 【補足】一度に表示するモデル行数の上限（端末が十分高い場合でもこれ以上は出さずスクロールさせる）。
export const MAX_MODEL_ITEMS_TO_SHOW = 10;

/**
 * Height-cap parity of the ink ModelDialog: non-list chrome to reserve when
 * capping the visible model rows — outer border (2) + title/gap (2) + the
 * highlighted-entry detail panel (divider + up to 4 rows + margin, ~7) +
 * footer hint (2) + error-box rows when present. Mirrors
 * `MODEL_DIALOG_FIXED_ROWS` in ui/components/ModelDialog.tsx.
 *
 * 日本語
 * ink 版 ModelDialog と同じ高さ制限の計算: 表示するモデル行数を制限するときに確保しておく、
 * 一覧以外の固定部分（chrome）の行数。外枠 (2) + タイトルと余白 (2) + ハイライト項目の詳細パネル
 * （区切り線 + 最大 4 行 + 余白、約 7）+ フッターのヒント (2)、さらにエラーボックスがあればその行数。
 * ui/components/ModelDialog.tsx の `MODEL_DIALOG_FIXED_ROWS` と同じ値。
 */
export const MODEL_DIALOG_FIXED_ROWS = 14;
// 【補足】1 モデル行の高さ。説明文（description）を持つ項目が 1 つでもあれば 2 行で計算する。
export const MODEL_OPTION_ROW_HEIGHT = 1;
export const MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION = 2;

/**
 * Parity of the ink dialog's `maxModelItemsToShow` computation.
 * （ink 版ダイアログの `maxModelItemsToShow` 計算と同じロジック）
 * 【補足】(利用可能な端末高さ − 固定行数 − エラー行数) ÷ 1 行の高さ を、1 以上
 * MAX_MODEL_ITEMS_TO_SHOW 以下に丸めて返す。高さが不明（undefined）なら上限値をそのまま使う。
 * 例: 高さ 30・説明なし・エラーなし → floor((30-14-0)/1)=16 → 上限 10 に丸めて 10。
 */
export function computeModelDialogMaxItems(
  availableTerminalHeight: number | undefined,
  hasDescriptions: boolean,
  errorMessageRows: number,
): number {
  if (availableTerminalHeight === undefined) {
    return MAX_MODEL_ITEMS_TO_SHOW;
  }
  const rowHeight = hasDescriptions
    ? MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION
    : MODEL_OPTION_ROW_HEIGHT;
  return Math.max(
    1,
    Math.min(
      MAX_MODEL_ITEMS_TO_SHOW,
      Math.floor(
        (availableTerminalHeight - MODEL_DIALOG_FIXED_ROWS - errorMessageRows) /
          rowHeight,
      ),
    ),
  );
}

// 【補足】advisor モードで「助言役モデルを使わない（オフ）」を表す特別な選択キー。
// `$` 始まりにして実在のモデルの選択キー（`authType::modelId` 形式）と衝突しないようにしている。
export const ADVISOR_OFF_OPTION = '$advisor-off';

// 【補足】ダイアログの用途。'primary' は通常の会話モデル、それ以外は補助（auxiliary）モデルの選択。
// TypeScript の文字列リテラルのユニオン型で、Java の enum に近いが実体はただの文字列。
export type ModelDialogMode =
  | 'primary'
  | 'fast'
  | 'advisor'
  | 'voice'
  | 'vision'
  | 'compaction'
  | 'image';

/**
 * Parity of `formatModalities` in ModelDialog.tsx. （ModelDialog.tsx の `formatModalities` と同じ）
 * 【補足】モデルが受け付ける入力の種類を「text · image · pdf」のような表示文字列にする。
 * 情報が無い、または画像等が 1 つも無ければ「text-only」。t() は i18n（多言語化）の翻訳関数。
 */
export function formatModalities(modalities?: InputModalities): string {
  if (!modalities) return t('text-only');
  const parts: string[] = [];
  if (modalities.image) parts.push(t('image'));
  if (modalities.pdf) parts.push(t('pdf'));
  if (modalities.audio) parts.push(t('audio'));
  if (modalities.video) parts.push(t('video'));
  if (parts.length === 0) return t('text-only');
  return `${t('text')} · ${parts.join(' · ')}`;
}

/**
 * Parity of `maskApiKey` in ModelDialog.tsx. （ModelDialog.tsx の `maskApiKey` と同じ）
 * 【補足】API キーを画面に出すときの伏せ字処理（セキュリティ対策）。未設定なら「(not set)」、
 * 6 文字以下なら全部伏せて「***」、それ以上は先頭 3 文字と末尾 4 文字だけ残す（例: "sk-…abcd"）。
 */
export function maskApiKey(apiKey: string | undefined): string {
  if (!apiKey) return `(${t('not set')})`;
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return `(${t('not set')})`;
  if (trimmed.length <= 6) return '***';
  const head = trimmed.slice(0, 3);
  const tail = trimmed.slice(-4);
  return `${head}…${tail}`;
}

/**
 * Parity of `formatContextWindow` in ModelDialog.tsx. （ModelDialog.tsx の `formatContextWindow` と同じ）
 * 【補足】コンテキストウィンドウ（1 回に扱える最大トークン数）を「131,072 tokens」形式にする。
 * 0 や未定義なら「(unknown)」。
 */
export function formatContextWindow(size?: number): string {
  if (!size) return `(${t('unknown')})`;
  return `${size.toLocaleString('en-US')} tokens`;
}

/**
 * Parity of `buildModelSelectionKey` / `parseModelSelectionKey`: the \0
 * separator keeps same-id models on different baseUrls distinct.
 *
 * 日本語
 * `buildModelSelectionKey` / `parseModelSelectionKey` と同じ実装。\0（NUL 文字）区切りにより、
 * モデル ID が同じでも baseUrl（接続先エンドポイント）が違うモデルを別項目として区別できる。
 * 【補足】キーの形式: `authType::modelId` または `authType::modelId\0baseUrl`。
 * 例: `openai::qwen3-coder\0https://example.com/v1`。
 */
export function buildModelSelectionKey(
  authType: string,
  modelId: string,
  baseUrl?: string,
): string {
  const base = `${authType}::${modelId}`;
  return baseUrl ? `${base}\0${baseUrl}` : base;
}

// 【補足】buildModelSelectionKey の逆変換。`::` が無いキー（例: '$runtime|...' や ADVISOR_OFF_OPTION）は
// authType を空文字にしてキー全体を modelId とみなす。戻り値はオブジェクト型を直接書いた「インライン型」。
export function parseModelSelectionKey(key: string): {
  authType: string;
  modelId: string;
  baseUrl?: string;
} {
  const sep = '::';
  const idx = key.indexOf(sep);
  if (idx < 0) return { authType: '', modelId: key };

  const authType = key.slice(0, idx);
  const rest = key.slice(idx + sep.length);
  const nullIdx = rest.indexOf('\0');
  if (nullIdx >= 0) {
    return {
      authType,
      modelId: rest.slice(0, nullIdx),
      baseUrl: rest.slice(nullIdx + 1),
    };
  }
  return { authType, modelId: rest };
}

/**
 * Parity of `encodeAuxModelSelector` in ModelDialog.tsx: encode a selection
 * key into the `authType:modelId[\0baseUrl]` form persisted for the
 * fast/vision auxiliary models, keeping the baseUrl endpoint disambiguator
 * when the row carries one (#12760). Handles the three selection-key shapes.
 *
 * 日本語
 * ModelDialog.tsx の `encodeAuxModelSelector` と同じ実装: 選択キーを、fast/vision 補助モデル用に
 * 永続化される `authType:modelId[\0baseUrl]` 形式へ変換する。行が baseUrl を持つ場合は、
 * エンドポイントを区別するためにそれを残す（#12760）。3 種類の選択キー形式を扱う。
 * 【補足】3 つの形式:
 *  1. `authType::modelId[\0baseUrl]`（通常のレジストリモデル）→ `authType:modelId[\0baseUrl]`（コロン 1 つ）
 *  2. `$runtime|authType|modelId|...`（実行時に追加されたモデル）→ `authType:modelId`
 *  3. それ以外（ADVISOR_OFF_OPTION など）→ そのまま返す
 */
export function encodeAuxModelSelector(selected: string): string {
  if (selected.includes('::')) {
    const parsed = parseModelSelectionKey(selected);
    const selector = `${parsed.authType}:${parsed.modelId}`;
    // Parity of the ink dialog: the suffix is persisted registry-exact because
    // it is the routing key consumers compare with `===`. Egress surfaces scrub
    // it through `aux-model-selector.ts`.
    //
    // 日本語
    // ink 版ダイアログと同じ: 利用側が `===` で比較するルーティングキーなので、
    // baseUrl サフィックスはレジストリの値と完全一致する形で永続化する。
    // 外部へ出す箇所（画面表示など）では `aux-model-selector.ts` を通して除去（scrub）される。
    return parsed.baseUrl ? `${selector}\0${parsed.baseUrl}` : selector;
  }
  // 【補足】実行時モデルの選択キーは '|' 区切り。parts[1]=authType, parts[2]=modelId を取り出す。
  // どちらかが欠けていれば変換せず元の文字列を返す（不正形式でも落とさない防御的処理）。
  if (selected.startsWith('$runtime|')) {
    const parts = selected.split('|');
    return parts[1] && parts[2] ? `${parts[1]}:${parts[2]}` : selected;
  }
  return selected;
}

/** Keep the existing vision/image export while sharing aux-selector encoding. （既存の vision/image 用 export 名を残しつつ、補助セレクターの変換処理は共通化する） */
export function encodeVisionModelSelector(selected: string): string {
  return encodeAuxModelSelector(selected);
}

/**
 * Parity of the ModelDialog title line. （ModelDialog のタイトル行と同じ）
 * 【補足】mode に応じたタイトルに、保存先スコープ（workspace = このプロジェクトの設定 /
 * user = グローバル設定）の注記を付ける。ネストした三項演算子は Java の if-else 連鎖と同等。
 */
export function modelDialogTitle(
  mode: ModelDialogMode,
  persistScope?: 'workspace' | 'user',
): string {
  const base =
    mode === 'voice'
      ? t('Select Voice Model')
      : mode === 'vision'
        ? t('Select Vision Model')
        : mode === 'compaction'
          ? t('Select Compaction Model')
          : mode === 'image'
            ? t('Select Image Model')
            : mode === 'advisor'
              ? t('Select Advisor Model')
              : mode === 'fast'
                ? t('Select Fast Model')
                : t('Select Model');
  const suffix =
    persistScope === 'workspace'
      ? t(' (this project)')
      : persistScope === 'user'
        ? t(' (global)')
        : '';
  return base + suffix;
}

// 【補足】ダイアログの 1 行（1 モデル）を表すデータ。DialogListItem<string> を継承しているので
// `key`（= 選択キー文字列）を持つ。dialog-data.ts で AvailableModel などから組み立てられる。
// `?` 付きのプロパティは省略可能（Java でいう null 許容フィールドに近い）。
export interface OpenTuiModelEntry extends DialogListItem<string> {
  authType: string;
  /** model.label — the human display name. （model.label: 人間向けの表示名） */
  label: string;
  modelId: string;
  description?: string;
  // 【補足】isRuntime: 設定ファイルではなく実行時に登録されたモデル。
  // isQwenOAuth: 提供終了した Qwen OAuth 認証のモデル（警告表示や Base URL 非表示に使う）。
  isRuntime?: boolean;
  isQwenOAuth?: boolean;
  modalities?: InputModalities;
  contextWindowSize?: number;
  baseUrl?: string;
  // 【補足】envKey: API キーを読む環境変数の名前（キーの値そのものではない）。詳細パネルに表示される。
  envKey?: string;
  /** The registry entry behind this row (selection-time validation parity). （この行の元になったレジストリ項目。選択時の検証を ink 版と揃えるために保持） */
  model?: AvailableModel;
}

/**
 * Plain-text row title (colors are applied at render time). （プレーンテキストの行タイトル。色は描画時に付ける）
 * 【補足】例: `[openai] Qwen3 Coder (qwen3-coder) (Runtime)`。表示名と ID が同じなら ID の括弧は省く。
 */
export function formatModelOptionLabel(entry: OpenTuiModelEntry): string {
  if (entry.key === ADVISOR_OFF_OPTION) return entry.label;
  let label = `[${entry.authType}] ${entry.label}`;
  if (entry.modelId !== entry.label) label += ` (${entry.modelId})`;
  if (entry.isRuntime) label += ' (Runtime)';
  if (entry.isQwenOAuth && !entry.isRuntime) label += ` (${t('Discontinued')})`;
  return label;
}

// 【補足】OpenTuiModelDialog の props（React コンポーネントの引数）。
//  - entries: 表示するモデル一覧 / mode: 用途 / authType: 現在の認証方式（空表示のメッセージ用）
//  - persistScope: 保存先スコープ（タイトル注記用）/ initialKey: 初期カーソル位置の選択キー
//  - errorMessage: 直前の選択が失敗したときのエラー文 / onSelect・onClose: 親へのコールバック
//  - availableTerminalHeight: 一覧の表示行数を制限するための端末の残り高さ
export interface OpenTuiModelDialogProps {
  entries: readonly OpenTuiModelEntry[];
  mode: ModelDialogMode;
  authType?: AuthType;
  persistScope?: 'workspace' | 'user';
  initialKey?: string;
  errorMessage?: string | null;
  onSelect: (selectionKey: string) => void;
  onClose: () => void;
  availableTerminalHeight?: number;
}

// 【補足】モデル選択ダイアログ本体（React の関数コンポーネント）。
// opentui-dialog-mount.tsx から、/model 系コマンドでダイアログが開かれたときにマウントされる。
// 処理の流れ:
//  1. initialKey から初期カーソル位置を決め、端末高さから表示行数の上限を計算する。
//  2. useDialogSelect（dialogs-shared.tsx）でカーソル移動・数字キー選択・Enter 確定を扱う。
//  3. ハイライト中の項目の詳細（モダリティ / コンテキスト長 / Base URL / API キーの環境変数名）を下に表示する。
export function OpenTuiModelDialog(props: OpenTuiModelDialogProps) {
  const {
    entries,
    mode,
    authType,
    persistScope,
    initialKey,
    errorMessage,
    onSelect,
    onClose,
    availableTerminalHeight,
  } = props;

  const isAuxMode = mode !== 'primary';
  // 【補足】highlightedKey はカーソル移動のたびに onHighlight で更新され、詳細パネルの対象を決める。
  // まだ移動していない間は null で、その場合は initialKey の項目を詳細表示に使う。
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const { width: terminalWidth } = useTerminalDimensions();
  const ruleWidth = dialogContentWidth(terminalWidth);

  // 【補足】findIndex は見つからないと -1 を返すため、Math.max(0, …) で先頭に丸める。
  const initialIndex = initialKey
    ? Math.max(
        0,
        entries.findIndex((entry) => entry.key === initialKey),
      )
    : 0;

  // Height-capped list window (ink parity): on short terminals the detail
  // panel and footer stay visible instead of being pushed off-screen.
  // 高さ制限付きの一覧ウィンドウ（ink 版と同じ）: 背の低い端末でも、詳細パネルとフッターが
  // 画面外へ押し出されず表示され続けるようにする。
  // 【補足】エラーボックスは「余白など 2 行 + メッセージの行数」として計算する。
  const errorMessageRows = errorMessage
    ? 2 + errorMessage.split('\n').length
    : 0;
  const maxItemsToShow = computeModelDialogMaxItems(
    availableTerminalHeight,
    entries.some(
      (entry) =>
        typeof entry.description === 'string' &&
        entry.description.trim().length > 0,
    ),
    errorMessageRows,
  );

  const list = useDialogSelect({
    items: entries,
    initialIndex,
    focused: true,
    numbers: true,
    // The original intentionally omits the ▲/▼ arrows; window only.
    // 元実装は意図的に ▲/▼ のスクロール矢印を出さず、表示範囲（ウィンドウ）の制限だけを行う。
    maxItemsToShow,
    onSelect: (key) => onSelect(key),
    onHighlight: (key) => setHighlightedKey(key),
  });

  // 【補足】Esc で閉じる共通キー処理と、補助モードのときだけ有効な「← で閉じる」処理を登録する。
  useDialogFrameKeys({
    onEscape: onClose,
  });
  useLeftCloses({ enabled: isAuxMode, onClose });

  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
  const highlightedEntry =
    entries.find((entry) => entry.key === (highlightedKey ?? initialKey)) ??
    undefined;
  const hasModels = entries.length > 0;

  // 【補足】描画構成: タイトル → （モデルが無ければ案内文 / あれば選択リスト）→ 詳細パネル
  // （advisor の「オフ」項目では出さない。Qwen OAuth のモデルでは Base URL / API Key を出さない）
  // → エラーボックス → フッターのヒント。attributes={1} は太字（bold）指定。
  return (
    <DialogFrame>
      <text fg={C.text} attributes={1}>
        {modelDialogTitle(mode, persistScope)}
      </text>

      {!hasModels ? (
        <box flexDirection="column" marginTop={1}>
          <text fg={C.yellow}>
            {t(
              'No models available for the current authentication type ({{authType}}).',
              { authType: authType ? String(authType) : t('(none)') },
            )}
          </text>
          <box marginTop={1}>
            <text fg={C.dim}>
              {t(
                'Please configure models in settings.modelProviders or use environment variables.',
              )}
            </text>
          </box>
        </box>
      ) : (
        <box marginTop={1}>
          <DialogSelect
            items={entries}
            activeIndex={list.activeIndex}
            scrollOffset={list.scrollOffset}
            maxItemsToShow={maxItemsToShow}
            showNumbers={true}
            focused={true}
            onHover={list.setActiveIndex}
            onSelectIndex={list.selectIndex}
            onWheel={(direction) =>
              list.setActiveIndex(
                list.activeIndexRef.current + (direction === 'down' ? 1 : -1),
              )
            }
            renderLabel={(item, { titleColor }) => (
              <box flexDirection="column">
                <text fg={titleColor}>{formatModelOptionLabel(item)}</text>
                {item.description && <text fg={C.dim}>{item.description}</text>}
              </box>
            )}
          />
        </box>
      )}

      {highlightedEntry && highlightedEntry.key !== ADVISOR_OFF_OPTION && (
        <box flexDirection="column" marginTop={1}>
          <text fg={C.dim}>{'─'.repeat(ruleWidth)}</text>
          {highlightedEntry.isQwenOAuth && !highlightedEntry.isRuntime && (
            <box marginTop={1}>
              <text fg={C.yellow}>
                ⚠ {t('Discontinued — switch to Coding Plan or API Key')}
              </text>
            </box>
          )}
          <DetailRow
            label={t('Modality')}
            value={formatModalities(highlightedEntry.modalities)}
          />
          <DetailRow
            label={t('Context Window')}
            value={formatContextWindow(highlightedEntry.contextWindowSize)}
          />
          {!highlightedEntry.isQwenOAuth && (
            <box flexDirection="column">
              <DetailRow
                label="Base URL"
                value={highlightedEntry.baseUrl ?? t('(default)')}
              />
              <DetailRow
                label="API Key"
                value={highlightedEntry.envKey ?? t('(not set)')}
              />
            </box>
          )}
        </box>
      )}

      {errorMessage && (
        <box marginTop={1} paddingX={1}>
          <text fg={C.red}>✕ {errorMessage}</text>
        </box>
      )}

      <FooterHint text={t('Enter to select, ↑↓ to navigate, Esc to close')} />
    </DialogFrame>
  );
}

// 【補足】詳細パネルの「ラベル: 値」1 行。ラベル列を幅 16 に固定して値の開始位置を揃える。
function DetailRow(props: { label: string; value: string }) {
  return (
    <box flexDirection="row">
      <box width={16} flexShrink={0}>
        <text fg={C.dim}>{props.label}:</text>
      </box>
      <text fg={C.text}>{props.value}</text>
    </box>
  );
}

/**
 * In auxiliary model modes the original binds ← to close as well. （補助モデルのモードでは、元実装は ← キーでも閉じる）
 * 【補足】カスタムフック（use〜 で始まる関数）。useKeyboard でキー入力を購読し、enabled のときだけ反応する。
 * toOriginalKey（key-map.ts）で OpenTUI のキーイベントを ink 版と同じキー表現に変換してから判定している。
 */
function useLeftCloses(options: { enabled: boolean; onClose: () => void }) {
  useKeyboard((key) => {
    if (!options.enabled) return;
    const original = toOriginalKey(key);
    if (original.name === 'left') options.onClose();
  });
}
