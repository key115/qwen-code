/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Native OpenTUI ApprovalMode / Reasoning Effort / Output Style dialogs,
 * ported from ink ApprovalModeDialog / EffortDialog / OutputStyleDialog onto
 * the shared dialog primitives: `> Title` plus a dim subtitle, numbered radio
 * rows carrying ink's own label text, ink's footer hint, and the approval
 * dialog's Tab-reachable scope step.
 *
 * 日本語
 * OpenTUI ネイティブ版の承認モード（ApprovalMode）/ 推論努力度（Reasoning Effort）/
 * 出力スタイル（Output Style）ダイアログ。ink 版の ApprovalModeDialog / EffortDialog /
 * OutputStyleDialog を共通ダイアログ部品の上に移植したもの: `> タイトル` と薄い色のサブタイトル、
 * ink と同じラベル文言を持つ番号付きラジオ行、ink と同じフッターヒント、そして承認モード
 * ダイアログで Tab により到達できるスコープ選択ステップを備える。
 */

// 【補足】このファイルの役割: 3 つの「1 つ選んで確定する」系ダイアログをまとめたもの。
//  - OpenTuiApprovalModeDialog: `/approval-mode`。ツール実行の承認モード（default / plan / auto-edit /
//    yolo 等）を選び、settings の tools.approvalMode に保存して Config に反映する。Tab で保存先スコープ
//    （User / Workspace 等）を切り替えられる。信頼されていないフォルダーでは特権モードを拒否する。
//  - OpenTuiEffortDialog: `/effort`。現在のモデルの推論努力度（reasoning effort）を選ぶ。
//  - OpenTuiOutputStyleDialog: `/output-style`。出力スタイル（システムプロンプトに追加される文体指定）を選ぶ。
// いずれも opentui-dialog-mount.tsx からマウントされ、共通部品は dialogs-shared.tsx、
// 行数予算の計算は dialogs-core.ts（regionListWindow / wrappedRows）を使う。
// 高さの足りないターミナルでも「描画されていない行を Enter で確定しない」ための行数計算が多いのが特徴。

import { useEffect, useRef, useState } from 'react';
import { useTerminalDimensions } from '@opentui/react';
import {
  APPROVAL_MODES,
  ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { OutputStyleDefinition } from '@qwen-code/qwen-code-core/core/output-styles.js';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { applyModelReasoningEffort } from '../../config/model-preferences.js';
import {
  getScopeItems,
  getScopeMessageForSetting,
} from '../../config/dialogScopeUtils.js';
import {
  applyOutputStyleSelection,
  loadSessionOutputStyles,
} from '../commands/output-style-utils.js';
import { formatEffortChangeMessage } from '../commands/effort-utils.js';
import { EFFORT_DESCRIPTIONS } from '../components/EffortDialog.js';
import {
  formatApprovalModeDescription,
  formatApprovalModeName,
} from '../utils/approvalModeDisplay.js';
import { t } from '../../i18n/index.js';
import {
  DEFAULT_MAX_ITEMS_TO_SHOW,
  DialogFrame,
  DialogSelect,
  dialogContentWidth,
  FooterHint,
  useDialogFrameKeys,
  useDialogSelect,
  type UseDialogSelectResult,
} from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  clipToWidth,
  getCachedStringWidth,
  truncateToWidth,
} from '../utils/textUtils.js';
import {
  regionListWindow,
  wrappedRows,
  type DialogListItem,
} from './dialogs-core.js';
import { C } from './theme.js';
import { getReasoningEffortsForConfig } from '../../acp-integration/model-configuration.js';

// 【補足】DialogListItem（key / value / disabled）に表示用ラベルを足した行の型。
interface LabeledItem<T> extends DialogListItem<T> {
  label: string;
}

/**
 * Columns a list row leaves its label: the dialog's content width minus the
 * row's own `›` indicator box (2) and, when numbered, the `N.` box plus its
 * trailing space. DialogSelect sizes that box from the full list's length
 * (`String(items.length).length` digits), so a ten-row list spends one more
 * column on it than a nine-row one. ink gives every label `wrap="truncate"`,
 * so a label wider than this is clipped rather than wrapped — a wrapped row
 * is two physical rows and the budget below counts it as one.
 *
 * 日本語
 * リストの 1 行がラベルに残す桁数: ダイアログの内容幅から、行自身の `›` インジケーター枠（2 桁）と、
 * 番号付きの場合は `N.` 枠とその後ろの空白を引いたもの。DialogSelect はこの番号枠の幅を
 * リスト全体の長さ（`String(items.length).length` 桁）から決めるので、10 行のリストは 9 行のリストより
 * 1 桁多く使う。ink はすべてのラベルに `wrap="truncate"` を指定しているので、この幅より長いラベルは
 * 折り返されず切り詰められる。折り返された行は物理的には 2 行になるが、下の行数予算はそれを 1 行と数えるため。
 */
function rowLabelWidth(
  terminalWidth: number,
  itemCount: number,
  showNumbers: boolean,
): number {
  const numberBox = showNumbers ? String(itemCount).length + 2 : 0;
  return Math.max(0, dialogContentWidth(terminalWidth) - 2 - numberBox);
}

/**
 * The ink dialogs build one `name — description` string per row and let
 * BaseSelectionList colour it as a whole, so the label is a single text run
 * here too rather than a name/description pair.
 *
 * 日本語
 * ink 版ダイアログは行ごとに `名前 — 説明` という 1 本の文字列を作り、BaseSelectionList に
 * まとめて色付けさせている。そのためここでもラベルは名前/説明のペアではなく 1 つのテキストにしている。
 * 【補足】useDialogSelect() の戻り値 list を受け取り、DialogSelect に橋渡しする薄いラッパー。
 * focused でないときは番号を表示しない（スコープ選択ステップとの切り替え時）。
 */
function LabeledRows<T>(props: {
  list: UseDialogSelectResult<LabeledItem<T>>;
  focused: boolean;
  maxItemsToShow?: number;
  showScrollArrows?: boolean;
}) {
  const { list, focused } = props;
  const { width } = useTerminalDimensions();
  const labelWidth = rowLabelWidth(width, list.items.length, focused);
  return (
    <DialogSelect
      items={list.items}
      activeIndex={list.activeIndex}
      scrollOffset={list.scrollOffset}
      maxItemsToShow={props.maxItemsToShow}
      showScrollArrows={props.showScrollArrows}
      showNumbers={focused}
      focused={focused}
      onHover={list.setActiveIndex}
      onSelectIndex={list.selectIndex}
      onWheel={(direction) =>
        list.setActiveIndex(
          list.activeIndexRef.current + (direction === 'down' ? 1 : -1),
        )
      }
      renderLabel={(item, { titleColor }) => (
        <text fg={titleColor}>{truncateToWidth(item.label, labelWidth)}</text>
      )}
    />
  );
}

/** The `> Title <dim subtitle>` row every ink dialog opens with. The margin
 * below it is the spacer row ink sheds first when the height budget runs out
 * (its `showModeSpacer`), so the approval dialog can pass 0 there.
 *
 * 日本語
 * ink のどのダイアログも先頭に置く `> タイトル <薄い色のサブタイトル>` の行。その下の余白は、
 * 高さの予算が足りなくなったときに ink が最初に削るスペーサー行（ink の `showModeSpacer`）なので、
 * 承認モードダイアログはここに 0 を渡せる。 */
function DialogTitle(props: {
  title: string;
  subtitle?: string;
  marginBottom?: number;
  /** ink's ApprovalModeDialog alone gives the run `wrap="truncate"`; the
   * effort and output-style dialogs render a plain Text that wraps, so their
   * subtitles stay whole over as many rows as they need.
   *
   * 日本語
   * ink では ApprovalModeDialog だけがこの文字列に `wrap="truncate"` を指定している。
   * effort と output-style のダイアログは折り返す普通の Text で描画するので、
   * サブタイトルは必要な行数を使って全文が表示される。 */
  truncateTitle?: boolean;
}) {
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const titleRun = `> ${props.title} `;
  if (!props.truncateTitle) {
    return (
      <box flexDirection="row" marginBottom={props.marginBottom ?? 1}>
        <text fg={C.text} attributes={1}>
          {titleRun}
        </text>
        {props.subtitle ? <text fg={C.dim}>{props.subtitle}</text> : null}
      </box>
    );
  }
  // ink puts the whole run — prefix, title and dim subtitle — inside one
  // `wrap="truncate"` Text, so the subtitle only gets the columns the title
  // left and neither wraps onto a second row the budget does not pay for.
  // Where the title fills the row on its own it yields half of it instead:
  // the subtitle can be the only place a trust-gate refusal paints, and a
  // rejected Enter whose reason paints nothing reads as a dead key.
  // 日本語: ink は接頭辞・タイトル・薄い色のサブタイトルをすべて 1 つの `wrap="truncate"` な Text に
  // 入れているので、サブタイトルはタイトルが残した桁数しか使えず、どちらも予算外の 2 行目には
  // 折り返さない。タイトルだけで行が埋まる場合は、代わりに行の半分をサブタイトルに譲る:
  // サブタイトルは信頼ゲート（trust gate）による拒否メッセージが表示される唯一の場所になりうるし、
  // 拒否された Enter の理由が何も表示されないと、キーが効いていないように見えてしまうため。
  const titleWidth = getCachedStringWidth(titleRun);
  const leftover = contentWidth - titleWidth;
  const subtitleColumns = props.subtitle
    ? leftover > 0
      ? leftover
      : Math.floor(contentWidth / 2)
    : 0;
  // The subtitle is an adjacent text with no gap of its own, so the run's
  // trailing separator space is budgeted outside the clip and re-appended:
  // the fallback branch's budget is always strict, and a clip that reaches
  // the space glues the two runs into one unreadable word.
  // 日本語: サブタイトルは隙間を持たない隣接テキストなので、タイトル末尾の区切り空白は
  // 切り詰めの対象外として予算を確保し、後から付け直す。フォールバック側の予算は常に厳しく、
  // 切り詰めが空白まで食い込むと 2 つの文字列がくっついて読めない 1 語になってしまうため。
  const separated = Boolean(props.subtitle) && subtitleColumns > 0;
  const titleBudget = Math.max(
    0,
    contentWidth - subtitleColumns - (separated ? 1 : 0),
  );
  return (
    <box flexDirection="row" marginBottom={props.marginBottom ?? 1}>
      <text fg={C.text} attributes={1}>
        {separated
          ? `${clipToWidth(titleRun, titleBudget)} `
          : clipToWidth(titleRun, titleBudget)}
      </text>
      {separated ? (
        <text fg={C.dim}>
          {truncateToWidth(props.subtitle ?? '', subtitleColumns)}
        </text>
      ) : null}
    </box>
  );
}

// ink ApprovalModeDialog's budget thresholds: as the region gets shorter it
// sheds the spacer row, then the footer hint, then windows the list.
// 日本語: ink の ApprovalModeDialog の予算しきい値: 領域が低くなるにつれて、まずスペーサー行を削り、
// 次にフッターヒントを削り、最後にリストを窓表示（スクロール）にする。
const MIN_HEIGHT_WITH_MODE_SPACER = 9;
const MIN_HEIGHT_WITH_FOOTER_HINT = 10;
const MIN_HEIGHT_WITH_WARNING_FOOTER_HINT = 12;
// ink budgets a flat three rows for the workspace warning. The text only
// fills two of them once the terminal is wide enough, so the flat count
// over-pays there; it stays as the floor because paying fewer rows than ink
// would show a list row ink does not.
// 日本語: ink はワークスペース警告に一律 3 行の予算を割り当てる。ターミナルが十分に広ければ
// 文章は 2 行しか使わないので一律の数え方は払いすぎになるが、ink より少なく見積もると
// ink では表示されないリスト行が表示されてしまうため、下限としてこの値を残している。
const WORKSPACE_PRIORITY_WARNING_ROWS = 3;
// Frame border + padding (4) plus the title row (1); the spacer, warning,
// refusal and footer rows are budgeted separately.
// 日本語: 枠線 + パディング（4）にタイトル行（1）を足したもの。スペーサー・警告・拒否メッセージ・
// フッターの行は別途予算を計上する。
const MODE_LIST_CHROME_ROWS = 5;
// 【補足】フッターヒント = 上余白 1 行 + テキスト 1 行。
const FOOTER_HINT_ROWS = 2;

/** One margin row plus the wrapped text rows of a notice below the list. （リスト下に出す通知の、余白 1 行 + 折り返し後のテキスト行数） */
function noticeRows(text: string | null, contentWidth: number): number {
  return text ? 1 + wrappedRows(text, contentWidth) : 0;
}

/**
 * The rows a non-truncating DialogTitle paints: the subtitle is an adjacent
 * run that wraps within the columns the title leaves, and the row box is as
 * tall as the taller of the two — so the budget pays the measured maximum,
 * not a flat row. When the two runs overflow the row together the renderer
 * shrinks both, so the split charge is bounded by the runs wrapped as one
 * (plus the partial row each shrunken box can waste): an unbounded remainder
 * charge counts a one-column leftover a dozen rows the box never paints, and
 * the chrome alone can then outgrow the region.
 *
 * 日本語
 * 切り詰めを行わない DialogTitle が描画する行数: サブタイトルはタイトルが残した桁数の中で
 * 折り返す隣接テキストで、行の箱は 2 つのうち高いほうの高さになる。そのため予算には一律 1 行ではなく
 * 実測した最大値を計上する。2 つの文字列が合わせて行からあふれるとレンダラーは両方を縮めるので、
 * 分割した場合の見積もりは「2 つを 1 本として折り返した行数」（＋縮んだ各箱が無駄にしうる端数行）で
 * 上限を抑える。上限なしの見積もりだと、残り 1 桁しかない場合に箱が実際には描かない十数行を数えてしまい、
 * 装飾部分（chrome）だけで領域を超えてしまう。
 * 【補足】例: 内容幅 40、タイトル "> Reasoning Effort "（19 桁）なら、サブタイトルは残り 21 桁で折り返す。
 */
function dialogTitleRows(
  title: string,
  subtitle: string | undefined,
  contentWidth: number,
): number {
  const titleRun = `> ${title} `;
  const titleRowCount = wrappedRows(titleRun, contentWidth);
  if (!subtitle) return titleRowCount;
  const splitRows = wrappedRows(
    subtitle,
    Math.max(1, contentWidth - getCachedStringWidth(titleRun)),
  );
  const ceiling = wrappedRows(`${titleRun}${subtitle}`, contentWidth) + 1;
  return Math.min(Math.max(titleRowCount, splitRows), ceiling);
}

/**
 * ink ApprovalModeDialog's derivation, ported line for line: which chrome
 * rows the budget still pays for, and how many mode rows fit in what is left.
 * `constrainedHeight` is the popup region's row budget (undefined when the
 * caller has none, which ink treats as "show everything"). `warningRows` and
 * `errorRows` are the notices this port shows below the list. ink only has the
 * warning, and budgets it at a flat three rows; the call site passes the
 * larger of that flat count and the rows the text actually wraps into.
 *
 * 日本語
 * ink の ApprovalModeDialog の算出ロジックを 1 行ずつ移植したもの: どの装飾行（chrome）にまだ
 * 予算を払えるか、そして残りにモード行が何行入るかを求める。`constrainedHeight` はポップアップ領域の
 * 行数予算（呼び出し元が持たない場合は undefined で、ink はそれを「すべて表示」と扱う）。
 * `warningRows` と `errorRows` はこの移植版がリストの下に表示する通知の行数。ink には警告しかなく、
 * それを一律 3 行と見積もる。呼び出し側は、その一律値と文章が実際に折り返される行数の大きいほうを渡す。
 * 【補足】戻り値: スペーサー行を出すか / フッターヒントを出すか / ▲▼ 矢印を出すか / 一度に表示する行数。
 * maxItemsToShow が 0 のときは useDialogSelect が Enter と矢印キーを無視する（dialogs-shared.tsx 参照）。
 */
function modeListBudget(
  constrainedHeight: number | undefined,
  warningRows: number,
  errorRows: number,
  itemCount: number,
): {
  showModeSpacer: boolean;
  showFooterHint: boolean;
  showScrollArrows: boolean;
  maxItemsToShow: number;
} {
  if (constrainedHeight === undefined) {
    return {
      showModeSpacer: true,
      showFooterHint: true,
      showScrollArrows: false,
      maxItemsToShow: DEFAULT_MAX_ITEMS_TO_SHOW,
    };
  }
  const showModeSpacer = constrainedHeight >= MIN_HEIGHT_WITH_MODE_SPACER;
  const preferredShowFooterHint =
    constrainedHeight >=
    (warningRows > 0
      ? MIN_HEIGHT_WITH_WARNING_FOOTER_HINT
      : MIN_HEIGHT_WITH_FOOTER_HINT);
  const chromeWithoutFooter =
    MODE_LIST_CHROME_ROWS + (showModeSpacer ? 1 : 0) + warningRows + errorRows;
  const rowsWithPreferredFooter = Math.max(
    1,
    constrainedHeight -
      chromeWithoutFooter -
      (preferredShowFooterHint ? FOOTER_HINT_ROWS : 0),
  );
  const rowsWithoutFooter = Math.max(
    1,
    constrainedHeight - chromeWithoutFooter,
  );
  // What a row count leaves the list once the arrows that count would raise
  // are paid for — the comparison the footer decision is made with.
  // 日本語: 指定した行数のとき、その行数によって必要になる矢印の分を差し引いた後でリストに残る行数。
  // フッターを出すかどうかの判断はこの値の比較で行う。
  const itemsFor = (rows: number): number => {
    const arrows = rows > 2 && rows < itemCount;
    return Math.max(
      1,
      Math.min(DEFAULT_MAX_ITEMS_TO_SHOW, itemCount, rows - (arrows ? 2 : 0)),
    );
  };
  // Deliberate divergence: ink gates the hint-shedding guard on
  // `!showWorkspacePriorityWarning`, which its flat three-row warning made
  // safe. This port's notices are variable, so with the warning up the hint
  // stays only while dropping it could not buy another mode row — at region
  // fourteen the warning's way keeps one mode between two arrows beside the
  // hint, while dropping the hint shows all five. Either way the hint goes
  // whenever the chrome alone leaves no room for it beside a single list
  // row: ink's fixed chrome never let that happen, so its thresholds never
  // had to check.
  // 日本語: 意図的な相違: ink はヒントを削るかどうかのガードを `!showWorkspacePriorityWarning` で
  // 条件付けしており、それは警告が一律 3 行だったから安全だった。この移植版の通知は行数が可変なので、
  // 警告が出ているときは「ヒントを消してもモード行がもう 1 行増えない」間だけヒントを残す。
  // 領域の高さが 14 のとき、警告ありの方式ではヒントの横で 2 つの矢印に挟まれたモードが 1 行だけ
  // 表示されるが、ヒントを消すと 5 行すべてが表示される。いずれの場合も、装飾部分だけで
  // 1 行のリストの横にヒントを置く余地がなくなるならヒントは消える。ink の装飾は固定だったので
  // そうなることはなく、しきい値でそれを確認する必要もなかった。
  const showFooterHint =
    preferredShowFooterHint &&
    constrainedHeight - chromeWithoutFooter - FOOTER_HINT_ROWS >= 1 &&
    (warningRows > 0
      ? itemsFor(rowsWithoutFooter) <= itemsFor(rowsWithPreferredFooter)
      : !(
          rowsWithPreferredFooter <= 2 &&
          rowsWithoutFooter > 2 &&
          rowsWithoutFooter < itemCount
        ));
  const listRows =
    constrainedHeight -
    chromeWithoutFooter -
    (showFooterHint ? FOOTER_HINT_ROWS : 0);
  if (listRows < 0) {
    // The chrome alone overfills a region this short: a list row squeezed in
    // anyway overpaints the title, so the step paints its title only and the
    // keys have no painted row to commit (the hook refuses Enter below a
    // one-row window, and the digit guard's window is empty). At exactly zero
    // the row borrows the frame's bottom padding row, which is blank — both
    // ink and the pre-budget code paint it there.
    // 日本語: これほど低い領域では装飾部分だけであふれてしまう。それでも無理に 1 行のリストを
    // 押し込むとタイトルの上に重ねて描画されるので、このステップはタイトルだけを描画し、
    // キー操作で確定できる描画済みの行は存在しない（フックは 1 行未満の窓では Enter を拒否し、
    // 数字キーのガードが見る窓も空になる）。ちょうど 0 の場合は、行は枠の下パディング行（空白）を
    // 借りて描画される。ink も予算計算導入前のコードもそこに描画する。
    return {
      showModeSpacer,
      showFooterHint,
      showScrollArrows: false,
      maxItemsToShow: 0,
    };
  }
  const showScrollArrows = listRows > 2 && listRows < itemCount;
  const maxItemsToShow = Math.max(
    1,
    Math.min(
      DEFAULT_MAX_ITEMS_TO_SHOW,
      itemCount,
      listRows - (showScrollArrows ? 2 : 0),
    ),
  );
  return { showModeSpacer, showFooterHint, showScrollArrows, maxItemsToShow };
}

// 【補足】承認モード選択ダイアログ。2 つのビューを持つ:
//  - 'mode' ビュー: モード一覧。Enter で選択中スコープに保存して閉じる
//  - 'scope' ビュー: 保存先スコープ一覧。Tab で行き来し、Enter/ハイライトでスコープを変更して 'mode' に戻る
// 両方のリストのフック（modeList / scopeList）は常にマウントしておき、focused でキー入力の受け手を切り替える。
export function OpenTuiApprovalModeDialog(props: {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  onApprovalModeChanged: (m: ApprovalMode) => void;
  /** The popup region's row budget, as ink's DialogManager hands it over. （ink の DialogManager が渡すのと同じ、ポップアップ領域の行数予算） */
  availableTerminalHeight?: number;
}) {
  const { config, settings, onClose, onApprovalModeChanged } = props;
  // 【補足】`useState<'mode' | 'scope'>` は文字列リテラルのユニオン型で、Java の enum に近い使い方。
  const [view, setView] = useState<'mode' | 'scope'>('mode');
  const [selectedScope, setSelectedScope] = useState<SettingScope>(
    SettingScope.User,
  );
  const [error, setError] = useState<string | null>(null);
  const current = config?.getApprovalMode?.() ?? ApprovalMode.DEFAULT;
  // ink keeps its own highlighted-mode state and seeds the list index from it,
  // so the remount that follows a scope trip restores the row the arrows last
  // landed on rather than the mode the config happens to hold.
  // 日本語: ink は独自にハイライト中のモードの state を持ち、そこからリストのインデックスを初期化する。
  // そのため、スコープ選択から戻ったときの再マウントでは、Config が持っているモードではなく
  // 最後に矢印キーで移動した行が復元される。
  const [highlightedMode, setHighlightedMode] = useState<ApprovalMode>(current);

  const modeItems: Array<LabeledItem<ApprovalMode>> = APPROVAL_MODES.map(
    (mode) => ({
      key: mode,
      value: mode,
      label: `${formatApprovalModeName(mode)} - ${formatApprovalModeDescription(
        mode,
      )}`,
    }),
  );
  // 【補足】他のスコープでも同じ設定が変更されている場合の注意文（サブタイトルに表示）。
  // User スコープを選んでいるのに Workspace 側に値があると、Workspace が優先されて変更が効かないので警告を出す。
  const otherScopeModifiedMessage = getScopeMessageForSetting(
    'tools.approvalMode',
    selectedScope,
    settings,
  );
  const showWorkspacePriorityWarning =
    selectedScope === SettingScope.User &&
    otherScopeModifiedMessage.toLowerCase().includes('workspace');
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const warningText = showWorkspacePriorityWarning
    ? `⚠ ${t(
        'Workspace approval mode exists and takes priority. User-level change will have no effect.',
      )}`
    : null;

  // ink derives the window from the height its dialog manager hands over;
  // without it the list never windows (the default is 10 rows for 5 items)
  // and on a short terminal the unsized rows shrink to zero and overpaint
  // each other while the keys still commit a mode the user cannot read.
  // 日本語: ink はダイアログマネージャーから渡される高さから窓を算出する。それがないとリストは
  // 窓表示にならず（5 項目に対して既定値は 10 行）、高さの短いターミナルでは高さ未指定の行が
  // 0 行に縮んで互いに重なって描画される。それでもキー操作は、ユーザーが読めないモードを確定してしまう。
  const regionHeight = clampDialogHeight(props.availableTerminalHeight);
  // The notices are paid out of the same region the list windows into, so
  // their charge is capped at what the region can give it after the
  // mandatory chrome and the one-row list floor — and the boxes below are
  // clipped to the same figure, since a capped charge beside an unclipped
  // notice would still overpaint the rows the budget just took back. The
  // refusal is charged first: it is the actionable notice, and a rejected
  // Enter whose explanation paints nothing reads as a dead key, so it keeps
  // one painted text row whenever the region can pay it — but never past the
  // cap: a refusal charged the list floor's own row overcommits the region,
  // and the renderer takes the overdraw out of the mode row, the refusal's
  // glyphs painting over where the row stood. The advisory warning takes
  // only what the refusal leaves; a one-row charge paints its text row with
  // the margin shed, like the refusal's.
  // 日本語: 通知の行数は、リストが窓表示に使うのと同じ領域から支払われる。そのため通知に割り当てる
  // 行数は、必須の装飾部分と「リスト最低 1 行」を確保した後に領域が出せる分を上限とし、下の箱も
  // 同じ値でクリップする。上限を設けても通知自体をクリップしなければ、予算が取り戻した行に
  // 結局重ねて描画してしまうからである。拒否メッセージを先に計上する: それはユーザーが対処できる
  // 通知であり、拒否された Enter の説明が何も表示されないとキーが効いていないように見える。
  // そこで領域が払える限り、拒否メッセージには描画されるテキスト行を最低 1 行確保する。
  // ただし上限は超えない: リスト最低 1 行の分まで拒否メッセージに回すと領域を超過し、レンダラーは
  // はみ出し分をモード行から削るので、拒否メッセージの文字がモード行のあった場所に重なってしまう。
  // 助言的な警告は拒否メッセージが残した分だけを使う。1 行だけ割り当てた場合は、拒否メッセージと
  // 同様に余白を省いてテキスト行を描画する。
  // 【補足】計算手順: rowsAfterChrome（装飾を除いた残り）→ noticeCap（リスト 1 行を残した上限）→
  // errorRows（拒否メッセージ）→ warningRows（警告）→ modeListBudget() でリストの行数を決定。
  const rowsAfterChrome =
    regionHeight === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(
          0,
          regionHeight -
            MODE_LIST_CHROME_ROWS -
            (regionHeight >= MIN_HEIGHT_WITH_MODE_SPACER ? 1 : 0),
        );
  const noticeCap = Math.max(0, rowsAfterChrome - 1);
  // A one-row charge is the text row with its margin shed — the least a
  // rejected Enter can explain itself with, and a region that cannot pay even
  // that carries the refusal in the title's subtitle instead (below).
  // 日本語: 1 行の割り当ては余白を省いたテキスト行で、拒否された Enter が自分を説明できる最小限の形。
  // それすら払えない領域では、代わりにタイトルのサブタイトルで拒否メッセージを伝える（後述）。
  const errorRows = error
    ? Math.max(
        Math.min(noticeRows(error, contentWidth), noticeCap),
        Math.min(2, noticeCap),
      )
    : 0;
  const warningRows = warningText
    ? Math.min(
        Math.max(0, noticeCap - errorRows),
        Math.max(
          WORKSPACE_PRIORITY_WARNING_ROWS,
          noticeRows(warningText, contentWidth),
        ),
      )
    : 0;
  const budget = modeListBudget(
    regionHeight,
    warningRows,
    errorRows,
    modeItems.length,
  );
  const modeList = useDialogSelect<LabeledItem<ApprovalMode>>({
    items: modeItems,
    initialIndex: Math.max(
      0,
      modeItems.findIndex((item) => item.value === highlightedMode),
    ),
    focused: view === 'mode',
    numbers: view === 'mode',
    maxItemsToShow: budget.maxItemsToShow,
    // The scope step's close remounts this list; the highlighted mode is what
    // survives that trip, and the scope is what changes on it.
    // 日本語: スコープ選択ステップを閉じるとこのリストは再マウント相当になる。その往復で残るのは
    // ハイライト中のモードで、変わるのはスコープである。
    resyncKey: selectedScope,
    onHighlight: (mode) => {
      setHighlightedMode(mode);
      // A highlight move is what invalidates the trust-gate refusal — the
      // gate reads the mode, never the scope — so the message (whose rows are
      // charged to the list window) is cleared here, not only on a scope
      // move that cannot invalidate it.
      // 日本語: 信頼ゲートの拒否を無効にするのはハイライトの移動である（ゲートが見るのはモードであり、
      // スコープではない）。そのため、メッセージ（その行数はリストの窓から差し引かれている）は、
      // 拒否を無効にできないスコープ移動のときだけでなく、ここでも消去する。
      setError(null);
    },
    // 【補足】Enter で確定したときの処理。例外を投げて catch 側で拒否メッセージを表示する構造。
    // 保存後は settings.merged（全スコープをマージした実効値）を読み直し、実際に有効になるモードを Config に反映する。
    onSelect: (mode) => {
      try {
        // Do not persist a privileged mode that this workspace cannot use;
        // User scope would make it active in other trusted workspaces.
        // 日本語: このワークスペースで使えない特権モードは保存しない。User スコープに保存すると、
        // 他の信頼済みワークスペースでそのモードが有効になってしまうため。
        // 【補足】セキュリティ上の制約: 未信頼フォルダーでは DEFAULT と PLAN 以外（自動承認系）を禁止する。
        if (
          config?.isTrustedFolder() === false &&
          mode !== ApprovalMode.DEFAULT &&
          mode !== ApprovalMode.PLAN
        ) {
          throw new Error(
            'Cannot enable privileged approval modes in an untrusted folder.',
          );
        }
        settings.setValue(selectedScope, 'tools.approvalMode', mode);
        const effectiveMode = settings.merged.tools?.approvalMode ?? mode;
        config?.setApprovalMode?.(effectiveMode);
        onApprovalModeChanged(effectiveMode);
      } catch (e) {
        // Keep the dialog open and show the refusal: an empty catch here made a
        // gate rejection indistinguishable from an accepted choice.
        // 日本語: ダイアログを開いたまま拒否理由を表示する。ここを空の catch にしていたときは、
        // ゲートによる拒否と受け入れられた選択の区別がつかなかった。
        setError((e as Error).message);
        return;
      }
      onClose();
    },
  });

  const scopeItems: Array<LabeledItem<SettingScope>> = getScopeItems().map(
    (item) => ({
      key: item.value,
      value: item.value,
      label: t(item.label),
    }),
  );
  // Deliberate divergence: ink's ScopeSelector keeps an unconditional spacer
  // and an unwindowed list, and its frame absorbs the overrun with
  // `overflow="hidden"`. This frame does not clip, so the step runs the same
  // budget as the mode step; below a five-row region the budget paints no
  // list row at all — the title and the first row were measured overpainting
  // each other at region heights three and four — and Enter refuses to
  // commit a row nothing painted.
  // 日本語: 意図的な相違: ink の ScopeSelector は常にスペーサーを持ち、リストも窓表示にせず、
  // はみ出しは枠の `overflow="hidden"` で吸収している。この枠はクリップしないので、このステップも
  // モード選択と同じ予算計算を行う。領域が 5 行未満だとリスト行を 1 行も描画しない
  // （領域の高さ 3 と 4 で、タイトルと 1 行目が重なって描画されるのを実測した）。
  // そして Enter は何も描画されていない行の確定を拒否する。
  const scopeBudget = modeListBudget(regionHeight, 0, 0, scopeItems.length);
  // The trust-gate refusal is charged to the list window, so it must not
  // outlive the state it describes: a scope move clears it, and a successful
  // write closes the dialog.
  // 日本語: 信頼ゲートの拒否メッセージはリストの窓から行数を差し引いているので、それが説明する状態より
  // 長く残ってはならない。スコープを移動すれば消え、書き込みに成功すればダイアログが閉じる。
  const adoptScope = (scope: SettingScope) => {
    setSelectedScope(scope);
    setError(null);
  };
  // The footer hint lives outside both branches, in the frame whose rows the
  // step on screen paid for.
  // 日本語: フッターヒントは両方の分岐の外、つまり画面上のステップが行数を支払った枠の中に置く。
  const activeBudget = view === 'mode' ? budget : scopeBudget;
  const scopeList = useDialogSelect<LabeledItem<SettingScope>>({
    items: scopeItems,
    initialIndex: Math.max(
      0,
      scopeItems.findIndex((item) => item.value === selectedScope),
    ),
    focused: view === 'scope',
    numbers: view === 'scope',
    maxItemsToShow: scopeBudget.maxItemsToShow,
    // ink's handleScopeSelect only records the scope and steps back: the mode
    // row's Enter is what persists.
    // 日本語: ink の handleScopeSelect はスコープを記録して前のステップに戻るだけ。
    // 保存されるのはモード行で Enter を押したときである。
    onSelect: (scope) => {
      adoptScope(scope);
      setView('mode');
    },
    onHighlight: adoptScope,
  });

  useDialogFrameKeys({
    onTab: () => setView((prev) => (prev === 'mode' ? 'scope' : 'mode')),
    onEscape: onClose,
  });

  return (
    <DialogFrame fill>
      {view === 'mode' ? (
        <box flexDirection="column" flexGrow={1}>
          <DialogTitle
            title={t('Approval Mode')}
            // Where the region cannot pay the refusal a row of its own, the
            // title row — the one row every region paints — carries it.
            // 日本語: 領域が拒否メッセージに専用の行を払えない場合は、どの領域でも描画される唯一の行である
            // タイトル行がそれを伝える。
            subtitle={
              error && errorRows === 0 ? error : otherScopeModifiedMessage
            }
            marginBottom={budget.showModeSpacer ? 1 : 0}
            truncateTitle
          />
          <LabeledRows
            list={modeList}
            focused={view === 'mode'}
            maxItemsToShow={budget.maxItemsToShow}
            showScrollArrows={budget.showScrollArrows}
          />
          {warningText && warningRows > 0 ? (
            <box
              marginTop={warningRows > 1 ? 1 : 0}
              height={warningRows > 1 ? warningRows - 1 : 1}
              overflow="hidden"
            >
              <text fg={C.yellow}>{warningText}</text>
            </box>
          ) : null}
          {error && errorRows > 0 ? (
            <box
              marginTop={errorRows > 1 ? 1 : 0}
              height={errorRows > 1 ? errorRows - 1 : 1}
              overflow="hidden"
            >
              <text fg={C.red}>{error}</text>
            </box>
          ) : null}
        </box>
      ) : (
        <box flexDirection="column">
          <DialogTitle
            title={t('Apply To')}
            marginBottom={scopeBudget.showModeSpacer ? 1 : 0}
            truncateTitle
          />
          <LabeledRows
            list={scopeList}
            focused={view === 'scope'}
            maxItemsToShow={scopeBudget.maxItemsToShow}
            showScrollArrows={scopeBudget.showScrollArrows}
          />
        </box>
      )}
      {activeBudget.showFooterHint ? (
        <FooterHint
          text={truncateToWidth(
            view === 'mode'
              ? t('(Use Enter to select, Tab to configure scope)')
              : t('(Use Enter to apply scope, Tab to go back)'),
            contentWidth,
          )}
        />
      ) : null}
    </DialogFrame>
  );
}

// 【補足】推論努力度（reasoning effort）選択ダイアログ。モデルが対応する段階（tier）の一覧を表示し、
// Enter で applyModelReasoningEffort()（config/model-preferences.ts）により Config と settings に反映する。
export function OpenTuiEffortDialog(props: {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  notify?: (text: string, level?: 'info' | 'error') => void;
  /** The popup region's row budget; the tier list windows from it. （ポップアップ領域の行数予算。段階リストの窓はここから決まる） */
  availableTerminalHeight?: number;
}) {
  const { config, settings, onClose, notify } = props;
  // 【補足】Config があれば現在のモデル/プロバイダーが対応する段階だけ、なければ全段階を使う。
  const tiers = config
    ? [...getReasoningEffortsForConfig(config)]
    : (REASONING_EFFORT_TIERS as ReasoningEffort[]);
  // Pre-select the live tier only when this model exposes it; an unset or
  // out-of-range effort starts at the top (ink EffortDialog parity).
  // 日本語: 現在の段階は、このモデルがそれを提供している場合にだけ事前選択する。未設定または
  // 範囲外の努力度は先頭から始める（ink の EffortDialog と同じ）。
  const currentEffort = config?.getReasoningEffort?.();
  const configuredIndex = currentEffort ? tiers.indexOf(currentEffort) : -1;
  const items: Array<LabeledItem<ReasoningEffort>> = tiers.map((tier) => ({
    key: tier,
    value: tier,
    label: `${tier} — ${t(EFFORT_DESCRIPTIONS[tier])}`,
  }));
  // The frame (4) and the margin rows under the title, the note and the
  // footer hint are the rows no run can wrap into; the title — measured
  // through the two-run dialogTitleRows measurement, since the subtitle
  // wraps on narrow terminals — the unconfigured-model note and the footer
  // hint are charged the rows they wrap into at the content width, and the
  // tier list windows from what is left instead of the flat ten-row default.
  // 日本語: 枠（4）と、タイトル・注記・フッターヒントの下の余白行は、どの文字列も折り返して入り込めない行。
  // タイトル（狭いターミナルではサブタイトルが折り返すので、2 本の文字列を測る dialogTitleRows で計測する）、
  // モデル未設定時の注記、フッターヒントには、内容幅で折り返したときの行数を計上する。
  // 段階リストは、一律 10 行の既定値ではなく残りの行数から窓を決める。
  const regionHeight = clampDialogHeight(props.availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const effortContentWidth = dialogContentWidth(width);
  const effortTitleRows = dialogTitleRows(
    t('Reasoning Effort'),
    t('(for the current model, within provider limits)'),
    effortContentWidth,
  );
  const noteText = currentEffort
    ? t(
        '{{effort}} is not available for this model — using the model/provider default.',
        { effort: currentEffort },
      )
    : t('No effort configured — using the model/provider default.');
  const showEffortNote = configuredIndex === -1;
  const effortFooterText = t('(Use Enter to select, Esc to cancel)');
  const tierWindow = regionListWindow(
    regionHeight,
    {
      fixed: 4 + 1 + (showEffortNote ? 1 : 0) + 1,
      measuredRows: effortTitleRows,
      runs: [
        ...(showEffortNote
          ? [{ text: noteText, width: effortContentWidth }]
          : []),
        { text: effortFooterText, width: effortContentWidth },
      ],
    },
    items.length,
    DEFAULT_MAX_ITEMS_TO_SHOW,
  );
  const list = useDialogSelect<LabeledItem<ReasoningEffort>>({
    items,
    initialIndex: Math.max(0, configuredIndex),
    maxItemsToShow: tierWindow.maxItemsToShow,
    onSelect: (effort) => {
      try {
        applyModelReasoningEffort(config, settings, effort);
        // Read back after the apply: the message names what the provider
        // actually clamped the tier to, not what the row asked for.
        // 日本語: 適用した後に読み直す。メッセージには、行が要求した段階ではなく、プロバイダーが
        // 実際に制限（clamp）した結果の段階を表示する。
        if (config) notify?.(formatEffortChangeMessage(config, effort));
      } catch (error) {
        notify?.(getErrorMessage(error), 'error');
      }
      onClose();
    },
  });
  useDialogFrameKeys({ onEscape: onClose });

  return (
    <DialogFrame>
      <DialogTitle
        title={t('Reasoning Effort')}
        subtitle={t('(for the current model, within provider limits)')}
      />
      <LabeledRows
        list={list}
        focused
        maxItemsToShow={tierWindow.maxItemsToShow}
        showScrollArrows={tierWindow.showScrollArrows}
      />
      {configuredIndex === -1 ? (
        <box marginTop={1}>
          <text fg={C.dim}>{noteText}</text>
        </box>
      ) : null}
      <FooterHint text={t('(Use Enter to select, Esc to cancel)')} />
    </DialogFrame>
  );
}

/** Case-insensitive membership, the way the catalog dedupes and looks up. （大文字小文字を区別しない包含判定。カタログが重複排除や検索で行うのと同じ方法） */
function containsStyle(
  styles: readonly OutputStyleDefinition[],
  name: string,
): boolean {
  const wanted = name.toLowerCase();
  return styles.some((style) => style.name.toLowerCase() === wanted);
}

/** ink OutputStyleDialog's `describe`: built-ins translate, customs cite the source. （ink の OutputStyleDialog の `describe` と同じ: 組み込みスタイルは説明を翻訳し、カスタムは出所を併記する） */
function describeStyle(style: OutputStyleDefinition): string {
  if (style.source === 'built-in') {
    return t(style.description);
  }
  return `${style.description} (${style.source})`;
}

// 【補足】出力スタイル選択ダイアログ。スタイル一覧は非同期に読み込む（loadSessionOutputStyles は
// 組み込み + ユーザー/プロジェクトのスタイルディレクトリを読む）ので、読み込み完了までは「Loading…」を表示する。
// 先頭行 'default'（value は undefined）はスタイルなしを意味する。
export function OpenTuiOutputStyleDialog(props: {
  config: Config;
  settings: LoadedSettings;
  onClose: () => void;
  notify: (text: string, level?: 'info' | 'error') => void;
  /** The popup region's row budget; the style list windows from it. （ポップアップ領域の行数予算。スタイル一覧の窓はここから決まる） */
  availableTerminalHeight?: number;
}) {
  const { config, settings, onClose, notify } = props;
  // The catalog, not just the built-ins: a custom style can be active under
  // this renderer too (`--output-style`, `general.outputStyle`, or the
  // renderer-agnostic `/output-style <name>`), and a list of built-ins alone
  // would leave it unlisted -- pre-selecting `default` and persisting that
  // over the user's setting on the first Enter.
  // 日本語: 組み込みスタイルだけでなくカタログ全体を使う。このレンダラーでもカスタムスタイルが有効な
  // ことがあり（`--output-style`、`general.outputStyle`、またはレンダラーに依存しない
  // `/output-style <name>`）、組み込みだけの一覧ではそれが表示されない。その結果 `default` が
  // 事前選択され、最初の Enter でユーザーの設定を上書きして保存してしまう。
  // 【補足】undefined は「まだ読み込み中」を表す。
  const [styles, setStyles] = useState<
    readonly OutputStyleDefinition[] | undefined
  >();
  // The mount site passes fresh inline closures on every render, and the shell
  // re-renders on every host version bump, so depending on these props would
  // re-read both style directories mid-dialog: the reload would re-derive the
  // selection and discard the user's arrow-key navigation. Only `config`
  // invalidates the catalog.
  // 日本語: マウント側は描画のたびに新しいインラインのクロージャを渡し、シェルはホストのバージョンが
  // 上がるたびに再描画する。そのためこれらの props に依存すると、ダイアログ表示中に両方のスタイル
  // ディレクトリを読み直すことになり、再読み込みで選択が再計算されてユーザーの矢印キー操作が失われる。
  // カタログを無効にするのは `config` だけである。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  // 【補足】非同期読み込み。cancelled フラグは、読み込み完了前にアンマウント（または config 変更）された
  // 場合に古い結果で state を更新しないためのもの（AbortController を使わない簡易キャンセルの定番パターン）。
  // `void` は Promise を意図的に待たないことを示す（lint の floating promise 警告対策）。
  useEffect(() => {
    let cancelled = false;
    void loadSessionOutputStyles(config).then(
      (loaded) => {
        if (!cancelled) setStyles(loaded);
      },
      (error: unknown) => {
        if (!cancelled) {
          notifyRef.current(
            `Failed to load output styles: ${error instanceof Error ? error.message : String(error)}`,
            'error',
          );
          onCloseRef.current();
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [config]);

  const currentStyle = config.getOutputStyle();
  // The catalog is re-read on every open and skips a file it cannot parse, so
  // the active style can be absent from it (edited into an invalid state,
  // renamed, grown past the size cap, a dangling dotfiles symlink) while the
  // session still runs it. Listing the live definition keeps the `›` marker
  // truthful; falling back to index 0 would mark `default` as active and one
  // Enter would persist it over the user's setting.
  // 日本語: カタログは開くたびに読み直され、解析できないファイルは飛ばされる。そのため、セッションが
  // まだ使っているのに有効なスタイルがカタログに含まれないことがある（無効な内容に編集された、名前が
  // 変わった、サイズ上限を超えた、dotfiles のシンボリックリンクが切れた等）。現在の定義を一覧に加えれば
  // `›` マーカーが正しい行を指す。インデックス 0 にフォールバックすると `default` が有効と表示され、
  // Enter 1 回でそれがユーザーの設定を上書きして保存されてしまう。
  const catalog =
    styles && currentStyle && !containsStyle(styles, currentStyle.name)
      ? [...styles, currentStyle]
      : styles;

  const items: Array<LabeledItem<OutputStyleDefinition | undefined>> = catalog
    ? [
        {
          key: 'default',
          value: undefined,
          label: `default — ${t('The standard prompt, with no extra style')}`,
        },
        ...catalog.map((style) => ({
          key: style.name,
          value: style as OutputStyleDefinition | undefined,
          label: `${style.name} — ${describeStyle(style)}`,
        })),
      ]
    : [];
  // Unlike /effort, "no style configured" genuinely is the first entry
  // (default), so pre-selecting index 0 in that case tells the truth. The name
  // is matched case-insensitively, like every other style lookup.
  // 日本語: /effort と違い、「スタイル未設定」は本当に先頭の項目（default）なので、その場合に
  // インデックス 0 を事前選択するのは正しい。名前は他のスタイル検索と同様に大文字小文字を区別せずに照合する。
  const wanted = currentStyle?.name.toLowerCase();
  // The frame (4), the title and its margin (measured — the subtitle wraps
  // on narrow terminals) and the footer hint (measured the same way) come
  // off the region first; the catalog windows from what is left instead of
  // the flat ten-row default.
  // 日本語: 枠（4）、タイトルとその余白（狭いターミナルではサブタイトルが折り返すので計測する）、
  // フッターヒント（同じく計測）を先に領域から差し引く。カタログは一律 10 行の既定値ではなく
  // 残りの行数から窓を決める。
  const { width } = useTerminalDimensions();
  const styleContentWidth = dialogContentWidth(width);
  const styleTitleRows = dialogTitleRows(
    t('Output Style'),
    t('(applies now and persists to settings)'),
    styleContentWidth,
  );
  const styleFooterText = t('(Use Enter to select, Esc to cancel)');
  const styleWindow = regionListWindow(
    clampDialogHeight(props.availableTerminalHeight),
    {
      // The frame (4) and the margin rows under the title and the footer
      // hint; the runs themselves are measured.
      // 日本語: 枠（4）と、タイトルとフッターヒントの下の余白行。文字列自体の行数は計測する。
      fixed: 4 + 1 + 1,
      measuredRows: styleTitleRows,
      runs: [{ text: styleFooterText, width: styleContentWidth }],
    },
    items.length,
    DEFAULT_MAX_ITEMS_TO_SHOW,
  );
  const list = useDialogSelect<LabeledItem<OutputStyleDefinition | undefined>>({
    items,
    initialIndex: Math.max(
      0,
      items.findIndex((item) => item.key.toLowerCase() === wanted),
    ),
    maxItemsToShow: styleWindow.maxItemsToShow,
    onSelect: (style) => {
      // Close first, like ink's handleOutputStyleSelect: the apply rebuilds
      // the system instruction, and the dialog should not sit open for it.
      // 日本語: ink の handleOutputStyleSelect と同様に先に閉じる。適用処理はシステム指示
      // （system instruction）を作り直すので、その間ダイアログを開いたままにすべきではない。
      // 【補足】適用結果（成功メッセージ/失敗）は Promise の then で notify に通知される。
      onClose();
      void applyOutputStyleSelection(config, settings, style).then(
        (message) => notify(message),
        (error: unknown) =>
          notify(
            t('Failed to set "{{key}}": {{error}}', {
              key: 'general.outputStyle',
              error: error instanceof Error ? error.message : String(error),
            }),
            'error',
          ),
      );
    },
  });
  useDialogFrameKeys({ onEscape: onClose });

  return (
    <DialogFrame>
      <DialogTitle
        title={t('Output Style')}
        subtitle={t('(applies now and persists to settings)')}
      />
      {catalog ? (
        <LabeledRows
          list={list}
          focused
          maxItemsToShow={styleWindow.maxItemsToShow}
          showScrollArrows={styleWindow.showScrollArrows}
        />
      ) : (
        <text fg={C.dim}>{t('Loading output styles…')}</text>
      )}
      <FooterHint text={t('(Use Enter to select, Esc to cancel)')} />
    </DialogFrame>
  );
}
