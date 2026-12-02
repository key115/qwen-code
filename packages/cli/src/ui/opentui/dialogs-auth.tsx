/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Full /auth onboarding flow (#57, M4 fidelity pass): a native OpenTUI port
 * of ink's AuthDialog + ProviderSetupSteps. The navigation state machine
 * (main → alibaba/thirdparty-select → provider-setup), the setup-flow state
 * (useProviderSetupFlow — renderer-agnostic, reused verbatim from the ink
 * tree) and the final submit (buildInstallPlan → applyProviderInstallPlan,
 * the same write path useAuth.handleProviderSubmit drives) mirror the ink
 * implementation; only the view layer is OpenTUI.
 *
 * Known simplification vs ink (recorded in the gap tracker):
 *  - documentation/TOS links render as plain text (no OSC 8 in dialogs).
 *
 * 日本語
 * /auth のオンボーディングフロー全体（#57、M4 忠実度向上パス）: ink の AuthDialog +
 * ProviderSetupSteps を OpenTUI にネイティブ移植したもの。ナビゲーションのステートマシン
 * （main → alibaba/thirdparty-select → provider-setup）、セットアップフローの状態
 * （useProviderSetupFlow — レンダラー非依存で、ink 側のツリーからそのまま再利用）、
 * 最終送信（buildInstallPlan → applyProviderInstallPlan。useAuth.handleProviderSubmit が
 * 駆動するのと同じ書き込み経路）は ink 実装を写しており、OpenTUI なのは表示層だけ。
 *
 * ink に対する既知の簡略化（ギャップトラッカーに記録済み）:
 *  - ドキュメント/利用規約（TOS）のリンクはプレーンテキストで描画する（ダイアログでは OSC 8
 *    ハイパーリンクを使わない）。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI の /auth ダイアログ。LLM プロバイダー
// （QwenCloud / Alibaba ModelStudio / サードパーティ / カスタム）を選び、プロトコル・
// エンドポイント・API キー・モデル ID 等を順に入力して settings に書き込むウィザード。
// サブスクリプション（Qwen 購読）の認証待ち画面も含む。
// 主な呼び出し元: opentui-dialog-mount.tsx（OpenTuiAuthDialog をマウント）。
// 関連: ui/auth/useProviderSetupFlow.ts（ステップ遷移の状態管理）、
// ui/auth/AuthDialog.tsx / ProviderSetupSteps.tsx（ink 版の同等 UI）、
// packages/core のプロバイダー定義（QWENCLOUD_PROVIDERS 等）と applyProviderInstallPlan（設定書き込み）。
// 画面の大枠: AuthDialogFlow（ビュー階層の遷移）→ SetupSteps（ステップごとの部品）→ 各 *Step コンポーネント。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Command, keyMatchers } from '../keyMatchers.js';
import {
  useKeyboard,
  usePaste,
  useRenderer,
  useTerminalDimensions,
} from '@opentui/react';
import type { PasteEvent } from '@opentui/core';
import { decodePasteBytes } from '@opentui/core';
import type {
  BaseUrlOption,
  Config,
  ProviderConfig,
  ProviderSetupInputs,
  ModelWireApi,
  ModelSpec,
} from '@qwen-code/qwen-code-core';
import {
  QWENCLOUD_PROVIDERS,
  ALIBABA_PROVIDERS,
  THIRD_PARTY_PROVIDERS,
  AuthEvent,
  AuthType,
  applyProviderInstallPlan,
  buildInstallPlan,
  getModelsForProviderProtocol,
  customProvider,
  discoverProviderModels,
  findExistingProviderModels,
  findProviderById,
  getErrorMessage,
  logAuth,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import {
  createLoadedSettingsAdapter,
  getRawModelProviders,
} from '../../config/loadedSettingsAdapter.js';
import { t } from '../../i18n/index.js';
import { ICON, SPINNER_FRAMES, SPINNER_INTERVAL_MS } from '../constants.js';
import {
  useProviderSetupFlow,
  type ProviderSetupFlow,
  type SetupStep,
} from '../auth/useProviderSetupFlow.js';
import { normalizeModelIds } from '../auth/useAuth.js';
import {
  MAX_MODELS_TO_SHOW,
  MODEL_CUSTOM_INPUT_FOCUS_INDEX,
  MODEL_SEARCH_INPUT_FOCUS_INDEX,
  formatModelOptionLabel,
  modelOptionSearchText,
  type ModelOption,
} from '../auth/ProviderSetupSteps.js';
import { toOriginalKey } from './key-map.js';
import { isPrintableKeyInput } from './input-prompt-key.js';
import { normalizePastedText } from './input-prompt-model.js';
import {
  clipToWidth,
  sanitizeTerminalText,
  truncateToWidth,
} from '../utils/textUtils.js';
import { caretSpans, useLineEdit } from './line-edit.js';
import { Shell, shellBodyChromeRows } from './dialogs-misc.js';
import {
  findNextEnabledIndex,
  getSelectionScrollOffset,
  wrappedRows,
} from './dialogs-core.js';
import {
  DEFAULT_MAX_ITEMS_TO_SHOW,
  dialogContentWidth,
} from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { C } from './theme.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { useSubscription } from '../auth/use-subscription.js';
import type { HistoryItemInfo } from '../types.js';
import { subscriptionSuccessMessage } from '../auth/subscription-success.js';
import { activateSubscription } from '../auth/activate-subscription.js';
import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';

// ---------------------------------------------------------------------------
// Types & static data (AuthDialog parity)
// 型と静的データ（AuthDialog と同等）
// ---------------------------------------------------------------------------

// 【補足】ダイアログが今どの画面にいるかを表す文字列リテラルのユニオン型
// （Java の enum に近いが、実体はただの文字列）。
// subscription: 購読認証待ち / main: プロバイダー種別の選択 / *-select: 個別プロバイダーの選択 /
// provider-setup: 選んだプロバイダーの入力ウィザード。
type ViewLevel =
  | 'subscription'
  | 'main'
  | 'qwencloud-select'
  | 'alibaba-select'
  | 'thirdparty-select'
  | 'provider-setup';

type MainOption =
  | 'QWEN_SUBSCRIPTION'
  | 'QWENCLOUD'
  | 'ALIBABA_MODELSTUDIO'
  | 'THIRD_PARTY_PROVIDERS'
  | 'CUSTOM_PROVIDER';

// 【補足】ラジオリスト（単一選択リスト）1 行分の表示データ。isNew は「New」バッジ表示用。
interface RadioItem {
  key: string;
  isNew?: boolean;
  label: string;
  description?: string;
  disabled?: boolean;
  value: string;
}

const MAIN_ITEMS: RadioItem[] = [
  {
    key: 'QWENCLOUD',
    label: t('QwenCloud'),
    description: t(
      'Official recommended setup: Token Plan or Standard API Key',
    ),
    value: 'QWENCLOUD',
  },
  {
    key: 'ALIBABA_MODELSTUDIO',
    label: t('Alibaba ModelStudio'),
    description: t(
      'Official recommended setup: Coding Plan, Token Plan, or Standard API Key',
    ),
    value: 'ALIBABA_MODELSTUDIO',
  },
  {
    key: 'THIRD_PARTY_PROVIDERS',
    label: t('Third-party Providers'),
    description: t('Choose a built-in provider and connect with an API key'),
    value: 'THIRD_PARTY_PROVIDERS',
  },
  {
    key: 'CUSTOM_PROVIDER',
    label: t('Custom Provider'),
    description: t(
      'Manually connect a local server, proxy, or unsupported provider',
    ),
    value: 'CUSTOM_PROVIDER',
  },
];

// 【補足】API プロトコルの選択肢。value は AuthType（core 側の認証方式の列挙）で、
// 後段で OpenAI / Anthropic / Gemini 互換のどのクライアントを使うかを決める。
const PROTOCOL_ITEMS: RadioItem[] = [
  {
    key: AuthType.USE_OPENAI,
    label: t('OpenAI-compatible'),
    description: t('Standard OpenAI API format (most common)'),
    value: AuthType.USE_OPENAI,
  },
  {
    key: AuthType.USE_ANTHROPIC,
    label: t('Anthropic-compatible'),
    description: t('Anthropic Messages API format'),
    value: AuthType.USE_ANTHROPIC,
  },
  {
    key: AuthType.USE_GEMINI,
    label: t('Gemini-compatible'),
    description: t('Google Gemini API format'),
    value: AuthType.USE_GEMINI,
  },
];

const VIEW_TITLES: Record<string, () => string> = {
  main: () => t('Connect a Provider'),
  'qwencloud-select': () => t('QwenCloud · Access Method'),
  'alibaba-select': () => t('Alibaba ModelStudio · Access Method'),
  'thirdparty-select': () => t('Third-party Providers · Provider'),
};

function providerToItem(config: ProviderConfig): RadioItem {
  return {
    key: config.id,
    label: t(config.label),
    description: t(config.description),
    value: config.id,
  };
}

// 【補足】セットアップのステップ ID（useProviderSetupFlow の SetupStep）を、
// ステップ見出し用の表示ラベルに変換する。baseUrl はプロバイダー定義の上書きラベルや、
// 選択式（配列）か自由入力かで表記が変わる。
function getStepLabel(step: string | null, p: ProviderConfig): string {
  if (step === 'protocol') return t('Protocol');
  if (step === 'wireApi') return t('API');
  if (step === 'baseUrl') {
    if (p.uiLabels?.baseUrlStepTitle) return t(p.uiLabels.baseUrlStepTitle);
    return Array.isArray(p.baseUrl) ? t('Endpoint') : t('Base URL');
  }
  if (step === 'apiKey') return t('API Key');
  if (step === 'models') return t('Model IDs');
  if (step === 'advancedConfig') return t('Advanced Config');
  if (step === 'review') return t('Review');
  return '';
}

// 【補足】ドキュメント URL は固定文字列か、baseUrl（リージョン等）に応じて URL を返す関数のどちらか。
function resolveDocumentationUrl(
  config: ProviderConfig,
  baseUrl: string,
): string | undefined {
  if (!config.documentationUrl) return undefined;
  return typeof config.documentationUrl === 'function'
    ? config.documentationUrl(baseUrl)
    : config.documentationUrl;
}

const NAV_HINT_SELECT = t('Enter to select, ↑↓ to navigate, Esc to go back');
const NAV_HINT_INPUT = t('Enter to submit, Esc to go back');

// The model-IDs step's runs, hoisted so the region budget measures the same
// strings the step paints.
// モデル ID ステップのテキスト run。領域の行予算がステップが描画するのと同じ文字列を
// 計測できるよう、定数としてモジュールのトップレベルに引き上げている。
const MODELS_INTRO = t(
  'Enter model IDs directly. Use commas to configure multiple models.',
);
const MODELS_CHECKED_NOTE = t(
  'Checked recommended models are applied on submit but not copied into the input.',
);
const MODELS_RECOMMENDED = t('Recommended models');
const MODELS_SEARCH = t('Search');
const MODELS_EMPTY = t('No recommended models match.');
const MODELS_HINT = t(
  'Enter to submit, ↑↓/Tab to switch input, search, and recommendations, Space to toggle recommendations, Esc to go back',
);

// ---------------------------------------------------------------------------
// Shared view primitives
// 共通の表示用プリミティブ
// ---------------------------------------------------------------------------

/**
 * The item window a wizard radio list pays out of the region: an item paints
 * its label and, when it carries one, its description — one physical row
 * each, the runs clipped to the columns the row owns — with a margin row
 * between items, so a region row budget paints floor((budget + 1) / stride)
 * items. A zero-row window paints nothing, and the list's keys refuse the
 * rows nothing painted. ink's selection-list cap applies throughout.
 *
 * 日本語
 * ウィザードのラジオリストが領域から支払う項目の窓: 1 項目はラベルと（あれば）説明を描画し、
 * それぞれ物理 1 行 — 各 run はその行が持つ列幅に切り詰める — 、項目間にマージン 1 行が入る。
 * したがって領域の行予算 budget では floor((budget + 1) / stride) 個の項目を描画できる。
 * 0 行の窓は何も描画せず、リストのキー操作は何も描画されていない行を拒否する。
 * ink の選択リストの上限（cap）は常に適用される。
 * 【補足】stride = 1 項目の行数 + マージン 1 行。最後の項目の後ろにはマージンが無いので budget に +1 する。
 * 例: 説明付き（2 行/項目, stride=3）で budget=8 → floor(9/3)=3 項目。
 */
function wizardListWindow(
  regionHeight: number | undefined,
  chromeRows: number,
  itemCount: number,
  rowsPerItem: 1 | 2,
): number {
  if (regionHeight === undefined) {
    return Math.min(DEFAULT_MAX_ITEMS_TO_SHOW, itemCount);
  }
  const budget = regionHeight - chromeRows;
  const stride = rowsPerItem + 1;
  return Math.max(
    0,
    Math.min(
      DEFAULT_MAX_ITEMS_TO_SHOW,
      itemCount,
      Math.floor((budget + 1) / stride),
    ),
  );
}

// 【補足】ラジオリストの描画専用コンポーネント（キー処理は持たない）。カーソル行は緑の「›」で示し、
// disabled 行は淡色にする。引数は分割代入（destructuring）で受け取り、`= 0` はデフォルト値。
function RadioList({
  items,
  cursor,
  offset = 0,
  maxItems,
  marginTop = 1,
}: {
  items: RadioItem[];
  cursor: number;
  /** First item the window paints; it follows the cursor. （窓が描画する最初の項目。カーソルに追従する） */
  offset?: number;
  /** The items the region budget pays for; undefined paints them all. （領域の行予算で表示できる項目数。undefined ならすべて描画する） */
  maxItems?: number;
  /**
   * The list's margin row, charged in the caller's chrome count; a region
   * too short for even one item sheds it (and drops the charge to match)
   * before it sheds the last item.
   *
   * 日本語
   * リストの上マージン行。呼び出し側の枠行数（chrome）に計上される。1 項目すら入らないほど
   * 低い領域では、最後の項目を落とす前にまずこのマージンを捨てる（計上もそれに合わせて減らす）。
   */
  marginTop?: number;
}) {
  const { width } = useTerminalDimensions();
  const runWidth = Math.max(1, dialogContentWidth(width) - 2);
  const windowed =
    maxItems === undefined ? items : items.slice(offset, offset + maxItems);
  return (
    <box flexDirection="column" marginTop={marginTop}>
      {windowed.map((item, windowIndex) => {
        const selected = offset + windowIndex === cursor && !item.disabled;
        const showNew = item.isNew && runWidth > 4;
        return (
          <box
            key={item.key}
            id={
              selected
                ? 'screen-reader-selected-auth'
                : 'screen-reader-unselected-auth'
            }
            flexDirection="column"
            marginTop={windowIndex === 0 ? 0 : 1}
          >
            <box flexDirection="row" alignItems="flex-start">
              <box minWidth={2} flexShrink={0}>
                <text fg={item.disabled ? C.dim : selected ? C.green : C.text}>
                  {selected ? '›' : ' '}
                </text>
              </box>
              <box flexDirection="column" flexGrow={1}>
                <text fg={item.disabled ? C.dim : selected ? C.green : C.text}>
                  {truncateToWidth(
                    item.label,
                    showNew ? runWidth - 4 : runWidth,
                  )}
                  {showNew && <span fg={C.accent}> New</span>}
                </text>
                {item.description ? (
                  <text fg={C.dim}>
                    {truncateToWidth(item.description, runWidth)}
                  </text>
                ) : null}
              </box>
            </box>
          </box>
        );
      })}
    </box>
  );
}

/**
 * A dialog field's text with ink's software cursor: the cell under the caret
 * drawn on a background, and an empty field putting that cell on its
 * placeholder's first character so it still shows where text will start.
 *
 * 日本語
 * ink のソフトウェアカーソル付きでダイアログ入力欄のテキストを描画する: キャレット下のセルを
 * 背景色付きで描き、空の入力欄ではそのセルをプレースホルダーの先頭文字に置いて、
 * 入力がどこから始まるかを示す。
 * 【補足】id 属性の `screen-reader-caret-*` はスクリーンリーダー向けの出力（a11y）で使われる識別子。
 */
function FieldText({
  value,
  caret,
  placeholder,
  active,
}: {
  value: string;
  caret: number;
  placeholder?: string;
  active?: boolean;
}) {
  if (value.length === 0 && placeholder) {
    if (!active)
      return (
        <text id={`screen-reader-caret-inactive-${caret}`} fg={C.dim}>
          {placeholder}
        </text>
      );
    return (
      <>
        <text id={`screen-reader-caret-active-${caret}`} bg={C.accent}>
          {placeholder.slice(0, 1)}
        </text>
        <text fg={C.dim}>{placeholder.slice(1)}</text>
      </>
    );
  }
  const spans = caretSpans({ text: value, cursor: caret });
  const before = sanitizeTerminalText(spans.before);
  const after = sanitizeTerminalText(spans.after);
  // 【補足】下の JSX 内の英語コメントの訳: キャレット位置の文字は、どこにフォーカスがあっても値の一部である。
  // どの入力欄にキャレットがあるかを示すのはハイライトだけ。非アクティブ時にこの文字を落とすと、
  // 保持している値より 1 文字短く表示されてしまう。
  return (
    <>
      {before ? <text fg={C.text}>{before}</text> : null}
      {/* The character belongs to the value whatever owns the focus; only the
          highlight says which field the caret is in. Dropping it while inactive
          would print a value one character shorter than the one held. */}
      {active ? (
        <text id={`screen-reader-caret-active-${caret}`} bg={C.accent}>
          {sanitizeTerminalText(spans.at) || ' '}
        </text>
      ) : (
        <text id={`screen-reader-caret-inactive-${caret}`} fg={C.text}>
          {sanitizeTerminalText(spans.at)}
        </text>
      )}
      {after ? <text fg={C.text}>{after}</text> : null}
    </>
  );
}

// 【補足】「> 」プロンプト付きの 1 行入力欄。secret=true（API キー等）では id を
// 'screen-reader-protected-input' にし、screen-reader-presentation.ts が「Protected input」として
// 扱うことで、スクリーンリーダー出力に値が漏れないようにする。
function InputLine({
  value,
  caret,
  placeholder,
  active,
  marginTop = 1,
  secret = false,
}: {
  secret?: boolean;
  value: string;
  caret: number;
  placeholder?: string;
  active?: boolean;
  marginTop?: number;
}) {
  return (
    <box
      id={
        secret
          ? 'screen-reader-protected-input'
          : value.length === 0 && placeholder
            ? 'screen-reader-input-line-placeholder'
            : 'screen-reader-input-line'
      }
      flexDirection="row"
      marginTop={marginTop}
    >
      <text id="screen-reader-input-glyph" fg={C.accent}>
        {'> '}
      </text>
      <FieldText
        value={value}
        caret={caret}
        placeholder={placeholder}
        active={active}
      />
    </box>
  );
}

/**
 * Shared single-line text-input key handling (backend ask-user parity). Returns
 * the caret offset so the row can put its cursor cell where ink's would be. The
 * submit's own verdict is what settles the field, so a step that reports nothing
 * cannot leave the latch unarmed. `retrySeq` re-arms it: on the last step a
 * `true` only means the install was fired, and when that install fails the same
 * step stays mounted for the rest of the dialog's life.
 *
 * 日本語
 * 1 行テキスト入力の共通キー処理（バックエンドの ask-user と同等）。キャレット位置を返すので、
 * 行は ink と同じ位置にカーソルセルを置ける。入力欄を確定させるのは送信自身の判定結果なので、
 * 何も報告しないステップがラッチを未設定のまま残すことはない。`retrySeq` はラッチを再設定する:
 * 最後のステップでの `true` は「インストールを開始した」ことしか意味せず、そのインストールが
 * 失敗すると、同じステップがダイアログの残りの寿命の間マウントされ続けるため。
 * 【補足】処理の流れ: Enter → onSubmit(現在の文字列) が true なら settle（以後のキーを無視）。
 * CLEAR_INPUT（Ctrl+C 等）で全消去、それ以外は line.handleKey（カーソル移動・削除等）か、
 * 印字可能文字なら挿入する。カスタムフック（use〜）は React のルールで常に同じ順序で呼ぶ必要がある。
 */
function useLineInputKeys(
  value: string,
  onChange: (next: string) => void,
  onSubmit: (text: string) => boolean,
  retrySeq: number,
): number {
  const line = useLineEdit(value, onChange, retrySeq);
  useKeyboard((key) => {
    if (line.settled) return;
    const o = toOriginalKey(key);
    if (o.name === 'return' || o.name === 'enter') {
      if (onSubmit(line.text)) line.settle();
      return;
    }
    if (keyMatchers[Command.CLEAR_INPUT](o)) {
      line.clear();
      return;
    }
    if (!line.handleKey(o) && isPrintableKeyInput(key)) {
      line.insert(key.sequence);
    }
  });
  // Bracketed pastes arrive as one PasteEvent with no keypress per character
  // (ink parity: its keypress state machine broadcasts the buffered paste as a
  // single `paste` key, which TextInput's buffer inserts verbatim). The main
  // composer's editor is unfocused while a dialog owns input, so consume the
  // paste here instead of letting it drop.
  //
  // 日本語
  // ブラケットペーストは 1 文字ごとのキー押下ではなく 1 つの PasteEvent として届く（ink と同等:
  // ink のキー入力ステートマシンはバッファした貼り付けを 1 つの `paste` キーとしてブロードキャストし、
  // TextInput のバッファがそれをそのまま挿入する）。ダイアログが入力を占有している間はメインの
  // 入力欄（composer）のエディタはフォーカスを失っているので、貼り付けが失われないようここで消費する。
  usePaste((event: PasteEvent) => {
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    line.insert(text);
  });
  return line.caret;
}

// ---------------------------------------------------------------------------
// Setup steps (ProviderSetupSteps parity)
// セットアップの各ステップ（ProviderSetupSteps と同等）
// ---------------------------------------------------------------------------

/** The region budget a radio-list step windows itself from, and the chrome
 * rows the step's view already spent (the Shell frame, the footer hint, and
 * an armed error).
 * 日本語: ラジオリスト型ステップが表示窓を切り出す元となる領域の行予算と、そのステップの
 * 画面がすでに消費した枠行数（Shell の枠、フッターのヒント、表示中のエラー）。 */
interface StepWindow {
  regionHeight: number | undefined;
  chromeRows: number;
  /** The shell and error rows alone, for a step that paints its own hint. （Shell とエラーの行だけ。自前でヒントを描画するステップ用） */
  baseChromeRows: number;
}

type StepWindowProps = { flow: ProviderSetupFlow; window: StepWindow };

// 【補足】プロトコル選択ステップ。プロバイダーが対応するプロトコル（protocolOptions）だけを表示し、
// Enter で flow.selectProtocol を呼んで次のステップへ進める。
// `provider!` の `!` は非 null アサーション（null でないとコンパイラに伝える。実行時チェックはしない）。
// useBatchSafeCursor（batch-cursor.ts）は、1 回の入力バッチ内で連続したキーでも最新のカーソル値を
// cursorRef から読めるようにするフック。maxItems < 1（何も描画されていない）ならキー操作を無視する。
function ProtocolStep({ flow, window }: StepWindowProps) {
  const provider = flow.state.provider!;
  const items = useMemo(() => {
    const protocolOpts = provider.protocolOptions ?? [provider.protocol];
    return PROTOCOL_ITEMS.filter((p) =>
      protocolOpts.includes(p.value as AuthType),
    );
  }, [provider]);
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor(() =>
    Math.max(
      0,
      items.findIndex((item) => item.value === flow.state.protocol),
    ),
  );
  const maxItems = wizardListWindow(
    window.regionHeight,
    window.chromeRows,
    items.length,
    2,
  );
  const offset = getSelectionScrollOffset(cursor, items.length, maxItems);
  useKeyboard((key) => {
    if (maxItems < 1) return;
    const o = toOriginalKey(key);
    if (o.name === 'up' || o.name === 'down') {
      setCursor(findNextEnabledIndex(items, cursorRef.current, o.name));
    } else if (o.name === 'return') {
      const item = items[cursorRef.current];
      if (item) flow.selectProtocol(item.value as AuthType);
    }
  });
  return (
    <>
      <RadioList
        items={items}
        cursor={cursor}
        offset={offset}
        maxItems={maxItems}
      />
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_SELECT}</text>
      </box>
    </>
  );
}

// 【補足】OpenAI 互換の API 形式（wire API）選択ステップ: Chat Completions か Responses API か。
// 選択肢は常に 2 つなので ↑ で 0、↓ で 1 に固定的に移動する。
function ApiStep({ flow, window }: StepWindowProps) {
  const items: RadioItem[] = [
    {
      key: 'chat-completions',
      label: t('Chat Completions'),
      value: 'chat-completions',
    },
    { key: 'responses', label: t('Responses'), value: 'responses' },
  ];
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor(
    flow.state.wireApi === 'responses' ? 1 : 0,
  );
  const maxItems = wizardListWindow(
    window.regionHeight,
    window.chromeRows,
    items.length,
    1,
  );
  const offset = getSelectionScrollOffset(cursor, items.length, maxItems);
  useKeyboard((key) => {
    if (maxItems < 1) return;
    const o = toOriginalKey(key);
    if (o.name === 'up') setCursor(0);
    else if (o.name === 'down') setCursor(1);
    else if (o.name === 'return')
      flow.selectWireApi(items[cursorRef.current]!.value as ModelWireApi);
  });
  return (
    <>
      <RadioList
        items={items}
        cursor={cursor}
        offset={offset}
        maxItems={maxItems}
      />
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_SELECT}</text>
      </box>
    </>
  );
}

// 【補足】エンドポイントを候補（リージョン別 URL 等）から選ぶステップ。プロバイダー定義の
// baseUrl が配列（BaseUrlOption[]）のときに使われる。`as` は型アサーション（Java のキャストに近いが実行時検査なし）。
function BaseUrlSelectStep({
  provider,
  flow,
  window,
}: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  window: StepWindow;
}) {
  const options = provider.baseUrl as BaseUrlOption[];
  const items: RadioItem[] = options.map((opt) => ({
    key: opt.id,
    label: t(opt.label),
    description: opt.url,
    value: opt.url,
  }));
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor(
    flow.state.baseUrlOptionIndex,
  );
  const maxItems = wizardListWindow(
    window.regionHeight,
    window.chromeRows,
    items.length,
    2,
  );
  const offset = getSelectionScrollOffset(cursor, items.length, maxItems);
  useKeyboard((key) => {
    if (maxItems < 1) return;
    const o = toOriginalKey(key);
    if (o.name === 'up' || o.name === 'down') {
      const next = findNextEnabledIndex(items, cursorRef.current, o.name);
      setCursor(next);
      // ink onHighlight parity: remember the highlighted option so a
      // go-back later restores the cursor.
      // ink の onHighlight と同等: ハイライトした選択肢を記憶し、後で「戻る」したときにカーソル位置を復元する。
      const item = items[next];
      if (item) flow.highlightBaseUrl(item.value);
    } else if (o.name === 'return') {
      const item = items[cursorRef.current];
      if (item) flow.selectBaseUrl(item.value);
    }
  });
  return (
    <>
      <RadioList
        items={items}
        cursor={cursor}
        offset={offset}
        maxItems={maxItems}
      />
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_SELECT}</text>
      </box>
    </>
  );
}

// 【補足】エンドポイント URL を自由入力するステップ（カスタムプロバイダー等）。
// 入力の検証は flow.submitBaseUrl（useProviderSetupFlow.ts）が行い、エラーは baseUrlError に入る。
function BaseUrlInputStep({
  flow,
  documentationUrl,
  retrySeq,
}: {
  flow: ProviderSetupFlow;
  documentationUrl?: string;
  retrySeq: number;
}) {
  const caret = useLineInputKeys(
    flow.state.baseUrl,
    flow.changeBaseUrl,
    (text) => flow.submitBaseUrl(text),
    retrySeq,
  );
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={C.text}>{t('Enter the API endpoint for this protocol.')}</text>
      <InputLine
        value={flow.state.baseUrl}
        caret={caret}
        placeholder={
          flow.state.baseUrlPlaceholder || 'https://api.openai.com/v1'
        }
        active
      />
      {flow.state.baseUrlError && (
        <box marginTop={1}>
          <text fg={C.red}>{flow.state.baseUrlError}</text>
        </box>
      )}
      {documentationUrl && (
        <box marginTop={1}>
          <text
            fg={C.purple}
          >{`${t('Documentation')}: ${documentationUrl}`}</text>
        </box>
      )}
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_INPUT}</text>
      </box>
    </box>
  );
}

// 【補足】API キー入力ステップ。InputLine に secret を付け、スクリーンリーダーには保護入力として扱わせる。
// 【補足】画面上の表示自体はマスクされず、入力値がそのまま描画される（FieldText は値を素通しする）。
function ApiKeyStep({
  provider,
  flow,
  retrySeq,
}: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  retrySeq: number;
}) {
  const docUrl = resolveDocumentationUrl(provider, flow.state.baseUrl);
  const caret = useLineInputKeys(
    flow.state.apiKey,
    flow.changeApiKey,
    (text) => flow.submitApiKey(text),
    retrySeq,
  );
  return (
    <box flexDirection="column" marginTop={1}>
      {docUrl && (
        <box marginTop={1}>
          <text fg={C.purple}>{`${t('Documentation')}: ${docUrl}`}</text>
        </box>
      )}
      <InputLine
        secret
        value={flow.state.apiKey}
        caret={caret}
        placeholder={provider.apiKeyPlaceholder ?? 'sk-...'}
        active
      />
      {flow.state.apiKeyError && (
        <box marginTop={1}>
          <text fg={C.red}>{flow.state.apiKeyError}</text>
        </box>
      )}
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_INPUT}</text>
      </box>
    </box>
  );
}

// 【補足】重複除去（挿入順を保つ）。Set に入れてスプレッドで配列に戻すのは JS の定番イディオム。
function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)];
}

// 【補足】モデル一覧をプロバイダーの API から取得（discovery）してから ModelsStep を表示するラッパー。
// 処理の流れ:
//  1. useEffect で discoverProviderModels（packages/core）を非同期に呼ぶ。
//  2. 取得できればその一覧（source='provider'）、失敗/未対応なら静的定義の一覧（source='fallback'）を使う。
//  3. 取得中は「Loading models from provider…」を表示。
// AbortController で、ステップ離脱時や入力値変更時に進行中のリクエストを中断する。`active` フラグは
// アンマウント後に setState しないためのガード。カスタムプロバイダーではリダイレクトを禁止（maxRedirects: 0）し、
// API キーが別ホストへ送られるのを防ぐ【推測】。
// useKeyboard(() => {}) は空のハンドラーで、読み込み中のキー入力を何もしない形で受け止める。
function DiscoveringModelsStep(props: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  retrySeq: number;
  window: StepWindow;
}) {
  const { provider, flow } = props;
  const [snapshot, setSnapshot] = useState<{
    models: ModelSpec[];
    source: 'provider' | 'fallback';
  } | null>(null);
  const { baseUrl, apiKey, protocol, wireApi } = flow.state;
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const models = provider.models ?? [];
    void discoverProviderModels({
      baseUrl,
      apiKey,
      staticModels: models,
      protocol:
        protocol === AuthType.USE_ANTHROPIC
          ? 'anthropic'
          : wireApi === 'responses'
            ? 'openai-responses'
            : 'openai',
      ...(provider.uiGroup === 'custom' ? { maxRedirects: 0 } : {}),
      signal: controller.signal,
    }).then((discovered) => {
      if (active) {
        setSnapshot({
          models: discovered ?? models,
          source: discovered ? 'provider' : 'fallback',
        });
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [apiKey, baseUrl, protocol, wireApi, provider.models, provider.uiGroup]);
  useKeyboard(() => {});
  if (!snapshot) {
    return (
      <box flexDirection="column" marginTop={1}>
        <text fg={C.dim}>{t('Loading models from provider…')}</text>
        <box marginTop={1}>
          <text fg={C.dim}>{t('Esc to go back')}</text>
        </box>
      </box>
    );
  }
  return (
    <ModelsStep
      {...props}
      models={snapshot.models}
      recommendationSource={snapshot.source}
      syncChangesToFlow={false}
    />
  );
}

/**
 * Model IDs step. Custom IDs and the recommended multi-select both feed the
 * shared flow.state.modelIds, exactly like the ink ModelIdsStep this mirrors.
 *
 * 日本語
 * モデル ID ステップ。カスタム ID 入力と推奨モデルの複数選択の両方が共有の flow.state.modelIds に
 * 流れ込む。写し元である ink の ModelIdsStep と全く同じ。
 */
function ModelsStep({
  provider,
  flow,
  retrySeq,
  window,
  models = provider.models ?? [],
  recommendationSource,
  syncChangesToFlow = true,
}: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  retrySeq: number;
  window: StepWindow;
  models?: ModelSpec[];
  recommendationSource?: 'provider' | 'fallback';
  syncChangesToFlow?: boolean;
}) {
  // ink ModelIdsStep parity: rows carry the formatted label (id padded to the
  // description column plus context/thinking/modality details), the list is a
  // search-filtered window of MAX_MODELS_TO_SHOW rows, and focus is conveyed by
  // colour alone — ink draws no cursor glyph here.
  //
  // 日本語
  // ink の ModelIdsStep と同等: 各行は整形済みラベル（ID を説明列までパディングし、コンテキスト長・
  // thinking・モダリティの詳細を付けたもの）を持ち、リストは検索で絞り込んだ MAX_MODELS_TO_SHOW 行の窓。
  // フォーカスは色だけで示す — ink はここにカーソル記号を描かない。
  // 【補足】フォーカス位置 focus の意味: -2 = カスタム ID 入力欄（MODEL_CUSTOM_INPUT_FOCUS_INDEX）、
  // -1 = 検索欄（MODEL_SEARCH_INPUT_FOCUS_INDEX）、0 以上 = 絞り込み後の推奨モデル一覧の行番号。
  // 最終的なモデル ID = カスタム入力をカンマ分割したもの ＋ チェックした推奨モデル（重複除去）。
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      models.map((model) => ({
        key: model.id,
        value: model.id,
        label: formatModelOptionLabel(model),
      })),
    [models],
  );
  const hasSelectableModels = modelOptions.length > 0;
  const selectedModelIds = useMemo(
    () => normalizeModelIds(flow.state.modelIds),
    [flow.state.modelIds],
  );
  const recommendedIds = useMemo(
    () => new Set(modelOptions.map((item) => item.key)),
    [modelOptions],
  );
  // The handler below reads the mirror, not this value: arrows and the Space
  // that follows them arrive in one stdin read, against the render that
  // registered the handler.
  // 下のハンドラーはこの値ではなくミラー（ref）を読む: 矢印キーとそれに続く Space は、
  // ハンドラーを登録したレンダーに対して 1 回の stdin 読み取りでまとめて届くため。
  const {
    cursor: focus,
    cursorRef: focusRef,
    setCursor: setFocus,
  } = useBatchSafeCursor(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
  // 【補足】カスタム入力欄の初期値: 既存のモデル ID のうち推奨一覧にないもの。プロバイダーから
  // 取得した一覧を表示している場合は、静的定義にあるが明示指定されていない ID も除外する。
  // useState に関数を渡すと初回レンダー時だけ評価される（遅延初期化）。
  const [customText, setCustomText] = useState(() =>
    selectedModelIds
      .filter(
        (id) =>
          !recommendedIds.has(id) &&
          (recommendationSource !== 'provider' ||
            !provider.models?.some((model) => model.id === id) ||
            flow.state.explicitModelIds.includes(id)),
      )
      .join(', '),
  );
  // Keystrokes of one burst are handled against the render that registered the
  // handler, whose `checked` set is already stale by the second Space. The
  // mirror is written synchronously so each tick sees the previous one.
  // 1 回のバースト内のキー入力は、ハンドラーを登録したレンダーに対して処理されるので、その
  // `checked` 集合は 2 回目の Space の時点ですでに古い。ミラーを同期的に書き込み、各入力が
  // 直前の結果を見られるようにする。
  const {
    value: checked,
    ref: checkedRef,
    setValue: setChecked,
  } = useBatchSafeState<ReadonlySet<string>>(
    () => new Set(selectedModelIds.filter((id) => recommendedIds.has(id))),
  );
  const [searchText, setSearchText] = useState('');

  // 【補足】入力欄とチェック状態の変更を flow.state.modelIds に反映する。
  // syncChangesToFlow=false（DiscoveringModelsStep 経由）のときは途中経過を flow に書かず、
  // エラー表示だけ消す。最終値は submit 時にまとめて渡す。
  // useCallback は依存値が変わらない限り同じ関数オブジェクトを返す（不要な再生成を防ぐ）。
  const syncModelIds = useCallback(
    (custom: string, keys: ReadonlySet<string>) => {
      if (!syncChangesToFlow) {
        flow.clearModelIdsError();
        return;
      }
      flow.changeModelIds(
        uniqueIds([...normalizeModelIds(custom), ...keys]).join(', '),
      );
    },
    [flow, syncChangesToFlow],
  );

  const updateCustom = useCallback(
    (next: string) => {
      setCustomText(next);
      syncModelIds(next, checkedRef.current);
    },
    [syncModelIds, checkedRef],
  );

  // ink keeps this field in a TextInput whose buffer survives the list taking
  // focus, so the caret is still where it was left when Tab comes back. The
  // retry counter is the mount key: models is the last step of every preset
  // flow, so its Enter only fires the install, and a rejected install leaves
  // this very step mounted with the latch that Enter armed.
  //
  // 日本語
  // ink はこのフィールドを、リストがフォーカスを取っても内容が残る TextInput に持つので、Tab で
  // 戻ってきたときもキャレットは離れたときの位置にある。リトライカウンター（retrySeq）がマウントキー:
  // モデルはどのプリセットフローでも最後のステップなので、その Enter はインストールを開始するだけで、
  // インストールが拒否されると、Enter が設定したラッチのままこのステップがマウントされ続けるため。
  const custom = useLineEdit(customText, updateCustom, retrySeq);
  const search = useLineEdit(searchText, setSearchText, retrySeq);

  const filtered = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return modelOptions;
    return modelOptions.filter((item) =>
      modelOptionSearchText(item).includes(query),
    );
  }, [modelOptions, searchText]);

  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  // The row's radio box owns four columns of the content width.
  // 行のラジオボックス部分がコンテンツ幅のうち 4 列を占める。
  const modelLabelWidth = Math.max(1, contentWidth - 4);
  const modelIdsError = flow.state.modelIdsError;
  const heading =
    recommendationSource === 'provider'
      ? t('Models · from the provider · {{count}} checked', {
          count: String(checked.size),
        })
      : MODELS_RECOMMENDED +
        (recommendationSource === 'fallback'
          ? t(' · provider list unavailable, showing built-ins')
          : '');
  const checkedNote =
    recommendationSource === 'provider'
      ? t('Checked models are applied on submit but not copied into the input.')
      : MODELS_CHECKED_NOTE;
  const emptyText =
    recommendationSource === 'provider' ? t('No models match.') : MODELS_EMPTY;
  const modelsHint =
    recommendationSource === 'provider'
      ? t(
          'Enter to submit, ↑↓/Tab to switch input, search, and models, Space to toggle models, Esc to go back',
        )
      : MODELS_HINT;
  // Every run the step paints besides the list rows, measured at the content
  // width so a wrapped run is charged the rows it occupies: the step's own
  // margin, the intro, the custom-ID input line, the checked-note, the
  // "Recommended models" heading, the search label and its input line, the
  // list's margin row, an armed error and the footer key legend. The shell's
  // rows and its own error come from the caller.
  //
  // 日本語
  // リスト行以外にこのステップが描画するすべての run を、コンテンツ幅で計測する。折り返す run には
  // 実際に占める行数を課金するため: ステップ自身のマージン、導入文、カスタム ID 入力行、
  // チェック済みの注記、「Recommended models」見出し、検索ラベルとその入力行、リストのマージン行、
  // 表示中のエラー、フッターのキー説明。Shell の行とその Shell 自身のエラーは呼び出し側から来る。
  // 【補足】`(1 + wrappedRows(...))` の 1 は、その要素の marginTop={1} の分。
  const modelsChromeRows =
    window.baseChromeRows +
    // the step's own margin row
    // （ステップ自身のマージン行）
    1 +
    (1 + wrappedRows(MODELS_INTRO, contentWidth)) +
    // the custom-ID input line and its margin row
    // （カスタム ID 入力行とそのマージン行）
    2 +
    wrappedRows(checkedNote, contentWidth) +
    (1 + wrappedRows(heading, contentWidth)) +
    // the search label, and its input line, which carries no margin
    // （検索ラベルと、マージンを持たないその入力行）
    wrappedRows(MODELS_SEARCH, contentWidth) +
    1 +
    // the list's own margin row
    // （リスト自身のマージン行）
    1 +
    (modelIdsError ? 1 + wrappedRows(modelIdsError, contentWidth) : 0) +
    (1 + wrappedRows(modelsHint, contentWidth)) +
    (filtered.length === 0 ? wrappedRows(emptyText, contentWidth) : 0);
  // ink's cap stays the ceiling; the region budget can only lower it. A row
  // is one physical row here — the list paints no margin between rows — so
  // the stride charges one, and the list's own margin row is chrome above.
  // ink の上限（cap）が天井のままで、領域の予算はそれを下げることしかできない。ここでの 1 行は
  // 物理 1 行 — リストは行間にマージンを描かない — なので stride は 1 を課金し、リスト自身の
  // マージン行は上の枠（chrome）に含めてある。
  // 【注意: 実装との差異】wizardListWindow の stride は「rowsPerItem + 1」（項目間マージン込み）なので、
  // rowsPerItem=1 を渡すと 1 項目あたり 2 行として計算される。このリストは行間マージンを描かないため、
  // 「stride は 1 行を課金する」というコメントとは食い違い、表示行数は予算より控えめになる。
  const maxItems = Math.min(
    MAX_MODELS_TO_SHOW,
    wizardListWindow(window.regionHeight, modelsChromeRows, filtered.length, 1),
  );
  // 【補足】フォーカスが入力欄（負の値）にあるときはリストを先頭から表示する。
  const scrollOffset =
    focus < 0 || maxItems < 1
      ? 0
      : Math.max(0, Math.min(focus - maxItems + 1, filtered.length - maxItems));
  const visible = filtered.slice(scrollOffset, scrollOffset + maxItems);

  const toggleRecommended = useCallback(
    (id: string) => {
      const next = new Set(checkedRef.current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setChecked(next);
      syncModelIds(custom.text, next);
    },
    [custom, syncModelIds, checkedRef, setChecked],
  );

  // 【補足】送信: カスタム入力とチェック済み推奨モデルを合わせて flow.submitModelIds に渡す。
  // 受理されたら（true）入力欄を settle して以降のキーを無視する（インストール処理へ進むため）。
  const submit = useCallback(() => {
    if (
      flow.submitModelIds({
        modelIds: uniqueIds([
          ...normalizeModelIds(custom.text),
          ...checkedRef.current,
        ]),
      })
    ) {
      custom.settle();
    }
  }, [custom, flow, checkedRef]);

  useKeyboard((key) => {
    if (custom.settled) return;
    const o = toOriginalKey(key);
    const focused = focusRef.current;
    // The rows this render painted. A burst writes `focus` through its ref
    // while the window stays at the rendered one, so the keys below refuse a
    // row nothing painted: Space on it would toggle a model the user never
    // saw, and Enter submits the checked set.
    //
    // 日本語
    // このレンダーが描画した行。バーストは ref 経由で `focus` を書き換えるが、窓は描画時のままなので、
    // 以下のキーは何も描画されていない行を拒否する: そこで Space を押すとユーザーが見ていない
    // モデルをトグルしてしまい、Enter はチェック済みの集合を送信してしまうため。
    // 【補足】以下の分岐はフォーカス位置ごと: リスト行（>=0）→ 検索欄（-1）→ カスタム ID 入力欄（-2）。
    const isPainted = (index: number) =>
      index >= scrollOffset && index < scrollOffset + maxItems;
    if (focused >= 0) {
      if (o.name === 'tab') {
        setFocus(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
      } else if (o.name === 'up') {
        const next =
          focused <= 0 ? MODEL_SEARCH_INPUT_FOCUS_INDEX : focused - 1;
        if (next < 0 || isPainted(next)) setFocus(next);
      } else if (o.name === 'down') {
        const next = Math.max(0, Math.min(focused + 1, filtered.length - 1));
        if (isPainted(next)) setFocus(next);
      } else if (o.name === 'space') {
        const item = isPainted(focused) ? filtered[focused] : undefined;
        if (item) toggleRecommended(item.key);
      } else if (o.name === 'return') {
        submit();
      }
      return;
    }
    if (focused === MODEL_SEARCH_INPUT_FOCUS_INDEX) {
      if (o.name === 'up') {
        setFocus(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
      } else if (o.name === 'tab' || o.name === 'down') {
        if (isPainted(0)) setFocus(0);
      } else if (o.name === 'return' || o.name === 'enter') {
        submit();
      } else if (keyMatchers[Command.CLEAR_INPUT](o)) {
        search.clear();
      } else if (!search.handleKey(o) && isPrintableKeyInput(key)) {
        search.insert(key.sequence);
      }
      return;
    }
    // Custom-ID input focus.
    // カスタム ID 入力欄にフォーカスがある場合。
    if (o.name === 'tab' || o.name === 'down') {
      if (hasSelectableModels) setFocus(MODEL_SEARCH_INPUT_FOCUS_INDEX);
      return;
    }
    if (o.name === 'return' || o.name === 'enter') {
      submit();
      return;
    }
    if (keyMatchers[Command.CLEAR_INPUT](o)) {
      custom.clear();
      return;
    }
    if (!custom.handleKey(o) && isPrintableKeyInput(key)) {
      custom.insert(key.sequence);
    }
  });
  // Pastes land in whichever text field owns focus; while the recommended list
  // is focused there is no text field to receive them.
  // 貼り付けはフォーカスを持つテキスト欄に入る。推奨リストにフォーカスがある間は受け取るテキスト欄がない。
  usePaste((event: PasteEvent) => {
    const focused = focusRef.current;
    const target =
      focused === MODEL_CUSTOM_INPUT_FOCUS_INDEX
        ? custom
        : focused === MODEL_SEARCH_INPUT_FOCUS_INDEX
          ? search
          : null;
    if (!target) return;
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    target.insert(text);
  });

  // 【補足】推奨モデルが 1 つもない（取得失敗のカスタムプロバイダー等）場合は、
  // カンマ区切りの自由入力欄だけを表示する簡易版の画面にする。
  if (!hasSelectableModels) {
    const defaultIds = (provider.models ?? [])
      .map((model) => model.id)
      .join(', ');
    return (
      <box flexDirection="column" marginTop={1}>
        {recommendationSource === 'fallback' &&
          provider.uiGroup === 'custom' && (
            <text fg={C.dim}>
              {t('Could not list models. Enter model IDs manually.')}
            </text>
          )}
        <box marginTop={1}>
          <text fg={C.dim}>
            {defaultIds
              ? t(
                  'Enter model IDs separated by commas. Examples: {{modelIds}}',
                  {
                    modelIds: defaultIds,
                  },
                )
              : t('Enter model IDs separated by commas.')}
          </text>
        </box>
        <InputLine
          value={customText}
          caret={custom.caret}
          placeholder={defaultIds || 'model-id-1, model-id-2'}
          active
        />
        {flow.state.modelIdsError && (
          <box marginTop={1}>
            <text fg={C.red}>{flow.state.modelIdsError}</text>
          </box>
        )}
        <box marginTop={1}>
          <text fg={C.dim}>{NAV_HINT_INPUT}</text>
        </box>
      </box>
    );
  }

  // 【補足】下の JSX 内の英語コメント（モデル行のラベル）の訳: 課金されているのは物理 1 行なので、
  // ラベルは折り返さずに、その行が残す列幅で切り詰める（clipToWidth）。
  return (
    <box flexDirection="column" marginTop={1}>
      <box marginTop={1}>
        <text fg={C.dim}>{MODELS_INTRO}</text>
      </box>
      <InputLine
        value={customText}
        caret={custom.caret}
        placeholder="model-id"
        active={focus === MODEL_CUSTOM_INPUT_FOCUS_INDEX}
      />
      <box>
        <text fg={C.dim}>{checkedNote}</text>
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>{heading}</text>
      </box>
      <box flexDirection="column">
        <text fg={C.dim}>{MODELS_SEARCH}</text>
        <InputLine
          value={searchText}
          caret={search.caret}
          placeholder="search"
          active={focus === MODEL_SEARCH_INPUT_FOCUS_INDEX}
          marginTop={0}
        />
      </box>
      <box flexDirection="column" marginTop={1}>
        {filtered.length === 0 ? (
          <text fg={C.dim}>{emptyText}</text>
        ) : (
          visible.map((item, visibleIndex) => {
            const modelIndex = scrollOffset + visibleIndex;
            const isFocused = focus === modelIndex;
            const isSelected = checked.has(item.key);
            const color = isFocused ? C.green : isSelected ? C.accent : C.text;
            return (
              <box key={item.key} flexDirection="row" alignItems="flex-start">
                <box minWidth={4} flexShrink={0}>
                  <text fg={color}>
                    {isSelected ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY}
                  </text>
                </box>
                <box flexGrow={1}>
                  {/* One charged physical row, so the label clips to the
                      columns the row leaves it instead of wrapping. */}
                  <text fg={color}>
                    {clipToWidth(item.label, modelLabelWidth)}
                  </text>
                </box>
              </box>
            );
          })
        )}
      </box>
      {flow.state.modelIdsError && (
        <box marginTop={1}>
          <text fg={C.red}>{flow.state.modelIdsError}</text>
        </box>
      )}
      <box marginTop={1}>
        <text fg={C.dim}>{modelsHint}</text>
      </box>
    </box>
  );
}

// 【補足】詳細設定ステップ: thinking（拡張推論）の有効化、モダリティ（画像/動画/音声/PDF 入力）の
// 有効化、コンテキストウィンドウ（最大入力トークン数）の指定。行インデックスは
// 0=thinking, 1=modality, (modality 有効時のみ) 2〜5=Image/Video/Audio/PDF、最後がコンテキスト長の入力行。
// そのため ctxIdx はモダリティ有効なら 6、無効なら 2 になる。状態は flow（useProviderSetupFlow）が保持する。
function AdvancedConfigStep({ flow }: { flow: ProviderSetupFlow }) {
  const {
    thinkingEnabled,
    modalityEnabled,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    contextWindowSize,
    focusedConfigIndex,
  } = flow.state;
  const ctxIdx = modalityEnabled ? 6 : 2;
  const onCtxRow = focusedConfigIndex === ctxIdx;
  // One stdin read dispatches every key to the render that armed the handler,
  // so a ↓ followed by Ctrl+C would clear a row the ↓ already left. Mirror the
  // flow's index and advance it with the flow's own wraparound count.
  // 1 回の stdin 読み取りはすべてのキーを、ハンドラーを設定したレンダーに配送するので、↓ の後に
  // Ctrl+C が続くと、↓ ですでに離れた行をクリアしてしまう。flow のインデックスをミラーし、
  // flow 自身の折り返し個数（advancedOptionCount）で進める。
  const focusRef = useRef(focusedConfigIndex);
  focusRef.current = focusedConfigIndex;
  const ctxField = useLineEdit(contextWindowSize, flow.changeContextWindowSize);
  useKeyboard((key) => {
    if (ctxField.settled) return;
    const o = toOriginalKey(key);
    // Focus-row navigation restricted to unambiguous shortcuts (ink parity:
    // a letter typed into the context-window field must not move the row).
    // フォーカス行の移動は曖昧さのないショートカットに限定する（ink と同等: コンテキスト長の
    // 入力欄に打った文字で行が動いてはならない）。
    if (o.name === 'up' || (o.ctrl && o.name === 'p')) {
      focusRef.current =
        focusRef.current <= 0
          ? flow.advancedOptionCount - 1
          : focusRef.current - 1;
      flow.moveAdvancedFocusUp();
      return;
    }
    if (o.name === 'down' || (o.ctrl && o.name === 'n')) {
      focusRef.current =
        focusRef.current >= flow.advancedOptionCount - 1
          ? 0
          : focusRef.current + 1;
      flow.moveAdvancedFocusDown();
      return;
    }
    if (o.name === 'space') {
      // Space belongs to this row but is not a numeric edit.
      // Space はこの行のものだが、数値の編集ではない（コンテキスト長の行では何もしない）。
      if (!onCtxRow) flow.toggleFocusedAdvancedOption();
      return;
    }
    if (o.name === 'return') {
      flow.submitAdvancedConfig();
      ctxField.settle();
      return;
    }
    if (focusRef.current === ctxIdx && keyMatchers[Command.CLEAR_INPUT](o)) {
      ctxField.clear();
      return;
    }
    // 【補足】コンテキスト長の欄には数字だけを挿入する（正規表現で数字以外を除去）。
    if (
      focusRef.current === ctxIdx &&
      !ctxField.handleKey(o) &&
      isPrintableKeyInput(key)
    ) {
      ctxField.insert(key.sequence.replace(/[^0-9]/g, ''));
    }
  });
  // Only the context-window field accepts text; a paste while another row is
  // focused should not move any toggle.
  // テキストを受け付けるのはコンテキスト長の欄だけ。他の行にフォーカスがあるときの貼り付けで
  // トグルが動いてはならない。
  usePaste((event: PasteEvent) => {
    if (!onCtxRow) return;
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    ctxField.insert(text.replace(/[^0-9]/g, ''));
  });
  const checkmark = (v: boolean) => (v ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY);
  const cursor = (index: number) => (focusedConfigIndex === index ? '›' : ' ');
  const rowFg = (index: number) =>
    focusedConfigIndex === index ? C.green : undefined;
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={C.text}>
        {t('Optional: configure advanced generation settings.')}
      </text>
      <box flexDirection="row" marginTop={1} paddingLeft={2}>
        <text
          id={`screen-reader-auth-toggle-${focusedConfigIndex === 0 ? 'focused' : 'unfocused'}-${thinkingEnabled ? 'on' : 'off'}`}
          fg={rowFg(0)}
        >
          {`${cursor(0)} ${checkmark(thinkingEnabled)} ${t('Enable thinking')}`}
        </text>
      </box>
      <box paddingLeft={4}>
        <text fg={C.dim}>
          {t(
            'Allows the model to perform extended reasoning before responding.',
          )}
        </text>
      </box>
      <box flexDirection="row" marginTop={1} paddingLeft={2}>
        <text
          id={`screen-reader-auth-toggle-${focusedConfigIndex === 1 ? 'focused' : 'unfocused'}-${modalityEnabled ? 'on' : 'off'}`}
          fg={rowFg(1)}
        >
          {`${cursor(1)} ${checkmark(modalityEnabled)} ${t('Enable modality')}`}
        </text>
      </box>
      <box paddingLeft={4}>
        <text fg={C.dim}>
          {t('Enables multimodal input capabilities (image, video, etc.).')}
        </text>
      </box>
      {modalityEnabled && (
        <box flexDirection="row" paddingLeft={6}>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 2 ? 'focused' : 'unfocused'}-${modalityImage ? 'on' : 'off'}`}
            fg={rowFg(2)}
          >{`${cursor(2)} ${checkmark(modalityImage)} Image  `}</text>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 3 ? 'focused' : 'unfocused'}-${modalityVideo ? 'on' : 'off'}`}
            fg={rowFg(3)}
          >{`${cursor(3)} ${checkmark(modalityVideo)} Video  `}</text>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 4 ? 'focused' : 'unfocused'}-${modalityAudio ? 'on' : 'off'}`}
            fg={rowFg(4)}
          >{`${cursor(4)} ${checkmark(modalityAudio)} Audio  `}</text>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 5 ? 'focused' : 'unfocused'}-${modalityPdf ? 'on' : 'off'}`}
            fg={rowFg(5)}
          >{`${cursor(5)} ${checkmark(modalityPdf)} PDF`}</text>
        </box>
      )}
      <box
        id={
          contextWindowSize
            ? 'screen-reader-input-line'
            : 'screen-reader-input-line-placeholder'
        }
        flexDirection="row"
        marginTop={1}
        paddingLeft={2}
      >
        <text
          fg={rowFg(ctxIdx)}
        >{`${cursor(ctxIdx)} ${t('Context window')}: `}</text>
        <FieldText
          value={contextWindowSize}
          caret={ctxField.caret}
          placeholder="auto"
          active={onCtxRow}
        />
      </box>
      <box paddingLeft={4}>
        <text fg={C.dim}>
          {t('Max input tokens (leave empty to auto-detect from model name).')}
        </text>
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>
          {t(
            '↑↓ to navigate, Space to toggle, Enter to continue, Esc to go back',
          )}
        </text>
      </box>
    </box>
  );
}

// 【補足】確認ステップ: settings.json に保存される JSON のプレビューを表示し、Enter で flow.submit()。
// submit は最終的に AuthDialogFlow 側の onSubmit（buildInstallPlan → applyProviderInstallPlan）に繋がる。
function ReviewStep({ flow }: { flow: ProviderSetupFlow }) {
  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (o.name === 'return') flow.submit();
  });
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={C.text}>
        {t('The following JSON will be saved to settings.json:')}
      </text>
      <box marginTop={1}>
        {flow.state.previewError ? (
          <text fg={C.red}>{flow.state.previewError}</text>
        ) : (
          <text fg={C.text}>{flow.state.previewJson}</text>
        )}
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>{t('Enter to save, Esc to go back')}</text>
      </box>
    </box>
  );
}

// 【補足】現在のステップ（flow.state.step）に応じて表示するステップ部品を切り替えるディスパッチャー。
// models ステップでは、プロバイダーがモデル一覧取得に対応している（supportsModelDiscovery）か、
// OpenAI/Anthropic 互換のカスタムプロバイダーなら API から一覧を取得する DiscoveringModelsStep を使う。
function SetupSteps({
  flow,
  retrySeq,
  window,
}: {
  flow: ProviderSetupFlow;
  retrySeq: number;
  window: StepWindow;
}) {
  const { provider, step } = flow.state;
  if (!provider || !step) return null;
  switch (step) {
    case 'protocol':
      return <ProtocolStep flow={flow} window={window} />;
    case 'wireApi':
      return <ApiStep flow={flow} window={window} />;
    case 'baseUrl':
      return Array.isArray(provider.baseUrl) ? (
        <BaseUrlSelectStep provider={provider} flow={flow} window={window} />
      ) : (
        <BaseUrlInputStep
          flow={flow}
          documentationUrl={resolveDocumentationUrl(
            provider,
            flow.state.baseUrl,
          )}
          retrySeq={retrySeq}
        />
      );
    case 'apiKey':
      return <ApiKeyStep provider={provider} flow={flow} retrySeq={retrySeq} />;
    case 'models':
      if (
        provider.supportsModelDiscovery ||
        (provider.uiGroup === 'custom' &&
          [AuthType.USE_OPENAI, AuthType.USE_ANTHROPIC].includes(
            flow.state.protocol,
          ))
      ) {
        return (
          <DiscoveringModelsStep
            provider={provider}
            flow={flow}
            retrySeq={retrySeq}
            window={window}
          />
        );
      }
      return (
        <ModelsStep
          provider={provider}
          flow={flow}
          retrySeq={retrySeq}
          window={window}
        />
      );
    case 'advancedConfig':
      return <AdvancedConfigStep flow={flow} />;
    case 'review':
      return <ReviewStep flow={flow} />;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// AuthDialog
// 認証ダイアログ本体
// ---------------------------------------------------------------------------

type AuthDialogProps = {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  /** Append a command-style message to the chat history (success feedback). （成功時のフィードバックとして、コマンド形式のメッセージをチャット履歴に追加する） */
  notify?: (
    text: string,
    presentation?: HistoryItemInfo['presentation'],
  ) => void;
  /** Startup auth failure surfaced by the auto-open (U-6); null when the
   * dialog opened because no auth type is configured.
   * 日本語: 起動時の自動オープン（U-6）で表示する認証失敗メッセージ。認証方式が未設定のために
   * ダイアログが開いた場合は null。
   * 【注意: 実装との差異】型は `string | undefined`（省略可能）であり null は取らない。「無い」場合は undefined。 */
  initialError?: string;
  // 【補足】/auth コマンドから明示的に開かれたか（起動時の自動オープンとの区別）。
  openedViaCommand?: boolean;
  /** The popup region's row budget; the wizard's radio lists window from it. （ポップアップ領域の行予算。ウィザードのラジオリストはここから表示窓を切り出す） */
  availableTerminalHeight?: number;
};

// 【補足】外部公開されるエントリポイント（opentui-dialog-mount.tsx から使われる）。
// config が無ければ読み取り専用の案内だけを出し、あれば AuthDialogFlow を描画する。
export function OpenTuiAuthDialog(props: AuthDialogProps) {
  // Without a live config (settings-only mount) there is nothing to connect:
  // keep the pre-flow read-only summary instead of a broken wizard.
  // 稼働中の config がない（settings だけのマウント）場合は接続する対象がない:
  // 壊れたウィザードではなく、フロー導入前の読み取り専用の要約を表示する。
  if (!props.config) {
    return (
      <Shell title={t('Auth')} onClose={props.onClose} shrinkable>
        <box flexDirection="column" marginTop={1}>
          <text fg={C.dim}>
            {t('Credentials resolved from settings/env; use /model to switch.')}
          </text>
        </box>
      </Shell>
    );
  }
  return <AuthDialogFlow {...props} config={props.config} />;
}

// 【補足】購読（サブスクリプション）のブラウザサインイン待ちを示すスピナー付きテキスト。
// setInterval でフレームを進め、アンマウント時に clearInterval で止める（useEffect のクリーンアップ）。
function SubscriptionWaitingIndicator({
  screenReader = false,
}: {
  screenReader?: boolean;
}) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    // The spinner glyph would change the row's text every tick, defeating the
    // writer's byte-identical suppression on the screen-reader live lane.
    // スピナーの記号は毎ティック行のテキストを変えてしまい、スクリーンリーダーのライブ出力で
    // 「バイト単位で同一なら再出力しない」という抑止が効かなくなる（読み上げが繰り返される）ため。
    if (screenReader) return;
    const timer = setInterval(
      () => setFrame((current) => (current + 1) % SPINNER_FRAMES.length),
      SPINNER_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [screenReader]);
  return (
    <text id="screen-reader-live-auth-waiting">
      {screenReader ? null : (
        <>
          <span fg={C.accent}>{SPINNER_FRAMES[frame]}</span>{' '}
        </>
      )}
      {t('Waiting for sign-in…')}
    </text>
  );
}

// 【補足】Qwen 購読（サブスクリプション）でのサインイン画面。状態管理は useSubscription
// （ui/auth/use-subscription.ts）が行い、ここは表示とキー操作だけを担う。
// state.status ごとの表示:
//  - waiting: ブラウザでのサインイン待ち（デバイス認可 URL を表示、c でコピー）
//  - error / timeout: 認証エラー表示。任意のキーで戻る
//  - ready / query-error / purchase-required: 状況メッセージと操作メニュー（Retry / プラン表示 /
//    プロバイダー切り替え / 別アカウント等）
// onConnect は購読が有効になった後の接続処理（AbortSignal で中断可能な非同期関数）。
function SubscriptionView({
  onBack,
  onModelSelectionRequired,
  onSwitchProvider,
  suppressBrowserLaunch,
  availableTerminalHeight,
  onConnect,
  screenReader,
}: {
  onBack: () => void;
  onModelSelectionRequired: () => void;
  onSwitchProvider: () => void;
  onConnect?: (signal: AbortSignal, authorizationUrl: string) => Promise<void>;
  suppressBrowserLaunch?: boolean;
  availableTerminalHeight?: number;
  screenReader?: boolean;
}) {
  const flow = useSubscription({
    suppressBrowserLaunch,
    onActivate: onConnect,
  });
  const { state } = flow;
  const back = () => {
    flow.cancel();
    if (flow.modelSelectionRequired) onModelSelectionRequired();
    else onBack();
  };
  // 【補足】Esc は useKeyboard ではなくレンダラーの生入力ハンドラーで拾う。単独の ESC バイト（\x1b）
  // だけを捕まえ、true を返して後続の処理に渡さない。依存配列なしの useLayoutEffect なので、
  // レンダーごとに最新の back を使うハンドラーへ付け替えられる。
  // 【推測】キーパーサー経由だと ESC の確定に遅延がある／他のハンドラーに先取りされるのを避けるため。
  const renderer = useRenderer();
  useLayoutEffect(() => {
    const onRaw = (seq: string) => {
      if (seq !== '\x1b') return false;
      back();
      return true;
    };
    renderer.addInputHandler(onRaw);
    return () => renderer.removeInputHandler(onRaw);
  });
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor();
  // 【補足】状態に応じて表示する操作メニューを組み立てる。`...(条件 ? [項目] : [])` は
  // 条件が真のときだけ配列に要素を追加するイディオム。
  const actions = [
    ...(state.status === 'ready' &&
    flow.connectionError !== undefined &&
    !flow.modelSelectionRequired
      ? [
          {
            key: 'retry',
            value: 'retry',
            label: t('Retry'),
            disabled: flow.connecting,
            run: () => void flow.connect(),
          },
        ]
      : []),
    ...(state.status === 'query-error' ||
    (state.status === 'purchase-required' && flow.canCheckAgain)
      ? [
          {
            key: 'check',
            value: 'check',
            label: t('Retry Connection'),
            disabled: flow.checking,
            run: flow.checkAgain,
          },
        ]
      : []),
    ...(state.status === 'purchase-required' && !flow.canCheckAgain
      ? [
          {
            key: 'plans',
            value: 'plans',
            label: t('View Plans'),
            description: t('Opens the Qwen Code plans page in your browser'),
            run: flow.openPlans,
          },
          {
            key: 'provider',
            value: 'provider',
            label: t('Switch Provider'),
            description: t('Choose another model provider'),
            run: () => {
              flow.cancel();
              onSwitchProvider();
            },
          },
        ]
      : []),
    ...(state.status === 'purchase-required'
      ? [
          {
            key: 'account',
            value: 'account',
            label: t('Use another account'),
            run: () => void flow.switchAccount(),
          },
        ]
      : []),
  ];
  const purchase = state.status === 'purchase-required';
  const lines = purchase
    ? [
        t('Signed in as {{email}} (Qwen {{plan}})', {
          email: flow.email,
          plan: state.plan,
        }),
        t('Qwen Code is included with Qwen Plus and Pro'),
        t(
          "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.",
          { plan: state.plan },
        ),
        flow.checking
          ? t('Checking your subscription…')
          : (state.message ??
            t('Waiting for your subscription to become active…')),
      ]
    : state.status === 'ready'
      ? [flow.connectionError ?? t('Loading models from provider…')]
      : state.status === 'query-error'
        ? [flow.checking ? t('Checking your subscription…') : state.message]
        : [];
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const footer = actions.length
    ? t('Enter to select, ↑↓ to navigate · Esc to close')
    : t('Esc to go back');
  const baseRows =
    shellBodyChromeRows(t('Qwen Subscription'), contentWidth) +
    wrappedRows(footer, contentWidth);
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  // 【補足】説明文をすべて表示するとメニューが 1 項目も入らない場合は compact とし、
  // 説明文を最後の 1 行（現在の状況）だけに減らしてメニュー行を確保する。
  const compact =
    wizardListWindow(
      regionHeight,
      baseRows +
        lines.reduce((sum, line) => sum + wrappedRows(line, contentWidth), 0),
      actions.length,
      2,
    ) < 1;
  const visibleLines = compact ? lines.slice(-1) : lines;
  const menuWindow = wizardListWindow(
    regionHeight,
    baseRows +
      visibleLines.reduce(
        (sum, line) => sum + wrappedRows(line, contentWidth),
        0,
      ),
    actions.length,
    2,
  );
  const selected = Math.min(cursor, actions.length - 1);
  // 【補足】OAuth デバイス認可フロー（Device Authorization Grant）の、ユーザーコード込みの検証 URL。
  const authorizationUrl = flow.deviceAuth?.verification_uri_complete;
  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (state.status === 'error' || state.status === 'timeout') {
      back();
    } else if (o.ctrl && o.name === 'c') {
      back();
    } else if (state.status === 'waiting') {
      if (o.name === 'c' && !o.ctrl && !o.meta && authorizationUrl) {
        void copyToClipboard(authorizationUrl).catch(() => undefined);
      }
    } else if (menuWindow > 0) {
      if (o.name === 'up' || o.name === 'down') {
        setCursor(
          findNextEnabledIndex(
            actions,
            Math.min(cursorRef.current, actions.length - 1),
            o.name,
          ),
        );
      } else if (o.name === 'return') {
        const action = actions[Math.min(cursorRef.current, actions.length - 1)];
        if (action && !action.disabled) action.run();
      }
    }
  });
  return (
    <Shell title={t('Qwen Subscription')} onClose={back} borderStyle="single">
      {state.status === 'waiting' ? (
        <box flexDirection="column" marginTop={1}>
          <text>
            {t(
              'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.',
            )}
          </text>
          {authorizationUrl && (
            <>
              <text fg={C.dim}>{t("If the browser didn't open, visit:")}</text>
              <text fg={C.purple} attributes={8}>
                {authorizationUrl}
              </text>
            </>
          )}
          <box marginTop={1}>
            <SubscriptionWaitingIndicator screenReader={screenReader} />
          </box>
          <box marginTop={1}>
            <text fg={C.dim}>{t('c to copy link · Esc to cancel')}</text>
          </box>
        </box>
      ) : state.status === 'error' || state.status === 'timeout' ? (
        <box flexDirection="column" gap={1}>
          <text fg={C.red}>
            {t(
              state.status === 'error'
                ? 'Qwen OAuth Authentication Error'
                : 'Qwen OAuth Authentication Timeout',
            )}
          </text>
          <text>{state.message}</text>
          <text>
            {t('Press any key to return to authentication type selection.')}
          </text>
        </box>
      ) : (
        <box flexDirection="column">
          {visibleLines.map((line, i) => (
            <text key={i}>{line}</text>
          ))}
          <RadioList
            items={actions}
            cursor={selected}
            offset={getSelectionScrollOffset(
              selected,
              actions.length,
              menuWindow,
            )}
            maxItems={menuWindow}
          />
          <text>{footer}</text>
        </box>
      )}
    </Shell>
  );
}

// 【補足】/auth ダイアログの本体。ビュー階層（viewLevel）とその履歴スタック（viewStack）で画面遷移を管理し、
// provider-setup では useProviderSetupFlow の状態に従ってステップを表示する。
// 最終送信時は handleProviderSubmit で設定を書き込み、認証をリフレッシュしてダイアログを閉じる。
function AuthDialogFlow({
  config,
  settings,
  onClose,
  notify,
  initialError,
  openedViaCommand,
  availableTerminalHeight,
}: AuthDialogProps & { config: Config }) {
  const [errorMessage, setErrorMessage] = useState<string | null>(
    initialError ?? null,
  );
  const mainItems: RadioItem[] = [
    {
      key: 'QWEN_SUBSCRIPTION',
      label: t('Qwen Account with Subscription'),
      isNew: true,
      description: t(
        'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
      ),
      value: 'QWEN_SUBSCRIPTION',
    },
    ...MAIN_ITEMS,
  ];

  // Every text field latches itself shut on the Enter that submits it, and only
  // a mount-key change clears that latch. On the last step the submit is async,
  // so a rejected install — or one that saved service models without a
  // conversation model — leaves the very same step on screen with every key
  // dead. Bumping this hands the field back.
  //
  // 日本語
  // どのテキスト欄も、自分を送信した Enter で自身をラッチ（入力受付停止）し、そのラッチを解除するのは
  // マウントキーの変更だけ。最後のステップの送信は非同期なので、インストールが拒否されたり、
  // 会話用モデルなしでサービスモデルだけを保存したりすると、まったく同じステップが画面に残ったまま
  // すべてのキーが効かなくなる。この値をインクリメントすると入力欄が操作可能に戻る。
  const [retrySeq, setRetrySeq] = useState(0);
  // The verdict lands whenever the install finishes, which can be after the user
  // has Esc'd back to an earlier field. Re-arming there would re-seed a field
  // that never submitted and discard the caret parked in it, so only the step
  // that fired the install may bump.
  //
  // 日本語
  // 判定結果はインストールが終わった時点で届くが、それはユーザーが Esc で前の入力欄に戻った後かもしれない。
  // そこで再設定すると、送信していない入力欄を再初期化してそこにあるキャレットを捨ててしまうので、
  // インストールを開始したステップだけが値を増やしてよい。
  const stepRef = useRef<SetupStep | null>(null);
  const [viewLevel, setViewLevel] = useState<ViewLevel>('main');
  const [_viewStack, setViewStack] = useState<ViewLevel[]>([]);
  const [mainIndex, setMainIndex] = useState(0);
  const [subMenuIndex, setSubMenuIndex] = useState<Record<string, number>>({});

  // -- Submit (useAuth.handleProviderSubmit parity: same install-plan write
  // path, feedback message and auth telemetry; dialog-local error surface) --
  // -- 送信（useAuth.handleProviderSubmit と同等: 同じインストールプランの書き込み経路、
  // フィードバックメッセージ、認証テレメトリ。エラー表示だけはダイアログ内で行う） --

  // 【補足】処理の流れ:
  //  1. buildInstallPlan（packages/core）で、入力値と既存の settings から書き込み内容（プラン）を作る。
  //  2. applyProviderInstallPlan で settings.json への書き込み、モデルプロバイダー設定の再読み込み、
  //     モデル選択の同期、認証のリフレッシュ（config.refreshAuth）を行う。
  //  3. 成功ならチャット履歴に通知を出してダイアログを閉じる。失敗ならエラーを表示し、
  //     reArmField で入力欄を再び操作可能にする。
  const handleProviderSubmit = useCallback(
    async (providerConfig: ProviderConfig, inputs: ProviderSetupInputs) => {
      let protocol = inputs.protocol ?? providerConfig.protocol;
      const stepAtSubmit = stepRef.current;
      const reArmField = () => {
        if (stepRef.current === stepAtSubmit) setRetrySeq((n) => n + 1);
      };
      try {
        const plan = buildInstallPlan(
          providerConfig,
          inputs,
          getModelsForProviderProtocol(
            settings.merged.modelProviders,
            inputs.protocol ?? providerConfig.protocol,
            settings.merged.providerProtocol,
          ),
          {
            authType: settings.merged.security?.auth?.selectedType,
            id: settings.merged.model?.name,
            baseUrl: settings.merged.model?.baseUrl,
          },
        );
        protocol = plan.authType;
        await applyProviderInstallPlan(plan, {
          settings: createLoadedSettingsAdapter(settings),
          reloadModelProviders: (mp) => config.reloadModelProvidersConfig(mp),
          syncAuthState: (authType, modelId, baseUrl) =>
            config.syncModelSelection(authType, modelId, baseUrl),
          refreshAuth: (authType) => config.refreshAuth(authType),
        });
        // 【補足】会話用モデルが選ばれず（サービス用モデルだけ保存）、かつ認証方式も未確定なら、
        // まだチャットを始められないのでダイアログを閉じずに案内を出し、入力欄を再び有効にする。
        if (!plan.modelSelection && !config.getAuthType()) {
          setErrorMessage(
            t(
              'Service models saved. Configure a conversation model to start chatting.',
            ),
          );
          reArmField();
          return;
        }
        notify?.(
          !plan.modelSelection
            ? t('Service models saved.')
            : t(
                'Successfully configured {{provider}}. Use /model to switch models.',
                {
                  provider: providerConfig.label,
                },
              ),
        );
        if (plan.modelSelection)
          logAuth(config, new AuthEvent(protocol, 'manual', 'success'));
        onClose();
      } catch (error) {
        const msg = t('Failed to authenticate. Message: {{message}}', {
          message: getErrorMessage(error),
        });
        setErrorMessage(msg);
        reArmField();
        logAuth(config, new AuthEvent(protocol, 'manual', 'error', msg));
      }
    },
    [settings, config, notify, onClose],
  );

  // 【補足】ステップ遷移・入力検証・プレビュー生成を担う共通フック（ui/auth/useProviderSetupFlow.ts、
  // ink 版と共有）。最終ステップで handleProviderSubmit が呼ばれる。
  // stepRef には毎レンダーで現在ステップを写し、非同期の送信完了時に比較できるようにする。
  const setupFlow = useProviderSetupFlow(
    handleProviderSubmit,
    settings.merged.modelProviders,
    settings.merged.providerProtocol,
    {
      authType: settings.merged.security?.auth?.selectedType,
      id: settings.merged.model?.name,
      baseUrl: settings.merged.model?.baseUrl,
    },
    getRawModelProviders(settings),
  );
  stepRef.current = setupFlow.state.step;

  // -- Navigation (AuthDialog parity) ---------------------------------------
  // -- ナビゲーション（AuthDialog と同等） --
  // 【補足】pushView は現在の画面をスタックに積んでから遷移する。goBack は、provider-setup 中なら
  // まずウィザード内で 1 ステップ戻り（setupFlow.goBack() が true なら終了）、戻れなければ
  // スタックから親画面を取り出す（空なら main）。

  const clearErrors = useCallback(() => setErrorMessage(null), []);

  const pushView = useCallback(
    (view: ViewLevel) => {
      setViewStack((prev) => [...prev, viewLevel]);
      setViewLevel(view);
    },
    [viewLevel],
  );

  const goBack = useCallback(() => {
    clearErrors();
    if (viewLevel === 'provider-setup') {
      if (setupFlow.goBack()) return;
    }
    setViewStack((prev) => {
      const next = [...prev];
      const parent = next.pop() ?? 'main';
      setViewLevel(parent);
      return next;
    });
  }, [viewLevel, setupFlow, clearErrors]);

  // -- Sub-menu items ---------------------------------------------------------
  // -- サブメニューの項目（各カテゴリのプロバイダー一覧） --

  const qwencloudItems = useMemo(
    () => QWENCLOUD_PROVIDERS.map(providerToItem),
    [],
  );
  const alibabaItems = useMemo(() => ALIBABA_PROVIDERS.map(providerToItem), []);
  const thirdPartyItems = useMemo(
    () => THIRD_PARTY_PROVIDERS.map(providerToItem),
    [],
  );

  const existingEnv = (settings.merged.env ?? {}) as Record<string, string>;

  // The saved route and ids the wizard reopens with. Both must come from the
  // same lookup: seeding the ids of a Responses install while the API step
  // defaults to Chat Completions would restamp them onto the other wire.
  // ウィザードを再度開くときに使う、保存済みの経路（プロトコル）とモデル ID。両方とも同じ検索結果から
  // 取らなければならない: Responses API で導入した ID を入れておきながら API ステップが
  // Chat Completions を既定にすると、それらの ID が別の方式（wire）に付け替えられてしまうため。
  // 【補足】既存設定を初期値として流し込むことで、再設定時に入力し直す手間を省く。
  const findSavedModels = (providerConfig: ProviderConfig) =>
    findExistingProviderModels(
      providerConfig,
      settings.merged.modelProviders,
      settings.merged.providerProtocol,
      {
        authType: settings.merged.security?.auth?.selectedType,
        id: settings.merged.model?.name,
        baseUrl: settings.merged.model?.baseUrl,
      },
    );

  const getExistingModelIds = (providerConfig: ProviderConfig): string[] => {
    const saved = findSavedModels(providerConfig);
    if (!saved) return [];
    return saved.models.map((m) => m.id);
  };

  // 【補足】サブメニューでプロバイダーを選んだとき: 既存設定（プロトコル・環境変数・モデル ID）を
  // 初期値としてセットアップフローを開始し、provider-setup 画面へ遷移する。
  const handleProviderSelect = useCallback(
    (providerId: string) => {
      clearErrors();
      const providerConfig = findProviderById(providerId);
      if (!providerConfig) return;
      setupFlow.start(
        providerConfig,
        findSavedModels(providerConfig)?.protocol,
        existingEnv,
        getExistingModelIds(providerConfig),
      );
      pushView('provider-setup');
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearErrors, setupFlow, pushView, settings],
  );

  const subMenus: Record<string, RadioItem[]> = {
    'qwencloud-select': qwencloudItems,
    'alibaba-select': alibabaItems,
    'thirdparty-select': thirdPartyItems,
  };
  const activeSubMenu = subMenus[viewLevel];

  // -- Main menu select -------------------------------------------------------
  // -- メインメニューでの選択 --
  // 【補足】カテゴリならサブメニューへ、購読なら subscription 画面へ、カスタムなら直接ウィザードへ進む。

  const handleMainSelect = useCallback(
    (value: MainOption) => {
      clearErrors();
      switch (value) {
        case 'QWEN_SUBSCRIPTION':
          pushView('subscription');
          break;
        case 'QWENCLOUD':
          pushView('qwencloud-select');
          break;
        case 'ALIBABA_MODELSTUDIO':
          pushView('alibaba-select');
          break;
        case 'THIRD_PARTY_PROVIDERS':
          pushView('thirdparty-select');
          break;
        case 'CUSTOM_PROVIDER':
          setupFlow.start(
            customProvider,
            findSavedModels(customProvider)?.protocol,
            existingEnv,
            getExistingModelIds(customProvider),
          );
          pushView('provider-setup');
          break;
        default:
          break;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearErrors, pushView, setupFlow, settings],
  );

  // -- Keyboard: main / sub-menu lists --------------------------------------
  // -- キーボード: メイン / サブメニューのリスト --

  const mainCursor = mainIndex;
  const subCursor = activeSubMenu ? (subMenuIndex[viewLevel] ?? 0) : 0;
  // A burst of keys reaches the handler registered by the last render, so the
  // cursors it reads must be written synchronously by the movers below.
  // 連続したキー入力は最後のレンダーが登録したハンドラーに届くので、そこで読むカーソルは
  // 下の移動関数（moveMain / moveSub）で同期的に書き込まなければならない。
  const mainCursorRef = useRef(mainCursor);
  mainCursorRef.current = mainCursor;
  const subCursorRef = useRef(subCursor);
  subCursorRef.current = subCursor;
  const moveMain = (index: number) => {
    mainCursorRef.current = index;
    setMainIndex(index);
  };
  const moveSub = (index: number) => {
    subCursorRef.current = index;
    setSubMenuIndex((prev) => ({ ...prev, [viewLevel]: index }));
  };

  // -- Region windows (F5-1: the list-carrying wizard stays unshrinkable) ---
  // -- 領域の表示窓（F5-1: リストを持つウィザードは縮めない） --

  // The lists window from the region instead of letting a short one squeeze
  // them mid-rows while the keys keep committing rows nothing painted. The
  // frame then fits the region by construction, so it keeps flexShrink 0 —
  // the shrink opt-in is the static bodies' (the no-config summary, trust),
  // whose blank rows a short region sheds the way ink's dialogs shed them.
  //
  // 日本語
  // 低い領域がリストを行の途中で押し潰し、何も描画されていない行をキーが確定し続ける、という事態を
  // 避けるため、リストは領域から表示窓を切り出す。そうすれば枠は構造上必ず領域に収まるので
  // flexShrink 0 のままにする — 縮小を許可するのは静的な本文（config なしの要約、信頼確認）の方で、
  // 低い領域ではその空行を ink のダイアログと同じように削る。
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const viewTitle = useMemo(() => {
    if (viewLevel !== 'provider-setup') {
      return (VIEW_TITLES[viewLevel] ?? VIEW_TITLES['main'])();
    }
    const p = setupFlow.state.provider;
    if (!p) return t('Provider Setup');
    const flowTitle = t(p.uiLabels?.flowTitle ?? p.label);
    const { stepIndex, totalSteps, step } = setupFlow.state;
    return t('{{flowTitle}} · Step {{step}}/{{total}} · {{stepLabel}}', {
      flowTitle,
      step: String(stepIndex),
      total: String(totalSteps),
      stepLabel: getStepLabel(step, p),
    });
  }, [viewLevel, setupFlow.state]);
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const tosLabel = `${t('Terms of Services and Privacy Notice')}:`;
  const tosUrl =
    'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/';
  // Chrome charged ahead of every windowed list: the Shell's own rows plus
  // the rows the view's other runs paint. The Shell's title, the hint and an
  // armed error are measured at the content width, so a wrapped run is
  // charged the rows it occupies; the main view also carries the clipped
  // rule and the terms runs.
  //
  // 日本語
  // 窓付きリストのすべてに先立って課金する枠（chrome）: Shell 自身の行と、画面上の他の run が描く行。
  // Shell のタイトル、ヒント、表示中のエラーはコンテンツ幅で計測するので、折り返す run には
  // 実際に占める行数が課金される。メイン画面はさらに切り詰めた区切り線と利用規約の run を持つ。
  // 【補足】fullMainChromeRows の「2」は区切り線の marginTop と区切り線自体の 1 行、
  // 「1」は利用規約ラベルの marginTop（下の JSX のメイン画面部分と対応）。
  const shellChromeRows = shellBodyChromeRows(viewTitle, contentWidth);
  const hintRows = 1 + wrappedRows(NAV_HINT_SELECT, contentWidth);
  const errorRows = errorMessage
    ? 1 + wrappedRows(errorMessage, contentWidth)
    : 0;
  const listChromeRows = shellChromeRows + hintRows + errorRows;
  const fullMainChromeRows =
    shellChromeRows +
    2 +
    1 +
    wrappedRows(tosLabel, contentWidth) +
    wrappedRows(tosUrl, contentWidth) +
    errorRows;
  // The wizard is the first-run setup, not an optional picker: when the
  // full main-view chrome leaves the list no row, the rule and the ToS
  // block shed instead of the last item (they reappear as soon as the
  // region pays for them), and the zero-row refusal below covers only what
  // even the shed chrome cannot pay.
  //
  // 日本語
  // このウィザードは初回起動時のセットアップであり、任意の選択画面ではない: メイン画面の枠を
  // すべて含めるとリストに 1 行も残らない場合は、最後の項目ではなく区切り線と利用規約ブロックを
  // 削る（領域が支払えるようになればすぐ再表示される）。下の「0 行なら拒否」の処理が扱うのは、
  // 削った後の枠ですら支払えない場合だけ。
  const shedMainFooter =
    wizardListWindow(regionHeight, fullMainChromeRows, mainItems.length, 2) < 1;
  // Below even the shed chrome's first item the list's own margin row sheds
  // too: the frame must fit the region, and the alternative is a dead dialog
  // — a zero-row window refuses every list key while the must-connect gate
  // and the error swallow keep Esc from leaving.
  //
  // 日本語
  // 削った後の枠でも最初の項目が入らない場合は、リスト自身のマージン行も削る: 枠は領域に収まらねば
  // ならず、そうしなければダイアログは操作不能になる — 0 行の窓はリストのキーをすべて拒否し、
  // 一方で「必ず接続させる」ゲートとエラー時の Esc 吸収が Esc での離脱も防いでしまうため。
  const shedMainMargin =
    shedMainFooter &&
    wizardListWindow(
      regionHeight,
      shellChromeRows + errorRows,
      mainItems.length,
      2,
    ) < 1;
  const mainChromeRows =
    (shedMainFooter ? shellChromeRows + errorRows : fullMainChromeRows) -
    (shedMainMargin ? 1 : 0);
  const listWindow: StepWindow = {
    regionHeight,
    chromeRows: listChromeRows,
    baseChromeRows: shellChromeRows + errorRows,
  };
  const mainWindow = wizardListWindow(
    regionHeight,
    mainChromeRows,
    mainItems.length,
    2,
  );
  const mainOffset = getSelectionScrollOffset(
    mainCursor,
    mainItems.length,
    mainWindow,
  );
  const subMenuItems = activeSubMenu ?? [];
  const subWindow = wizardListWindow(
    regionHeight,
    listChromeRows,
    subMenuItems.length,
    2,
  );
  const subOffset = getSelectionScrollOffset(
    subCursor,
    subMenuItems.length,
    subWindow,
  );

  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (viewLevel === 'main') {
      // A zero-row window paints no row the keys could address; Esc belongs
      // to the raw-input handler, not this list.
      // 0 行の窓にはキーで指せる行が描画されていない。Esc はこのリストではなく生入力ハンドラーが担当する。
      if (mainWindow < 1) return;
      if (o.name === 'up' || o.name === 'down') {
        moveMain(
          findNextEnabledIndex(mainItems, mainCursorRef.current, o.name),
        );
      } else if (o.name === 'return') {
        const item = mainItems[mainCursorRef.current];
        if (item) handleMainSelect(item.value as MainOption);
      }
      return;
    }
    if (activeSubMenu) {
      if (subWindow < 1) return;
      const items = activeSubMenu;
      if (o.name === 'up' || o.name === 'down') {
        moveSub(findNextEnabledIndex(items, subCursorRef.current, o.name));
      } else if (o.name === 'return') {
        const item = items[subCursorRef.current];
        if (item) handleProviderSelect(item.value);
      }
    }
  });

  // -- Esc (raw input, consumed before parsed-key dispatch) -----------------
  // -- Esc（生入力。解析済みキーの配送より前に消費する） --
  // 【補足】レンダラーの addInputHandler に登録したハンドラーは、キー解析前の生のバイト列を受け取る。
  // true を返すとその入力は消費され、useKeyboard 側には届かない。

  const renderer = useRenderer();
  useLayoutEffect(() => {
    const onRaw = (seq: string): boolean => {
      if (seq !== '\x1b') return false;
      if (viewLevel === 'subscription') return false;
      if (viewLevel !== 'main') {
        goBack();
        return true;
      }
      // A main window that paints no row is a dead dialog: the list keys are
      // refused, so the must-connect gate and the error swallow would wedge
      // it shut — Esc closes it instead.
      // 1 行も描画しないメイン窓は操作不能なダイアログ: リストのキーは拒否されるので、「必ず接続させる」
      // ゲートとエラー時の Esc 吸収によって閉じられなくなってしまう — そこで代わりに Esc で閉じる。
      if (mainWindow < 1) {
        onClose();
        return true;
      }
      // 【補足】/auth コマンドで明示的に開いた場合は、Esc でそのまま閉じる（【推測】既存の認証設定で続行できる前提）。
      if (openedViaCommand) {
        onClose();
        return true;
      }
      // The swallow is for an error the dialog armed itself; a boot-seeded
      // initialError must fall through, or the auto-opened dialog could never
      // be dismissed with Esc.
      // Esc の吸収はダイアログ自身が出したエラーのためのもの。起動時に渡された initialError は
      // 素通りさせなければならない。そうしないと自動で開いたダイアログを Esc で閉じられなくなる。
      if (initialError && errorMessage === initialError) {
        // ...and falling through means reaching the unauthenticated arm when
        // no auth type exists yet, which would overwrite the boot diagnostic
        // with the must-connect message and wedge the dialog shut (R2-1).
        // …そして素通りさせると、認証方式がまだ無い場合に未認証の分岐へ到達し、起動時の診断メッセージを
        // 「接続が必要」メッセージで上書きしてダイアログを閉じられなくしてしまう（R2-1）。だからここで閉じる。
        onClose();
        return true;
      }
      // 【補足】ダイアログ自身が出したエラーの表示中は Esc を吸収する（1 回目の Esc でエラーを読ませる）。
      // 認証方式が未設定なら閉じさせずに「接続が必要」と表示する（Ctrl+C でのみ終了できる）。
      if (errorMessage) return true;
      if (config.getAuthType() === undefined) {
        setErrorMessage(
          t(
            'You must connect a provider to proceed. Press Ctrl+C again to exit.',
          ),
        );
        return true;
      }
      onClose();
      return true;
    };
    renderer.addInputHandler(onRaw);
    return () => renderer.removeInputHandler(onRaw);
  }, [
    renderer,
    viewLevel,
    goBack,
    errorMessage,
    initialError,
    openedViaCommand,
    config,
    onClose,
    mainWindow,
  ]);

  // -- Render -------------------------------------------------------------------
  // -- 描画 --
  // 【補足】subscription 画面は Shell ごと SubscriptionView に任せる。onConnect では
  // activateSubscription（ui/auth/activate-subscription.ts）で購読を有効化・設定に反映し、
  // signal.throwIfAborted() でキャンセル済みなら以降の通知・クローズを行わない。

  if (viewLevel === 'subscription') {
    return (
      <SubscriptionView
        availableTerminalHeight={availableTerminalHeight}
        suppressBrowserLaunch={config.isBrowserLaunchSuppressed()}
        screenReader={config.getScreenReader()}
        onBack={goBack}
        onModelSelectionRequired={onClose}
        onConnect={async (signal, authorizationUrl) => {
          const info = await activateSubscription(settings, config, signal);
          signal.throwIfAborted();
          notify?.(
            subscriptionSuccessMessage(
              info,
              config.getModel(),
              authorizationUrl,
            ),
            'subscription-success',
          );
          onClose();
        }}
        onSwitchProvider={() => {
          clearErrors();
          setViewStack([]);
          setViewLevel('main');
        }}
      />
    );
  }

  // 【補足】それ以外の画面は共通の Shell 枠の中に、viewLevel に応じて
  // メインメニュー（＋区切り線と利用規約）/ サブメニュー / セットアップウィザード / エラーを描画する。
  // `条件 && <要素>` は条件が真のときだけ要素を描画する JSX のイディオム。
  return (
    <Shell title={viewTitle} onClose={onClose} borderStyle="single">
      {viewLevel === 'main' && (
        <>
          <RadioList
            items={mainItems}
            cursor={mainCursor}
            offset={mainOffset}
            maxItems={mainWindow}
            marginTop={shedMainMargin ? 0 : 1}
          />
          {!shedMainFooter && (
            <>
              <box marginTop={1}>
                <text fg={C.borderDefault}>
                  {clipToWidth('─'.repeat(80), contentWidth)}
                </text>
              </box>
              <box marginTop={1}>
                <text fg={C.text}>{tosLabel}</text>
              </box>
              <box>
                <text fg={C.dim} attributes={8}>
                  {tosUrl}
                </text>
              </box>
            </>
          )}
        </>
      )}

      {activeSubMenu && (
        <>
          <RadioList
            items={activeSubMenu}
            cursor={subCursor}
            offset={subOffset}
            maxItems={subWindow}
          />
          <box marginTop={1}>
            <text fg={C.dim}>{NAV_HINT_SELECT}</text>
          </box>
        </>
      )}

      {viewLevel === 'provider-setup' && (
        <SetupSteps flow={setupFlow} retrySeq={retrySeq} window={listWindow} />
      )}

      {errorMessage && (
        <box marginTop={1}>
          <text fg={C.red}>{errorMessage}</text>
        </box>
      )}
    </Shell>
  );
}
