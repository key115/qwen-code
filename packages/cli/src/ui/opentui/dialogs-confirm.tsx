/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real confirmation renderers for the OpenTUI backend (Batch 6).
 *
 * Batch 5 shipped a deny-everything confirmation bridge because no confirmation
 * renderer existed yet; a pending promise there would hang the dispatcher. This
 * module replaces that stub with actual dialogs so model turns and shell
 * commands can be approved interactively:
 *
 *  - {@link OpenTuiToolConfirmation} renders a scheduler tool call that parked
 *    in `awaiting_approval` (edit / exec / mcp / info / plan / ask_user_question)
 *    and resolves it through `confirmationDetails.onConfirm`. Every code path
 *    calls `onConfirm` — a request that never settles would hang the whole turn.
 *  - {@link OpenTuiShellConfirmation} renders the slash-processor shell-command
 *    gate and resolves a {@link ShellConfirmationResolution}.
 *  - {@link OpenTuiActionConfirmation} renders a plain yes/no prompt (extension
 *    consent and friends) and resolves a boolean.
 *
 * Deliberate parity gaps (tracked as deferred review items, not silently
 * dropped): the ink "modify with editor" flow is not offered because the
 * live-turn scheduler is constructed with `getPreferredEditor: () => undefined`,
 * and ask_user_question's free-text row advances one tab where ink skips the
 * question after it — ink's TextInput subscribes to Enter a second time, so
 * matching it would reproduce a defect rather than the experience.
 *
 * 日本語
 * OpenTUI バックエンド向けの実際の確認（承認）ダイアログ描画（Batch 6）。
 *
 * Batch 5 ではまだ確認ダイアログの描画が存在しなかったため、すべてを拒否する確認ブリッジを
 * 出荷していた（そこで Promise を保留のままにするとディスパッチャーがハングするため）。
 * このモジュールはそのスタブを本物のダイアログに置き換え、モデルのターンやシェルコマンドを
 * 対話的に承認できるようにする:
 *
 *  - {@link OpenTuiToolConfirmation} は `awaiting_approval` で停止したスケジューラーの
 *    ツール呼び出し（edit / exec / mcp / info / plan / ask_user_question）を描画し、
 *    `confirmationDetails.onConfirm` を通じて解決する。すべてのコードパスが `onConfirm` を
 *    呼ぶ — 決着しないリクエストはターン全体をハングさせるため。
 *  - {@link OpenTuiShellConfirmation} はスラッシュコマンド処理系のシェルコマンド実行ゲートを
 *    描画し、{@link ShellConfirmationResolution} を返す。
 *  - {@link OpenTuiActionConfirmation} は単純な Yes/No プロンプト（拡張機能の同意など）を
 *    描画し、boolean を返す。
 *
 * 意図的な ink 版との差異（黙って落としたのではなく、保留レビュー項目として管理）:
 * ライブターンのスケジューラーが `getPreferredEditor: () => undefined` で構築されるため、
 * ink の「エディタで修正」フローは提供しない。また ask_user_question の自由記述行は
 * 1 タブだけ進むが、ink は次の質問を飛ばしてしまう — ink の TextInput は Enter を二重に
 * 購読しているので、合わせると体験ではなく不具合を再現することになるため。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI でツール実行・シェルコマンド・MCP サーバー・
// プロジェクトフック・各種 Yes/No の「承認ダイアログ」を描画し、ユーザーの選択を
// コアのスケジューラー（ToolConfirmationOutcome）やコマンド処理系へ返す。
// 主な利用元: opentui-app-shell.tsx（ツール/シェル/MCP/プロジェクトフック承認のマウント）、
// ExtensionAcquisition.tsx（OpenTuiActionConfirmation で拡張機能の同意を取る）。
// 関連: dialogs-shared.tsx（DialogFrame / DialogSelect 等の共通部品）、
// packages/core/src/tools/tools.ts（確認詳細型と ToolConfirmationOutcome）、
// ink 版の対応コンポーネント（ui/components/messages/ToolConfirmationMessage.tsx 等）。
// 重要な設計: 確認 Promise は必ず resolve させる（放置するとエージェントのターンが止まる）。

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
  ToolEditConfirmationDetails,
  ToolExecuteConfirmationDetails,
  ToolInfoConfirmationDetails,
  ToolMcpConfirmationDetails,
  ToolPlanConfirmationDetails,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { buildHumanReadableRuleLabel } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { useKeyboard, usePaste, useTerminalDimensions } from '@opentui/react';
import { decodePasteBytes, type PasteEvent } from '@opentui/core';
import { C } from './theme.js';
import { Command, matchesCommand, toOriginalKey } from './key-map.js';
import {
  DialogFrame,
  DialogSelect,
  FooterHint,
  dialogAreaWidth,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';
import { renderDiffBody } from './diff-render.js';
import {
  headWindowPhysical,
  hiddenLinesLabel,
  hiddenTailLinesLabel,
  tailWindow,
  tailWindowPhysical,
} from './messages.js';
import {
  cpLen,
  getCachedStringWidth,
  sanitizeTerminalText,
  truncateToWidth,
} from '../utils/textUtils.js';
import { isPrintableKeyInput } from './input-prompt-key.js';
import { normalizePastedText } from './input-prompt-model.js';
import { caretSpans, useLineEdit } from './line-edit.js';
import type { ShellConfirmationResolution } from './commands-context.js';
import { McpApprovalChoice } from '../components/mcp/MCPServerApprovalDialog.js';
import {
  fitProjectHooksDescription,
  layoutProjectHooksLines,
  PROJECT_HOOKS_DIALOG_DESCRIPTION,
  PROJECT_HOOKS_DIALOG_TITLE,
  ProjectHooksApprovalChoice,
} from '../components/hooks/ProjectHooksApprovalDialog.js';
import { computeHeaderCap } from '../components/messages/AskUserQuestionDialog.js';
import type { PendingMcpServer } from '../hooks/useMcpApproval.js';
import { t } from '../../i18n/index.js';

/** Structural mirror of live-session's `WaitingCallInfo` (no import cycle). （live-session の `WaitingCallInfo` と同じ構造の写し。import の循環を避けるため） */
// 【補足】TypeScript は構造的型付け（structural typing）なので、同じ形のオブジェクトなら
// Java のように同じインターフェースを implements していなくても代入できる。
export interface PendingToolConfirmation {
  callId: string;
  name: string;
  confirmationDetails: ToolCallConfirmationDetails;
}

/** Max body rows before the tail window truncates (keeps dialogs bounded). （末尾窓が切り詰めを始める前の本文最大行数。ダイアログの大きさを有界に保つ） */
const MAX_BODY_ROWS = 20;

/**
 * Cells the free-text answer row may draw. ink holds this exact field in a
 * TextInput with `inputWidth={50}` and no height — one physical row inside a
 * fixed window — and the confirmation this dialog lives in has no body window
 * of its own, so an unbounded row lets a single long paste grow the dialog past
 * the terminal height and push the options the user still has to pick off
 * screen. Submission is untouched: it reads the stored value, not the drawing.
 *
 * 日本語
 * 自由記述の回答行が描画してよいセル数。ink はこのフィールドを `inputWidth={50}` で
 * 高さ指定なしの TextInput に持つ — 固定窓の中の物理 1 行 — 。さらにこのダイアログが
 * 入っている確認画面には本文用の窓がないため、行を無制限にすると長い貼り付け 1 回で
 * ダイアログが端末の高さを超え、ユーザーがまだ選ぶ必要のある選択肢を画面外へ押し出してしまう。
 * 送信内容には影響しない: 送信は描画ではなく保存された値を読む。
 */
const CUSTOM_FIELD_WIDTH = 50;

/**
 * The caret's logical line inside that window, and whether the caret cell still
 * falls inside it. One cell is held back for the cursor the selected row draws.
 *
 * 日本語
 * その窓の中でのキャレット（カーソル）がある論理行と、キャレットのセルがまだ窓の中に
 * 収まっているかどうか。選択行が描くカーソル用に 1 セルを確保しておく。
 * 【補足】戻り値の before/at/after は caretSpans が返す「カーソル前・カーソル位置の文字・後ろ」。
 * `...` はスプレッド構文で、オブジェクトのプロパティを展開してマージする。
 */
function customFieldWindow(
  line: string,
  caret: number,
  cap: number,
): {
  line: string;
  before: string;
  at: string;
  after: string;
  caretInside: boolean;
} {
  const drawn = truncateToWidth(line, Math.max(1, cap - 1));
  return {
    line: drawn,
    ...caretSpans({ text: drawn, cursor: caret }),
    caretInside: caret <= cpLen(drawn),
  };
}

/**
 * Rows reserved around an EXPANDED body: the inline confirmation's chrome
 * (padding, question, outcome list, waiting row) plus the transcript region
 * that keeps its place above it. The expanded tail window is budgeted as
 * terminal height minus this reserve, so the end of the content — where the
 * options still are — stays on screen (ink reaches the same visible outcome
 * through terminal scrollback). Deliberately generous: erring low makes the
 * window taller than the chrome allows and pushes the options off screen,
 * erring high only hides a few payload rows, which the expanded window's own
 * hidden-rows label reports.
 *
 * 日本語
 * 展開（EXPANDED）した本文の周囲に確保する行数: インライン確認の枠（パディング、質問文、
 * 選択肢リスト、待機行）と、その上で位置を保つトランスクリプト領域の分。展開時の末尾窓は
 * 「端末の高さ − この予約分」で予算化されるため、内容の末尾 — 選択肢がある場所 — が
 * 画面内に残る（ink は端末のスクロールバックで同じ見え方を実現している）。
 * 意図的に多めにとっている: 少なすぎると窓が枠の許す高さを超えて選択肢が画面外に押し出され、
 * 多すぎても本文の数行が隠れるだけで、それは展開窓自身の「隠れた行」ラベルが報告する。
 */
const EXPANDED_BODY_RESERVE_ROWS = 20;

// 【補足】選択肢 1 つ分（表示ラベルと、選んだときにコアへ返す結果値）。
interface OutcomeOption {
  label: string;
  value: ToolConfirmationOutcome;
}

interface ConfirmationPrompt {
  question: string;
  options: OutcomeOption[];
}

/**
 * Confirmation types that reach the outcome list. Written out rather than
 * derived with `Exclude`: {@link ToolCallConfirmationDetails} intersects the
 * union with the `autoModeFallback` bag, and `Exclude` does not distribute over
 * that shape — it would silently keep ask_user_question in the union and the
 * exhaustiveness check below would never fire.
 *
 * 日本語
 * 選択肢リストまで到達する確認タイプ。`Exclude` で導出せずに明示的に列挙している:
 * {@link ToolCallConfirmationDetails} はユニオン型に `autoModeFallback` を持つ型を
 * 交差（&）させた形で、`Exclude` はその形に対して分配されない — ask_user_question が
 * 黙ってユニオンに残り、下の網羅性チェックが発火しなくなってしまうため。
 * 【補足】`A | B` はユニオン型（いずれか）、`X & Y` は交差型（両方を満たす）。
 * Pick<T, 'k'> は T から k プロパティだけを取り出した型。
 */
type SelectableConfirmationDetails = (
  | ToolEditConfirmationDetails
  | ToolExecuteConfirmationDetails
  | ToolMcpConfirmationDetails
  | ToolInfoConfirmationDetails
  | ToolPlanConfirmationDetails
) &
  Pick<ToolCallConfirmationDetails, 'autoModeFallback'>;

/**
 * The allow-once / scoped-always-allow / decline list shared by the exec, mcp,
 * and info confirmations. The always-allow labels carry ink's human-readable
 * rule description so the user can see the scope being granted — `run 'touch *'
 * commands` rather than a bare "Always allow" — and are offered only when the
 * caller says they may be.
 *
 * 日本語
 * exec / mcp / info の確認で共通の「今回だけ許可 / スコープ付きで常に許可 / 拒否」リスト。
 * 常に許可のラベルには ink と同じ人間可読なルール説明を含め、付与されるスコープが
 * ユーザーに見えるようにする — 単なる「Always allow」ではなく `run 'touch *' commands`
 * のように。また、呼び出し側が許す場合にのみ提示する。
 * 【補足】「常に許可」はプロジェクト単位（ProceedAlwaysProject）とユーザー単位
 * （ProceedAlwaysUser）の 2 種類があり、権限ルールとして永続化される。
 */
function allowOnceOrAlways(
  permissionRules: string[] | undefined,
  showAlwaysAllow: boolean,
): OutcomeOption[] {
  const options: OutcomeOption[] = [
    { label: t('Yes, allow once'), value: ToolConfirmationOutcome.ProceedOnce },
  ];
  if (showAlwaysAllow) {
    const action = permissionRules?.length
      ? buildHumanReadableRuleLabel(permissionRules)
      : '';
    options.push(
      {
        label: action
          ? t('Always allow {{action}} in this project', { action })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
      },
      {
        label: action
          ? t('Always allow {{action}} for this user', { action })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
      },
    );
  }
  options.push({
    label: t('No, suggest changes (esc)'),
    value: ToolConfirmationOutcome.Cancel,
  });
  return options;
}

// 【補足】確認タイプ（details.type）ごとに質問文と選択肢を組み立てる。
// details.type による switch で TypeScript がユニオン型を絞り込む（判別共用体 / discriminated union）。
// default 節の `never` への代入は網羅性チェック: 新しい type が増えて case を書き忘れるとコンパイルエラーになる。
function buildTypePrompt(
  details: SelectableConfirmationDetails,
  showAlwaysAllow: boolean,
): ConfirmationPrompt {
  switch (details.type) {
    case 'edit': {
      const options: OutcomeOption[] = [
        {
          label: t('Yes, allow once'),
          value: ToolConfirmationOutcome.ProceedOnce,
        },
      ];
      if (showAlwaysAllow) {
        options.push({
          label: t('Yes, allow always'),
          value: ToolConfirmationOutcome.ProceedAlways,
        });
      }
      options.push({
        label: t('No, suggest changes (esc)'),
        value: ToolConfirmationOutcome.Cancel,
      });
      return { question: t('Apply this change?'), options };
    }
    case 'exec':
      return {
        question: t("Allow execution of: '{{command}}'?", {
          command: details.rootCommand,
        }),
        options: allowOnceOrAlways(details.permissionRules, showAlwaysAllow),
      };
    case 'mcp':
      return {
        question: t(
          'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?',
          { tool: details.toolName, server: details.serverName },
        ),
        options: allowOnceOrAlways(details.permissionRules, showAlwaysAllow),
      };
    case 'info':
      return {
        question: t('Do you want to proceed?'),
        options: allowOnceOrAlways(details.permissionRules, showAlwaysAllow),
      };
    case 'plan':
      return {
        question: details.title,
        options: [
          {
            label: t('Yes, restore previous mode ({{mode}})', {
              mode: details.prePlanMode ?? 'default',
            }),
            value: ToolConfirmationOutcome.RestorePrevious,
          },
          {
            label: t('Yes, and auto-accept edits'),
            value: ToolConfirmationOutcome.ProceedAlways,
          },
          {
            label: t('Yes, and manually approve edits'),
            value: ToolConfirmationOutcome.ProceedOnce,
          },
          {
            label: t('No, keep planning (esc)'),
            value: ToolConfirmationOutcome.Cancel,
          },
        ],
      };
    default: {
      const exhaustive: never = details;
      return exhaustive;
    }
  }
}

/**
 * Builds the question line and the approval choices for a tool call, matching
 * ink's per-type lists.
 *
 * `hideAlwaysAllow` (explicit-interaction / PM ask rules that a persisted allow
 * rule must not replace) suppresses the always-allow rows, and so does an
 * untrusted folder: granting a durable rule for a workspace the user has not
 * trusted is not a decision the dialog may offer. Cancel is always present so
 * the user can always decline.
 *
 * 日本語
 * ツール呼び出しの質問行と承認の選択肢を、ink のタイプ別リストに合わせて組み立てる。
 *
 * `hideAlwaysAllow`（明示的な対話が必要なルールや、永続的な許可ルールで置き換えては
 * ならない PM の ask ルール）は「常に許可」の行を抑止する。信頼されていないフォルダでも
 * 同様に抑止する: ユーザーが信頼していないワークスペースに永続的なルールを付与することは、
 * ダイアログが提示してよい判断ではないため。Cancel は常に存在し、ユーザーはいつでも拒否できる。
 */
export function buildConfirmationPrompt(
  details: SelectableConfirmationDetails,
  isTrustedFolder: boolean,
): ConfirmationPrompt {
  const hideAlways = details.hideAlwaysAllow === true;
  const prompt = buildTypePrompt(details, isTrustedFolder && !hideAlways);

  // An AUTO-mode call that fell back to manual confirmation because the
  // classifier was unavailable offers to leave AUTO mode as part of approving.
  // 分類器（classifier）が利用できず手動確認にフォールバックした AUTO モードの呼び出しでは、
  // 承認と同時に AUTO モードを抜ける選択肢を提示する。
  // 【補足】追加位置は Cancel の直前（Cancel が無ければ末尾）。splice は配列の途中への挿入。
  const reason = details.autoModeFallback?.reason;
  if (
    reason === 'classifier_unavailable' ||
    reason === 'consecutive_unavailable'
  ) {
    const cancelIndex = prompt.options.findIndex(
      (option) => option.value === ToolConfirmationOutcome.Cancel,
    );
    prompt.options.splice(
      cancelIndex === -1 ? prompt.options.length : cancelIndex,
      0,
      {
        label: t('Switch to Default Mode and allow once (recommended)'),
        value: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
      },
    );
  }
  return prompt;
}

/** Renders a colored diff body within a bounded row window. （有界な行窓の中に色付き diff 本文を描画する） */
// 【補足】edit 確認で使う。行数が MAX_BODY_ROWS を超えると末尾側を残し、先頭側を「隠れた行」として件数表示する。
// useMemo は依存値（fileDiff）が変わったときだけ再計算する React のメモ化フック。
function DiffBody({ fileDiff }: { fileDiff: string }) {
  const lines = useMemo(() => renderDiffBody(fileDiff), [fileDiff]);
  const window = tailWindow(lines, MAX_BODY_ROWS);
  return (
    <box flexDirection="column">
      {window.hiddenCount > 0 ? (
        <text
          fg={C.dim}
        >{`... ${window.hiddenCount} earlier line${window.hiddenCount === 1 ? '' : 's'} hidden ...`}</text>
      ) : null}
      {window.visible.map((line, i) => (
        <box key={`${i}`} flexDirection="row">
          {line.map((span, j) => (
            <text key={`${j}`} fg={span.color}>
              {span.text}
            </text>
          ))}
        </box>
      ))}
    </box>
  );
}

/**
 * Plain, sanitized text body. Long bodies keep their head (ink MaxSizedBox
 * overflowDirection 'bottom' parity) with a hidden-tail indicator plus the
 * ink ShowMoreLines hint; ctrl-s expands the full text. The cap counts
 * WRAPPED rows — a single JSON-stringified payload line can wrap to dozens
 * of physical rows, which a logical-row window never bounds.
 *
 * 日本語
 * サニタイズ済みのプレーンテキスト本文。長い本文は先頭側を残し（ink MaxSizedBox の
 * overflowDirection 'bottom' と同等）、末尾が隠れていることの表示と ink の ShowMoreLines の
 * ヒントを付ける。ctrl-s で全文を展開する。上限は折り返し後（WRAPPED）の行数で数える —
 * JSON 文字列化したペイロード 1 行が数十の物理行に折り返すことがあり、論理行の窓では
 * 決して抑えられないため。
 * 【補足】sanitizeTerminalText は端末制御シーケンス等を除去し、ツール引数経由の
 * エスケープシーケンス注入で画面が乱されるのを防ぐ。
 */
function TextBody({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { width, height } = useTerminalDimensions();
  const rows = useMemo(() => sanitizeTerminalText(text).split('\n'), [text]);
  const window = useMemo(
    () => headWindowPhysical(rows, width, MAX_BODY_ROWS),
    [rows, width],
  );
  const expandedWindow = useMemo(
    () =>
      tailWindowPhysical(
        rows,
        width,
        Math.max(height - EXPANDED_BODY_RESERVE_ROWS, 1),
      ),
    [rows, width, height],
  );
  // The ctrl-s promise is "show more lines": offer and honor it only when
  // expansion actually reveals rows the collapsed window hides. On short
  // terminals the expanded tail window is strictly smaller — pressing it
  // would drop head rows, so the handler refuses and the hint must not
  // claim otherwise (R5-2, ink MaxSizedBox honesty parity).
  //
  // 日本語
  // ctrl-s の約束は「さらに行を表示する」こと: 展開によって折りたたみ窓が隠している行が
  // 実際に見えるようになる場合にだけ、提示し・受け付ける。低い端末では展開時の末尾窓の方が
  // 厳密に小さくなる — 押すと先頭の行が消えてしまうので、ハンドラーは拒否し、ヒントも
  // そう主張してはならない（R5-2、ink MaxSizedBox の「正直さ」との同等性）。
  const canExpand =
    window.hiddenRows > 0 && expandedWindow.hiddenRows < window.hiddenRows;

  useKeyboard((key) => {
    // A body that fits must ignore ctrl-s: the expanded tail window can be
    // shorter than the fitting body and would silently drop its head rows.
    // The same guard covers short terminals, where the expanded tail window
    // is strictly smaller than the collapsed head it would replace — the
    // key's on-screen promise is "show more lines".
    //
    // 日本語
    // 収まっている本文は ctrl-s を無視しなければならない: 展開時の末尾窓は収まっている本文より
    // 短いことがあり、黙って先頭行を落としてしまう。同じガードで低い端末の場合もカバーする。
    // そこでは展開時の末尾窓が、置き換える折りたたみ時の先頭窓より厳密に小さい —
    // このキーが画面上で約束しているのは「さらに行を表示する」ことだから。
    // 【補足】useKeyboard は OpenTUI のフックで、キー入力のたびにこのコールバックが呼ばれる。
    if (key.ctrl && toOriginalKey(key).name === 's' && canExpand) {
      setExpanded(true);
    }
  });

  if (expanded) {
    // ink's expanded screen shows the tail with no label (its head lives in
    // terminal scrollback); the alt-screen viewport has no scrollback to
    // point at, so when the tail window itself still drops rows the label is
    // the only trace of what is missing.
    //
    // 日本語
    // ink の展開画面はラベルなしで末尾を表示する（先頭は端末のスクロールバックにある）。
    // 代替画面（alt-screen）のビューポートには参照できるスクロールバックがないため、
    // 末尾窓自体がまだ行を落としている場合は、欠けている内容の唯一の手がかりがこのラベルになる。
    return (
      <box flexDirection="column">
        {expandedWindow.visible.map((row, i) => (
          <text key={`${i}`}>{row}</text>
        ))}
        {expandedWindow.hiddenRows > 0 ? (
          // The tail window keeps the LAST rows, so what it drops is the
          // head — the same label the transcript's tail windows use (R5-1).
          // 末尾窓は最後の行を残すので、落とされるのは先頭側 — トランスクリプトの末尾窓と同じラベルを使う（R5-1）。
          <text fg={C.dim}>{hiddenLinesLabel(expandedWindow.hiddenRows)}</text>
        ) : null}
      </box>
    );
  }
  if (window.hiddenRows === 0) {
    return (
      <box flexDirection="column">
        {rows.map((row, i) => (
          <text key={`${i}`}>{row}</text>
        ))}
      </box>
    );
  }
  return (
    <box flexDirection="column">
      {window.visible.map((row, i) => (
        <text key={`${i}`}>{row}</text>
      ))}
      <text fg={C.dim}>{hiddenTailLinesLabel(window.hiddenRows)}</text>
      {canExpand ? (
        <text fg={C.dim}>Press ctrl-s to show more lines</text>
      ) : null}
    </box>
  );
}

/** The type-specific body of a tool confirmation. （ツール確認のタイプ別本文） */
// 【補足】edit はファイル名＋警告＋diff、exec はコマンド＋警告、mcp はサーバー名とツール名、
// info はプロンプト本文と取得予定 URL、plan は計画本文を表示する。表示文字列はすべて
// sanitizeTerminalText を通し、モデル由来の文字列に含まれる制御文字で端末が乱れないようにしている。
function ConfirmationBody({
  details,
}: {
  details: ToolCallConfirmationDetails;
}) {
  switch (details.type) {
    case 'edit':
      return (
        <box flexDirection="column">
          <text fg={C.accent} attributes={1}>
            {sanitizeTerminalText(details.fileName)}
          </text>
          {details.warnings?.map((warning, i) => (
            <text key={`${i}`} fg={C.yellow}>
              {sanitizeTerminalText(`⚠ ${warning}`)}
            </text>
          ))}
          <DiffBody fileDiff={details.fileDiff} />
        </box>
      );
    case 'exec':
      return (
        <box flexDirection="column">
          <text fg={C.accent} attributes={1}>
            {sanitizeTerminalText(details.command)}
          </text>
          {details.warnings?.map((warning, i) => (
            <text key={`${i}`} fg={C.yellow}>
              {sanitizeTerminalText(`⚠ ${warning}`)}
            </text>
          ))}
        </box>
      );
    case 'mcp':
      return (
        <box flexDirection="column">
          <text fg={C.accent}>
            {sanitizeTerminalText(
              t('MCP Server: {{server}}', { server: details.serverName }),
            )}
          </text>
          <text fg={C.accent}>
            {sanitizeTerminalText(
              t('Tool: {{tool}}', { tool: details.toolName }),
            )}
          </text>
        </box>
      );
    case 'info': {
      // A single URL identical to the prompt would be listed twice.
      // プロンプトと同一の URL が 1 つだけなら、二重に表示されてしまうので一覧を出さない。
      const displayUrls =
        details.urls !== undefined &&
        !(details.urls.length === 1 && details.urls[0] === details.prompt);
      return (
        <box flexDirection="column">
          <TextBody text={details.prompt} />
          {displayUrls && details.urls?.length ? (
            <box flexDirection="column" marginTop={1}>
              <text>{sanitizeTerminalText(t('URLs to fetch:'))}</text>
              {details.urls.map((url, i) => (
                <text key={`${i}`}>{sanitizeTerminalText(` - ${url}`)}</text>
              ))}
            </box>
          ) : null}
        </box>
      );
    }
    case 'plan':
      return <TextBody text={details.plan} />;
    case 'ask_user_question':
      // Handled by the dedicated question flow; this branch is unreachable
      // when the caller routes questions to AskUserQuestionFlow.
      // 専用の質問フローで処理される。呼び出し側が質問を AskUserQuestionFlow に回す場合、この分岐には到達しない。
      return null;
    default: {
      const exhaustive: never = details;
      return exhaustive;
    }
  }
}

/** A row in the outcome selection list. （結果選択リストの 1 行） */
interface OutcomeItem extends DialogListItem<ToolConfirmationOutcome> {
  label: string;
}

/**
 * Approve/decline selector shared by the tool and shell confirmations. Drives
 * the outcome list with the shared selection-list keyboard behavior.
 *
 * 日本語
 * ツール確認とシェル確認で共有する承認/拒否セレクター。共通の選択リストのキーボード
 * 挙動で結果リストを操作する。
 * 【補足】useDialogSelect（dialogs-shared.tsx）が上下キー・数字キー・Enter を処理し、
 * 選択確定時に onSelect → props.onChoose が呼ばれる。マウスのホバー/ホイールにも対応する。
 * activeIndexRef.current を使うのは、同じレンダー中に連続したホイールイベントでも最新値を読むため【推測】。
 */
function OutcomeSelect(props: {
  options: OutcomeOption[];
  onChoose: (outcome: ToolConfirmationOutcome) => void;
}) {
  const items = useMemo<OutcomeItem[]>(
    () =>
      props.options.map((option, index) => ({
        key: `${option.value}-${index}`,
        value: option.value,
        label: option.label,
      })),
    [props.options],
  );
  const select = useDialogSelect<OutcomeItem>({
    items,
    onSelect: (value) => props.onChoose(value),
  });
  return (
    <DialogSelect
      items={items}
      activeIndex={select.activeIndex}
      scrollOffset={select.scrollOffset}
      onHover={select.highlightIndex}
      onWheel={(direction) =>
        select.setActiveIndex(
          direction === 'up'
            ? select.activeIndexRef.current - 1
            : select.activeIndexRef.current + 1,
        )
      }
      onSelectIndex={select.selectIndex}
      renderLabel={(item, { isSelected }) => (
        <text fg={isSelected ? C.accent : C.text}>{item.label}</text>
      )}
    />
  );
}

export interface OpenTuiToolConfirmationProps {
  call: PendingToolConfirmation;
  /** Read for folder trust, which gates the always-allow rows. （フォルダの信頼状態を読むために使う。これが「常に許可」行の表示可否を決める） */
  config: Config;
  /** Called after the call has been settled (approved, declined, or answered). （呼び出しが決着した後 — 承認・拒否・回答のいずれか — に呼ばれる） */
  onSettled: () => void;
}

/**
 * ink renders a tool confirmation inline in the transcript, as a sibling
 * directly below the pending tool's own row — no border, no title row and no
 * navigation hint. The two-column margin is the transcript's own and the
 * one-column padding is ink's outer box, which together put the question and
 * the options at column 3; the body adds two more columns of its own.
 *
 * 日本語
 * ink はツール確認をトランスクリプト内にインラインで、保留中ツールの行の直下の兄弟要素として
 * 描画する — 枠線もタイトル行もナビゲーションヒントもない。左 2 列のマージンはトランスクリプト
 * 自身のもの、1 列のパディングは ink の外側の box のもので、合わせて質問と選択肢を 3 列目に置く。
 * 本文はさらに独自に 2 列を加える。
 */
function InlineConfirmation(props: { children?: ReactNode }) {
  return (
    <box flexDirection="column" marginLeft={2} padding={1}>
      {props.children}
    </box>
  );
}

/**
 * Renders one awaiting tool call and settles it through
 * `confirmationDetails.onConfirm`. ask_user_question gets its own flow; every
 * other type shows its body plus the outcome list.
 *
 * 日本語
 * 承認待ちのツール呼び出し 1 件を描画し、`confirmationDetails.onConfirm` を通じて決着させる。
 * ask_user_question は専用のフローを持ち、それ以外のタイプは本文と結果リストを表示する。
 * 【補足】呼び出し元は opentui-app-shell.tsx。onConfirm はコア側
 * （packages/core のツールスケジューラー）が用意したコールバックで、ここで返した
 * ToolConfirmationOutcome に応じてツール実行・拒否・権限ルールの永続化が行われる。
 */
export function OpenTuiToolConfirmation(props: OpenTuiToolConfirmationProps) {
  const { call, config, onSettled } = props;
  const details = call.confirmationDetails;

  // 【補足】二重決着防止フラグ。Esc と選択確定が同時に届くなどしても onConfirm は 1 回だけ呼ぶ。
  // useRef は再レンダーをまたいで値を保持し、変更しても再レンダーを起こさない。
  // onConfirm の Promise は `void` で待たずに捨てる（結果はスケジューラー側が処理する）。
  const settledRef = useRef(false);
  const settle = useCallback(
    (outcome: ToolConfirmationOutcome, payload?: ToolConfirmationPayload) => {
      if (settledRef.current) return;
      settledRef.current = true;
      void details.onConfirm(outcome, payload);
      onSettled();
    },
    [details, onSettled],
  );

  // Esc declines, matching the "No (esc)" option label.
  // Esc は拒否として扱う。選択肢ラベル「No (esc)」と一致させる。
  useKeyboard((key) => {
    if (toOriginalKey(key).name === 'escape') {
      settle(ToolConfirmationOutcome.Cancel);
    }
  });

  if (details.type === 'ask_user_question') {
    // ink's ToolConfirmationMessage early-returns this dialog, so neither its
    // border nor the payload title is rendered — the question's own header is
    // the title row.
    //
    // 日本語
    // ink の ToolConfirmationMessage はこのダイアログを早期 return するので、枠線も
    // ペイロードのタイトルも描画されない — 質問自身のヘッダーがタイトル行になる。
    // 【補足】回答が null（キャンセル）なら Cancel、回答があれば ProceedOnce と
    // { answers } ペイロードでコアへ返す。モデルはこの answers を受け取って続行する。
    return (
      <InlineConfirmation>
        <AskUserQuestionFlow
          details={details}
          onAnswered={(answers) => {
            if (answers === null) {
              settle(ToolConfirmationOutcome.Cancel);
            } else {
              settle(ToolConfirmationOutcome.ProceedOnce, { answers });
            }
          }}
        />
      </InlineConfirmation>
    );
  }

  const prompt = buildConfirmationPrompt(details, config.isTrustedFolder());
  return (
    <InlineConfirmation>
      <box
        flexDirection="column"
        marginLeft={1}
        paddingLeft={1}
        marginBottom={1}
      >
        <ConfirmationBody details={details} />
      </box>
      <box marginBottom={1}>
        <text fg={C.text}>{sanitizeTerminalText(prompt.question)}</text>
      </box>
      <OutcomeSelect
        options={prompt.options}
        onChoose={(outcome) => settle(outcome)}
      />
    </InlineConfirmation>
  );
}

/**
 * ask_user_question parity port of ink's AskUserQuestionDialog: one tab per
 * question plus a review-and-Submit tab, numbered options carrying their
 * descriptions, multi-select checkboxes, and a trailing free-text row.
 *
 * One deliberate divergence. ink mounts a TextInput on the free-text row, and
 * its own Enter subscriber fires alongside the dialog's — both call
 * `selectAndAdvance`, so a typed answer on a multi-question dialog skips the
 * question after it. Every key here runs through the single handler below, so
 * Enter advances exactly one tab.
 *
 * 日本語
 * ink の AskUserQuestionDialog を ask_user_question 用に同等移植したもの: 質問ごとに 1 タブと
 * 確認して送信（Submit）するタブ、説明付きの番号付き選択肢、複数選択のチェックボックス、
 * 末尾の自由記述行を持つ。
 *
 * 意図的な相違点が 1 つある。ink は自由記述行に TextInput をマウントし、その TextInput 自身の
 * Enter 購読がダイアログ側の購読と同時に発火する — 両方が `selectAndAdvance` を呼ぶので、
 * 複数質問のダイアログで入力した回答が次の質問を飛ばしてしまう。ここではすべてのキーが
 * 下の単一ハンドラーを通るため、Enter はちょうど 1 タブだけ進む。
 * 【補足】`Extract<Union, { type: 'ask_user_question' }>` はユニオン型から該当メンバーだけを
 * 取り出すユーティリティ型。Record<number, string> は「数値キー → 文字列」のマップ型（Java の Map<Integer, String> 相当）。
 * 状態はタブ番号（質問インデックス）をキーとして質問ごとに保持する:
 *  - picked: 単一選択の回答ラベル / checked: 複数選択でチェックされたラベル群
 *  - typed: 自由記述の入力文字列 / typedChecked: 複数選択で自由記述行がチェックされているか
 */
function AskUserQuestionFlow(props: {
  details: Extract<ToolCallConfirmationDetails, { type: 'ask_user_question' }>;
  onAnswered: (answers: Record<string, string> | null) => void;
}) {
  const { details, onAnswered } = props;
  const questions = details.questions;
  const hasMultipleQuestions = questions.length > 1;
  // Only a multi-question dialog gets the review tab; a single question
  // commits straight from its own.
  // 確認タブを持つのは複数質問のダイアログだけ。質問が 1 つなら、その質問のタブから直接確定する。
  const totalTabs = hasMultipleQuestions
    ? questions.length + 1
    : questions.length;

  const [tab, setTab] = useState(0);
  const [selected, setSelected] = useState(0);
  const [picked, setPicked] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState<Record<number, string[]>>({});
  const [typed, setTyped] = useState<Record<number, string>>({});
  const [typedChecked, setTypedChecked] = useState<Record<number, boolean>>({});
  // Key events can land in one React batch, where the value captured by the
  // render that registered the handler is already stale by the second
  // keystroke. The mirror is written synchronously so each event appends to
  // what the previous one produced.
  //
  // 日本語
  // キーイベントは React の 1 回のバッチにまとめて届くことがあり、その場合ハンドラーを
  // 登録したレンダー時点で捕捉した値は、2 打鍵目の時点ですでに古くなっている。
  // そこで写し（ref のミラー）を同期的に書き込み、各イベントが直前のイベントの結果に
  // 追記されるようにする。
  // 【補足】useState の更新は次のレンダーまで反映されない（クロージャが古い値を持つ）ため、
  // 即時に読み書きできる useRef を併用している。高速タイピングや貼り付けで文字が欠けるのを防ぐ。
  const typedRef = useRef<Record<number, string>>({});
  const tabRef = useRef(0);
  const selectedRef = useRef(0);
  const checkedRef = useRef<Record<number, string[]>>({});
  const pickedRef = useRef<Record<number, string>>({});
  const typedCheckedRef = useRef<Record<number, boolean>>({});
  const advanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { width } = useTerminalDimensions();

  // Derived from the two indices alone so the keyboard handler can read them
  // for the batch's live position rather than for the one this render saw.
  // 2 つのインデックスだけから導出するので、キーボードハンドラーはこのレンダーが見た位置ではなく、
  // バッチ中の現在位置について読み出せる。
  const viewOf = (tabIdx: number, selIdx: number) => {
    const onSubmit = hasMultipleQuestions && tabIdx === totalTabs - 1;
    const q = onSubmit ? undefined : questions[tabIdx];
    return {
      isSubmitTab: onSubmit,
      question: q,
      isMultiSelect: q?.multiSelect === true,
      // The free-text row sits after the predefined options.
      // 自由記述行は定義済み選択肢の後ろに置かれる。
      // 【補足】送信タブでは「Submit / Cancel」の 2 行になるので 2。
      totalOptions: q ? q.options.length + 1 : 2,
      isCustomRow: q !== undefined && selIdx === q.options.length,
    };
  };
  const { isSubmitTab, question, isMultiSelect, isCustomRow } = viewOf(
    tab,
    selected,
  );
  const typedValue = (idx: number) => typedRef.current[idx] ?? typed[idx] ?? '';
  const checkedLabels = (idx: number) =>
    checkedRef.current[idx] ?? checked[idx] ?? [];
  // The state stays as the fallback because `answerFor` also runs during render,
  // for the chip ✓ and the review list, where a ref-only read would report a
  // question unanswered until the first write lands.
  // state をフォールバックとして残しているのは、`answerFor` がレンダー中（チップの ✓ と
  // 確認リスト）にも実行されるため。ref だけを読むと、最初の書き込みが届くまで質問が
  // 未回答と報告されてしまう。
  const pickedValue = (idx: number) => pickedRef.current[idx] ?? picked[idx];
  const typedCheckedFor = (idx: number) =>
    typedCheckedRef.current[idx] ?? typedChecked[idx] ?? false;
  const customValue = typedValue(tab);
  const isCustomAnswer =
    question !== undefined &&
    !isMultiSelect &&
    pickedValue(tab) !== undefined &&
    !question.options.some((option) => option.label === pickedValue(tab));

  // 【補足】質問 idx の最終回答文字列。単一選択は選んだラベル（または自由記述）、
  // 複数選択はチェック済みラベル＋（チェックされていれば）自由記述をカンマ区切りで連結する。未回答は undefined。
  const answerFor = (idx: number): string | undefined => {
    const current = questions[idx];
    if (!current?.multiSelect) return pickedValue(idx);
    const labels = [...checkedLabels(idx)];
    const own = typedValue(idx).trim();
    if (typedCheckedFor(idx) && own) labels.push(own);
    return labels.length > 0 ? labels.join(', ') : undefined;
  };

  // 【補足】moveToTab / moveToOption / toggleChecked などは、ref（即時反映）と
  // state（再描画用）を必ずペアで更新する。上記のバッチ問題への対策。
  const moveToTab = (next: number) => {
    tabRef.current = next;
    setTab(next);
  };

  const moveToOption = (next: number) => {
    selectedRef.current = next;
    setSelected(next);
  };

  const toggleChecked = (idx: number, label: string) => {
    const current = checkedLabels(idx);
    const next = current.includes(label)
      ? current.filter((value) => value !== label)
      : [...current, label];
    checkedRef.current = { ...checkedRef.current, [idx]: next };
    setChecked((prev) => ({ ...prev, [idx]: next }));
  };

  // A multi-select box tracks whether its free-text entry counts, so typing into
  // it checks the box and emptying it unchecks it again.
  // 複数選択では自由記述欄を回答に含めるかどうかを追跡する。入力するとチェックが付き、
  // 空にするとチェックが外れる。
  const markTypedChecked = (idx: number, on: boolean) => {
    typedCheckedRef.current = { ...typedCheckedRef.current, [idx]: on };
    setTypedChecked((prev) => ({ ...prev, [idx]: on }));
  };

  const cancelPendingAdvance = () => {
    if (advanceTimer.current) clearTimeout(advanceTimer.current);
    advanceTimer.current = null;
  };

  // While a swap is armed, the row it just settled is still drawn and still owns
  // the keys, so the rest of one stdin read would answer the same question again
  // and quietly replace the answer already recorded. Only the answer is locked,
  // not the cursor: a manual ←/→ cancels the swap and this guard with it, and
  // those two are the only moves besides the swap's own, so an armed timer always
  // belongs to the tab the cursor is still on.
  //
  // 日本語
  // タブ切り替え（swap）が予約されている間は、確定したばかりの行がまだ描画されていて
  // キーも受け取るため、同じ stdin 読み取りの残りが同じ質問にもう一度回答し、記録済みの
  // 回答を黙って上書きしてしまう。ロックするのは回答だけでカーソルではない: 手動の ←/→ は
  // swap とともにこのガードも解除し、swap 自身以外の移動はその 2 つだけなので、
  // 予約中のタイマーは常にカーソルがまだいるタブに属する。
  // 【補足】advanceTimer が null でない＝150ms の自動タブ送り待機中、という意味。
  const answerIsLocked = () => advanceTimer.current !== null;

  /**
   * Whether the answer was recorded. The pause of the answer before it can
   * reject this one, and a caller that latches a field on success has to hear
   * about that rather than assume it.
   *
   * 日本語
   * 戻り値は回答が記録されたかどうか。直前の回答の待機時間中はこの回答が拒否され得るので、
   * 成功時にフィールドを確定（ラッチ）する呼び出し側は、それを前提とせずに結果を聞く必要がある。
   * 【補足】処理の流れ:
   *  1. ロック中なら false を返して何もしない。
   *  2. 現在のタブの回答を picked に保存する。
   *  3. 質問が 1 つだけならその場で onAnswered を呼んで終了。
   *  4. 最後のタブ（送信タブ）なら移動しない。
   *  5. それ以外は 150ms 後に次のタブへ自動で移り、選択位置を先頭に戻す。
   */
  const selectAndAdvance = (value: string): boolean => {
    if (answerIsLocked()) return false;
    const idx = tabRef.current;
    pickedRef.current = { ...pickedRef.current, [idx]: value };
    setPicked((prev) => ({ ...prev, [idx]: value }));
    if (!hasMultipleQuestions) {
      onAnswered({ [idx]: value });
      return true;
    }
    if (idx >= totalTabs - 1) return true;
    // ink's pause, so the ✓ on the row just answered is visible before the tab
    // swap carries it up into the chip row. A second answer inside that pause is
    // dropped by the lock above instead of arming a second timer: left running,
    // both fire and the question between them is skipped without ever being
    // drawn. A manual ←/→ cancels the swap outright.
    //
    // 日本語
    // ink と同じ待機時間。回答したばかりの行の ✓ が、タブ切り替えでチップ行へ運ばれる前に
    // 見えるようにする。その待機中の 2 つ目の回答は、2 つ目のタイマーを仕掛けるのではなく
    // 上のロックで破棄される: 放置すると両方が発火し、その間の質問が一度も描画されずに
    // 飛ばされてしまう。手動の ←/→ は切り替えを即座に取り消す。
    advanceTimer.current = setTimeout(() => {
      advanceTimer.current = null;
      moveToTab(Math.min(tabRef.current + 1, totalTabs - 1));
      moveToOption(0);
    }, 150);
    return true;
  };

  // 【補足】送信タブで Submit を選んだときに呼ばれる。未回答の質問はキー自体を含めない。
  // キーは質問のインデックス（文字列化される）。
  const submitAll = () => {
    const answers: Record<string, string> = {};
    questions.forEach((_, idx) => {
      const answer = answerFor(idx);
      if (answer !== undefined) answers[idx] = answer;
    });
    onAnswered(answers);
  };

  const multiAnswer = (includeTyped: boolean, value: string) => {
    const labels = [...checkedLabels(tabRef.current)];
    const own = value.trim();
    if (includeTyped && own) labels.push(own);
    return labels.length > 0 ? labels.join(', ') : undefined;
  };

  const writeCustomValue = (next: string) => {
    const idx = tabRef.current;
    typedRef.current = { ...typedRef.current, [idx]: next };
    setTyped((prev) => ({ ...prev, [idx]: next }));
    if (questions[idx]?.multiSelect === true) {
      markTypedChecked(idx, next.trim().length > 0);
    }
  };

  // ink mounts this field only while its row is the selected option, and mounts
  // it with the caret past the value it holds. Coming back to the row, or to
  // another question's row, drops the position it was left at.
  //
  // 日本語
  // ink はこのフィールドを、その行が選択されている間だけ、保持している値の末尾に
  // キャレットを置いてマウントする。その行や別の質問の行に戻ってくると、離れたときの
  // カーソル位置は捨てられる。
  // 【補足】useLineEdit（line-edit.ts）の第 3 引数 mountKey はリセットキー。`${isCustomRow}:${tab}` が
  // 変わるとフィールドを新規マウント扱いにし、キャレットを値の末尾に置き直す。
  const custom = useLineEdit(
    customValue,
    writeCustomValue,
    `${isCustomRow}:${tab}`,
  );

  const submitCustomRow = () => {
    // Re-read rather than use the rendered value: the keystroke that fills the
    // row and this Enter can share one batch.
    // 描画された値を使わずに読み直す: 行を埋めるキー入力とこの Enter が同じバッチに入り得るため。
    const idx = tabRef.current;
    const current = typedValue(idx);
    const value = current.trim();
    const isMulti = questions[idx]?.multiSelect === true;
    if (isMulti) {
      markTypedChecked(idx, value.length > 0);
    }
    if (!value) return;
    const answer = isMulti ? multiAnswer(true, current) : value;
    if (answer === undefined) return;
    // Settle on the verdict, not before it: a submit the pause rejects has to
    // leave the row editable, or the answer the user retypes is swallowed too.
    // 判定の後で確定させる（前ではない）: 待機中で拒否された送信では行を編集可能なまま残す必要がある。
    // そうしないと、ユーザーが打ち直した回答まで飲み込まれてしまう。
    if (selectAndAdvance(answer)) custom.settle();
  };

  // 【補足】アンマウント時のクリーンアップ。依存配列 [] の useEffect が返す関数は
  // コンポーネント破棄時に 1 回だけ呼ばれ、保留中のタブ送りタイマーを解除する。
  useEffect(
    () => () => {
      if (advanceTimer.current) clearTimeout(advanceTimer.current);
    },
    [],
  );

  // The overheads below are ink's, taken line for line; the width they come off
  // is not. ink draws its row in the box a tool confirmation gets inside the
  // transcript, while this one spends two columns of margin, plus the padding
  // already charged inside `rowOverhead`. Recomputed per render so answering
  // re-fits it.
  //
  // 日本語
  // 以下のオーバーヘッド（余白などの消費幅）は ink のものを 1 行ずつそのまま採っているが、
  // それを差し引く元の幅は異なる。ink はトランスクリプト内でツール確認が得る box の中に行を
  // 描くが、こちらは 2 列のマージンを使い、さらにパディングはすでに `rowOverhead` に含めて
  // 課金している。回答するたびに再調整されるよう、レンダーごとに再計算する。
  // 【補足】headerCap は質問タブ（チップ）のヘッダー文字列 1 つあたりの最大表示幅。
  // computeHeaderCap（ink 版 AskUserQuestionDialog.tsx）が、全チップが 1 行に収まるよう決める。
  const answeredHeaders = questions.filter(
    (_, idx) => answerFor(idx) !== undefined,
  ).length;
  const rowOverhead =
    2 + // the dialog's own padding （ダイアログ自身のパディング）
    (isSubmitTab ? 2 : 1) + // "▸ " when Submit is the active tab （Submit がアクティブなタブのときの "▸ "）
    getCachedStringWidth(t('Submit')) +
    questions.length + // gap={1} between each chip and the Submit chip （各チップと Submit チップの間の gap={1}）
    2 * questions.length + // "▸ " or "  " before each header （各ヘッダー前の "▸ " または "  "）
    2 * answeredHeaders; // " ✓" after each answered header （回答済みヘッダーの後ろの " ✓"）
  const headerCap = computeHeaderCap(
    questions.map((q) => getCachedStringWidth(q.header)),
    width - 2 - rowOverhead,
  );

  // The field re-seeds its buffer during render, so a tab move inside one burst
  // leaves it holding the question that render drew. A keystroke handled now
  // would append to that text and store it under the new tab, so the row keeps
  // its keys only while the burst still stands on the tab it drew — and none at
  // all once its answer has been given. One stdin read carries pastes beside
  // keys, so both paths ask this rather than only the one that dispatches keys.
  //
  // 日本語
  // フィールドはレンダー中にバッファを再初期化するので、1 回のバースト（連続入力）の中で
  // タブが移動すると、バッファはそのレンダーが描いた質問の内容を保持したままになる。
  // ここでキー入力を処理すると、そのテキストに追記して新しいタブの値として保存してしまうため、
  // この行がキーを受け取るのは、バーストがまだ描画したタブ上にいる間だけ — かつ回答が確定した
  // 後は一切受け取らない。1 回の stdin 読み取りはキーと一緒に貼り付けも運ぶので、キーを処理する
  // 経路だけでなく両方の経路（キー・貼り付け）がこれを確認する。
  const fieldIsMine = () => tabRef.current === tab && !custom.settled;

  useKeyboard((key) => {
    const original = toOriginalKey(key);
    // One stdin burst runs every key it carries against this one closure, so
    // the position each branch acts on comes from the mirrors rather than from
    // what this render drew.
    // 1 回の stdin バーストは含まれるすべてのキーをこの 1 つのクロージャで処理するので、
    // 各分岐が対象とする位置はこのレンダーが描いたものではなく、ミラー（ref）から取る。
    // 【補足】分割代入で名前を付け替えている（`isSubmitTab: onReview` は isSubmitTab を onReview という変数に入れる）。
    // 以降の分岐: 自由記述行 → ←/→ タブ移動 → ↑/↓ → 数字キー → スペース（複数選択トグル）→ Enter。
    const {
      isSubmitTab: onReview,
      question: asked,
      isMultiSelect: multi,
      totalOptions: optionCount,
      isCustomRow: onCustomRow,
    } = viewOf(tabRef.current, selectedRef.current);

    if (onCustomRow) {
      // Bare letters belong to the input and ←/→ must not switch tabs while it
      // owns the cursor, so only unambiguous shortcuts are honoured here.
      // 素の文字キーは入力欄のものであり、入力欄がカーソルを持つ間は ←/→ でタブを切り替えては
      // ならないので、ここでは曖昧さのないショートカットだけを受け付ける。
      if (original.name === 'up' || (original.ctrl && original.name === 'p')) {
        moveToOption(Math.max(0, selectedRef.current - 1));
      } else if (
        original.name === 'down' ||
        (original.ctrl && original.name === 'n')
      ) {
        moveToOption(Math.min(optionCount - 1, selectedRef.current + 1));
      } else if (original.name === 'return') {
        submitCustomRow();
      } else if (
        fieldIsMine() &&
        // Only a multi-select answer is recomputed from the typed value, so
        // only one can be widened after its Enter has been recorded. A
        // single-select field whose submit the pause rejected stays editable.
        // 入力値から回答を再計算するのは複数選択だけなので、Enter 記録後に回答が広がり得るのも
        // 複数選択だけ。待機中に送信が拒否された単一選択のフィールドは編集可能なまま残る。
        !(multi && answerIsLocked()) &&
        !custom.handleKey(original) &&
        isPrintableKeyInput(key)
      ) {
        custom.insert(key.sequence);
      }
      return;
    }

    if (
      hasMultipleQuestions &&
      original.name === 'left' &&
      tabRef.current > 0
    ) {
      cancelPendingAdvance();
      moveToTab(tabRef.current - 1);
      moveToOption(0);
      return;
    }
    if (
      hasMultipleQuestions &&
      original.name === 'right' &&
      tabRef.current < totalTabs - 1
    ) {
      cancelPendingAdvance();
      moveToTab(tabRef.current + 1);
      moveToOption(0);
      return;
    }
    if (matchesCommand(Command.SELECTION_UP, key)) {
      moveToOption(Math.max(0, selectedRef.current - 1));
      return;
    }
    if (matchesCommand(Command.SELECTION_DOWN, key)) {
      moveToOption(Math.min(optionCount - 1, selectedRef.current + 1));
      return;
    }

    const numKey = /^[1-9]\d*$/.test(original.sequence)
      ? Number(original.sequence)
      : NaN;
    if (Number.isSafeInteger(numKey) && numKey <= optionCount) {
      const target = numKey - 1;
      moveToOption(target);
      // Single-select commits a predefined option straight from its digit; the
      // free-text row's digit only moves the cursor onto it.
      // 単一選択では定義済み選択肢を数字キーから直接確定する。自由記述行の数字はカーソルを移すだけ。
      const option = !multi ? asked?.options[target] : undefined;
      if (option) selectAndAdvance(option.label);
      return;
    }

    if (original.name === 'space' && multi && asked && !answerIsLocked()) {
      const option = asked.options[selectedRef.current];
      if (option) toggleChecked(tabRef.current, option.label);
      return;
    }

    if (original.name === 'return') {
      if (onReview) {
        if (selectedRef.current === 0) submitAll();
        else onAnswered(null);
        return;
      }
      if (multi) {
        const idx = tabRef.current;
        const answer = multiAnswer(typedCheckedFor(idx), typedValue(idx));
        if (answer !== undefined) selectAndAdvance(answer);
        return;
      }
      const option = asked?.options[selectedRef.current];
      if (option) selectAndAdvance(option.label);
    }
    // Escape is owned by OpenTuiToolConfirmation (it settles the whole call).
    // Escape は OpenTuiToolConfirmation が担当する（呼び出し全体を決着させる）。
  });

  // Bracketed pastes arrive as one event with no keypress per character, and
  // the composer that would otherwise consume them is unmounted while a
  // confirmation owns the screen. The write path stores under the live tab, so
  // this asks for the live position too: one read can carry the keys that moved
  // the cursor and the paste that trails them.
  //
  // 日本語
  // ブラケットペースト（bracketed paste）は 1 文字ごとのキー押下ではなく 1 つのイベントで届き、
  // 本来それを消費する入力欄（composer）は確認ダイアログが画面を占有している間アンマウントされている。
  // 書き込み経路は現在のタブの下に保存するので、ここでも現在位置を問い合わせる:
  // 1 回の読み取りに、カーソルを動かしたキーとその後に続く貼り付けの両方が含まれ得るため。
  // 【補足】event.preventDefault() で、他の貼り付けハンドラーへこのイベントが伝わらないようにする。
  usePaste((event: PasteEvent) => {
    const { isCustomRow: onCustomRow } = viewOf(
      tabRef.current,
      selectedRef.current,
    );
    if (!onCustomRow || !fieldIsMine() || answerIsLocked()) return;
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    custom.insert(text);
  });

  // Defensive: an empty question list, or a question with no options, has
  // nothing to answer; settle as cancel (from an effect — settling during
  // render would update the parent mid-render) so the waiting call never
  // hangs.
  //
  // 日本語
  // 防御的処理: 質問リストが空、または選択肢のない質問には答えるべきものがない。
  // キャンセルとして決着させる（エフェクトから行う — レンダー中に決着させると親コンポーネントを
  // レンダーの途中で更新してしまうため）。こうして待機中の呼び出しが決してハングしないようにする。
  useEffect(() => {
    if (questions.length === 0 || question?.options.length === 0) {
      onAnswered(null);
    }
  }, [questions.length, question, onAnswered]);

  // 【補足】質問タブ（チップ）の行。各チップはヘッダーを headerCap 幅に切り詰めて表示し、
  // 回答済みなら ✓ を付ける。id はスクリーンリーダー出力（screen-reader-presentation.ts）が選択状態を読み取るための識別子。
  const chipRow = (
    <box flexDirection="row" gap={1} marginBottom={1}>
      {questions.map((q, idx) => {
        const active = !isSubmitTab && idx === tab;
        return (
          <text
            key={idx}
            id={
              active
                ? 'screen-reader-selected-question-tab'
                : 'screen-reader-unselected-question-tab'
            }
            fg={active ? C.accent : C.dim}
            attributes={active ? 1 : 0}
          >
            {(active ? '▸ ' : '  ') +
              truncateToWidth(sanitizeTerminalText(q.header), headerCap) +
              (answerFor(idx) !== undefined ? ' ✓' : '')}
          </text>
        );
      })}
      <text
        id={
          isSubmitTab
            ? 'screen-reader-selected-submit-tab'
            : 'screen-reader-unselected-submit-tab'
        }
        fg={isSubmitTab ? C.accent : C.dim}
        attributes={isSubmitTab ? 1 : 0}
      >
        {(isSubmitTab ? '▸ ' : ' ') + t('Submit')}
      </text>
    </box>
  );

  // 【補足】送信タブ: 全質問の回答一覧と「1. Submit answers / 2. Cancel」を表示する。
  // `<>...</>` は React のフラグメント（余計なラッパー要素を作らずに複数要素を返す構文）。
  if (isSubmitTab) {
    return (
      <>
        {hasMultipleQuestions ? chipRow : null}
        <box flexDirection="column" marginBottom={1}>
          <text fg={C.text} attributes={1}>
            {t('Your answers:')}
          </text>
          {questions.map((q, idx) => {
            const answer = answerFor(idx);
            return (
              <box key={idx} flexDirection="row" marginLeft={2}>
                <text fg={C.text}>{sanitizeTerminalText(q.header) + ': '}</text>
                {answer ? (
                  <text fg={C.accent}>{sanitizeTerminalText(answer)}</text>
                ) : (
                  <text fg={C.dim}>{t('(not answered)')}</text>
                )}
              </box>
            );
          })}
        </box>
        <box marginTop={1} marginBottom={1}>
          <text fg={C.text}>{t('Ready to submit your answers?')}</text>
        </box>
        <box flexDirection="column">
          <text
            id={
              selected === 0
                ? 'screen-reader-selected-submit'
                : 'screen-reader-unselected-submit'
            }
            fg={selected === 0 ? C.accent : C.text}
            attributes={selected === 0 ? 1 : 0}
          >
            {(selected === 0 ? '❯ ' : '  ') + `1. ${t('Submit answers')}`}
          </text>
          <text
            id={
              selected === 1
                ? 'screen-reader-selected-cancel'
                : 'screen-reader-unselected-cancel'
            }
            fg={selected === 1 ? C.accent : C.text}
            attributes={selected === 1 ? 1 : 0}
          >
            {(selected === 1 ? '❯ ' : '  ') + `2. ${t('Cancel')}`}
          </text>
        </box>
        <FooterHint
          text={t('↑/↓: Navigate | ←/→: Switch tabs | Enter: Select')}
        />
      </>
    );
  }

  if (!question) return null;

  // 【補足】以下は通常の質問タブの描画準備。自由記述行（番号は選択肢数 + 1）のラベル、
  // プレースホルダー、キャレット位置、表示幅（fieldCap）を計算する。
  const customMark = isMultiSelect ? (typedChecked[tab] ? '[✓] ' : '[ ] ') : '';
  const customEmphasis = isCustomAnswer || typedChecked[tab] === true;
  const customLabel = `${question.options.length + 1}. `;
  const placeholder = t('Type something...');
  const caretLine = caretSpans({ text: customValue, cursor: custom.caret });
  const fieldCap = Math.max(
    1,
    Math.min(
      CUSTOM_FIELD_WIDTH,
      // The inline confirmation's own two columns of margin and two of padding;
      // `headerCap` charges the same four, split across `rowOverhead`.
      // インライン確認自身の 2 列のマージンと 2 列のパディング。`headerCap` も同じ 4 列を
      // `rowOverhead` などに分けて課金している。
      width - 4 - getCachedStringWidth(`❯ ${customMark}${customLabel}> `),
    ),
  );
  const customField = customFieldWindow(
    caretLine.before + caretLine.at + caretLine.after,
    cpLen(caretLine.before),
    fieldCap,
  );
  const before = sanitizeTerminalText(customField.before);
  const after = sanitizeTerminalText(customField.after);

  // 【補足】下の JSX 内にある英語コメント 2 つの訳:
  // (1) ink のソフトウェアカーソル（software cursor）: キャレット位置を背景色で塗ったセルで、
  //     テキストフレームでは表示できないもの。窓の外ではそのセルの置き場所がなく、
  //     ink の固定幅 TextInput と全く同じ挙動になる。
  // (2) このエコー表示も、代わりに表示している入力行と同様に幅を制限する。表示する値は
  //     貼り付けでいくらでも長くなり得るため。
  return (
    <>
      {hasMultipleQuestions ? chipRow : null}
      <box flexDirection="column" marginBottom={1}>
        {!hasMultipleQuestions ? (
          <box marginBottom={1}>
            <text fg={C.accent} attributes={1}>
              {sanitizeTerminalText(question.header)}
            </text>
          </box>
        ) : null}
        <text fg={C.text}>{sanitizeTerminalText(question.question)}</text>
      </box>
      <box flexDirection="column" marginBottom={1}>
        {question.options.map((option, idx) => {
          const isSelected = selected === idx;
          const isChecked =
            isMultiSelect && (checked[tab] ?? []).includes(option.label);
          const isAnswered = !isMultiSelect && picked[tab] === option.label;
          const highlighted = isSelected || isAnswered || isChecked;
          return (
            <box
              key={idx}
              id={
                isSelected
                  ? 'screen-reader-selected-answer'
                  : 'screen-reader-unselected-answer'
              }
              flexDirection="column"
            >
              <text
                fg={highlighted ? C.accent : C.text}
                attributes={highlighted ? 1 : 0}
              >
                {(isSelected ? '❯ ' : '  ') +
                  (isMultiSelect ? (isChecked ? '[✓] ' : '[ ] ') : '') +
                  `${idx + 1}. ${sanitizeTerminalText(option.label)}` +
                  (isAnswered ? ' ✓' : '')}
              </text>
              {option.description ? (
                <box
                  marginLeft={
                    2 + (isMultiSelect ? 4 : 0) + String(idx + 1).length + 2
                  }
                >
                  <text fg={C.dim}>
                    {sanitizeTerminalText(option.description)}
                  </text>
                </box>
              ) : null}
            </box>
          );
        })}
        {isCustomRow ? (
          <box id="screen-reader-input-line" flexDirection="row">
            <text fg={C.accent} attributes={1}>
              {'❯ ' + customMark + customLabel}
            </text>
            <text fg={C.accent}>{'> '}</text>
            {customValue ? (
              <>
                {before ? <text fg={C.text}>{before}</text> : null}
                {/* ink's software cursor: a background-filled cell at the
                    caret, which a text frame cannot show. Past the window the
                    cell has nowhere to go, exactly as in ink's fixed-width
                    TextInput. */}
                {customField.caretInside ? (
                  <text bg={C.accent}>
                    {sanitizeTerminalText(customField.at) || ' '}
                  </text>
                ) : null}
                {after ? <text fg={C.text}>{after}</text> : null}
              </>
            ) : (
              <>
                <text bg={C.accent}>{placeholder.slice(0, 1)}</text>
                <text fg={C.dim}>{placeholder.slice(1)}</text>
              </>
            )}
          </box>
        ) : (
          <text
            fg={customEmphasis ? C.accent : customValue ? C.text : C.dim}
            attributes={customEmphasis ? 1 : 0}
          >
            {/* The echo is bounded like the row it stands in for: the value it
                prints is the one a paste can make arbitrarily long. */}
            {'  ' +
              customMark +
              customLabel +
              (customValue
                ? sanitizeTerminalText(customField.line)
                : placeholder) +
              (isCustomAnswer ? ' ✓' : '')}
          </text>
        )}
      </box>
      <FooterHint
        text={
          hasMultipleQuestions
            ? isMultiSelect
              ? t(
                  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel',
                )
              : t(
                  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel',
                )
            : isMultiSelect
              ? t(
                  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel',
                )
              : t('↑/↓: Navigate | Enter: Select | Esc: Cancel')
        }
      />
    </>
  );
}

export interface OpenTuiShellConfirmationProps {
  commands: readonly string[];
  onResolve: (resolution: ShellConfirmationResolution) => void;
}

/**
 * The slash-processor shell-command gate (ink ShellConfirmationDialog parity):
 * shows the requested commands and resolves an approval outcome. Approving
 * authorizes every requested command, exactly like the original.
 *
 * 日本語
 * スラッシュコマンド処理系のシェルコマンド実行ゲート（ink の ShellConfirmationDialog と同等）:
 * 要求されたコマンドを表示し、承認結果を返す。承認すると、元の実装と全く同じく、
 * 要求されたすべてのコマンドが許可される。
 * 【補足】カスタムコマンド（.toml の `!{...}` 等）がシェル実行を含むときに表示される。
 * Cancel 以外では approvedCommands に全コマンドのコピーを入れて onResolve する。
 */
export function OpenTuiShellConfirmation(props: OpenTuiShellConfirmationProps) {
  const { commands, onResolve } = props;
  const options = useMemo<OutcomeOption[]>(
    () => [
      {
        label: t('Yes, allow once'),
        value: ToolConfirmationOutcome.ProceedOnce,
      },
      {
        label: t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
      },
      {
        label: t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
      },
      { label: t('No (esc)'), value: ToolConfirmationOutcome.Cancel },
    ],
    [],
  );

  useKeyboard((key) => {
    if (toOriginalKey(key).name === 'escape') {
      onResolve({ outcome: ToolConfirmationOutcome.Cancel });
    }
  });

  return (
    <DialogFrame borderColor={C.yellow}>
      <box flexDirection="column">
        <text fg={C.text} attributes={1}>
          {t('Shell Command Execution')}
        </text>
        <text fg={C.text}>
          {t('A custom command wants to run the following shell commands:')}
        </text>
        <box marginTop={1} marginBottom={1} flexDirection="column">
          {commands.map((command, i) => (
            <text key={`${i}`} fg={C.accent}>
              {sanitizeTerminalText(command)}
            </text>
          ))}
        </box>
        <OutcomeSelect
          options={options}
          onChoose={(outcome) =>
            onResolve(
              outcome === ToolConfirmationOutcome.Cancel
                ? { outcome }
                : { outcome, approvedCommands: [...commands] },
            )
          }
        />
        <FooterHint
          text={t('↑↓ to choose · Enter to confirm · Esc to cancel')}
        />
      </box>
    </DialogFrame>
  );
}

export interface OpenTuiActionConfirmationProps {
  prompt: ReactNode;
  onResolve: (confirmed: boolean) => void;
}

/**
 * A yes/no confirmation (extension consent and friends). Enter confirms, Esc
 * declines; both paths resolve the promise so the caller never hangs.
 *
 * 日本語
 * Yes/No の確認（拡張機能の同意など）。Enter で確定、Esc で拒否。どちらの経路でも
 * Promise を解決するので、呼び出し側が決してハングしない。
 * 【補足】ExtensionAcquisition.tsx などから使われる。prompt は任意の React 要素を受け取れる。
 */
export function OpenTuiActionConfirmation(
  props: OpenTuiActionConfirmationProps,
) {
  const { prompt, onResolve } = props;
  const options = useMemo<Array<DialogListItem<boolean>>>(
    () => [
      { key: 'yes', value: true },
      { key: 'no', value: false },
    ],
    [],
  );
  const select = useDialogSelect<DialogListItem<boolean>>({
    items: options,
    numbers: false,
    onSelect: (value) => onResolve(value),
  });

  useKeyboard((key) => {
    if (toOriginalKey(key).name === 'escape') onResolve(false);
  });

  return (
    <DialogFrame borderColor={C.yellow}>
      <box flexDirection="column">
        {prompt}
        <box marginTop={1}>
          <DialogSelect
            items={options}
            activeIndex={select.activeIndex}
            scrollOffset={select.scrollOffset}
            showNumbers={false}
            onHover={select.highlightIndex}
            onSelectIndex={select.selectIndex}
            renderLabel={(item, { isSelected }) => (
              <text fg={isSelected ? C.accent : C.text}>
                {item.value ? t('Yes') : t('No')}
              </text>
            )}
          />
        </box>
        <FooterHint
          text={t('↑↓ to choose · Enter to confirm · Esc to cancel')}
        />
      </box>
    </DialogFrame>
  );
}

interface OpenTuiMcpApprovalProps {
  /** The gated server currently being decided. （現在判断中の、承認待ちで止められているサーバー） */
  server: PendingMcpServer;
  /** Everything "approve all" would trust, this server included. （「すべて承認」で信頼されるもの全部。このサーバーを含む） */
  pendingServers: readonly PendingMcpServer[];
  /** How many more pending gated servers follow this one. （このサーバーの後に続く承認待ちサーバーの数） */
  remaining: number;
  onSelect: (choice: McpApprovalChoice) => void;
}

const MCP_APPROVAL_OPTIONS: Array<DialogListItem<McpApprovalChoice>> = [
  { key: 'approve', value: McpApprovalChoice.APPROVE },
  { key: 'approve_all', value: McpApprovalChoice.APPROVE_ALL },
  { key: 'reject', value: McpApprovalChoice.REJECT },
];

function mcpApprovalLabel(choice: McpApprovalChoice): string {
  switch (choice) {
    case McpApprovalChoice.APPROVE:
      return t('Approve this server');
    case McpApprovalChoice.APPROVE_ALL:
      return t('Approve all pending servers in this workspace');
    default:
      return t('Reject (esc)');
  }
}

/**
 * Startup approval for a gated MCP server — a project's `.mcp.json` or the
 * workspace's own settings. The queue, the persisted hash-bound decision and
 * the reconnect all live in the renderer-agnostic hook; this is only the view.
 * Esc declines the current server, which is ink's escape-to-deny convention
 * here. Its radio select prints no navigation hint, so neither does this.
 *
 * 日本語
 * 承認ゲート付き MCP サーバー（プロジェクトの `.mcp.json` やワークスペース自身の設定で宣言されたもの）
 * の起動時承認。キュー、ハッシュに紐づけて永続化される判断、再接続はすべてレンダラー非依存の
 * フック（hooks/useMcpApproval.ts）にあり、ここは表示だけを担う。Esc は現在のサーバーを拒否する —
 * これはここでの ink の「Esc で拒否」の慣習。ink のラジオ選択はナビゲーションヒントを出さないので、
 * こちらも出さない。
 * 【補足】セキュリティ上の意図: リポジトリをクローンしただけで任意の MCP サーバー（＝任意の
 * プロセス）が起動されないよう、ユーザーの明示的な承認を要求する。設定内容が変わると
 * ハッシュが変わり、再度承認を求められる。
 */
export function OpenTuiMcpApprovalDialog(props: OpenTuiMcpApprovalProps) {
  const { server, pendingServers, remaining, onSelect } = props;
  const { width } = useTerminalDimensions();
  const select = useDialogSelect<DialogListItem<McpApprovalChoice>>({
    items: MCP_APPROVAL_OPTIONS,
    onSelect: (value) => onSelect(value),
  });

  useKeyboard((key) => {
    if (toOriginalKey(key).name === 'escape') {
      onSelect(McpApprovalChoice.REJECT);
    }
  });

  return (
    // ink adds a margin of its own inside the dialog area, which pushes this
    // box's left edge one column further in without moving its right edge — so
    // it measures one narrower than the shared popup width.
    // ink はダイアログ領域の内側に独自のマージンを加えるので、この box の左端は 1 列内側へ
    // ずれるが右端は動かない — そのため共通のポップアップ幅より 1 列狭くなる。
    <box marginLeft={3} width={Math.max(0, dialogAreaWidth(width) - 1)}>
      <DialogFrame borderColor={C.yellow}>
        <box flexDirection="column">
          <box flexDirection="column" marginBottom={1}>
            <text fg={C.text} attributes={1}>
              {t('Untrusted MCP server in {{source}}', {
                source: server.source,
              })}
            </text>
            <text fg={C.text}>
              {t(
                'This workspace declares an MCP server. Approving lets Qwen Code start it and run its tools. Approval is bound to this exact configuration — if {{source}} changes, you will be asked again.',
                { source: server.source },
              )}
            </text>
          </box>
          <box flexDirection="column" marginBottom={1}>
            <box flexDirection="row">
              <text fg={C.text} attributes={1}>
                {server.name}
              </text>
              <text fg={C.text}>{`  ${server.summary}`}</text>
            </box>
            {remaining > 0 ? (
              <box flexDirection="column" marginTop={1}>
                <text fg={C.dim}>
                  {t('Approve all will trust these servers:')}
                </text>
                {pendingServers.map((pending) => (
                  <text key={pending.name} fg={C.dim}>
                    {`  ${pending.name}  ${pending.summary}`}
                  </text>
                ))}
              </box>
            ) : null}
          </box>
          <DialogSelect
            items={MCP_APPROVAL_OPTIONS}
            activeIndex={select.activeIndex}
            scrollOffset={select.scrollOffset}
            onHover={select.highlightIndex}
            onSelectIndex={select.selectIndex}
            renderLabel={(item, { isSelected }) => (
              <text fg={isSelected ? C.accent : C.text}>
                {mcpApprovalLabel(item.value)}
              </text>
            )}
          />
        </box>
      </DialogFrame>
    </box>
  );
}

interface OpenTuiProjectHooksApprovalProps {
  /** One line per configured hook, e.g. `SessionStart  ./setup.sh`. （設定済みフック 1 つにつき 1 行。例: `SessionStart  ./setup.sh`） */
  lines: readonly string[];
  /** The shell's dialog region, so the list budget matches the ink renderer. （シェルのダイアログ領域の高さ。リストの行予算を ink レンダラーと一致させるため） */
  availableTerminalHeight?: number;
  onSelect: (choice: ProjectHooksApprovalChoice) => void;
}

const PROJECT_HOOKS_APPROVAL_OPTIONS: Array<
  DialogListItem<ProjectHooksApprovalChoice>
> = [
  { key: 'approve', value: ProjectHooksApprovalChoice.APPROVE },
  { key: 'reject', value: ProjectHooksApprovalChoice.REJECT },
];

/**
 * Startup approval for the workspace's project hooks, the hook counterpart
 * of {@link OpenTuiMcpApprovalDialog}: the queue, the persisted hash-bound
 * decision and the registry reload live in the renderer-agnostic hook.
 *
 * 日本語
 * ワークスペースのプロジェクトフックに対する起動時承認。{@link OpenTuiMcpApprovalDialog} の
 * フック版: キュー、ハッシュに紐づけて永続化される判断、レジストリの再読み込みはレンダラー非依存の
 * フック（hooks/use-project-hooks-approval.ts）にある。
 * 【補足】Esc は REJECT ではなく DISMISS（後で判断する）を返す点が MCP 版と異なる。
 * 説明文とフック一覧は ink 版 ProjectHooksApprovalDialog.tsx の
 * fitProjectHooksDescription / layoutProjectHooksLines で端末サイズに合わせて切り詰められる。
 */
export function OpenTuiProjectHooksApprovalDialog(
  props: OpenTuiProjectHooksApprovalProps,
) {
  const { lines, availableTerminalHeight, onSelect } = props;
  const { width, height } = useTerminalDimensions();
  const select = useDialogSelect<DialogListItem<ProjectHooksApprovalChoice>>({
    items: PROJECT_HOOKS_APPROVAL_OPTIONS,
    onSelect: (value) => onSelect(value),
  });

  useKeyboard((key) => {
    if (toOriginalKey(key).name === 'escape') {
      onSelect(ProjectHooksApprovalChoice.DISMISS);
    }
  });
  const title = PROJECT_HOOKS_DIALOG_TITLE;
  const description = fitProjectHooksDescription(
    PROJECT_HOOKS_DIALOG_DESCRIPTION,
    width,
    availableTerminalHeight ?? height,
  );

  return (
    <box marginLeft={3} width={Math.max(0, dialogAreaWidth(width) - 1)}>
      <DialogFrame borderColor={C.yellow}>
        <box flexDirection="column">
          <box flexDirection="column" marginBottom={1}>
            <text fg={C.text} attributes={1}>
              {title}
            </text>
            {description !== '' && <text fg={C.text}>{description}</text>}
          </box>
          <box flexDirection="column" marginBottom={1}>
            {layoutProjectHooksLines(
              lines,
              [title, PROJECT_HOOKS_DIALOG_DESCRIPTION],
              width,
              availableTerminalHeight ?? height,
            ).map((line, index) => (
              <text key={`${index}-${line}`} fg={C.text} wrapMode="none">
                {`  ${line}`}
              </text>
            ))}
          </box>
          <DialogSelect
            items={PROJECT_HOOKS_APPROVAL_OPTIONS}
            activeIndex={select.activeIndex}
            scrollOffset={select.scrollOffset}
            onHover={select.highlightIndex}
            onSelectIndex={select.selectIndex}
            renderLabel={(item, { isSelected }) => (
              <text fg={isSelected ? C.accent : C.text}>
                {item.value === ProjectHooksApprovalChoice.APPROVE
                  ? 'Approve these hooks'
                  : 'Reject'}
              </text>
            )}
          />
          <text fg={C.dim}>Esc to decide later</text>
        </box>
      </DialogFrame>
    </box>
  );
}
