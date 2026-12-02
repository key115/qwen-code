/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Clock3Icon,
  HourglassIcon,
  MessageSquarePlusIcon,
  MessagesSquareIcon,
  PencilIcon,
  PlayIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  useWorkspace,
  useWorkspaceActions,
  type DaemonAutofixPrWatch,
  type DaemonScheduledTask,
  type DaemonScheduledTaskRun,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonChannelDelivery,
  DaemonExtensionEntry,
  DaemonWorkspaceCapability,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceSkillStatus,
  DaemonSessionSummary,
  DaemonSessionGroup,
  DaemonSessionGroupPresetColor,
} from '@qwen-code/sdk/daemon';
import { sanitizeDisplayText } from '../../hooks/useAtMentionMenu';
import {
  isScheduledTaskCancellation,
  runScheduledTaskManually,
} from '../../utils/scheduledTaskManualRun';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import { getComposerTagIconUrl } from '../../utils/composerTag';
import { cssUrlValue } from '../../utils/cssUrlVar';
import { getModelDisplayName } from '../../utils/modelDisplay';
import { workspaceLabel, workspaceLabelForCwd } from '../../utils/workspace';
import { WorkspacePill } from '../WorkspacePill';
import { DialogShell } from './DialogShell';
import {
  ScheduledTaskDeliveryFields,
  sameDelivery,
} from './ScheduledTaskDeliveryFields';
import {
  buildCron,
  describeCron,
  describeLastRun,
  formatCountdown,
  parseCronToBuilder,
  DEFAULT_BUILDER,
  type BuilderState,
  type Frequency,
  type TranslateFn,
} from './scheduledTasksSchedule';
import styles from './ScheduledTasksDialog.module.css';
import { AutofixPrWatchSummary } from '../autofixPr/AutofixPrWatchSummary';
import { useAutofixPrOptional } from '../autofixPr/AutofixPrContext';
import {
  autofixPrWatchesKey,
  useAutofixPrWatches,
} from '../../hooks/useAutofixPrWatches';
import {
  parseAutofixPrTick,
  stopCommand,
  watchOfTask,
} from '../../utils/autofixPrWatches';

// 【補足】このファイルの役割: Web Shell の「スケジュールタスク（定期実行タスク）」ページ本体。
// cron 式で定期的に（または 1 回だけ）エージェントへプロンプトを送るタスクを一覧・作成・編集・
// 一時停止/再開・削除・手動実行する。呼び出し元は packages/web-shell/client/App.tsx
// （フルページ表示で <ScheduledTasksDialog onRunPrompt={runTaskManually} ... />）。
// データの読み書きは useWorkspaceActions()（daemon-react-sdk）経由でデーモンのスケジュール API を呼ぶ。
// 主な構成要素:
//   - describeRun / describeGateStatus: 実行履歴・ゲート（gate: 実行前の前提条件コマンド）状態の表示文字列化。
//   - PromptReferenceEditor: `@ext:` / `@mcp:` / `/skill` 参照をタグ表示できる contentEditable のプロンプト入力欄。
//   - ScheduledTasksDialog: 一覧・フォーム・ポーリング（次回実行の再読込）・複数ワークスペース集約を担う本体。
// スケジュール（cron）の組み立て・説明文は scheduledTasksSchedule.ts、配信先（チャネル）入力は
// ScheduledTaskDeliveryFields.tsx、手動実行は utils/scheduledTaskManualRun.ts に分離されている。
// エージェント側では packages/core/src/tools/cron-create.ts の cron_create ツールが会話からタスクを作る。

/** Localized absolute timestamp, resilient to a bad epoch value. （ロケールに合わせた絶対時刻の文字列。不正なエポック値でも例外にしない） */
function safeLocaleString(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

/** Formats one run-history entry: localized timestamp + a kind tag, plus a
 * "skipped" tag for a legacy `withheld` entry (a fire whose precondition
 * prevented it, from before the isolated mode was removed) so it isn't shown as
 * an ordinary successful run.
 *
 * 日本語
 * 実行履歴の 1 件を整形する: ロケール表示の時刻 + 種別タグ。さらに旧形式の `withheld` エントリ
 * （分離モードが削除される以前に、前提条件によって実行が抑止された発火）には「スキップ」タグを付け、
 * 通常の成功した実行に見えないようにする。
 * 【補足】出力例: 「2026/12/2 9:00:00 · 追いつき実行」。catch-up は停止中に逃した分を後から実行したもの、
 * manual は手動実行。 */
function describeRun(run: DaemonScheduledTaskRun, t: TranslateFn): string {
  const kind =
    run.kind === 'catch-up'
      ? ` · ${t('scheduledTasks.runKind.catchUp')}`
      : run.kind === 'manual'
        ? ` · ${t('scheduledTasks.runKind.manual')}`
        : '';
  const withheld = run.withheld
    ? ` · ${t('scheduledTasks.runKind.withheld')}`
    : '';
  // A gated fire that reached the session with a failure or blocked notice
  // instead of the prompt; a delivered one is an ordinary run.
  // ゲート付きの発火のうち、プロンプトの代わりに失敗または阻止（blocked）の通知がセッションに届いたもの。
  // 正常に配信されたものは通常の実行として扱う。
  const gate =
    run.gate === 'failed'
      ? ` · ${t('scheduledTasks.runKind.gateFailed')}`
      : run.gate === 'blocked'
        ? ` · ${t('scheduledTasks.runKind.gateBlocked')}`
        : '';
  // A per-run fire whose fresh session could not be created: with a sessionId
  // it fell back to the task session and ran there; without one nothing ran.
  // 実行ごとに新規セッションを作る設定で、そのセッションを作成できなかった発火。sessionId があれば
  // タスクのセッションにフォールバックしてそこで実行され、無ければ何も実行されていない。
  const dispatchFailed = run.sessionDispatchFailed
    ? ` · ${t(
        run.sessionId
          ? 'scheduledTasks.runKind.sessionDispatchFallback'
          : 'scheduledTasks.runKind.sessionDispatchFailed',
      )}`
    : '';
  return `${safeLocaleString(run.at)}${kind}${withheld}${gate}${dispatchFailed}`;
}

/** The card's gate line: "quiet ×41 · last delivered … · 0 failures",
 * led by the outcome and its reason while the gate fails or is blocked —
 * a blocked gate does not clear by itself, a failing command may.
 *
 * 日本語
 * カードに出すゲートの行: 「静観 ×41 · 最終配信 … · 失敗 0 回」。ゲートが失敗中または阻止中の間は、
 * その結果と理由を先頭に出す。阻止されたゲートは自然には解消しないが、失敗しているコマンドは
 * 解消することがある。
 * 【補足】ゲート（gate）は、発火のたびにまず実行される前提条件コマンド。条件を満たさなければ
 * プロンプトを送らず「静観（quiet）」として数える。無駄な LLM 呼び出しを避ける仕組み。 */
function describeGateStatus(
  status: DaemonScheduledTask['gateStatus'],
  t: TranslateFn,
): string {
  if (!status) return t('scheduledTasks.gate.notRunYet');
  const counts = t('scheduledTasks.gate.status', {
    quiet: status.quietSinceDelivery,
    delivered:
      status.lastDeliveredAt !== undefined
        ? safeLocaleString(status.lastDeliveredAt)
        : t('scheduledTasks.gate.neverDelivered'),
    failures: status.consecutiveFailures,
  });
  if (status.lastOutcome !== 'failed' && status.lastOutcome !== 'blocked') {
    return counts;
  }
  const outcome = t(
    status.lastOutcome === 'blocked'
      ? 'scheduledTasks.gate.lastBlocked'
      : 'scheduledTasks.gate.lastFailed',
  );
  const reason = status.lastError ? `: ${status.lastError}` : '';
  return `${outcome}${reason} · ${counts}`;
}

// 【補足】ScheduledTasksDialog の props。App.tsx から渡される。onRunPrompt / onOpenSession などは
// App 側の画面遷移・セッション切り替えに結び付くコールバック。*Available 系は「デーモンがその機能を
// 宣言（capability）しているか」で、古いデーモンに未対応のフィールドを送らないために使う。
// isTaskDeleted / onTaskDeleted / onTaskMutated は App 側で削除済みタスクや変更を共有するためのフック。
interface ScheduledTasksDialogProps {
  /** Manual "run now": execute the task's prompt in its bound session (so it
   * lands in the same transcript as its scheduled runs), or in the current
   * session for an unbound task. The App wiring switches to that session.
   * （手動の「今すぐ実行」: タスクのプロンプトを、紐付いたセッションで実行する（予定実行と同じ
   * トランスクリプトに残るように）。セッション未紐付けのタスクは現在のセッションで実行する。
   * App 側の配線がそのセッションへ切り替える。） */
  onRunPrompt: (
    prompt: string,
    sessionId: string | null,
    /** The task's workspace, on a multi-workspace page: its session is
     * restored there, not in the current conversation's.
     * （複数ワークスペースのページでのタスクのワークスペース。セッションは現在の会話の
     * ワークスペースではなく、そこで復元される。） */
    workspaceCwd?: string,
  ) => void | Promise<void>;
  /** Switch to the chat view with the composer primed to describe a task, so
   * the agent can create it conversationally via its cron_create tool.
   * （チャット画面に切り替え、入力欄にタスクを説明する文を用意する。エージェントが cron_create
   * ツールを使って会話的にタスクを作成できるようにする。） */
  onCreateViaChat: () => void;
  /** Open a task's bound session — its transcript IS the task's run history.
   * When absent, tasks fall back to the inline fire-timestamp list.
   * （タスクに紐付いたセッションを開く。そのトランスクリプトこそがタスクの実行履歴である。
   * 未指定の場合は、カード内に発火時刻の一覧を表示する方式にフォールバックする。） */
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  /** Registered workspaces from daemon capabilities.
   * When more than one is present the page aggregates every trusted workspace's
   * tasks (each card tagged with its workspace) and the New-task form offers a
   * workspace picker. Absent or a single entry → the plain primary-only view.
   * （デーモンの capabilities に登録されたワークスペース。2 つ以上あると、ページは信頼済みの全ワークスペースの
   * タスクを集約し（各カードにワークスペースのタグを付ける）、新規作成フォームにワークスペース選択を出す。
   * 未指定または 1 件のみ → プライマリだけの素朴な表示。） */
  workspaces?: DaemonWorkspaceCapability[];
  /** Explicit primary cwd for capabilities without a workspace list. （ワークスペース一覧を持たない capabilities 用に、明示的に渡すプライマリの cwd） */
  primaryWorkspaceCwd?: string;
  /** Forces all task operations through this workspace's route. （すべてのタスク操作をこのワークスペースのルート経由に固定する） */
  lockedWorkspace?: DaemonWorkspaceCapability;
  currentSession?: DaemonSessionSummary;
  currentSessionSchedulingAvailable?: boolean;
  /** The daemon advertises `scheduled_task_gate`: the form offers a gate
   * command and the request carries it. An older daemon would drop the field
   * silently, so it is never sent without the capability.
   * （デーモンが `scheduled_task_gate` を宣言している: フォームがゲートコマンドの入力欄を出し、
   * リクエストにそれを含める。古いデーモンはこのフィールドを黙って捨ててしまうため、
   * capability が無いときは決して送らない。） */
  gateAvailable?: boolean;
  deliveryAvailable?: boolean;
  observedContactsAvailable?: boolean;
  /** The daemon advertises `autofix_pr_watches`: the card of an
   * `/autofix-pr` watch's task shows the watch's state, and can stop it.
   * （デーモンが `autofix_pr_watches` を宣言している: `/autofix-pr` の監視タスクのカードに
   * 監視状態を表示し、停止もできる。） */
  autofixPrWatchesAvailable?: boolean;
  /** Re-read live App state after refresh, before a manual run consumes a
   * one-shot or dispatches a fresh-session attempt that must be refused.
   * （再読込の後、手動実行が 1 回限りのタスクを消費したり、拒否すべき新規セッションでの実行を
   * 送り出したりする前に、App の最新の状態を読み直して拒否すべきか判定する。
   * 【補足】overloadDetail / onOverloadRefused は過負荷で拒否したときの表示と通知に使う。） */
  shouldRefuseManualRun?: (task: DaemonScheduledTask) => boolean;
  overloadDetail?: string;
  onOverloadRefused?: () => void;
  isTaskDeleted?: (task: {
    id: string;
    workspaceId?: string;
    sessionId?: string | null;
  }) => boolean;
  onTaskDeleted?: (task: {
    id: string;
    workspaceId?: string;
    sessionId?: string | null;
  }) => void;
  onTaskMutated?: (task?: {
    workspaceId?: string;
    sessionId?: string | null;
  }) => void;
  onError: (error: unknown, fallback: string) => void;
}

/** The workspace a task's session is restored in, as an argument: only on
 * a page that tags tasks with theirs (several workspaces, or a locked one).
 * （タスクのセッションを復元するワークスペースを引数として渡すためのもの。タスクにワークスペースを
 * タグ付けするページ（複数ワークスペース、または固定ワークスペース）でのみ値を持つ。
 * 【補足】戻り値型 `[] | [string]` は「空タプルか要素 1 個のタプル」。呼び出し側で
 * `onRunPrompt(p, id, ...inWorkspace(task))` とスプレッドし、引数を付けるか省くかを切り替える。） */
function inWorkspace(task: DaemonScheduledTask): [] | [string] {
  return task.workspaceCwd !== undefined ? [task.workspaceCwd] : [];
}

// 【補足】カードに表示するワークスペースのバッジ（ピル）。cwd から表示ラベルを解決する。
function renderWorkspacePill(
  cwd: string,
  candidates: readonly DaemonWorkspaceCapability[],
) {
  return (
    <WorkspacePill cwd={cwd} label={workspaceLabelForCwd(cwd, candidates)} />
  );
}

/** Durable compatibility records may share an id within a workspace when they
 * belong to different sessions. Keep their card state separate as well.
 * （永続化された互換レコードは、別々のセッションに属していれば同じワークスペース内で id が重複し得る。
 * カードの状態も分けて管理する。
 * 【補足】そのため id 単体ではなく [workspaceId, sessionId, id] を JSON 文字列化した複合キーを使う。） */
function taskKey(task: DaemonScheduledTask): string {
  return taskDeletionKey(task);
}

function taskDeletionKey(task: DaemonScheduledTask): string {
  return JSON.stringify([
    task.workspaceId ?? null,
    task.sessionId ?? null,
    task.id,
  ]);
}

// 【補足】スケジュール作成フォームで選べる頻度。custom は cron 式を直接入力する。
const FREQUENCIES: Frequency[] = [
  'daily',
  'weekdays',
  'weekly',
  'hourly',
  'minutes',
  'custom',
];

// Divisors of 60 only: a non-divisor `*/N` is anchored to the hour and fires
// more often than "every N minutes" implies, so the picker offers only values
// that actually mean "every N minutes".
// 60 の約数のみ: 約数でない `*/N` は毎時 0 分を起点にするため「N 分ごと」が示すより頻繁に発火する
// （例: `*/7` は 0,7,…,56 分の後すぐ次の時の 0 分に発火）。そのため本当に「N 分ごと」となる値だけを選択肢にする。
const MINUTE_INTERVALS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
// The largest delay window.setTimeout handles without 32-bit overflow (~24.8
// days); larger values fire immediately.
// window.setTimeout が 32 ビット整数のオーバーフローなしに扱える最大の遅延（約 24.8 日）。
// それより大きい値を渡すと即座に発火してしまう。
const MAX_SET_TIMEOUT_MS = 2_147_483_647;
// A task past its nextRunAt reports the same past value on every fetch. Reload
// promptly this many times (to catch a just-fired task advancing), then fall
// back to the slow lane so a permanently-stuck task can't spin a 1 Hz GET loop.
// nextRunAt を過ぎたタスクは、取得するたびに同じ過去の値を返す。この回数までは素早く再読込し
// （発火直後のタスクが次回時刻へ進んだのを捉えるため）、その後は低速レーンに切り替えて、
// 永久に止まったタスクが毎秒 GET を繰り返すループにならないようにする。
// 【補足】OVERDUE_RELOAD_INTERVAL_MS が低速レーンの間隔（30 秒）。MAX_PROMPT_LENGTH はプロンプト上限文字数。
// CREATE_GROUP_VALUE はグループ選択で「新規グループ作成」を表す番兵値。
// AT_REFERENCE_UNSAFE_CHARS は参照名で `\` エスケープが必要な文字（文字・数字・_.- 以外。`u` フラグで Unicode 対応）。
// PROMPT_REFERENCE_TOKEN はプロンプト文中の `@ext:名前` / `@mcp:名前` / `/スキル名` を見つける正規表現
// （行頭または空白の直後から始まり、空白または行末で終わる。`\` でエスケープされた文字を含められる）。
// REFERENCE_PICKER_THEME_VARS はポータル先の参照ピッカーへ引き継ぐ CSS 変数名。
const PAST_DUE_FAST_RELOADS = 3;
const OVERDUE_RELOAD_INTERVAL_MS = 30_000;
const MAX_PROMPT_LENGTH = 100_000;
const CREATE_GROUP_VALUE = '__create_group__';
const AT_REFERENCE_UNSAFE_CHARS = /[^\p{L}\p{N}_.-]/gu;
const PROMPT_REFERENCE_TOKEN =
  /(^|[\s])(@(?:ext|mcp):(?:\\.[^\s\\]*|[^\s\\])+|\/(?:\\.[^\s\\/]*|[^\s\\/])+)(?=$|\s)/gu;
const REFERENCE_PICKER_THEME_VARS = [
  '--background',
  '--foreground',
  '--muted',
  '--muted-foreground',
  '--border',
  '--error-color',
  '--font-mono',
];

// 【補足】プロンプトに埋め込める参照の種類: 拡張機能（extension）、スキル（skill）、MCP サーバー（mcp）。
// PromptReferenceItem はピッカーの候補 1 件で、insertText がプロンプトへ実際に入る文字列（例: `@mcp:github`）。
// ReferencePickerPosition はポータル表示するピッカーの画面上の位置・大きさ（px）。
type PromptTagKind = 'extension' | 'skill' | 'mcp';

interface PromptReferenceItem {
  id: string;
  kind: PromptTagKind;
  label: string;
  tagLabel?: string;
  description?: string;
  insertText: string;
}

interface ReferencePickerPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

// 【補足】参照名の特殊文字に `\` を前置してエスケープ / その逆を行う。`$&` は「マッチした文字列全体」。
function escapeAtReferenceText(ref: string): string {
  return ref.replace(AT_REFERENCE_UNSAFE_CHARS, '\\$&');
}

function unescapeReferenceText(ref: string): string {
  return ref.replace(/\\(.)/g, '$1');
}

// 【補足】プロンプト中のトークン文字列（`@ext:…` / `@mcp:…` / `/…`）を参照アイテムに変換する。
// 保存済みプロンプトを編集欄に読み込むとき、タグ表示に戻すために使う（appendPromptLine から呼ばれる）。
// どれにも当てはまらなければ null（ただのテキストとして扱う）。
function promptReferenceItemFromToken(
  token: string,
): PromptReferenceItem | null {
  if (token.startsWith('@ext:')) {
    const label = unescapeReferenceText(token.slice('@ext:'.length));
    return {
      id: `extension:${label}`,
      kind: 'extension',
      label,
      insertText: token,
    };
  }
  if (token.startsWith('@mcp:')) {
    const label = unescapeReferenceText(token.slice('@mcp:'.length));
    return {
      id: `mcp:${label}`,
      kind: 'mcp',
      label,
      insertText: token,
    };
  }
  if (token.startsWith('/')) {
    const label = unescapeReferenceText(token.slice(1));
    if (!label) return null;
    return {
      id: `skill:${label}`,
      kind: 'skill',
      label,
      insertText: token,
    };
  }
  return null;
}

// 【補足】ピッカーの各候補に添える説明文の選び方（拡張機能 / スキル / MCP サーバー）。
function extensionDescription(extension: DaemonExtensionEntry) {
  if (extension.displayName && extension.displayName !== extension.name) {
    return extension.displayName;
  }
  return extension.description;
}

function skillDescription(skill: DaemonWorkspaceSkillStatus) {
  return skill.description || skill.argumentHint || skill.level;
}

function mcpDescription(server: DaemonWorkspaceMcpServerStatus) {
  return server.description || server.mcpStatus;
}

// 【補足】ここから contentEditable のプロンプト編集欄（DOM）とプレーンテキストの相互変換ヘルパー。
// 編集欄は「テキストノード」と「参照タグ要素（span, data-prompt-tag-serialized 付き）」の混在で、
// textFromPromptNode は DOM を再帰的にたどって元のプロンプト文字列へ戻す:
//   - テキストノード → そのまま、タグ要素 → data 属性に保存した直列化文字列、<br> → 改行、
//   - <div>/<p>（ブラウザが改行時に挿入する）→ 中身 + 改行。
function textFromPromptNode(node: ChildNode): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }
  if (!(node instanceof HTMLElement)) return '';

  const serialized = node.dataset.promptTagSerialized;
  if (serialized) return serialized;
  if (node.tagName === 'BR') return '\n';

  let text = '';
  node.childNodes.forEach((child) => {
    text += textFromPromptNode(child);
  });
  return node.tagName === 'DIV' || node.tagName === 'P' ? `${text}\n` : text;
}

function textFromPromptChildren(root: ParentNode): string {
  let text = '';
  root.childNodes.forEach((node) => {
    text += textFromPromptNode(node);
  });
  return text;
}

// 【補足】ノーブレークスペース（\u00a0。contentEditable が空白の代わりに入れることがある）を
// 通常の空白に戻し、末尾の改行 1 つを取り除く。
function normalizePromptText(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/\n$/, '');
}

function textFromPromptEditor(root: HTMLElement): string {
  return normalizePromptText(textFromPromptChildren(root));
}

function textFromPromptFragment(fragment: DocumentFragment): string {
  return normalizePromptText(textFromPromptChildren(fragment));
}

function clearPromptEditor(root: HTMLElement) {
  while (root.firstChild) root.removeChild(root.firstChild);
}

function appendPromptText(root: HTMLElement, text: string) {
  if (text) root.appendChild(document.createTextNode(text));
}

// 【補足】プロンプト文字列から編集欄の DOM を作り直す。行ごとに <br> で区切り、各行の参照トークンをタグ化する。
function setPromptEditorText(
  root: HTMLElement,
  text: string,
  removeLabel: string,
) {
  clearPromptEditor(root);
  if (!text) return;
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) root.appendChild(document.createElement('br'));
    appendPromptLine(root, line, removeLabel);
  });
}

// 【補足】入力のたびに呼ばれ、編集欄の内容を検査して正規化したテキストを返す。
// 上限文字数を超えたら切り詰めて DOM を作り直し、空白だけになったら DOM を空にする
// （プレースホルダーを正しく表示するため）。
function normalizePromptEditor(root: HTMLElement, removeLabel: string): string {
  let next = textFromPromptEditor(root);
  if (next.length > MAX_PROMPT_LENGTH) {
    next = next.slice(0, MAX_PROMPT_LENGTH);
    setPromptEditorText(root, next, removeLabel);
  } else if (next.trim().length === 0) {
    clearPromptEditor(root);
    next = '';
  }
  return next;
}

// 【補足】貼り付け/ドロップ時に、書式を除いたプレーンテキストを残り文字数の範囲で挿入する。
// document.execCommand('insertText') は非推奨 API だが、ブラウザの元に戻す（undo）履歴に乗る利点がある。
function insertPlainPromptText(root: HTMLElement, text: string) {
  const remaining = MAX_PROMPT_LENGTH - textFromPromptEditor(root).length;
  if (remaining <= 0) return;
  document.execCommand('insertText', false, text.slice(0, remaining));
}

// 【補足】編集欄内の選択範囲を、タグを直列化したプレーンテキストとして取り出す（コピー/切り取り用）。
// 選択が編集欄の外なら null。
function selectedPromptText(root: HTMLElement): {
  selection: Selection;
  text: string;
} | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  return {
    selection,
    text: textFromPromptFragment(range.cloneContents()),
  };
}

// 【補足】参照タグの DOM 要素を生成する。構造: span（編集不可・直列化文字列を data 属性に保持）
//   ├ アイコン（CSS 変数で画像 URL を渡す）├ 表示名 └ 削除ボタン（data-prompt-tag-remove）。
// contentEditable='false' によりタグ全体が 1 文字のように扱われ、中身を部分的に編集されない。
// 【補足】React の管理外で DOM を直接操作している点に注意（contentEditable は React と相性が悪いため）。
function makePromptTagElement(
  item: PromptReferenceItem,
  removeLabel: string,
): HTMLElement {
  const tag = document.createElement('span');
  tag.className = styles.promptTag;
  tag.contentEditable = 'false';
  tag.dataset.promptTagSerialized = item.insertText.trim();

  const iconUrl = getComposerTagIconUrl(item.kind);
  if (iconUrl) {
    const icon = document.createElement('span');
    icon.className = styles.promptTagIcon;
    icon.style.setProperty('--composer-tag-icon-url', cssUrlValue(iconUrl));
    icon.setAttribute('aria-hidden', 'true');
    tag.appendChild(icon);
  }

  const value = document.createElement('span');
  value.className = styles.promptTagValue;
  value.textContent = item.tagLabel ?? item.label;
  tag.appendChild(value);

  const remove = document.createElement('span');
  remove.className = styles.promptTagRemove;
  remove.setAttribute('role', 'button');
  remove.tabIndex = -1;
  remove.dataset.promptTagRemove = '';
  remove.setAttribute('aria-label', `${removeLabel} ${item.label}`);
  tag.appendChild(remove);
  return tag;
}

// 【補足】1 行分のテキストを走査し、参照トークンはタグ要素に、それ以外はテキストノードにして追加する。
// PROMPT_REFERENCE_TOKEN は g フラグ付きでグローバル状態（lastIndex）を持つため、使用前に 0 に戻す。
function appendPromptLine(
  root: HTMLElement,
  line: string,
  removeLabel: string,
) {
  let cursor = 0;
  PROMPT_REFERENCE_TOKEN.lastIndex = 0;
  for (const match of line.matchAll(PROMPT_REFERENCE_TOKEN)) {
    const [matched, prefix, token] = match;
    const index = match.index ?? 0;
    const item = promptReferenceItemFromToken(token);
    if (!item) continue;
    appendPromptText(root, line.slice(cursor, index));
    appendPromptText(root, prefix);
    root.appendChild(makePromptTagElement(item, removeLabel));
    cursor = index + matched.length;
  }
  appendPromptText(root, line.slice(cursor));
}

// 【補足】ピッカーで選んだ参照を編集欄の末尾にタグとして挿入し、直後に空白を置いてキャレット（カーソル）を
// その後ろへ移動する。直前が空白で終わっていなければ区切りの空白を補う。
function insertPromptTagElement(
  root: HTMLElement,
  item: PromptReferenceItem,
  removeLabel: string,
) {
  const selection = window.getSelection();
  const tag = makePromptTagElement(item, removeLabel);
  const spacer = document.createTextNode(' ');

  if (textFromPromptEditor(root).trim().length === 0) {
    clearPromptEditor(root);
  }

  const lastText = root.lastChild?.textContent ?? '';
  if (root.childNodes.length > 0 && !/\s$/.test(lastText)) {
    root.appendChild(document.createTextNode(' '));
  }
  root.appendChild(tag);
  root.appendChild(spacer);

  const range = document.createRange();
  range.setStartAfter(spacer);
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

// 【補足】タグを削除し、挿入時に付けた区切りの空白（後ろ優先、無ければ前）も 1 つ取り除く。
// 最後に normalize() で隣接するテキストノードを結合する。
function removePromptTag(tag: HTMLElement) {
  const parent = tag.parentElement;
  const previous = tag.previousSibling;
  const next = tag.nextSibling;
  tag.remove();

  if (
    next?.nodeType === Node.TEXT_NODE &&
    /^[ \u00a0]/.test(next.textContent ?? '')
  ) {
    next.textContent = (next.textContent ?? '').slice(1);
  } else if (
    previous?.nodeType === Node.TEXT_NODE &&
    /[ \u00a0]$/.test(previous.textContent ?? '')
  ) {
    previous.textContent = (previous.textContent ?? '').slice(0, -1);
  }
  parent?.normalize();
}

// 【補足】参照タグ付きのプロンプト入力欄コンポーネント（タスク作成/編集フォームで使用）。
// value は親が持つプロンプト文字列、insertItem はピッカーで選ばれ挿入待ちの参照（挿入後 onInserted で消す）。
// 実際の DOM は React ではなく上のヘルパー関数群が直接書き換える「半制御」構成で、
// lastAppliedValueRef により「自分が反映した値」と親から来た値を比べ、外部から値が変わったときだけ DOM を作り直す
// （入力のたびに作り直すとキャレット位置が失われるため）。
function PromptReferenceEditor({
  value,
  label,
  placeholder,
  onChange,
  insertItem,
  onInserted,
}: {
  value: string;
  label: string;
  placeholder: string;
  onChange: (value: string) => void;
  insertItem: PromptReferenceItem | null;
  onInserted: () => void;
}) {
  const { t } = useI18n();
  const removeLabel = t('scheduledTasks.reference.remove');
  const editorRef = useRef<HTMLDivElement | null>(null);
  const lastAppliedValueRef = useRef('');
  const lastAppliedRemoveLabelRef = useRef('');

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (
      value === lastAppliedValueRef.current &&
      removeLabel === lastAppliedRemoveLabelRef.current
    ) {
      return;
    }
    setPromptEditorText(editor, value, removeLabel);
    lastAppliedValueRef.current = value;
    lastAppliedRemoveLabelRef.current = removeLabel;
  }, [removeLabel, value]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !insertItem) return;
    insertPromptTagElement(editor, insertItem, removeLabel);
    const next = textFromPromptEditor(editor);
    lastAppliedValueRef.current = next;
    onChange(next);
    editor.focus();
    onInserted();
  }, [insertItem, onChange, onInserted, removeLabel]);

  // 【補足】イベント処理の要点:
  //   - onMouseDown: 削除ボタン上では既定動作を止め、フォーカス/キャレットが動かないようにする。
  //   - onClick: 削除ボタンならそのタグを消し、正規化した値を親へ通知する。
  //   - onInput: 通常の入力。正規化して親へ通知する。
  //   - onPaste / onDrop: HTML などの書式付きデータを拒否し、プレーンテキストとして挿入する。
  //   - onCopy / onCut: タグを直列化文字列に戻したプレーンテキストをクリップボードへ入れる。
  // role="textbox" + aria-multiline で、div をスクリーンリーダーに複数行入力欄として伝える。
  return (
    <div className={styles.promptEditorWrap}>
      <div
        ref={editorRef}
        className={styles.promptEditor}
        contentEditable
        role="textbox"
        aria-label={label}
        aria-multiline="true"
        aria-placeholder={placeholder}
        onMouseDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-prompt-tag-remove]')
          ) {
            event.preventDefault();
          }
        }}
        onClick={(event) => {
          if (!(event.target instanceof Element)) return;
          const remove = event.target.closest('[data-prompt-tag-remove]');
          const tag = remove?.closest<HTMLElement>(
            '[data-prompt-tag-serialized]',
          );
          if (!tag || !event.currentTarget.contains(tag)) return;
          removePromptTag(tag);
          const next = normalizePromptEditor(event.currentTarget, removeLabel);
          lastAppliedValueRef.current = next;
          onChange(next);
          event.currentTarget.focus();
        }}
        onInput={(event) => {
          const next = normalizePromptEditor(event.currentTarget, removeLabel);
          lastAppliedValueRef.current = next;
          onChange(next);
        }}
        onPaste={(event) => {
          event.preventDefault();
          insertPlainPromptText(
            event.currentTarget,
            event.clipboardData.getData('text/plain'),
          );
        }}
        onDrop={(event) => {
          event.preventDefault();
          insertPlainPromptText(
            event.currentTarget,
            event.dataTransfer.getData('text/plain'),
          );
        }}
        onCopy={(event) => {
          const selected = selectedPromptText(event.currentTarget);
          if (!selected) return;
          event.preventDefault();
          event.clipboardData.setData('text/plain', selected.text);
        }}
        onCut={(event) => {
          const selected = selectedPromptText(event.currentTarget);
          if (!selected) return;
          event.preventDefault();
          event.clipboardData.setData('text/plain', selected.text);
          selected.selection.deleteFromDocument();
          const next = normalizePromptEditor(event.currentTarget, removeLabel);
          lastAppliedValueRef.current = next;
          onChange(next);
        }}
      />
      {value.trim().length === 0 && (
        <div className={styles.promptPlaceholder}>{placeholder}</div>
      )}
    </div>
  );
}

// 【補足】スケジュールタスクページ本体。状態が非常に多いので、おおまかな区分:
//   1. ワークスペース関連（集約対象・操作用 id・固定ワークスペース）
//   2. タスク一覧・読み込みエラー・処理中 id・手動実行中 id・autofix-pr 監視
//   3. 作成/編集フォームの各入力値とスケジュールビルダー
//   4. 参照ピッカー（拡張機能/スキル/MCP）とポータル配置
//   5. 次回実行のカウントダウン用の現在時刻と、再読込のスケジューリング
// 非同期処理の結果は mountedRef（アンマウント検知）と各種 *SeqRef（世代番号）で古い応答を捨てる。
export function ScheduledTasksDialog({
  onRunPrompt,
  onCreateViaChat,
  onOpenSession,
  workspaces,
  primaryWorkspaceCwd,
  lockedWorkspace,
  currentSession,
  currentSessionSchedulingAvailable,
  gateAvailable,
  deliveryAvailable = false,
  observedContactsAvailable = false,
  autofixPrWatchesAvailable = false,
  shouldRefuseManualRun,
  overloadDetail,
  onOverloadRefused,
  isTaskDeleted,
  onTaskDeleted,
  onTaskMutated,
  onError,
}: ScheduledTasksDialogProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  // 【補足】最新の client を ref に保持し、コールバックの依存配列に入れずに参照できるようにする。
  const workspaceClientRef = useRef(workspace.client);
  workspaceClientRef.current = workspace.client;
  const actions = useWorkspaceActions();
  const portalRoot = useWebShellPortalRoot();

  // Multi-workspace aggregation. `workspaces` mirrors the daemon capabilities;
  // with more than one the page lists every trusted workspace's tasks together
  // and the New form offers a workspace picker. A single (or absent) workspace
  // keeps the original primary-only routing without a picker. Memoized so the
  // derived arrays are stable identities — `reload` depends on them, and a fresh
  // array each render would re-fire its mount effect in a loop.
  //
  // 日本語
  // 複数ワークスペースの集約。`workspaces` はデーモンの capabilities を映したもので、2 つ以上あると
  // ページは信頼済みの全ワークスペースのタスクをまとめて一覧し、新規フォームにワークスペース選択を出す。
  // 1 つ（または無し）の場合は、選択欄なしの元のプライマリ専用ルーティングのまま。
  // 派生配列の参照（identity）を安定させるためメモ化する。`reload` がそれらに依存しており、
  // 描画のたびに新しい配列を作ると、マウント時のエフェクトがループで再発火してしまう。
  const workspaceList = useMemo(() => workspaces ?? [], [workspaces]);
  const workspaceLabelCandidates = lockedWorkspace
    ? [lockedWorkspace, ...workspaceList]
    : workspaceList;
  const isMultiWorkspace = !lockedWorkspace && workspaceList.length > 1;
  // The workspaces the page can actually read + write: every trusted one, PLUS
  // the primary even when it is untrusted. The primary is reached through the
  // trust-free unqualified route (the same one the single-workspace page always
  // used), so excluding an untrusted primary would silently drop its readable
  // tasks from the aggregate AND desync the create picker (its default targets
  // the primary, so the primary must be a selectable option). Secondaries stay
  // gated on trust — their qualified route rejects an untrusted read/write.
  //
  // 日本語
  // ページが実際に読み書きできるワークスペース: 信頼済みのすべて、加えて信頼されていなくても
  // プライマリ。プライマリは信頼チェックのない非修飾ルート（単一ワークスペースのページが常に使っていた
  // もの）で到達するため、信頼されていないプライマリを除外すると、読めるはずのタスクが集約から黙って
  // 消え、さらに作成フォームの選択欄とも食い違う（既定値がプライマリなので、プライマリは選択肢に
  // 含まれている必要がある）。セカンダリは引き続き信頼が条件で、その修飾ルートは信頼されていない
  // 読み書きを拒否する。
  const operableWorkspaces = useMemo(
    () => workspaceList.filter((ws) => ws.primary || ws.trusted),
    [workspaceList],
  );
  // The workspace id to pass to the per-task actions: primary uses its
  // trust-free unqualified route (undefined), secondaries their qualified one.
  // タスク単位の操作に渡すワークスペース id: プライマリは信頼チェックのない非修飾ルート（undefined）、
  // セカンダリは修飾ルート（自身の id）を使う。
  const workspaceActionId = useCallback(
    (ws: DaemonWorkspaceCapability): string | undefined =>
      ws.primary ? undefined : ws.id,
    [],
  );
  const lockedWorkspaceId = lockedWorkspace
    ? workspaceActionId(lockedWorkspace)
    : undefined;

  const [tasks, setTasks] = useState<DaemonScheduledTask[] | null>(null);
  const confirmedDeletionsRef = useRef(new Set<string>());
  // The watches of the workspaces whose tasks are listed, read only while a
  // task of an `/autofix-pr` watch is among them.
  // 一覧に出ているワークスペースの監視（watch）。`/autofix-pr` 監視のタスクが含まれている間だけ読む。
  // 【補足】ネストした三項演算子: 固定ワークスペース → その id のみ / 複数 → 操作可能な全 id /
  // それ以外 → [undefined]（プライマリ）。共有の AutofixPr コンテキスト（useAutofixPrOptional）が
  // あればそれを使い、無いときだけこのページ独自に useAutofixPrWatches で読み込む。
  const watchWorkspaceIds = useMemo(
    () =>
      lockedWorkspace
        ? [lockedWorkspaceId]
        : isMultiWorkspace
          ? operableWorkspaces.map(workspaceActionId)
          : [undefined],
    [
      isMultiWorkspace,
      lockedWorkspace,
      lockedWorkspaceId,
      operableWorkspaces,
      workspaceActionId,
    ],
  );
  const sharedAutofixPrWatches = useAutofixPrOptional();
  const hasWatchTask = !!tasks?.some(
    (task) => parseAutofixPrTick(task.prompt) !== null,
  );
  const localAutofixPrWatches = useAutofixPrWatches(
    sharedAutofixPrWatches === null &&
      autofixPrWatchesAvailable &&
      hasWatchTask,
    watchWorkspaceIds,
  );
  const sharedWatchesReload = sharedAutofixPrWatches?.reload;
  useEffect(() => {
    if (sharedWatchesReload && hasWatchTask) {
      void sharedWatchesReload();
    }
  }, [hasWatchTask, sharedWatchesReload]);
  const autofixPrWatches = sharedAutofixPrWatches ?? localAutofixPrWatches;
  const [stoppingWatch, setStoppingWatch] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // The task whose manual "run now" is mid-flight (switching to its session +
  // enqueuing). Serialized to one at a time so overlapping runs can't drop a
  // prompt on the App's single bound-run latch.
  // 手動の「今すぐ実行」が進行中のタスク（そのセッションへ切り替えてキューに入れている最中）。
  // 同時に 1 つに直列化し、実行が重なって App 側の単一の実行ラッチでプロンプトが失われないようにする。
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);

  // Create / edit form. `editingId` null = create, otherwise the id of the
  // task being edited (the form is dual-mode — same fields, different verb).
  // 作成 / 編集フォーム。`editingId` が null なら作成、そうでなければ編集中タスクの id
  // （フォームは 2 モード兼用で、項目は同じで動詞だけが違う）。
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<
    string | null | undefined
  >(undefined);
  // The workspace the form targets. On create it's the picker's value (undefined
  // = primary); on edit it's pinned to the task's own workspace (a task can't
  // move files, so the picker is read-only). Passed to create/update actions.
  // フォームの対象ワークスペース。作成時は選択欄の値（undefined = プライマリ）、編集時はタスク自身の
  // ワークスペースに固定される（タスクは別の場所へ移動できないので選択欄は読み取り専用）。
  // 作成/更新アクションに渡される。
  const [formWorkspaceId, setFormWorkspaceId] = useState<string | undefined>(
    lockedWorkspaceId,
  );
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [gate, setGate] = useState('');
  const [delivery, setDelivery] = useState<DaemonChannelDelivery | null>(null);
  const [editedDelivery, setEditedDelivery] =
    useState<DaemonChannelDelivery | null>(null);
  // The edited task's gate and recurrence as loaded: a save sends `gate` only
  // when the field changed it, and a one-shot (which refuses a gate) never
  // shows the field.
  // 編集対象タスクの、読み込み時点のゲートと繰り返し設定。保存時はフィールドが変更されたときだけ
  // `gate` を送る。1 回限りのタスク（ゲートを受け付けない）にはこのフィールド自体を表示しない。
  // 【補足】runDestination は実行先: per_run = 実行ごとに新規セッション、dedicated = 専用セッション、
  // current = 現在のセッション。modelServiceId / groupChoice / newGroup* は per_run 時のモデルと
  // セッショングループの指定。formWorkspaceMissing は対象ワークスペースが消えた/信頼されなくなった状態。
  const [editedGate, setEditedGate] = useState('');
  const [editedRecurring, setEditedRecurring] = useState(true);
  const [runDestination, setRunDestination] = useState<
    'per_run' | 'dedicated' | 'current'
  >('per_run');
  const [modelServiceId, setModelServiceId] = useState('');
  const [groupChoice, setGroupChoice] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupColor, setNewGroupColor] =
    useState<DaemonSessionGroupPresetColor>('blue');
  const [sessionGroups, setSessionGroups] = useState<DaemonSessionGroup[]>([]);
  const [groupColors, setGroupColors] = useState<
    DaemonSessionGroupPresetColor[]
  >([]);
  const [modelOptions, setModelOptions] = useState<
    Array<{ id: string; label: string }>
  >([]);
  const [routingOptionsLoading, setRoutingOptionsLoading] = useState(false);
  const [routingOptionsError, setRoutingOptionsError] = useState<string | null>(
    null,
  );
  const formWorkspace =
    lockedWorkspace ??
    operableWorkspaces.find(
      (workspace) => workspaceActionId(workspace) === formWorkspaceId,
    );
  const formWorkspaceMissing =
    formWorkspaceId !== undefined &&
    (!formWorkspace || (!formWorkspace.primary && !formWorkspace.trusted));
  const formWorkspaceCwd =
    formWorkspace?.cwd ??
    (formWorkspaceId === undefined ? primaryWorkspaceCwd : undefined);
  const [builder, setBuilder] = useState<BuilderState>(DEFAULT_BUILDER);
  useEffect(() => {
    if (!currentSessionSchedulingAvailable) {
      setRunDestination((current) =>
        current === 'current' ? 'per_run' : current,
      );
    }
  }, [currentSessionSchedulingAvailable]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [referenceKind, setReferenceKind] = useState<PromptTagKind | null>(
    null,
  );
  const [referenceItems, setReferenceItems] = useState<PromptReferenceItem[]>(
    [],
  );
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [pendingPromptTag, setPendingPromptTag] =
    useState<PromptReferenceItem | null>(null);
  const referencePopoverRef = useRef<HTMLDivElement | null>(null);
  const referencePickerRef = useRef<HTMLDivElement | null>(null);
  const [referencePickerPosition, setReferencePickerPosition] =
    useState<ReferencePickerPosition | null>(null);
  const [referencePickerThemeVars, setReferencePickerThemeVars] =
    useState<CSSProperties>({});

  // Which task's run history is expanded inline (only one at a time).
  // どのタスクの実行履歴をカード内で展開しているか（同時に 1 つだけ）。
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);

  // Wall-clock, ticked every second, that the per-task next-run countdowns are
  // measured against. Only runs while at least one task has a next run.
  // タスクごとの次回実行までのカウントダウンの基準となる現在時刻。1 秒ごとに更新する。
  // 次回実行を持つタスクが 1 つ以上ある間だけ動かす。
  const [now, setNow] = useState(() => Date.now());

  // Guard against setState after unmount (loads are async).
  // アンマウント後の setState を防ぐガード（読み込みは非同期のため）。
  const mountedRef = useRef(true);
  const currentSessionIdRef = useRef(currentSession?.sessionId);
  currentSessionIdRef.current = currentSession?.sessionId;
  // Monotonic reload id: a slow mount/Refresh load that resolves after a
  // create/toggle/delete's reload must not overwrite the newer list with
  // stale data. Only the latest reload is allowed to apply its result.
  // 単調増加する再読込 id: 遅いマウント時/更新ボタンの読み込みが、作成・切り替え・削除後の再読込より
  // 後に完了しても、新しい一覧を古いデータで上書きしてはならない。結果を反映できるのは最新の再読込だけ。
  // 【補足】referenceLoadSeqRef / routingOptionsLoadSeqRef も同じ考え方（参照候補・モデル/グループ候補の読み込み用）。
  const reloadSeqRef = useRef(0);
  const referenceLoadSeqRef = useRef(0);
  const routingOptionsLoadSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 【補足】フォーム表示中かつ実行先が per_run のとき、対象ワークスペースのセッショングループ一覧と
  // モデルプロバイダー一覧を並行取得する。Promise.allSettled は一部が失敗しても全結果を返す
  // （Promise.all と違い 1 つの失敗で全体が reject されない）ので、取れた方だけ反映しエラーは集約して表示する。
  useEffect(() => {
    const seq = ++routingOptionsLoadSeqRef.current;
    if (!showForm || runDestination !== 'per_run') return;
    setRoutingOptionsError(null);
    setSessionGroups([]);
    setGroupColors([]);
    setModelOptions([]);
    if (formWorkspaceMissing) {
      setRoutingOptionsLoading(false);
      return;
    }
    setRoutingOptionsLoading(true);
    void Promise.allSettled([
      actions.listSessionGroups(formWorkspaceCwd),
      actions.loadProviders(formWorkspaceCwd),
    ])
      .then(([catalogResult, providersResult]) => {
        if (!mountedRef.current || seq !== routingOptionsLoadSeqRef.current)
          return;
        const errors: string[] = [];
        if (catalogResult.status === 'fulfilled') {
          const catalog = catalogResult.value;
          setSessionGroups(catalog.groups);
          setGroupColors(catalog.colorOptions);
          setNewGroupColor(catalog.colorOptions[0] ?? 'blue');
        } else {
          errors.push(
            catalogResult.reason instanceof Error
              ? catalogResult.reason.message
              : String(catalogResult.reason),
          );
        }
        if (providersResult.status === 'fulfilled') {
          const providers = providersResult.value;
          // 【補足】複数プロバイダーに同じ modelId があっても 1 件にまとめる（Set で重複排除）。
          // flatMap で「プロバイダー → モデル」の二重ループを平坦な配列にし、重複時は [] を返して除外する。
          const seen = new Set<string>();
          setModelOptions(
            providers.providers.flatMap((provider) =>
              provider.models.flatMap((model) => {
                if (seen.has(model.modelId)) return [];
                seen.add(model.modelId);
                return [
                  {
                    id: model.modelId,
                    label: getModelDisplayName(model.name || model.baseModelId),
                  },
                ];
              }),
            ),
          );
        } else {
          errors.push(
            providersResult.reason instanceof Error
              ? providersResult.reason.message
              : String(providersResult.reason),
          );
        }
        if (errors.length > 0) setRoutingOptionsError(errors.join('; '));
      })
      .finally(() => {
        if (mountedRef.current && seq === routingOptionsLoadSeqRef.current) {
          setRoutingOptionsLoading(false);
        }
      });
  }, [
    actions,
    formWorkspaceCwd,
    formWorkspaceMissing,
    runDestination,
    showForm,
  ]);

  // 【補足】タスク一覧の再読込。表示モードに応じて 3 通り:
  //   1. 固定ワークスペース: そのワークスペースだけ取得し、各タスクに workspaceId / cwd を付ける。
  //   2. 複数ワークスペース: 操作可能な全ワークスペースへ並列に取得（fan-out）し、平坦化して結合する。
  //   3. 単一: プライマリの一覧を取得する。
  // 世代番号 seq が最新でなければ結果を捨てる。成功時は作成日時の新しい順に並べて反映する。
  // 全体が失敗した場合はエラーを表示し、一覧が未取得（null）なら空配列にして「読み込み中」から抜ける。
  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      let list: DaemonScheduledTask[];
      let firstError: string | null = null;
      if (lockedWorkspace) {
        list = (await actions.listScheduledTasks(lockedWorkspaceId)).map(
          (task) => ({
            ...task,
            workspaceId: lockedWorkspaceId,
            workspaceCwd: lockedWorkspace.cwd,
          }),
        );
      } else if (isMultiWorkspace) {
        // Fan out over every OPERABLE workspace (trusted secondaries + the
        // primary, which is always reachable via its trust-free route) and tag
        // each task with its workspace so the cards can badge it and the
        // mutations can target its file. One workspace failing (corrupt file,
        // etc.) must not blank the whole list — keep the others and surface the
        // first error.
        //
        // 日本語
        // 操作可能なすべてのワークスペース（信頼済みのセカンダリ + 信頼チェックのないルートで常に到達できる
        // プライマリ）へ並列に問い合わせ、各タスクにワークスペースをタグ付けする。これによりカードに
        // バッジを付けられ、変更操作もそのタスクのファイルを対象にできる。1 つのワークスペースの失敗
        // （ファイル破損など）で一覧全体を空にしてはならない — 他は残し、最初のエラーを表示する。
        const results = await Promise.all(
          operableWorkspaces.map(async (ws) => {
            try {
              const tasks = await actions.listScheduledTasks(
                workspaceActionId(ws),
              );
              return tasks.map((task) => ({
                ...task,
                workspaceId: workspaceActionId(ws),
                workspaceCwd: ws.cwd,
              }));
            } catch (err) {
              if (!firstError) {
                firstError = err instanceof Error ? err.message : String(err);
              }
              return [] as DaemonScheduledTask[];
            }
          }),
        );
        list = results.flat();
      } else {
        // The one workspace of a single-project daemon: its tasks' sessions
        // are restored there, not in a standalone or Live conversation's
        // context.
        // 単一プロジェクトのデーモンにおける唯一のワークスペース: そのタスクのセッションは、
        // 単独の会話や Live 会話のコンテキストではなく、そのワークスペースで復元される。
        const sole = workspaceList.find((ws) => ws.primary);
        list = (await actions.listScheduledTasks()).map((task) =>
          sole && workspaceList.length === 1
            ? { ...task, workspaceCwd: sole.cwd }
            : task,
        );
      }
      if (!mountedRef.current || seq !== reloadSeqRef.current) return;
      // Newest first — matches the reference "sort by created, descending".
      // 新しい順 — 参考実装の「作成日時の降順」に合わせる。
      const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
      setTasks(sorted);
      setLoadError(firstError);
    } catch (err) {
      if (!mountedRef.current || seq !== reloadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setTasks((prev) => prev ?? []);
    }
  }, [
    actions,
    isMultiWorkspace,
    lockedWorkspace,
    lockedWorkspaceId,
    operableWorkspaces,
    workspaceActionId,
    workspaceList,
  ]);

  // 【補足】マウント時と、reload の依存（ワークスペース構成など）が変わったときに一覧を取得する。
  useEffect(() => {
    void reload();
  }, [reload]);

  // Tick the countdown clock once a second, but only while something is
  // actually counting down — an all-disabled (or empty) list needs no timer.
  // カウントダウン用の時計を 1 秒に 1 回進める。ただし実際にカウントダウン中のものがあるときだけ —
  // すべて無効（または空）の一覧にはタイマーは不要。
  // 【補足】setInterval の id を返すクリーンアップ関数で、条件が変わったときやアンマウント時に必ず止める。
  const hasCountdown = !!tasks?.some((task) => task.nextRunAt != null);
  useEffect(() => {
    if (!hasCountdown) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasCountdown]);

  // Refresh the list shortly after the soonest task is due, so its countdown
  // rolls to the next occurrence and lastFiredAt / run history refresh too.
  // 最も早いタスクの実行予定時刻の少し後に一覧を更新し、そのカウントダウンを次回へ進め、
  // lastFiredAt や実行履歴も最新にする。
  // 【補足】pastDueReloadsRef は「期限超過のまま再読込した回数」。期限前に戻ればリセットする。
  const pastDueReloadsRef = useRef(0);
  useEffect(() => {
    if (!tasks) return;
    let soonest = Infinity;
    for (const task of tasks) {
      if (task.nextRunAt != null && task.nextRunAt < soonest) {
        soonest = task.nextRunAt;
      }
    }
    if (!Number.isFinite(soonest)) return;
    const remaining = soonest - Date.now();
    let delay: number;
    if (remaining > 0) {
      pastDueReloadsRef.current = 0;
      // Reload just after the fire (+2s). Clamp to the 32-bit setTimeout ceiling
      // (~24.8 days) so a months-away schedule can't overflow to fire-immediately
      // and re-arm in a tight loop.
      // 発火の直後（+2 秒）に再読込する。32 ビットの setTimeout 上限（約 24.8 日）に丸め、
      // 数か月先のスケジュールがオーバーフローして即時発火し、短いループで再設定され続けることを防ぐ。
      delay = Math.min(remaining + 2000, MAX_SET_TIMEOUT_MS);
    } else {
      // Already past due. A task that just fired advances its nextRunAt within a
      // couple of prompt reloads; one that stays past due (unbound with no lock
      // owner, or a bound session that won't revive) never advances — back off
      // to a slow lane so the page doesn't spin a 1 Hz GET /scheduled-tasks loop.
      // すでに期限を過ぎている。発火したばかりのタスクは数回の素早い再読込のうちに nextRunAt が進むが、
      // 期限超過のままのもの（ロック所有者のいない未紐付けタスクや、復帰しない紐付きセッション）は
      // 決して進まない — 低速レーンに退避し、ページが毎秒 GET /scheduled-tasks を繰り返さないようにする。
      const n = pastDueReloadsRef.current++;
      delay = n < PAST_DUE_FAST_RELOADS ? 1000 : OVERDUE_RELOAD_INTERVAL_MS;
    }
    const id = window.setTimeout(() => void reload(), delay);
    return () => window.clearTimeout(id);
  }, [tasks, reload]);

  // 【補足】フォームのビルダー状態から cron 式を組み立て、人が読める説明（例: 「毎日 9:00」）をプレビュー表示する。
  // currentSessionDisabledReason は「現在のセッションで実行」を選べない理由（選べるなら null）。即時実行関数式
  // （IIFE: `(() => { ... })()`）で、条件を上から順に判定して最初に当てはまった理由を返す:
  // 非対応 → セッション無し → 実行中/対話待ち → サブセッション等の対象外 → ワークスペース不一致 → 既に別タスクに紐付け済み。
  const previewCron = buildCron(builder);
  const previewLabel = previewCron ? describeCron(previewCron, t) : null;
  const currentSessionDisabledReason = (() => {
    if (!currentSessionSchedulingAvailable) {
      return t('scheduledTasks.session.currentUnsupported');
    }
    if (!currentSession?.sessionId) {
      return t('scheduledTasks.session.currentUnavailable');
    }
    if (
      currentSession.hasActivePrompt ||
      (currentSession.pendingInteractionCount ?? 0) > 0
    ) {
      return t('scheduledTasks.session.currentBusy');
    }
    if (
      currentSession.parentSessionId !== undefined ||
      currentSession.sourceId !== undefined ||
      (currentSession.sourceType !== undefined &&
        currentSession.sourceType !== 'default')
    ) {
      return t('scheduledTasks.session.currentIneligible');
    }
    if (
      formWorkspace?.cwd !== undefined &&
      currentSession.workspaceCwd !== formWorkspace.cwd
    ) {
      return t('scheduledTasks.session.currentWorkspaceMismatch');
    }
    if (tasks?.some((task) => task.sessionId === currentSession.sessionId)) {
      return t('scheduledTasks.session.currentAlreadyBound');
    }
    return null;
  })();

  // 【補足】参照ピッカーはポータル（DOM 上はダイアログ外の portalRoot）に描画するため、位置と配色を自前で計算する。
  //   1. アンカー（参照ボタン群）の計算済みスタイルからテーマの CSS 変数を読み取り、ピッカーに引き継ぐ。
  //   2. アンカーの直下に、画面端から 12px 以上離れるよう横位置・幅（最大 420px）・高さ（140〜320px）を決める。
  //   3. 値が前回と同じなら同じオブジェクトを返して不要な再描画を避ける。
  const updateReferencePickerPosition = useCallback(() => {
    const anchor = referencePopoverRef.current;
    if (!anchor) {
      setReferencePickerPosition(null);
      return;
    }
    const computedStyle = getComputedStyle(anchor);
    setReferencePickerThemeVars(
      Object.fromEntries(
        REFERENCE_PICKER_THEME_VARS.map((name) => [
          name,
          computedStyle.getPropertyValue(name),
        ]),
      ) as CSSProperties,
    );
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(420, window.innerWidth - 24);
    const left = Math.max(
      12,
      Math.min(rect.left, window.innerWidth - width - 12),
    );
    const top = rect.bottom + 6;
    const maxHeight = Math.max(
      140,
      Math.min(320, window.innerHeight - top - 12),
    );
    setReferencePickerPosition((prev) => {
      const next = { left, top, width, maxHeight };
      return prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.maxHeight === next.maxHeight
        ? prev
        : next;
    });
  }, []);

  // 【補足】参照ピッカーを閉じて関連状態を初期化する。世代番号を進め、読み込み途中の応答を無効化する。
  const resetReferenceState = useCallback(() => {
    referenceLoadSeqRef.current += 1;
    setReferenceKind(null);
    setReferenceItems([]);
    setReferenceLoading(false);
    setReferenceError(null);
    setPendingPromptTag(null);
    setReferencePickerPosition(null);
    setReferencePickerThemeVars({});
  }, []);

  // 【補足】参照の種類ボタンが押されたときの処理。同じ種類なら閉じる（トグル）。
  // 別の種類なら、ピッカーを開いてデーモンから候補を読み込む:
  //   - extension: 有効な拡張機能（表示名はサニタイズしてタグ表示に使う）→ `@ext:名前 `
  //   - skill: モデルから呼び出し可能なスキル → `/名前 `
  //   - mcp: 無効化されていない MCP サーバー → `@mcp:名前 `
  // 挿入テキスト末尾の空白はトークンの区切り（PROMPT_REFERENCE_TOKEN が後続の空白を要求するため）。
  const loadReferences = useCallback(
    async (kind: PromptTagKind) => {
      const seq = ++referenceLoadSeqRef.current;
      if (referenceKind === kind) {
        resetReferenceState();
        return;
      }
      updateReferencePickerPosition();
      setReferenceKind(kind);
      setReferenceLoading(true);
      setReferenceError(null);
      setReferenceItems([]);
      try {
        let items: PromptReferenceItem[];
        if (kind === 'extension') {
          const status = await actions.loadExtensionsStatus();
          items = (status.extensions ?? [])
            .filter((extension) => extension.isActive)
            .map((extension) => ({
              id: extension.id || extension.name,
              kind,
              label: extension.name,
              tagLabel:
                sanitizeDisplayText(extension.displayName ?? '') ||
                extension.name,
              description: extensionDescription(extension),
              insertText: `@ext:${escapeAtReferenceText(extension.name)} `,
            }));
        } else if (kind === 'skill') {
          const status = await actions.loadSkillsStatus();
          items = (status.skills ?? [])
            .filter((skill) => skill.modelInvocable)
            .map((skill) => ({
              id: skill.name,
              kind,
              label: skill.name,
              description: skillDescription(skill),
              insertText: `/${escapeAtReferenceText(skill.name)} `,
            }));
        } else {
          const status = await actions.loadMcpStatus();
          items = (status.servers ?? [])
            .filter((server) => !server.disabled)
            .map((server) => ({
              id: server.name,
              kind,
              label: server.name,
              description: mcpDescription(server),
              insertText: `@mcp:${escapeAtReferenceText(server.name)} `,
            }));
        }
        if (!mountedRef.current || seq !== referenceLoadSeqRef.current) return;
        setReferenceItems(items);
      } catch (err) {
        if (!mountedRef.current || seq !== referenceLoadSeqRef.current) return;
        setReferenceError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === referenceLoadSeqRef.current) {
          setReferenceLoading(false);
        }
      }
    },
    [
      actions,
      referenceKind,
      resetReferenceState,
      updateReferencePickerPosition,
    ],
  );

  // 【補足】ピッカー表示中だけ、外側クリック・Escape キーで閉じる処理と、リサイズ/スクロール時の再配置を登録する。
  // keydown と scroll は第 3 引数 true（キャプチャフェーズ）で登録し、内側の要素より先に受け取る。
  // Escape は stopPropagation して、外側のダイアログ自体が閉じないようにする（【推測】DialogShell の Escape 処理との競合回避）。
  useEffect(() => {
    if (!referenceKind) return;
    updateReferencePickerPosition();

    const handlePointerDown = (event: PointerEvent) => {
      const popover = referencePopoverRef.current;
      const picker = referencePickerRef.current;
      if (popover?.contains(event.target as Node)) return;
      if (picker?.contains(event.target as Node)) return;
      resetReferenceState();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        resetReferenceState();
      }
    };

    const handleReposition = () => updateReferencePickerPosition();

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [referenceKind, resetReferenceState, updateReferencePickerPosition]);

  // 【補足】フォームを閉じて全入力を初期値に戻す。
  const resetForm = useCallback(() => {
    setName('');
    setPrompt('');
    setGate('');
    setEditedGate('');
    setDelivery(null);
    setEditedDelivery(null);
    setEditedRecurring(true);
    setRunDestination('per_run');
    setModelServiceId('');
    setGroupChoice('');
    setNewGroupName('');
    setBuilder(DEFAULT_BUILDER);
    setFormError(null);
    setShowForm(false);
    setEditingId(null);
    setEditingSessionId(undefined);
    setFormWorkspaceId(lockedWorkspaceId);
    resetReferenceState();
  }, [lockedWorkspaceId, resetReferenceState]);

  // 【補足】ワークスペース構成の同一性（固定ワークスペースとプライマリの cwd）。これが変わったら
  // 開いているフォームを破棄する（別ワークスペース向けに入力した内容を誤って保存しないため）。
  // handleSubmit でも送信直前に比較し、変わっていればエラーにする。
  const workspaceIdentity = JSON.stringify([
    lockedWorkspace?.cwd,
    workspaceList.find((workspace) => workspace.primary)?.cwd ??
      primaryWorkspaceCwd,
  ]);
  const previousWorkspaceIdentity = useRef(workspaceIdentity);
  useEffect(() => {
    if (previousWorkspaceIdentity.current !== workspaceIdentity) {
      previousWorkspaceIdentity.current = workspaceIdentity;
      resetForm();
    }
  }, [workspaceIdentity, resetForm]);

  const openCreate = useCallback(() => {
    setEditingId(null);
    setEditingSessionId(undefined);
    // Default to the locked workspace, or primary when the page is unlocked.
    // In the latter case the picker can move it to a trusted secondary.
    // 既定は固定ワークスペース、ページが固定されていなければプライマリ。
    // 後者の場合は、選択欄で信頼済みのセカンダリへ変更できる。
    setFormWorkspaceId(lockedWorkspaceId);
    setName('');
    setPrompt('');
    setGate('');
    setEditedGate('');
    setDelivery(null);
    setEditedDelivery(null);
    setEditedRecurring(true);
    setRunDestination('per_run');
    setModelServiceId('');
    setGroupChoice('');
    setNewGroupName('');
    setBuilder(DEFAULT_BUILDER);
    setFormError(null);
    resetReferenceState();
    setShowForm(true);
  }, [lockedWorkspaceId, resetReferenceState]);

  const openEdit = useCallback(
    (task: DaemonScheduledTask) => {
      setEditingId(task.id);
      setEditingSessionId(task.sessionId);
      // Pin the edit to the task's own workspace — a PATCH can't move a task
      // between per-workspace files, so the picker is read-only while editing.
      // 編集はタスク自身のワークスペースに固定する — PATCH ではワークスペースごとのファイル間でタスクを
      // 移動できないので、編集中は選択欄を読み取り専用にする。
      setFormWorkspaceId(task.workspaceId);
      setName(task.name ?? '');
      setPrompt(task.prompt);
      setGate(task.gate ?? '');
      setEditedGate(task.gate ?? '');
      setDelivery(task.delivery ?? null);
      setEditedDelivery(task.delivery ?? null);
      setEditedRecurring(task.recurring);
      setRunDestination(
        task.sessionMode === 'per_run' ? 'per_run' : 'dedicated',
      );
      setModelServiceId(task.modelServiceId ?? '');
      setGroupChoice(task.groupId ?? '');
      setNewGroupName('');
      // Reverse the cron back onto the pickers; an expression the pickers can't
      // represent lands in the `custom` field, never silently rewritten.
      // cron 式を逆変換して選択欄へ戻す。選択欄で表現できない式は `custom` 欄に入れ、
      // 黙って書き換えることは決してしない。
      // 【補足】実行先は per_run 以外を dedicated として扱う（current で作ったタスクも保存後は専用セッション扱い）。
      setBuilder(parseCronToBuilder(task.cron));
      setFormError(null);
      resetReferenceState();
      setShowForm(true);
    },
    [resetReferenceState],
  );

  // 【補足】作成/更新の送信処理。前半は検証（上から順に、最初の失敗でエラー表示して中断）:
  //   ワークスペース消失・切り替わり → 配信先（delivery）非対応での変更 → per_run と配信先の併用不可 →
  //   配信先の必須項目 → cron 式の妥当性 → 空プロンプト → ゲート非対応での変更 → 文字数上限 →
  //   「現在のセッション」の可否 → 新規グループ名の必須。
  // 後半は必要なら新規セッショングループを先に作成し、その id を使ってタスクを作成または更新する。
  const handleSubmit = useCallback(async () => {
    if (
      formWorkspaceMissing ||
      previousWorkspaceIdentity.current !== workspaceIdentity
    ) {
      setFormError(t('scheduledTasks.error.workspaceUnavailable'));
      return;
    }
    if (!deliveryAvailable && !sameDelivery(delivery, editedDelivery)) {
      setFormError(t('scheduledTasks.delivery.unavailable'));
      return;
    }
    if (delivery && runDestination === 'per_run') {
      setFormError(t('scheduledTasks.delivery.perRun'));
      return;
    }
    if (
      delivery &&
      (!delivery.target.channelName || !delivery.target.id.trim())
    ) {
      setFormError(t('scheduledTasks.delivery.required'));
      return;
    }
    const cron = buildCron(builder);
    if (!cron) {
      setFormError(t('scheduledTasks.error.invalidSchedule'));
      return;
    }
    if (prompt.trim().length === 0) {
      setFormError(t('scheduledTasks.error.emptyPrompt'));
      return;
    }
    // Any gate change made before the daemon stopped advertising gates
    // would be dropped from the request: a typed gate would leave a task
    // that runs at every slot, a cleared one would keep the old command.
    // デーモンがゲートの宣言をやめる前に行ったゲートの変更は、リクエストから落とされてしまう:
    // 入力したゲートは無視されて毎回実行されるタスクになり、消したゲートは古いコマンドのまま残る。
    if (!gateAvailable && gate.trim() !== editedGate.trim()) {
      setFormError(t('scheduledTasks.error.gateUnavailable'));
      return;
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      setFormError(
        t('scheduledTasks.error.promptTooLong', {
          max: MAX_PROMPT_LENGTH,
        }),
      );
      return;
    }
    if (!editingId && runDestination === 'current') {
      if (currentSessionDisabledReason || !currentSession?.sessionId) {
        setFormError(
          currentSessionDisabledReason ??
            t('scheduledTasks.session.currentUnavailable'),
        );
        return;
      }
    }
    if (
      runDestination === 'per_run' &&
      groupChoice === CREATE_GROUP_VALUE &&
      newGroupName.trim().length === 0
    ) {
      setFormError(t('scheduledTasks.group.nameRequired'));
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      let resolvedGroupId =
        runDestination === 'per_run' && groupChoice !== CREATE_GROUP_VALUE
          ? groupChoice
          : '';
      if (runDestination === 'per_run' && groupChoice === CREATE_GROUP_VALUE) {
        const group = await actions.createSessionGroup(
          { name: newGroupName.trim(), color: newGroupColor },
          formWorkspaceCwd,
        );
        resolvedGroupId = group.id;
        setSessionGroups((current) => [...current, group]);
        setGroupChoice(group.id);
      }
      if (editingId) {
        // Update only the editable fields; `recurring`/`enabled` are omitted so
        // the PATCH leaves them unchanged (recurring isn't in this form, and
        // enabled is driven by the card toggle). Empty name clears it.
        // 編集可能なフィールドだけを更新する。`recurring`/`enabled` は省略し、PATCH で変更されない
        // ようにする（recurring はこのフォームに無く、enabled はカードのトグルで操作する）。
        // 名前が空なら名前を消す（null を送る）。
        // 【補足】`...(条件 ? { key } : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定番パターン。
        // 配信先は変更があった場合のみ送る。sessionMode は per_run 以外を persistent（専用セッション）として送る。
        await actions.updateScheduledTask(
          editingId,
          {
            cron,
            prompt: prompt.trim(),
            name: name.trim() || null,
            ...(deliveryAvailable && !sameDelivery(delivery, editedDelivery)
              ? { delivery }
              : {}),
            sessionMode:
              runDestination === 'per_run' ? 'per_run' : 'persistent',
            modelServiceId:
              runDestination === 'per_run' ? modelServiceId || null : null,
            groupId:
              runDestination === 'per_run' ? resolvedGroupId || null : null,
            // Only a daemon that advertises the gate accepts the field (an
            // older one would drop it silently), and only a changed field is
            // sent: the route reads any `gate` key as a gate edit, which a
            // legacy guarded task refuses. Empty clears it.
            // ゲートを宣言しているデーモンだけがこのフィールドを受け付け（古いものは黙って捨てる）、
            // しかも変更されたフィールドだけを送る: ルートは `gate` キーがあればゲートの編集とみなし、
            // 旧来のガード付きタスクはそれを拒否するため。空ならゲートを消す。
            ...(gateAvailable &&
            (editedRecurring || editedGate.trim() !== '') &&
            gate.trim() !== editedGate.trim()
              ? { gate: gate.trim() || null }
              : {}),
          },
          formWorkspaceId,
          editingSessionId,
        );
      } else {
        await actions.createScheduledTask(
          {
            cron,
            prompt: prompt.trim(),
            name: name.trim() || null,
            recurring: true,
            enabled: true,
            ...(deliveryAvailable && delivery ? { delivery } : {}),
            sessionMode:
              runDestination === 'per_run' ? 'per_run' : 'persistent',
            ...(runDestination === 'per_run' && modelServiceId
              ? { modelServiceId }
              : {}),
            ...(runDestination === 'per_run' && resolvedGroupId
              ? { groupId: resolvedGroupId }
              : {}),
            ...(runDestination === 'current' && currentSession?.sessionId
              ? { sessionId: currentSession.sessionId }
              : {}),
            ...(gateAvailable && gate.trim() ? { gate: gate.trim() } : {}),
          },
          formWorkspaceId,
        );
      }
      // 【補足】App 側へ変更を通知し（他画面の表示更新用）、フォームを閉じて一覧を再読込する。
      // 失敗時はフォームを開いたままエラーを表示し、入力内容を失わないようにする。
      onTaskMutated?.({
        workspaceId: formWorkspaceId,
        sessionId: editingId
          ? (editingSessionId ?? null)
          : runDestination === 'current'
            ? (currentSession?.sessionId ?? null)
            : null,
      });
      if (!mountedRef.current) return;
      resetForm();
      await reload();
    } catch (err) {
      if (!mountedRef.current) return;
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    actions,
    builder,
    currentSession,
    currentSessionDisabledReason,
    editingId,
    editingSessionId,
    delivery,
    editedDelivery,
    deliveryAvailable,
    formWorkspaceCwd,
    formWorkspaceId,
    formWorkspaceMissing,
    workspaceIdentity,
    editedGate,
    editedRecurring,
    gate,
    gateAvailable,
    groupChoice,
    modelServiceId,
    name,
    newGroupColor,
    newGroupName,
    prompt,
    reload,
    onTaskMutated,
    resetForm,
    runDestination,
    t,
  ]);

  // 【補足】カードのトグルでタスクの有効/無効を切り替える。処理中は busyId でそのカードの操作を無効化する。
  const handleToggle = useCallback(
    async (task: DaemonScheduledTask) => {
      setBusyId(taskKey(task));
      try {
        await actions.updateScheduledTask(
          task.id,
          { enabled: !task.enabled },
          task.workspaceId,
          task.sessionId,
        );
        await reload();
        onTaskMutated?.({
          workspaceId: task.workspaceId,
          sessionId: task.sessionId ?? null,
        });
      } catch (err) {
        onError(err, t('scheduledTasks.error.toggleFailed'));
      } finally {
        if (mountedRef.current) setBusyId(null);
      }
    },
    [actions, onError, onTaskMutated, reload, t],
  );

  // Stopping a watch is the skill's: `/autofix-pr stop <n>` runs in the
  // session that owns the watch, as the user would type it there, and asks
  // what it asks there.
  // 監視の停止はスキル側の仕事: `/autofix-pr stop <n>` を、監視を所有するセッションで、
  // ユーザーがそこで入力したのと同じように実行し、そこで尋ねるべきことはそこで尋ねる。
  // 【補足】取り消し（AbortError やタスク差し替えによるキャンセル）はエラー表示しない。
  const handleStopWatch = useCallback(
    async (
      task: DaemonScheduledTask,
      watch: DaemonAutofixPrWatch,
      sessionId: string,
    ) => {
      if (stoppingWatch !== null || runningTaskId !== null) return;
      setStoppingWatch(taskKey(task));
      try {
        await onRunPrompt(stopCommand(watch), sessionId, ...inWorkspace(task));
      } catch (err) {
        if (
          isScheduledTaskCancellation(err) ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        onError(err, t('autofixPrWatches.stopFailed'));
      } finally {
        if (mountedRef.current) setStoppingWatch(null);
      }
    },
    [onError, onRunPrompt, runningTaskId, stoppingWatch, t],
  );

  const handleRunNow = useCallback(
    async (task: DaemonScheduledTask) => {
      // Cheap early exit on the (possibly stale) snapshot, and serialize: only
      // one manual run in flight, since the App holds a single pending bound-run
      // latch and overlapping runs could drop a prompt.
      // （古い可能性のある）スナップショットで安価に早期終了し、直列化する: 手動実行は同時に 1 つだけ。
      // App は保留中の紐付き実行のラッチを 1 つしか持たず、実行が重なるとプロンプトが失われ得るため。
      // 【補足】実際の処理は utils/scheduledTaskManualRun.ts の runScheduledTaskManually() に委ねる。
      // 渡すコールバックの意味:
      //   - reload: 実行で 1 回限りタスクが消費されるなど状態が変わった後の再読込。
      //   - isCurrent: 実行開始時と同じデーモン接続・同じ現在セッションのままか（切り替わったら中止）。
      //   - isDirectDispatchCurrent: まだこの画面がマウントされているか。
      //   - isStale: 実行準備中にタスクが削除されていないか。
      if (!task.enabled || runningTaskId !== null) return;
      const originalClient = workspaceClientRef.current;
      setRunningTaskId(task.id);
      try {
        await runScheduledTaskManually(task, actions, onRunPrompt, t, {
          reload: async () => {
            onTaskMutated?.({
              workspaceId: task.workspaceId,
              sessionId: task.sessionId ?? null,
            });
            if (mountedRef.current) {
              await reload();
            }
          },
          onError,
          isCurrent: () =>
            workspaceClientRef.current === originalClient &&
            (task.sessionId != null ||
              currentSessionIdRef.current === currentSession?.sessionId),
          isDirectDispatchCurrent: () => mountedRef.current,
          isStale: () =>
            confirmedDeletionsRef.current.has(taskDeletionKey(task)) ||
            isTaskDeleted?.(task) === true,
          onOneShotError: onError,
          shouldRefuseManualRun,
          overloadDetail,
          onOverloadRefused,
        });
      } finally {
        if (mountedRef.current) setRunningTaskId(null);
      }
    },
    [
      actions,
      currentSession?.sessionId,
      isTaskDeleted,
      onError,
      onOverloadRefused,
      onRunPrompt,
      onTaskMutated,
      overloadDetail,
      reload,
      runningTaskId,
      shouldRefuseManualRun,
      t,
    ],
  );

  const handleDelete = useCallback(
    async (task: DaemonScheduledTask) => {
      // Truncate: an unnamed task falls back to its prompt, which can be up to
      // MAX_PROMPT_LENGTH — too long for a confirm() dialog.
      // 切り詰める: 名前の無いタスクはプロンプトを代わりに使うが、それは最大 MAX_PROMPT_LENGTH 文字にも
      // なり得るので、confirm() ダイアログには長すぎる。
      // 【補足】削除が成功したらキーを confirmedDeletionsRef に記録し、進行中の手動実行がそのタスクを
      // 実行しないようにする（handleRunNow の isStale で参照）。
      const raw = task.name || task.prompt;
      const label = raw.length > 60 ? `${raw.slice(0, 57)}…` : raw;
      if (!window.confirm(t('scheduledTasks.deleteConfirm', { name: label }))) {
        return;
      }
      setBusyId(taskKey(task));
      try {
        await actions.deleteScheduledTask(
          task.id,
          task.workspaceId,
          task.sessionId,
        );
        confirmedDeletionsRef.current.add(taskDeletionKey(task));
        onTaskDeleted?.(task);
        await reload();
      } catch (err) {
        onError(err, t('scheduledTasks.error.deleteFailed'));
      } finally {
        if (mountedRef.current) setBusyId(null);
      }
    },
    [actions, onError, onTaskDeleted, reload, t],
  );

  // 【補足】参照ピッカー本体。createPortal で portalRoot（無ければ document.body）へ描画し、
  // ダイアログのスクロールやはみ出し制限（overflow）の影響を受けずに最前面に表示する。
  // テーマの CSS 変数は updateReferencePickerPosition で読み取ったものを style で引き継ぐ。
  // 候補ボタンの onMouseDown で preventDefault し、クリック時に編集欄のフォーカス/選択範囲が失われないようにする。
  // 選択された候補は pendingPromptTag に入り、PromptReferenceEditor がそれを挿入する。
  const referencePicker =
    referenceKind && referencePickerPosition
      ? createPortal(
          <div
            ref={referencePickerRef}
            className={styles.referencePicker}
            role="listbox"
            aria-label={t('scheduledTasks.referencePicker')}
            style={
              {
                ...referencePickerThemeVars,
                left: referencePickerPosition.left,
                top: referencePickerPosition.top,
                width: referencePickerPosition.width,
                maxHeight: referencePickerPosition.maxHeight,
              } as CSSProperties
            }
            onWheel={(event) => {
              // Stop before Radix's document-level scroll lock cancels it.
              // Radix（UI ライブラリ）の document レベルのスクロールロックに打ち消される前に伝播を止める。
              event.stopPropagation();
            }}
            onTouchMove={(event) => event.stopPropagation()}
          >
            {referenceLoading ? (
              <div className={styles.referenceEmpty}>
                {t('scheduledTasks.reference.loading')}
              </div>
            ) : referenceError ? (
              <div className={styles.referenceError}>{referenceError}</div>
            ) : referenceItems.length === 0 ? (
              <div className={styles.referenceEmpty}>
                {t('scheduledTasks.reference.empty')}
              </div>
            ) : (
              referenceItems.map((item) => (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  className={styles.referenceItem}
                  role="option"
                  aria-selected="false"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setPendingPromptTag(item);
                    setReferenceKind(null);
                  }}
                >
                  <span className={styles.referenceItemLabel}>
                    {item.label}
                  </span>
                  {item.description && (
                    <span className={styles.referenceItemDescription}>
                      {item.description}
                    </span>
                  )}
                </button>
              ))
            )}
          </div>,
          portalRoot ?? document.body,
        )
      : null;

  // 【補足】画面構成: 説明文 → ツールバー（件数・更新・チャットで作成・新規）→ 作成/編集フォーム
  // （DialogShell によるモーダル）→ エラー表示 → タスクカード一覧 → 参照ピッカー（ポータル）。
  // フォームの項目: ワークスペース（複数なら選択欄、単一ならバッジ）→ 名前 → プロンプト（参照タグ付き）
  // → 参照ボタン群 → ゲート → 実行先（per_run / 専用 / 現在のセッション）→ 配信先 → モデル/グループ（per_run 時）
  // → スケジュールビルダー → エラーと送信ボタン。
  // 下の JSX 内コメントの訳:
  //   - ゲート欄の前: デーモンがゲートの宣言をやめる前に行った変更は表示したまま残し、元に戻せるようにする
  //     （保存はそれを拒否する）。そのため、ゲート非対応でも値が変更済みなら欄を表示する。
  //   - textarea の前: textarea を使う。テキスト入力（input）は改行を取り除いてしまい、保存済みの
  //     複数行のゲートを次回保存時に書き換えてしまうため。
  return (
    <div className={styles.root}>
      <div className={styles.intro}>{t('scheduledTasks.subtitle')}</div>

      <div className={styles.toolbar}>
        <div className={styles.count}>
          {tasks === null
            ? t('scheduledTasks.loading')
            : t('scheduledTasks.count', { count: tasks.length })}
        </div>
        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void reload()}
          >
            {t('scheduledTasks.refresh')}
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={onCreateViaChat}
          >
            {t('scheduledTasks.createViaChat')}
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={openCreate}
          >
            {t('scheduledTasks.new')}
          </button>
        </div>
      </div>

      {showForm && (
        <DialogShell
          title={t(
            editingId ? 'scheduledTasks.editTitle' : 'scheduledTasks.new',
          )}
          size="md"
          onClose={resetForm}
          dismissible={!submitting}
        >
          <div className={styles.formFields}>
            {isMultiWorkspace ? (
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t('scheduledTasks.workspace')}
                </span>
                <select
                  className={styles.select}
                  value={formWorkspaceId ?? ''}
                  // A task lives in one workspace's file; editing can't move it,
                  // so the picker is fixed while editing and when only one
                  // workspace is operable (nothing to choose).
                  // タスクは 1 つのワークスペースのファイルに属し、編集では移動できない。そのため編集中と、
                  // 操作可能なワークスペースが 1 つしかない（選ぶものがない）ときは選択欄を固定する。
                  // 【補足】ワークスペースを変えたら、ワークスペース依存の配信先・モデル・グループの選択をリセットする。
                  disabled={
                    submitting || !!editingId || operableWorkspaces.length <= 1
                  }
                  onChange={(e) => {
                    setFormWorkspaceId(e.target.value || undefined);
                    setDelivery(null);
                    setEditedDelivery(null);
                    setModelServiceId('');
                    setGroupChoice('');
                    setNewGroupName('');
                  }}
                >
                  {operableWorkspaces.map((ws) => (
                    <option key={ws.id} value={workspaceActionId(ws) ?? ''}>
                      {workspaceLabel(ws)}
                    </option>
                  ))}
                </select>
              </label>
            ) : formWorkspaceCwd ? (
              <div
                className={styles.field}
                role="group"
                aria-label={t('scheduledTasks.workspace')}
              >
                <span className={styles.fieldLabel}>
                  {t('scheduledTasks.workspace')}
                </span>
                {renderWorkspacePill(
                  formWorkspaceCwd,
                  workspaceLabelCandidates,
                )}
                {lockedWorkspace && (
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.workspaceFixedByHost')}
                  </span>
                )}
              </div>
            ) : null}

            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.name')}
              </span>
              <input
                className={styles.input}
                type="text"
                value={name}
                maxLength={200}
                placeholder={t('scheduledTasks.namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.prompt')}
                <span className={styles.required}>*</span>
              </span>
              <PromptReferenceEditor
                value={prompt}
                label={t('scheduledTasks.prompt')}
                placeholder={t('scheduledTasks.promptPlaceholder')}
                onChange={setPrompt}
                insertItem={pendingPromptTag}
                onInserted={() => setPendingPromptTag(null)}
              />
            </label>
            <div ref={referencePopoverRef} className={styles.referencePopover}>
              <div className={styles.referenceBar}>
                {(['extension', 'skill', 'mcp'] as const).map((kind) => {
                  const iconUrl = getComposerTagIconUrl(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={`${styles.referenceButton} ${
                        referenceKind === kind
                          ? styles.referenceButtonActive
                          : ''
                      }`}
                      aria-expanded={referenceKind === kind}
                      onClick={() => void loadReferences(kind)}
                    >
                      {iconUrl && (
                        <span
                          className={styles.referenceButtonIcon}
                          style={
                            {
                              '--composer-tag-icon-url': cssUrlValue(iconUrl),
                            } as CSSProperties
                          }
                          aria-hidden
                        />
                      )}
                      {t(`scheduledTasks.reference.${kind}`)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* A change made before the daemon stopped advertising gates
                stays visible, so it can be undone: the save refuses it. */}
            {(gateAvailable || gate.trim() !== editedGate.trim()) &&
              (editingId === null ||
                editedRecurring ||
                editedGate.trim() !== '') && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.gate')}
                  </span>
                  {/* A textarea: a text input strips newlines, which would
                    rewrite a stored multi-line gate on the next save. */}
                  <textarea
                    className={styles.textarea}
                    rows={2}
                    value={gate}
                    placeholder={t('scheduledTasks.gatePlaceholder')}
                    aria-label={t('scheduledTasks.gate')}
                    onChange={(e) => setGate(e.target.value)}
                  />
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.gate.hint')}
                  </span>
                </label>
              )}

            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.runIn')}
              </span>
              <select
                className={styles.select}
                value={runDestination}
                onChange={(event) => {
                  const value = event.target.value;
                  setRunDestination(
                    value === 'current' || value === 'dedicated'
                      ? value
                      : 'per_run',
                  );
                }}
              >
                <option
                  value="per_run"
                  disabled={
                    !deliveryAvailable &&
                    (delivery !== null || editedDelivery !== null)
                  }
                >
                  {t('scheduledTasks.sessionMode.perRun')}
                </option>
                <option value="dedicated">
                  {t('scheduledTasks.sessionMode.persistent')}
                </option>
                {!editingId && currentSessionSchedulingAvailable && (
                  <option
                    value="current"
                    disabled={currentSessionDisabledReason !== null}
                  >
                    {t('scheduledTasks.session.current')}
                  </option>
                )}
              </select>
              <span className={styles.fieldHint}>
                {runDestination === 'current'
                  ? (currentSessionDisabledReason ??
                    t('scheduledTasks.session.currentHint'))
                  : t(
                      runDestination === 'per_run'
                        ? 'scheduledTasks.sessionMode.perRun.hint'
                        : 'scheduledTasks.sessionMode.persistent.hint',
                    )}
              </span>
            </label>

            {(deliveryAvailable || delivery || editedDelivery) && (
              <ScheduledTaskDeliveryFields
                key={`${formWorkspaceId ?? ''}:${formWorkspaceCwd ?? ''}`}
                delivery={delivery}
                onChange={setDelivery}
                available={deliveryAvailable}
                observedContactsAvailable={observedContactsAvailable}
                workspaceId={formWorkspaceId}
                workspaceCwd={formWorkspaceCwd}
                workspaceMissing={formWorkspaceMissing}
                perRun={runDestination === 'per_run'}
                disabled={submitting}
              />
            )}
            {!deliveryAvailable && !sameDelivery(delivery, editedDelivery) && (
              <button
                type="button"
                className={styles.secondaryButton}
                disabled={submitting}
                onClick={() => {
                  setDelivery(editedDelivery);
                  setFormError(null);
                }}
              >
                {t('scheduledTasks.delivery.discardChanges')}
              </button>
            )}

            {runDestination === 'per_run' && (
              <div className={styles.routingFields}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.model')}
                  </span>
                  <select
                    className={styles.select}
                    value={modelServiceId}
                    disabled={routingOptionsLoading}
                    onChange={(event) => setModelServiceId(event.target.value)}
                  >
                    <option value="">
                      {t('scheduledTasks.model.workspaceDefault')}
                    </option>
                    {modelServiceId &&
                      !modelOptions.some(
                        (option) => option.id === modelServiceId,
                      ) && (
                        <option value={modelServiceId}>{modelServiceId}</option>
                      )}
                    {modelOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.model.hint')}
                  </span>
                </label>

                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.group')}
                  </span>
                  <select
                    className={styles.select}
                    value={groupChoice}
                    disabled={routingOptionsLoading}
                    onChange={(event) => setGroupChoice(event.target.value)}
                  >
                    <option value="">{t('scheduledTasks.group.none')}</option>
                    {groupChoice &&
                      groupChoice !== CREATE_GROUP_VALUE &&
                      !sessionGroups.some(
                        (group) => group.id === groupChoice,
                      ) && <option value={groupChoice}>{groupChoice}</option>}
                    {sessionGroups.map((group) => (
                      <option key={group.id} value={group.id}>
                        {group.name}
                      </option>
                    ))}
                    <option value={CREATE_GROUP_VALUE}>
                      {t('scheduledTasks.group.create')}
                    </option>
                  </select>
                  <span className={styles.fieldHint}>
                    {t('scheduledTasks.group.hint')}
                  </span>
                </label>

                {groupChoice === CREATE_GROUP_VALUE && (
                  <div className={styles.newGroupFields}>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>
                        {t('scheduledTasks.group.name')}
                      </span>
                      <input
                        className={styles.input}
                        value={newGroupName}
                        maxLength={64}
                        onChange={(event) =>
                          setNewGroupName(event.target.value)
                        }
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>
                        {t('scheduledTasks.group.color')}
                      </span>
                      <select
                        className={styles.select}
                        value={newGroupColor}
                        onChange={(event) =>
                          setNewGroupColor(
                            event.target.value as DaemonSessionGroupPresetColor,
                          )
                        }
                      >
                        {(groupColors.length > 0
                          ? groupColors
                          : (['blue'] as DaemonSessionGroupPresetColor[])
                        ).map((color) => (
                          <option key={color} value={color}>
                            {t(`sidebar.groupColor.${color}`)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                {routingOptionsLoading && (
                  <div className={styles.fieldHint}>
                    {t('scheduledTasks.routing.loading')}
                  </div>
                )}
                {routingOptionsError && (
                  <div className={styles.inlineError}>
                    {routingOptionsError}
                  </div>
                )}
              </div>
            )}

            <div className={styles.scheduleRow}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t('scheduledTasks.frequency')}
                </span>
                <select
                  className={styles.select}
                  value={builder.frequency}
                  onChange={(e) => {
                    const frequency = e.target.value as Frequency;
                    setBuilder((b) => ({
                      ...b,
                      frequency,
                      // The time picker is hidden for hourly, so reset the
                      // minute to :00 instead of silently carrying over the
                      // minute picked for a daily/weekly schedule.
                      // 毎時（hourly）では時刻の入力欄が非表示になるので、毎日/毎週のスケジュールで
                      // 選んだ分を黙って引き継がず、分を :00 にリセットする。
                      ...(frequency === 'hourly' ? { time: '00:00' } : {}),
                    }));
                  }}
                >
                  {FREQUENCIES.map((f) => (
                    <option key={f} value={f}>
                      {t(`scheduledTasks.freq.${f}`)}
                    </option>
                  ))}
                </select>
              </label>

              {(builder.frequency === 'daily' ||
                builder.frequency === 'weekdays' ||
                builder.frequency === 'weekly') && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.time')}
                  </span>
                  <input
                    className={styles.input}
                    type="time"
                    value={builder.time}
                    onChange={(e) =>
                      setBuilder((b) => ({ ...b, time: e.target.value }))
                    }
                  />
                </label>
              )}

              {builder.frequency === 'weekly' && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.weekday')}
                  </span>
                  <select
                    className={styles.select}
                    value={builder.weekday}
                    onChange={(e) =>
                      setBuilder((b) => ({
                        ...b,
                        weekday: Number(e.target.value),
                      }))
                    }
                  >
                    {t('scheduledTasks.weekdayNames')
                      .split(',')
                      .map((label, idx) => (
                        <option key={idx} value={idx}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'minutes' && (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.interval')}
                  </span>
                  <select
                    className={styles.select}
                    value={builder.minuteInterval}
                    onChange={(e) =>
                      setBuilder((b) => ({
                        ...b,
                        minuteInterval: Number(e.target.value),
                      }))
                    }
                  >
                    {MINUTE_INTERVALS.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'custom' && (
                <label className={`${styles.field} ${styles.fieldGrow}`}>
                  <span className={styles.fieldLabel}>
                    {t('scheduledTasks.cron')}
                  </span>
                  <input
                    className={styles.input}
                    type="text"
                    value={builder.customCron}
                    spellCheck={false}
                    placeholder="0 9 * * 1-5"
                    onChange={(e) =>
                      setBuilder((b) => ({ ...b, customCron: e.target.value }))
                    }
                  />
                </label>
              )}
            </div>

            <div className={styles.preview}>
              {previewLabel ? (
                <>
                  <span className={styles.previewLabel}>{previewLabel}</span>
                  <code className={styles.previewCron}>{previewCron}</code>
                </>
              ) : (
                <span className={styles.previewInvalid}>
                  {t('scheduledTasks.error.invalidSchedule')}
                </span>
              )}
            </div>

            {formError && (
              <div className={styles.formError} role="alert">
                {formError}
              </div>
            )}

            <div className={styles.formActions}>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={resetForm}
                disabled={submitting}
              >
                {t('scheduledTasks.cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => void handleSubmit()}
                disabled={submitting}
              >
                {submitting
                  ? t(
                      editingId
                        ? 'scheduledTasks.saving'
                        : 'scheduledTasks.creating',
                    )
                  : t(
                      editingId
                        ? 'scheduledTasks.save'
                        : 'scheduledTasks.create',
                    )}
              </button>
            </div>
          </div>
        </DialogShell>
      )}
      {referencePicker}

      {loadError && <div className={styles.loadError}>{loadError}</div>}

      {tasks !== null && tasks.length === 0 && !loadError && (
        <div className={styles.empty}>{t('scheduledTasks.empty')}</div>
      )}

      <div className={styles.list}>
        {(tasks ?? []).map((task) => {
          const title = task.name || task.prompt;
          const taskWorkspaceCwd =
            task.workspaceCwd ??
            (!isMultiWorkspace ? primaryWorkspaceCwd : undefined);
          const deliveryLabel = task.delivery
            ? `${t('scheduledTasks.delivery.cardPrefix')} ${task.delivery.target.channelName} · ${task.delivery.target.id}`
            : undefined;
          const busy = busyId === taskKey(task);
          // 【補足】タスクカード 1 枚の構成: ヘッダー（有効/無効スイッチ・タイトル・実行/編集/削除ボタン）
          // → プロンプト（名前がある場合のみ別行で表示）・配信先・ゲート → autofix-pr 監視の状態
          // → フッター（ワークスペース・スケジュール説明・繰り返し/1 回・セッションモード・次回までの
          // カウントダウン・最終実行・ゲート状態・履歴ボタン）→ 展開された実行履歴。
          // 下の JSX 内コメントの訳:
          //   - セッションモード表示の前: ツールで作られた未紐付けのタスクや旧来のタスクにはセッションが
          //     まったく無いので、どちらのモードのラベルも当てはまらない。
          //   - 実行履歴リストの前: 新しい順 — リングバッファ（ring）は古い順に保存されている。
          return (
            <div
              key={taskKey(task)}
              className={`${styles.card} ${task.enabled ? '' : styles.cardDisabled}`}
            >
              <div className={styles.cardHeader}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={task.enabled}
                  aria-label={
                    task.enabled
                      ? t('scheduledTasks.disable')
                      : t('scheduledTasks.enable')
                  }
                  className={`${styles.toggle} ${task.enabled ? styles.toggleOn : ''}`}
                  onClick={() => void handleToggle(task)}
                  disabled={busy}
                >
                  <span className={styles.toggleKnob} />
                </button>
                <div className={styles.cardTitle} title={title}>
                  {title}
                </div>
                <div className={styles.cardMenu}>
                  <button
                    type="button"
                    className={styles.iconAction}
                    onClick={() => void handleRunNow(task)}
                    disabled={!task.enabled || runningTaskId !== null}
                    title={t('scheduledTasks.runNow')}
                    aria-label={t('scheduledTasks.runNow')}
                  >
                    <PlayIcon aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={styles.iconAction}
                    onClick={() => openEdit(task)}
                    disabled={busy}
                    title={t('scheduledTasks.edit')}
                    aria-label={t('scheduledTasks.edit')}
                  >
                    <PencilIcon aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={styles.iconAction}
                    onClick={() => void handleDelete(task)}
                    disabled={busy}
                    title={t('scheduledTasks.delete')}
                    aria-label={t('scheduledTasks.delete')}
                  >
                    <Trash2Icon aria-hidden="true" />
                  </button>
                </div>
              </div>

              {task.name && (
                <div className={styles.cardPrompt} title={task.prompt}>
                  {task.prompt}
                </div>
              )}
              {task.delivery && (
                <div
                  className={styles.cardPrompt}
                  data-testid="scheduled-task-delivery"
                  title={deliveryLabel}
                >
                  {deliveryLabel}
                </div>
              )}
              {task.gate && (
                <div className={styles.cardPrompt} title={task.gate}>
                  {t('scheduledTasks.gate.cardPrefix')} {task.gate}
                </div>
              )}
              {(() => {
                const match = watchOfTask(
                  task.prompt,
                  autofixPrWatches.lists.get(
                    autofixPrWatchesKey(task.workspaceId),
                  )?.watches,
                );
                if (!match) return null;
                // A task left behind by a take-over stops at its next fire,
                // as its gate sees another session owns the watch; the stop
                // goes to the session that owns it, which this task's is not.
                // 引き継ぎ（take-over）で取り残されたタスクは、次の発火時にゲートが「別のセッションが
                // 監視を所有している」と判断して止まる。停止コマンドは監視を所有するセッションへ送るが、
                // このタスクのセッションはそれではない。
                // 【補足】そのため stale（古い）なタスクには停止ボタン（onStop）を渡さない。
                const stale =
                  match.stale || task.sessionId !== match.watch.session;
                const owner = !stale ? task.sessionId : null;
                return (
                  <AutofixPrWatchSummary
                    watch={match.watch}
                    stale={stale}
                    showPr
                    stopping={stoppingWatch === taskKey(task)}
                    {...(owner
                      ? {
                          onStop: () =>
                            void handleStopWatch(task, match.watch, owner),
                        }
                      : {})}
                  />
                );
              })()}

              <div className={styles.cardFooter}>
                {taskWorkspaceCwd &&
                  renderWorkspacePill(
                    taskWorkspaceCwd,
                    workspaceLabelCandidates,
                  )}
                <span className={styles.schedulePill}>
                  <span className={styles.clockIcon} aria-hidden="true">
                    <Clock3Icon />
                  </span>
                  {describeCron(task.cron, t)}
                </span>
                <span className={styles.recurringTag}>
                  {t(
                    task.recurring
                      ? 'scheduledTasks.repeats'
                      : 'scheduledTasks.runsOnce',
                  )}
                </span>
                {/* Unbound tool-created / legacy tasks have no session at all,
                    so neither mode label applies to them. */}
                {(task.sessionMode === 'per_run' || task.sessionId) && (
                  <span
                    className={styles.sessionModeTag}
                    title={t(
                      task.sessionMode === 'per_run'
                        ? 'scheduledTasks.sessionMode.perRun.hint'
                        : 'scheduledTasks.sessionMode.persistent.hint',
                    )}
                  >
                    {task.sessionMode === 'per_run' ? (
                      <MessageSquarePlusIcon aria-hidden="true" />
                    ) : (
                      <MessagesSquareIcon aria-hidden="true" />
                    )}
                    {t(
                      task.sessionMode === 'per_run'
                        ? 'scheduledTasks.sessionMode.perRun'
                        : 'scheduledTasks.sessionMode.persistent',
                    )}
                  </span>
                )}
                {task.nextRunAt != null && (
                  <span
                    className={styles.countdown}
                    data-testid="scheduled-task-next-run"
                    title={t('scheduledTasks.nextRunTooltip', {
                      when: safeLocaleString(task.nextRunAt),
                    })}
                  >
                    <span className={styles.hourglassIcon} aria-hidden="true">
                      <HourglassIcon />
                    </span>
                    {formatCountdown(task.nextRunAt - now, t)}
                  </span>
                )}
                <span className={styles.lastFired}>
                  {describeLastRun(task, t)}
                </span>
                {task.gate && (
                  <span className={styles.lastFired}>
                    {describeGateStatus(task.gateStatus, t)}
                  </span>
                )}
                {task.sessionMode !== 'per_run' &&
                task.sessionId &&
                onOpenSession ? (
                  // The task's bound session IS its run history — open its
                  // transcript. Always shown (empty state included) so the
                  // history is discoverable even before the first run.
                  // タスクに紐付いたセッションこそがその実行履歴 — そのトランスクリプトを開く。
                  // （空の状態も含めて）常に表示し、初回実行前でも履歴の場所が分かるようにする。
                  // 【補足】`task.sessionId!` の `!` は非 null アサーション（条件式で存在確認済み）。
                  <button
                    type="button"
                    className={styles.runsToggle}
                    onClick={() =>
                      onOpenSession(task.sessionId!, ...inWorkspace(task))
                    }
                    title={t('scheduledTasks.viewHistoryHint')}
                  >
                    {task.runs.length > 0
                      ? t('scheduledTasks.viewHistory', {
                          count: task.runs.length,
                        })
                      : t('scheduledTasks.viewHistoryEmpty')}
                  </button>
                ) : (
                  // Per-run tasks link each child session from the inline list.
                  // Unbound tool-created / legacy tasks use the same timestamp
                  // fallback, without links.
                  // 実行ごとに新規セッションを作るタスクは、カード内の一覧から各子セッションへリンクする。
                  // ツールで作られた未紐付けのタスクや旧来のタスクは、同じ時刻一覧のフォールバックを
                  // リンク無しで使う。
                  task.runs.length > 0 && (
                    <button
                      type="button"
                      className={styles.runsToggle}
                      aria-expanded={expandedRunsId === taskKey(task)}
                      onClick={() =>
                        setExpandedRunsId((cur) =>
                          cur === taskKey(task) ? null : taskKey(task),
                        )
                      }
                    >
                      {t('scheduledTasks.runHistory', {
                        count: task.runs.length,
                      })}
                    </button>
                  )
                )}
              </div>

              {expandedRunsId === taskKey(task) && task.runs.length > 0 && (
                <ul className={styles.runsList}>
                  {/* Newest first — the ring is stored oldest-first. */}
                  {[...task.runs].reverse().map((run, idx) => (
                    <li key={`${run.at}-${idx}`} className={styles.runsItem}>
                      {run.sessionId && onOpenSession ? (
                        <button
                          type="button"
                          className={styles.runLink}
                          onClick={() =>
                            onOpenSession(run.sessionId!, ...inWorkspace(task))
                          }
                          title={t('scheduledTasks.openRunSession')}
                        >
                          {describeRun(run, t)}
                        </button>
                      ) : (
                        describeRun(run, t)
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
