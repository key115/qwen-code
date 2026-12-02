/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Part, FunctionCall } from '@google/genai';
import type {
  ResumedSessionData,
  ConversationRecord,
  ChatRecord,
  Config,
  AnyDeclarativeTool,
  ToolResultDisplay,
  SlashCommandRecordPayload,
  AtCommandRecordPayload,
  GoalSnapshotV2,
  GoalStateCause,
  HistoryGap,
} from '@qwen-code/qwen-code-core';
import { getToolResponseDisplayText } from '@qwen-code/qwen-code-core/utils/generateContentResponseUtilities.js';
import { isGoalCheckpointBookkeepingRecord } from '@qwen-code/qwen-code-core/goals/goal-card.js';
import { parseGoalStateRecordPayloadV2 } from '@qwen-code/qwen-code-core/goals/goal-reducer.js';
import { projectUserTranscriptForDisplay } from '@qwen-code/qwen-code-core/utils/transcript-records.js';
import { computeInitialTurnFromHistory } from '@qwen-code/qwen-code-core/services/session-turn-state.js';
import { getRecordRewindId } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type {
  HistoryItem,
  HistoryItemInfo,
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
  InlineImageData,
} from '../types.js';
import { ToolCallStatus, MessageType } from '../types.js';
import { t } from '../../i18n/index.js';
import { isCollapsibleTool } from './tool-group-summary.js';
import {
  formatHistoryGapNotice,
  indexGapsByChild,
} from './history-gap-notice.js';
import { coalesceFindingsHistoryItems } from './findings-coalescing.js';
import { modPromptRow } from '../../services/mod-prompt-frame.js';
import { shouldDisplayGoalStateCause } from './goal-runtime.js';
import {
  collectInlineImages,
  extractInlineContentRuns,
} from './inline-image-parts.js';

// 【補足】このファイルの役割: セッション再開（resume）・ブランチ切替時に、ディスクに保存された
// チャット記録（ChatRecord の配列、JSONL 由来）を TUI 表示用の HistoryItem 配列へ変換する。
// - 主な呼び出し元: packages/cli/src/ui/AppContainer.tsx（起動時の --resume）、
//   packages/cli/src/ui/hooks/useResumeCommand.ts（/resume）、useBranchCommand.ts（ブランチ切替）、
//   packages/cli/src/ui/components/SessionPreview.tsx（config=null のプレビュー表示）、
//   opentui/session-switch.ts・opentui/resume-session.ts（OpenTUI 版）。
// - ツール呼び出し（assistant の functionCall）と結果（tool_result）を tool_group にまとめ、
//   スラッシュコマンド・@ コマンド・Goal 状態・通知・履歴欠落（gap）なども表示項目に復元する。
// - 再開時に古い履歴を折りたたむ（collapse）ポリシーや、プロンプト数カウンタの初期値計算も担う。

/**
 * Extracts text content from a Content object's parts (excluding thought parts).
 *
 * 日本語
 * Content オブジェクトの parts からテキストを抽出する（思考（thought）パートは除く）。
 */
function extractTextFromParts(parts: readonly Part[] | undefined): string {
  if (!parts) return '';

  const textParts: string[] = [];
  for (const part of parts) {
    if ('text' in part && part.text) {
      // Skip thought parts - they have a 'thought' property
      // 思考パートはスキップする（'thought' プロパティを持つ）。
      if (!('thought' in part && part.thought)) {
        textParts.push(part.text);
      }
    }
  }
  return textParts.join('\n');
}

/**
 * Extracts thought text content from a Content object's parts.
 * Thought parts are identified by having `thought: true`.
 *
 * 日本語
 * Content オブジェクトの parts から思考（thought）テキストを抽出する。
 * 思考パートは `thought: true` を持つことで識別される。
 */
function extractThoughtTextFromParts(parts: Part[] | undefined): string {
  if (!parts) return '';

  const thoughtParts: string[] = [];
  for (const part of parts) {
    if ('text' in part && part.text && 'thought' in part && part.thought) {
      thoughtParts.push(part.text);
    }
  }
  return thoughtParts.join('\n');
}

/**
 * Extracts function calls from a Content object's parts.
 *
 * 日本語
 * Content オブジェクトの parts から関数呼び出し（functionCall＝ツール呼び出し要求）を抽出する。
 * 【補足】ID が無い古い記録には `call-<連番>` を、名前が無ければ 'unknown' を補う。
 */
function extractFunctionCalls(
  parts: Part[] | undefined,
): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  if (!parts) return [];

  const calls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
  }> = [];
  for (const part of parts) {
    if ('functionCall' in part && part.functionCall) {
      const fc = part.functionCall as FunctionCall;
      calls.push({
        id: fc.id || `call-${calls.length}`,
        name: fc.name || 'unknown',
        args: (fc.args as Record<string, unknown>) || {},
      });
    }
  }
  return calls;
}

// 【補足】ツールレジストリから名前でツール定義を引く。config が null（プレビュー表示）なら
// undefined を返し、呼び出し側は表示名・説明の生成を省略する。
function getTool(
  config: Config | null,
  name: string,
): AnyDeclarativeTool | undefined {
  if (!config) return undefined;
  const toolRegistry = config.getToolRegistry();
  return toolRegistry.getTool(name);
}

/**
 * Formats a tool description from its name and arguments using actual tool instances.
 * This ensures we get the exact same descriptions as during normal operation.
 *
 * 日本語
 * 実際のツールインスタンスを使い、ツール名と引数からツールの説明文を組み立てる。
 * これにより通常実行時とまったく同じ説明文が得られる。
 */
function formatToolDescription(
  tool: AnyDeclarativeTool,
  args: Record<string, unknown>,
): string {
  try {
    // Create tool invocation instance and get description
    // ツール呼び出し（invocation）インスタンスを生成して説明文を取得する。
    // 【補足】build() は引数検証を行うため、記録された引数が現行スキーマに合わないと例外になる。
    const invocation = tool.build(args);
    return invocation.getDescription();
  } catch {
    // Fallback: use the description arg directly if available
    // フォールバック: 引数に description があればそれをそのまま使う。
    if (typeof args['description'] === 'string') {
      return args['description'];
    }
    return '';
  }
}

/**
 * Restores a HistoryItemWithoutId from the serialized shape stored in
 * SlashCommandRecordPayload.outputHistoryItems.
 *
 * 日本語
 * SlashCommandRecordPayload.outputHistoryItems に保存されたシリアライズ済みの形から
 * HistoryItemWithoutId を復元する。
 * 【補足】JSON 化で文字列/数値になった timestamp を Date に戻し、type が文字列でないものは
 * 不正データとして捨てる（undefined を返す）。
 */
function restoreHistoryItem(raw: unknown): HistoryItemWithoutId | undefined {
  if (!raw || typeof raw !== 'object') {
    return;
  }

  const clone = { ...(raw as Record<string, unknown>) };
  if ('timestamp' in clone) {
    const ts = clone['timestamp'];
    if (typeof ts === 'string' || typeof ts === 'number') {
      clone['timestamp'] = new Date(ts);
    }
  }

  if (typeof clone['type'] !== 'string') {
    return;
  }

  return clone as unknown as HistoryItemWithoutId;
}

/**
 * INFO divider shown at a detected history gap: an earlier segment of the
 * session was physically lost (storage interruption) and could not be
 * recovered. Mirrors the ACP replay notice so both surfaces read the same.
 *
 * 日本語
 * 検出した履歴の欠落（gap）位置に表示する INFO の区切り線。セッションの以前の区間が
 * 物理的に失われ（ストレージの中断など）、復旧できなかったことを示す。
 * ACP の再生（replay）時の通知と同じ文言にし、どちらの画面でも同じ表示になるようにしている。
 */
function createHistoryGapItem(gap: HistoryGap): HistoryItemInfo {
  return {
    type: MessageType.INFO,
    text: formatHistoryGapNotice(gap),
  };
}

/**
 * Converts ChatRecord messages to UI history items for display.
 *
 * This function transforms the raw ChatRecords into a format suitable
 * for the CLI's HistoryItemDisplay component.
 *
 * 日本語
 * ChatRecord のメッセージを、表示用の UI 履歴項目へ変換する。
 * 生の ChatRecord を、CLI の HistoryItemDisplay コンポーネントが扱える形式へ変換する。
 * 【補足】処理の流れ: 記録を先頭から 1 件ずつ見て、
 * 1. gap の開始位置なら区切り線を挿入し、状態をリセット
 * 2. system 記録（goal_state / slash_command / at_command / rewind）を表示項目化
 * 3. user / assistant / tool_result をそれぞれ変換。functionCall はプレースホルダーとして
 *    currentToolGroup に積み、後続の tool_result で結果・状態を埋める
 * 4. 別種の項目が来たら currentToolGroup を tool_group 項目として確定（flush）する
 * 最後に report_findings の再報告を統合（coalesce）して返す。
 *
 * @param conversation The conversation record from a resumed session （再開したセッションの会話記録）
 * @param config The config object for accessing tool registry （ツールレジストリ参照用の設定。null ならプレビューモード）
 * @returns Array of history items for UI display （UI 表示用の履歴項目の配列）
 */
function convertToHistoryItems(
  conversation: ConversationRecord,
  config: Config | null,
  historyGaps?: HistoryGap[],
): HistoryItemWithoutId[] {
  const items: HistoryItemWithoutId[] = [];
  const gapByChildUuid = indexGapsByChild(historyGaps);
  const pendingAtCommands: AtCommandRecordPayload[] = [];
  let atCommandCounter = 0;
  let lastGoalStateSnapshot: GoalSnapshotV2 | undefined;
  let lastGoalStateCause: GoalStateCause | undefined;

  // Track pending tool calls for grouping with results
  // 結果とまとめるため、結果待ちのツール呼び出しを追跡する。
  // 【補足】currentToolGroup は「まだ確定していない tool_group」の中身。
  const pendingToolCalls = new Map<
    string,
    { name: string; args: Record<string, unknown> }
  >();
  let currentToolGroup: Array<{
    callId: string;
    name: string;
    description: string;
    args?: Record<string, unknown>;
    resultDisplay: ToolResultDisplay | undefined;
    visionBridgeNotice?: string;
    detailedDisplay?: string;
    images?: InlineImageData[];
    omittedImageCount?: number;
    status: ToolCallStatus;
    confirmationDetails: undefined;
  }> = [];

  // 【補足】@ コマンド（@file でファイルをプロンプトに添付する機能）の記録から、
  // ファイル読み込みのツール表示行を組み立てる。callId は表示用の連番で、実際の呼び出し ID ではない。
  const buildAtCommandDisplays = (
    payload: AtCommandRecordPayload,
  ): IndividualToolCallDisplay[] => {
    // Error case: single "Read File(s)" with error message
    // エラー時: エラーメッセージ付きの "Read File(s)" を 1 行だけ表示する。
    if (payload.status === 'error') {
      atCommandCounter += 1;
      const filesLabel = payload.filesRead?.length
        ? payload.filesRead.join(', ')
        : 'files';
      return [
        {
          callId: `at-command-${atCommandCounter}`,
          name: 'Read File(s)',
          description: 'Error attempting to read files',
          status: ToolCallStatus.Error,
          resultDisplay:
            payload.message || `Error reading files (${filesLabel})`,
          confirmationDetails: undefined,
        },
      ];
    }

    // Success case: individual tool calls for each file
    // 成功時: ファイルごとに個別のツール呼び出し行を作る（ファイル一覧が無ければ汎用の 1 行）。
    // 【補足】末尾が '/' のパスはディレクトリとして扱う。
    if (!payload.filesRead?.length) {
      atCommandCounter += 1;
      return [
        {
          callId: `at-command-${atCommandCounter}`,
          name: 'Read File',
          description: 'Read File(s)',
          status: ToolCallStatus.Success,
          resultDisplay: undefined,
          confirmationDetails: undefined,
        },
      ];
    }

    return payload.filesRead.map((filePath) => {
      atCommandCounter += 1;
      const isDir = filePath.endsWith('/');
      return {
        callId: `at-command-${atCommandCounter}`,
        name: isDir ? 'Read Directory' : 'Read File',
        description: isDir
          ? `Read directory ${path.basename(filePath)}`
          : `Read file ${path.basename(filePath)}`,
        status: ToolCallStatus.Success,
        resultDisplay: undefined,
        confirmationDetails: undefined,
      };
    });
  };

  // 【補足】promptId があればそれを、無い記録では getRecordRewindId() の値を、/rewind で
  // 巻き戻し先のターンを特定するための ID として user 項目に付ける。
  for (const record of conversation.messages) {
    const promptId =
      typeof record.promptId === 'string' && record.promptId.length > 0
        ? record.promptId
        : undefined;
    const rewindId = promptId ? undefined : getRecordRewindId(record);
    // A detected history gap begins at this record — surface a visible divider
    // so the surviving turns below are not read as contiguous across the lost
    // segment. Flush any pending tool group first so the divider is not
    // swallowed into it.
    //
    // 日本語
    // 検出された履歴の欠落はこの記録から始まる。目に見える区切り線を表示し、下に残ったターンが
    // 失われた区間をまたいで連続していると誤読されないようにする。区切り線が tool_group に
    // 飲み込まれないよう、先に保留中の tool_group を確定（flush）する。
    const gap = gapByChildUuid.get(record.uuid);
    if (gap) {
      if (currentToolGroup.length > 0) {
        items.push({ type: 'tool_group', tools: [...currentToolGroup] });
        currentToolGroup = [];
      }
      // Reset pending @-command state and the Goal card baseline at the
      // boundary as well: the divider means the records below begin a fresh
      // reachable island, so an unconsumed pre-gap at_command must never be
      // shift()-paired with the post-gap user turn (which would attach @file
      // reads to a turn the user never wrote them on), and a pre-gap Goal
      // snapshot must not suppress a post-gap lifecycle card that happens to
      // be shape-equal to it (e.g. resume after a gap-swallowed pause). Today
      // reconstructHistory truncates to the tail, so the at-command buffer is
      // already empty here; this keeps the invariant if that ever changes.
      //
      // 日本語
      // 境界では、保留中の @ コマンド状態と Goal カードの基準値もリセットする。区切り線は
      // 「下の記録が新しい到達可能な島（island）の始まり」を意味するので、未消費の gap 前の
      // at_command が gap 後の user ターンと shift() で対にされてはならない（ユーザーが書いて
      // いないターンに @file の読み込みが付いてしまう）。また gap 前の Goal スナップショットが、
      // たまたま同じ形の gap 後のライフサイクルカード（例: gap に飲まれた一時停止の後の再開）を
      // 抑制してもいけない。現状 reconstructHistory は末尾の区間だけに切り詰めるので、ここでは
      // at-command バッファは既に空だが、将来それが変わっても不変条件を保てるようにしている。
      pendingAtCommands.length = 0;
      lastGoalStateSnapshot = undefined;
      lastGoalStateCause = undefined;
      items.push(createHistoryGapItem(gap));
    }

    // 【補足】system 記録の処理。goal_state は「帳簿上だけの更新（チェックポイント記録）」や
    // 表示対象外の原因（cause）を除いてカード表示する。前回のスナップショット/原因は比較用に保持。
    if (record.type === 'system') {
      if (record.subtype === 'goal_state') {
        const payload = parseGoalStateRecordPayloadV2(record.systemPayload);
        if (payload) {
          const bookkeepingOnly = isGoalCheckpointBookkeepingRecord({
            cause: payload.cause,
            previousCause: lastGoalStateCause,
            previous: lastGoalStateSnapshot,
            next: payload.snapshot,
          });
          lastGoalStateCause = payload.cause;
          lastGoalStateSnapshot = payload.snapshot;
          if (shouldDisplayGoalStateCause(payload.cause) && !bookkeepingOnly) {
            if (currentToolGroup.length > 0) {
              items.push({ type: 'tool_group', tools: [...currentToolGroup] });
              currentToolGroup = [];
            }
            items.push({
              type: 'goal_state',
              snapshot: payload.snapshot,
              cause: payload.cause,
            });
          }
        }
        continue;
      }
      if (record.subtype === 'slash_command') {
        // Flush any pending tool group to avoid mixing contexts.
        // 文脈が混ざらないよう、保留中の tool_group を確定する。
        // 【補足】スラッシュコマンドは invocation（入力したコマンド文字列を user 行として表示。
        // hiddenInvocation なら非表示）と result（コマンドが出力した履歴項目を復元）の 2 段階で記録される。
        if (currentToolGroup.length > 0) {
          items.push({
            type: 'tool_group',
            tools: [...currentToolGroup],
          });
          currentToolGroup = [];
        }
        const payload = record.systemPayload as
          | SlashCommandRecordPayload
          | undefined;
        if (!payload) continue;
        if (
          payload.phase === 'invocation' &&
          payload.rawCommand &&
          !payload.hiddenInvocation
        ) {
          const sentToModel =
            typeof payload.sentToModel === 'boolean'
              ? payload.sentToModel
              : undefined;
          items.push({
            type: 'user',
            text: payload.rawCommand,
            ...(promptId ? { promptId } : {}),
            ...(sentToModel === undefined ? {} : { sentToModel }),
          });
        }
        if (payload.phase === 'result') {
          const outputs = payload.outputHistoryItems ?? [];
          for (const raw of outputs) {
            const restored = restoreHistoryItem(raw);
            if (restored) {
              items.push(restored);
            }
          }
        }
      }
      if (record.subtype === 'at_command') {
        const payload = record.systemPayload as
          | AtCommandRecordPayload
          | undefined;
        if (!payload) continue;
        // 【補足】@ コマンドの記録は直後の user 記録と対にして表示するため、いったんキューに積む。
        pendingAtCommands.push(payload);
      }
      if (record.subtype === 'rewind') {
        items.push({ type: 'info', text: 'Conversation rewound.' });
      }
      continue;
    }
    switch (record.type) {
      case 'user': {
        if (record.subtype === 'goal_runtime') break;
        // Restore notification items (background agent completions and cron fires)
        // 通知項目（バックグラウンドエージェントの完了や cron の発火）を復元する。
        if (record.subtype === 'notification' || record.subtype === 'cron') {
          const payload = record.systemPayload as
            | { displayText?: string }
            | undefined;
          const fallback =
            record.subtype === 'cron'
              ? 'Cron job fired'
              : 'Background agent completed';
          const text =
            payload?.displayText ||
            extractTextFromParts(record.message?.parts as Part[]) ||
            fallback;
          items.push({ type: 'notification', text });
          break;
        }
        // Session multi-agent records: `message` holds the model envelope,
        // so restore the authored display text instead.
        // TODO(multi-agent): the TUI has no authored-message item; an agent
        // reply restores as a notification line prefixed with its name.
        //
        // 日本語
        // セッションのマルチエージェント記録: `message` にはモデル向けの封筒（envelope）が
        // 入っているので、代わりに作成者が書いた表示用テキストを復元する。
        // TODO(multi-agent): TUI には「作成者付きメッセージ」の項目が無いため、エージェントの
        // 返信は名前を先頭に付けた通知行として復元される。
        if (
          record.subtype === 'agent_mention' ||
          record.subtype === 'agent_message'
        ) {
          const payload = record.systemPayload as
            | { displayText?: string; author?: { name?: string } }
            | undefined;
          const text = payload?.displayText;
          if (text) {
            if (record.subtype === 'agent_mention' && !payload?.author) {
              items.push({ type: MessageType.USER, text, sentToModel: false });
            } else {
              const name = payload?.author?.name ?? record.agentName;
              items.push({
                type: 'notification',
                text: name ? `${name}: ${text}` : text,
              });
            }
          }
          break;
        }
        // A Mod's own prompt restores as the row the terminal showed for it.
        // Mod 自身が送ったプロンプトは、ターミナルが表示していた行の形で復元する。
        if (record.provenance === 'mod_prompt') {
          const payload = record.systemPayload as { mod?: string } | undefined;
          const text =
            projectUserTranscriptForDisplay(record).displayText ||
            extractTextFromParts(record.message?.parts as Part[]);
          if (text) {
            if (currentToolGroup.length > 0) {
              items.push({ type: 'tool_group', tools: [...currentToolGroup] });
              currentToolGroup = [];
            }
            items.push({
              type: 'notification',
              text: modPromptRow(payload?.mod ?? 'unknown', text),
            });
          }
          break;
        }
        // 【補足】ターン途中にユーザーが送ったメッセージは sentToModel: false の user 行として表示する
        // （ターン境界として扱わず、折りたたみ境界などの数え方から外すため）。
        if (record.subtype === 'mid_turn_user_message') {
          const payload = record.systemPayload as
            | { displayText?: string; attachmentReferences?: unknown[] }
            | undefined;
          const hasAttachmentReferences =
            Array.isArray(payload?.attachmentReferences) &&
            payload.attachmentReferences.length > 0;
          const text =
            payload?.displayText ||
            (hasAttachmentReferences
              ? '[User message with attachments]'
              : extractTextFromParts(record.message?.parts as Part[]));
          if (text) {
            items.push({ type: MessageType.USER, text, sentToModel: false });
          }
          break;
        }
        if (pendingAtCommands.length > 0) {
          // Flush any pending tool group before user message
          // user メッセージの前に保留中の tool_group を確定する。
          if (currentToolGroup.length > 0) {
            items.push({
              type: 'tool_group',
              tools: [...currentToolGroup],
            });
            currentToolGroup = [];
          }

          // 【補足】キュー先頭の @ コマンドをこの user 記録と対にし、ユーザーが実際に入力した
          // テキスト（userText）と、その下にファイル読み込みの tool_group を表示する。
          // `!` は非 null アサーション（length > 0 を確認済みなので undefined にならない）。
          const payload = pendingAtCommands.shift()!;
          const projection = projectUserTranscriptForDisplay(record);
          const text =
            payload.userText ||
            (projection.displayText ?? extractTextFromParts(projection.parts));
          if (text) {
            items.push({
              type: 'user',
              text,
              ...(promptId ? { promptId } : {}),
              ...(rewindId ? { rewindId } : {}),
            });
          }

          const toolDisplays = buildAtCommandDisplays(payload);
          if (toolDisplays.length > 0) {
            items.push({
              type: 'tool_group',
              tools: toolDisplays,
            });
          }
          break;
        }
        // Flush any pending tool group before user message
        // user メッセージの前に保留中の tool_group を確定する。
        // 【補足】通常の user 記録。添付参照だけで本文が無い場合はプレースホルダー文字列を表示する。
        if (currentToolGroup.length > 0) {
          items.push({
            type: 'tool_group',
            tools: [...currentToolGroup],
          });
          currentToolGroup = [];
        }

        const projection = projectUserTranscriptForDisplay(record);
        const payload = record.systemPayload as
          | { attachmentReferences?: unknown[] }
          | undefined;
        const hasAttachmentReferences =
          Array.isArray(payload?.attachmentReferences) &&
          payload.attachmentReferences.length > 0;
        const text =
          projection.displayText ||
          (hasAttachmentReferences
            ? '[User message with attachments]'
            : extractTextFromParts(projection.parts));
        if (text) {
          items.push({
            type: 'user',
            text,
            ...(promptId ? { promptId } : {}),
            ...(rewindId ? { rewindId } : {}),
          });
        }
        break;
      }

      case 'assistant': {
        const parts = record.message?.parts as Part[] | undefined;

        // The interactive TUI treats thinking as transient live state, so
        // resumed history should not reintroduce thought rows into scrollback.
        // With no config (standalone picker preview), keep showing thoughts
        // verbatim because there is no live loading area in that view.
        //
        // 日本語
        // 対話型 TUI は思考（thinking）を一時的なライブ状態として扱うので、再開した履歴で
        // 思考の行をスクロールバックに再び持ち込むべきではない。config が無い場合（単独の
        // ピッカーのプレビュー）は、その画面にライブのローディング領域が無いため思考をそのまま表示する。
        const thoughtText = !config ? extractThoughtTextFromParts(parts) : '';

        // 【補足】テキストとインライン画像を出現順の「ラン（run）」に分割する。
        // 先頭のランは 'gemini'、2 個目以降は続き扱いの 'gemini_content' 項目にする。
        const displayRuns = extractInlineContentRuns(parts, '\n');

        // Extract function calls
        // 関数呼び出しを抽出する。
        const functionCalls = extractFunctionCalls(parts);

        // If there's thought content, add it as a gemini_thought message
        // 思考内容があれば gemini_thought メッセージとして追加する。
        if (thoughtText) {
          // Flush any pending tool group before thought
          // 思考の前に保留中の tool_group を確定する。
          if (currentToolGroup.length > 0) {
            items.push({
              type: 'tool_group',
              tools: [...currentToolGroup],
            });
            currentToolGroup = [];
          }
          items.push({ type: 'gemini_thought', text: thoughtText });
        }

        if (displayRuns.length > 0) {
          // Flush any pending tool group before assistant output.
          // アシスタントの出力の前に保留中の tool_group を確定する。
          if (currentToolGroup.length > 0) {
            items.push({
              type: 'tool_group',
              tools: [...currentToolGroup],
            });
            currentToolGroup = [];
          }
          for (const [index, run] of displayRuns.entries()) {
            const type = index === 0 ? 'gemini' : 'gemini_content';
            const timestamp =
              index === 0
                ? { timestamp: new Date(record.timestamp).getTime() }
                : {};
            if (run.kind === 'text') {
              items.push({ type, text: run.text, ...timestamp });
            } else if (run.kind === 'image') {
              items.push({
                type,
                text: '',
                images: [run.image],
                ...timestamp,
              });
            } else {
              items.push({
                type,
                text: '',
                omittedImageCount: run.count,
                ...timestamp,
              });
            }
          }
        }

        // Track function calls for pairing with results
        // 結果と対にするため、関数呼び出しを追跡する。
        for (const fc of functionCalls) {
          const tool = getTool(config, fc.name);

          pendingToolCalls.set(fc.id, { name: fc.name, args: fc.args });

          // Add placeholder tool call to current group
          // 現在のグループにプレースホルダーのツール呼び出しを追加する。
          currentToolGroup.push({
            callId: fc.id,
            name: tool?.displayName || fc.name,
            description: tool ? formatToolDescription(tool, fc.args) : '',
            // Rendered inline only when `ui.showToolCallArgs` is on, so a
            // resumed session shows the same args row as a live one.
            // （`ui.showToolCallArgs` が有効な時だけインライン表示される。再開したセッションでも
            // ライブ時と同じ引数行を表示するために保持する。）
            args: fc.args,
            resultDisplay: undefined,
            // Without a recorded result, completion cannot be established.
            // 記録された結果が無ければ完了を確認できないので、初期値はエラー扱い。
            // 【補足】後続の tool_result 記録があればそこで Success/Canceled 等に上書きされる。
            status: ToolCallStatus.Error,
            confirmationDetails: undefined,
          });
        }
        break;
      }

      case 'tool_result': {
        // Update the corresponding tool call in the current group
        // 現在のグループ内の対応するツール呼び出しを更新する。
        if (record.toolCallResult) {
          const callId = record.toolCallResult.callId;
          const toolCall = currentToolGroup.find((t) => t.callId === callId);
          if (toolCall) {
            const responseParts =
              (record.toolCallResult.responseParts as Part[] | undefined) ??
              (record.message?.parts as Part[] | undefined);
            // Preserve the resultDisplay as-is - it can be a string or structured object
            // resultDisplay はそのまま保持する（文字列の場合も構造化オブジェクトの場合もある）。
            const rawDisplay = record.toolCallResult.resultDisplay;
            toolCall.resultDisplay = rawDisplay;
            if (record.toolCallResult.visionBridgeNotice !== undefined) {
              toolCall.visionBridgeNotice =
                record.toolCallResult.visionBridgeNotice;
            }
            // Check if status exists and use it
            // status があればそれを使う（'error'→Error、'cancelled'→Canceled、それ以外→Success）。
            const rawStatus = (
              record.toolCallResult as Record<string, unknown>
            )['status'] as string | undefined;
            toolCall.status =
              rawStatus === 'error'
                ? ToolCallStatus.Error
                : rawStatus === 'cancelled'
                  ? ToolCallStatus.Canceled
                  : ToolCallStatus.Success;
            const { images, omittedImageCount } =
              collectInlineImages(responseParts);
            if (images.length > 0) {
              toolCall.images = images;
            }
            if (omittedImageCount > 0) {
              toolCall.omittedImageCount = omittedImageCount;
            }
            // Full detail for the Ctrl+O transcript (§4.9): the complete
            // functionResponse parts are persisted on the tool_result record
            // (only resultDisplay is sanitized), so resume yields full detail
            // too. Fall back to message.parts for older records. Only derive it
            // for SUCCESS + collapsible (read/search/list) tools, mirroring the
            // live path's gate in useReactToolScheduler — the renderer's
            // `usingDetailedDisplay` only consumes it for collapsible tools, so
            // extracting it for edit/write/command/agent calls would store a
            // large (~25K char) string the transcript never reads. Errored /
            // cancelled tools are excluded so raw output never surfaces.
            //
            // 日本語
            // Ctrl+O のトランスクリプト用の完全な詳細（§4.9）: 完全な functionResponse の parts は
            // tool_result 記録に永続化されている（サニタイズされるのは resultDisplay のみ）ため、
            // 再開時も完全な詳細が得られる。古い記録では message.parts にフォールバックする。
            // これを導出するのは SUCCESS かつ折りたたみ可能（read/search/list）なツールだけで、
            // ライブ経路の useReactToolScheduler の判定と揃えている。レンダラーの
            // `usingDetailedDisplay` は折りたたみ可能なツールでしか使わないので、
            // edit/write/command/agent の呼び出しで抽出すると、トランスクリプトが一度も読まない
            // 大きな文字列（約 25K 文字）を保持することになる。エラー/キャンセルされたツールは
            // 生の出力が表に出ないよう除外する。
            if (
              toolCall.status === ToolCallStatus.Success &&
              isCollapsibleTool(toolCall.name)
            ) {
              toolCall.detailedDisplay =
                getToolResponseDisplayText(responseParts);
            }
          }
          pendingToolCalls.delete(callId || '');
        }
        break;
      }

      default:
        // Skip unknown record types
        // 未知の記録種別はスキップする。
        break;
    }
  }

  // 【補足】対になる user 記録が見つからなかった @ コマンド（例: 記録途中で終了した）を
  // 単独で表示する。
  if (pendingAtCommands.length > 0) {
    for (const payload of pendingAtCommands) {
      // Flush any pending tool group before standalone @-command
      // 単独の @ コマンドの前に保留中の tool_group を確定する。
      if (currentToolGroup.length > 0) {
        items.push({
          type: 'tool_group',
          tools: [...currentToolGroup],
        });
        currentToolGroup = [];
      }

      const text = payload.userText;
      if (text) {
        items.push({ type: 'user', text });
      }
      const toolDisplays = buildAtCommandDisplays(payload);
      if (toolDisplays.length > 0) {
        items.push({
          type: 'tool_group',
          tools: toolDisplays,
        });
      }
    }
  }

  // Flush any remaining tool group
  // 残っている tool_group を確定する。
  if (currentToolGroup.length > 0) {
    items.push({
      type: 'tool_group',
      tools: currentToolGroup,
    });
  }

  // A report_findings re-report REPLACES the earlier list — restored
  // transcripts collapse the superseded displays so the initial report and
  // its outcome re-report do not render two checklists at once.
  //
  // 日本語
  // report_findings の再報告は以前のリストを「置き換える」。復元したトランスクリプトでは
  // 置き換えられた表示を畳み込み、最初の報告と結果の再報告で 2 つのチェックリストが
  // 同時に描画されないようにする。
  return coalesceFindingsHistoryItems(items);
}

/**
 * Builds the complete UI history items for a resumed session.
 *
 * This function takes the resumed session data, converts it to UI history format,
 * and assigns unique IDs to each item for use with loadHistory.
 *
 * 日本語
 * 再開したセッションの完全な UI 履歴項目を構築する。
 * 再開したセッションデータを UI 履歴形式に変換し、loadHistory で使うため各項目に一意の ID を割り当てる。
 * 【補足】ID は baseTimestamp + 連番。主な呼び出し元は AppContainer.tsx・useResumeCommand.ts・
 * useBranchCommand.ts と SessionPreview.tsx（config=null）。
 *
 * @param sessionData The resumed session data from SessionService （SessionService から得た再開セッションデータ）
 * @param config The config object for accessing tool registry. Pass `null`
 *   to render in "preview" mode (no tool metadata lookup, thoughts shown
 *   verbatim) — used by the standalone resume picker that runs before
 *   `loadCliConfig`.
 *   （ツールレジストリ参照用の設定。`null` を渡すと「プレビュー」モード（ツールのメタデータを
 *   引かず、思考をそのまま表示）になる。`loadCliConfig` より前に動く単独の再開ピッカーで使う。）
 * @param baseTimestamp Base timestamp for generating unique IDs （一意な ID を生成するための基準タイムスタンプ）
 * @returns Array of HistoryItem with proper IDs （適切な ID を付けた HistoryItem の配列）
 */
export function buildResumedHistoryItems(
  sessionData: Pick<ResumedSessionData, 'conversation' | 'historyGaps'>,
  config: Config | null,
  baseTimestamp: number = Date.now(),
): HistoryItem[] {
  const items: HistoryItem[] = [];
  let idCounter = 1;

  const getNextId = (): number => baseTimestamp + idCounter++;

  // Convert conversation directly to history items
  // 会話を直接、履歴項目に変換する。
  const historyItems = convertToHistoryItems(
    sessionData.conversation,
    config,
    sessionData.historyGaps,
  );
  for (const item of historyItems) {
    items.push({
      ...item,
      id: getNextId(),
    } as HistoryItem);
  }

  return items;
}

/**
 * Applies the quiet-restore display policy to resumed history items.
 * Marks each item with `display.suppressOnRestore` so the rendering layer
 * skips them while the canonical history (used by /rewind turn mapping) is preserved.
 *
 * 日本語
 * 再開した履歴項目に「静かな復元（quiet-restore）」の表示ポリシーを適用する。
 * 各項目に `display.suppressOnRestore` を付け、描画層はそれらを描かずにスキップするが、
 * 正規の履歴（/rewind のターン対応付けで使う）は保持される。
 */
function applyResumeDisplayPolicy(items: HistoryItem[]): HistoryItem[] {
  return items.map((item) => ({
    ...item,
    display: { ...item.display, suppressOnRestore: true },
  }));
}

/**
 * Creates the summary INFO item shown when resume-time collapse suppresses
 * the transcript display.
 *
 * 日本語
 * 再開時の折りたたみでトランスクリプト表示を抑制したときに表示する、要約の INFO 項目を作る。
 * 【補足】文言は t() で国際化（i18n）される。`/history expand-now` で展開できることを案内する。
 */
function createHistoryCollapseSummaryItem(
  messageCount: number,
): HistoryItemInfo & { display: { kind: 'collapse-summary' } } {
  const n = String(messageCount);
  return {
    type: MessageType.INFO,
    text: t(
      'History collapsed: {{n}} messages hidden. Use /history expand-now to show.',
      { n },
    ),
    display: { kind: 'collapse-summary' },
  };
}

/**
 * Strips the suppressOnRestore flag from a history item's display property.
 * Used when rewinding into collapsed history to ensure rewound items remain visible.
 *
 * 日本語
 * 履歴項目の display プロパティから suppressOnRestore フラグを取り除く。
 * 折りたたまれた履歴の中へ巻き戻す（rewind）際、巻き戻した項目が見えるままになるようにするため使う。
 * 【補足】`const { suppressOnRestore: _, ...rest } = ...` は分割代入（destructuring）で
 * 特定プロパティだけを除いた残りを rest に集める TypeScript/JS の書き方。display が空になれば
 * undefined にする。ジェネリクス `T extends Pick<HistoryItem, 'display'>` で入力と同じ型を返す。
 */
export function stripSuppressOnRestore<T extends Pick<HistoryItem, 'display'>>(
  item: T,
): T {
  if (!item.display?.suppressOnRestore) return item;
  const { suppressOnRestore: _, ...rest } = item.display;
  return {
    ...item,
    display: Object.keys(rest).length > 0 ? rest : undefined,
  };
}

/**
 * Counts the resumed user turns that the visible Prompts statistic tracks.
 * Mirrors the live counter, which advances only for UserQuery / Cron /
 * Teammate sends: background and agent records are `type: 'user'` but never a
 * real user prompt, so counting them would inflate the statistic on resume
 * (the exact inflation the promptCount/userPromptCount split prevents). Cold
 * background notifications are excluded, but a Teammate turn records as
 * `subtype: 'notification'` with `teammateTurn: true` and stays counted
 * (R15-1/R17-1); cron records stay counted too.
 *
 * 日本語
 * 画面に表示される Prompts 統計が数える、再開したユーザーターンの数を数える。
 * ライブのカウンタは UserQuery / Cron / Teammate の送信でのみ進むので、それに合わせる。
 * バックグラウンドやエージェントの記録は `type: 'user'` だが本当のユーザープロンプトでは
 * ないため、数えると再開時に統計が膨らむ（promptCount/userPromptCount の分離が防いでいる
 * まさにその膨張）。コールドなバックグラウンド通知は除外するが、Teammate のターンは
 * `subtype: 'notification'` かつ `teammateTurn: true` で記録され、数えたままにする
 * （R15-1/R17-1）。cron の記録も数えたままにする。
 */
export function computeResumedUserTurnCount(
  records: readonly ChatRecord[],
): number {
  return records.filter(
    (m) =>
      m.type === 'user' &&
      m.subtype !== 'mid_turn_user_message' &&
      m.subtype !== 'realtime_message' &&
      m.subtype !== 'goal_runtime' &&
      m.subtype !== 'agent_mention' &&
      m.subtype !== 'agent_message' &&
      (m.subtype !== 'notification' || m.teammateTurn === true),
  ).length;
}

/** Seeds a resumed prompt counter past both recorded turns and claimed ids. （再開時のプロンプトカウンタの初期値を、記録済みターン数と使用済み ID の両方より先に設定する） */
// 【補足】記録内の最大ターン番号 + 1 とユーザーターン数の大きい方を返し、再開後に新しく
// 振る promptId が既存のものと衝突しないようにする。AppContainer.tsx・useResumeCommand.ts・
// useBranchCommand.ts から呼ばれる。
export function computeResumedPromptCountSeed(
  records: readonly ChatRecord[],
  sessionId: string,
): number {
  if (records.length === 0) {
    return 0;
  }
  return Math.max(
    computeResumedUserTurnCount(records),
    computeInitialTurnFromHistory(records, sessionId) + 1,
  );
}

/**
 * Removes collapse-summary items and strips suppressOnRestore from the rest.
 * Shared between the rewind path and the expand-now command.
 *
 * 日本語
 * collapse-summary 項目を取り除き、残りの項目から suppressOnRestore を外す。
 * 巻き戻し（rewind）の処理と expand-now コマンドで共有する。
 */
export function expandCollapsedHistory(items: HistoryItem[]): HistoryItem[] {
  return items
    .filter((item) => item.display?.kind !== 'collapse-summary')
    .map(stripSuppressOnRestore);
}

/**
 * Helper to apply the collapse policy and append the summary item if needed.
 *
 * 日本語
 * 折りたたみポリシーを適用し、必要なら要約項目を末尾に追加するヘルパー。
 * 【補足】collapseOnResume が false なら何もせずそのまま返す。collapsePreviewCount の意味:
 * - -1: 折りたたまない（全表示）
 * - 0（既定）: 全項目を折りたたむ
 * - N > 0: 末尾から数えて N 個目のユーザーターン（sentToModel !== false のもの）より前を折りたたむ。
 *   ユーザーターンが N 未満なら何も隠さない（boundary=0）。
 * 隠した項目には suppressOnRestore を付け、隠した件数を示す要約項目を ID=末尾 ID+1 で追加する。
 */
export function applyCollapsePolicyAndSummary(
  rawItems: HistoryItem[],
  collapseOnResume: boolean,
  collapsePreviewCount: number = 0,
): HistoryItem[] {
  if (!collapseOnResume) return rawItems;
  if (collapsePreviewCount === -1) return rawItems;

  let boundary = rawItems.length;
  if (collapsePreviewCount > 0) {
    let userTurnCount = 0;
    for (let i = rawItems.length - 1; i >= 0; i--) {
      const item = rawItems[i];
      if (item.type === MessageType.USER && item.sentToModel !== false) {
        userTurnCount++;
        if (userTurnCount === collapsePreviewCount) {
          boundary = i;
          break;
        }
      }
    }
    if (userTurnCount < collapsePreviewCount) {
      boundary = 0;
    }
  }

  const hiddenItems = applyResumeDisplayPolicy(rawItems.slice(0, boundary));
  const visibleItems = rawItems.slice(boundary);
  const uiHistoryItems = [...hiddenItems, ...visibleItems];

  if (boundary > 0) {
    const nextId = rawItems[rawItems.length - 1].id + 1;
    return [
      ...uiHistoryItems,
      { id: nextId, ...createHistoryCollapseSummaryItem(boundary) },
    ];
  }

  return uiHistoryItems;
}
