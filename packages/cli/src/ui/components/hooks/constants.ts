/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック管理ダイアログ（`/hooks`）で表示する、フックイベントごとの静的な説明データ集。
// - 終了コード（exit code）の意味、一覧用の短い説明、詳細画面用の説明（フックコマンドへ渡される JSON 入力の内容）、
//   設定元（User / Project など）の表示名、表示対象イベントの一覧、マッチャー対応可否の判定を提供する。
// - 主な利用元: HooksManagementDialog.tsx（createEmptyHookEventInfo / DISPLAY_HOOK_EVENTS / supportsMatchers）、
//   HookConfigDetailStep.tsx・sourceLabels.ts（getTranslatedSourceDisplayMap）。index.ts から再エクスポートもされる。
// - 文言はすべて t() で翻訳される。関数として定義しているのは、呼び出し時点の言語設定で訳を得るため
//   （モジュール読み込み時に定数化すると言語切替が反映されない）。
import {
  HooksConfigSource,
  HookEventName,
  hookEventSupportsMatcher,
} from '@qwen-code/qwen-code-core';
import type { HookExitCode, HookEventDisplayInfo } from './types.js';
import { t } from '../../../i18n/index.js';

/**
 * Exit code descriptions for different hook types
 *
 * 日本語
 * フックの種類（イベント）ごとの終了コードの説明。
 * 【補足】command フックのプロセス終了コードによって挙動が変わる。一般に 0=成功、2=ブロック（stderr をモデルに渡す等）、
 * それ以外（'Other'）=非ブロッキングのエラー（stderr をユーザーにだけ表示）。未定義のイベントは空配列を返す。
 * `[HookEventName.Stop]: ...` のような `[式]: 値` は計算されたプロパティ名（computed property）で、enum の値をキーにしている。
 */
export function getHookExitCodes(eventName: string): HookExitCode[] {
  const exitCodesMap: Record<string, HookExitCode[]> = {
    [HookEventName.Stop]: [
      { code: 0, description: t('stdout/stderr not shown') },
      {
        code: 2,
        description: t('show stderr to model and continue conversation'),
      },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.PreToolUse]: [
      { code: 0, description: t('stdout/stderr not shown') },
      { code: 2, description: t('show stderr to model and block tool call') },
      {
        code: 'Other',
        description: t('show stderr to user only but continue with tool call'),
      },
    ],
    [HookEventName.PostToolUse]: [
      { code: 0, description: t('stdout shown in transcript mode (ctrl+o)') },
      { code: 2, description: t('show stderr to model immediately') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.PostToolUseFailure]: [
      { code: 0, description: t('stdout shown in transcript mode (ctrl+o)') },
      { code: 2, description: t('show stderr to model immediately') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.PostToolBatch]: [
      { code: 0, description: t('stdout shown in transcript mode (ctrl+o)') },
      { code: 2, description: t('show stderr to model immediately') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.MessageDisplay]: [
      {
        code: 0,
        description: t('fire-and-forget; exit status is ignored'),
      },
      {
        code: 'Other',
        description: t('fire-and-forget; exit status is ignored'),
      },
    ],
    [HookEventName.Notification]: [
      { code: 0, description: t('stdout/stderr not shown') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.InstructionsLoaded]: [
      { code: 0, description: t('stdout/stderr not shown') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.FileChanged]: [
      { code: 0, description: t('use watchPaths if provided') },
      {
        code: 'Other',
        description: t('file change is already complete; cannot block it'),
      },
    ],
    [HookEventName.UserPromptSubmit]: [
      { code: 0, description: t('stdout shown to Qwen') },
      {
        code: 2,
        description: t(
          'block processing, erase original prompt, and show stderr to user only',
        ),
      },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.UserPromptExpansion]: [
      { code: 0, description: t('stdout shown to Qwen') },
      {
        code: 2,
        description: t(
          'block expanded prompt submission and show stderr to user only',
        ),
      },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.SessionStart]: [
      { code: 0, description: t('stdout shown to Qwen') },
      {
        code: 'Other',
        description: t('show stderr to user only (blocking errors ignored)'),
      },
    ],
    [HookEventName.SessionEnd]: [
      { code: 0, description: t('command completes successfully') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.SessionDelete]: [
      { code: 0, description: t('fire-and-forget; exit status is ignored') },
      {
        code: 'Other',
        description: t('fire-and-forget; exit status is ignored'),
      },
    ],
    [HookEventName.SubagentStart]: [
      { code: 0, description: t('stdout shown to subagent') },
      {
        code: 'Other',
        description: t('show stderr to user only (blocking errors ignored)'),
      },
    ],
    [HookEventName.SubagentStop]: [
      { code: 0, description: t('stdout/stderr not shown') },
      {
        code: 2,
        description: t('show stderr to subagent and continue having it run'),
      },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.PreCompact]: [
      {
        code: 0,
        description: t('stdout appended as custom compact instructions'),
      },
      { code: 2, description: t('block compaction') },
      {
        code: 'Other',
        description: t('show stderr to user only but continue with compaction'),
      },
    ],
    [HookEventName.PostCompact]: [
      { code: 0, description: t('stdout/stderr not shown') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.StopFailure]: [
      {
        code: 0,
        description: t('fire-and-forget; exit status is ignored'),
      },
      {
        code: 'Other',
        description: t('fire-and-forget; exit status is ignored'),
      },
    ],
    [HookEventName.PermissionRequest]: [
      { code: 0, description: t('use hook decision if provided') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.PermissionDenied]: [
      { code: 0, description: t('stdout/stderr not shown') },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.TodoCreated]: [
      { code: 0, description: t('allow todo creation') },
      {
        code: 2,
        description: t('block todo creation and show reason to model'),
      },
      { code: 'Other', description: t('show stderr to user only') },
    ],
    [HookEventName.TodoCompleted]: [
      { code: 0, description: t('allow todo completion') },
      {
        code: 2,
        description: t('block todo completion and show reason to model'),
      },
      { code: 'Other', description: t('show stderr to user only') },
    ],
  };
  return exitCodesMap[eventName] || [];
}

/**
 * Short one-line description for hooks list view
 *
 * 日本語
 * フック一覧画面（HooksListStep.tsx）に表示する 1 行の短い説明（そのイベントがいつ発火するか）。
 */
export function getHookShortDescription(eventName: string): string {
  const descriptions: Record<string, string> = {
    [HookEventName.PreToolUse]: t('Before tool execution'),
    [HookEventName.PostToolUse]: t('After tool execution'),
    [HookEventName.PostToolUseFailure]: t('After tool execution fails'),
    [HookEventName.PostToolBatch]: t('After all tool calls in a batch resolve'),
    [HookEventName.Notification]: t('When notifications are sent'),
    [HookEventName.InstructionsLoaded]: t('When instruction files are loaded'),
    [HookEventName.FileChanged]: t('When a watched file changes'),
    [HookEventName.UserPromptSubmit]: t('When the user submits a prompt'),
    [HookEventName.UserPromptExpansion]: t(
      'When a slash command expands into a prompt',
    ),
    [HookEventName.SessionStart]: t('When a new session is started'),
    [HookEventName.MessageDisplay]: t(
      'Repeatedly, as the assistant reply streams',
    ),
    [HookEventName.Stop]: t('Right before Qwen Code concludes its response'),
    [HookEventName.SubagentStart]: t(
      'When a subagent (Agent tool call) is started',
    ),
    [HookEventName.SubagentStop]: t(
      'Right before a subagent concludes its response',
    ),
    [HookEventName.PreCompact]: t('Before conversation compaction'),
    [HookEventName.PostCompact]: t('After conversation compaction'),
    [HookEventName.StopFailure]: t(
      'When the turn ends due to an API error (fires instead of Stop)',
    ),
    [HookEventName.SessionEnd]: t('When a session is ending'),
    [HookEventName.SessionDelete]: t(
      'After an explicitly selected session is deleted',
    ),
    [HookEventName.PermissionRequest]: t(
      'When a permission dialog is displayed',
    ),
    [HookEventName.PermissionDenied]: t(
      'When AUTO-mode classification denies a tool call',
    ),
    [HookEventName.TodoCreated]: t('When a new todo item is created'),
    [HookEventName.TodoCompleted]: t('When a todo item is marked as completed'),
  };
  return descriptions[eventName] || '';
}

/**
 * Detailed description for each hook event type (shown in detail view)
 *
 * 日本語
 * 各フックイベントの詳細説明（詳細画面に表示）。
 * 【補足】主に、フックコマンドの標準入力に渡される JSON のフィールドと、出力の扱いを説明している。
 * Stop は空文字なので、HookEventHeader.tsx では説明行が表示されない。
 */
export function getHookDescription(eventName: string): string {
  const descriptions: Record<string, string> = {
    [HookEventName.Stop]: '',
    [HookEventName.PreToolUse]: t(
      'Input to command is JSON of tool call arguments.',
    ),
    [HookEventName.PostToolUse]: t(
      'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).',
    ),
    [HookEventName.PostToolUseFailure]: t(
      'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.',
    ),
    [HookEventName.PostToolBatch]: t(
      'Input to command is JSON with tool_calls, an array of resolved tool calls containing tool_name, tool_input, tool_use_id, and tool_response.',
    ),
    [HookEventName.Notification]: t(
      'Input to command is JSON with notification message and type.',
    ),
    [HookEventName.InstructionsLoaded]: t(
      'Input to command is JSON with file_path, memory_type, load_reason, and optional trigger_file_path and parent_file_path.',
    ),
    [HookEventName.FileChanged]: t(
      'Input to command is JSON with absolute file_path and event (add/change/unlink). Matchers filter the basename. Synchronous hookSpecificOutput.watchPaths replaces dynamic watch paths; file changes cannot be blocked.',
    ),
    [HookEventName.UserPromptSubmit]: t(
      'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).',
    ),
    [HookEventName.UserPromptExpansion]: t(
      'Input to command is JSON with command_name, command_args, and expanded prompt text.',
    ),
    [HookEventName.SessionStart]: t(
      'Input to command is JSON with session start source.',
    ),
    [HookEventName.MessageDisplay]: t(
      'Input to command is JSON with message_id, displayed_text (cumulative text streamed so far), and is_final. Fire-and-forget: output and exit status are ignored.',
    ),
    [HookEventName.SessionEnd]: t(
      'Input to command is JSON with session end reason.',
    ),
    [HookEventName.SessionDelete]: t(
      'Input to command is JSON with deleted_session_id. It runs after an explicitly selected session is deleted; output and failures are ignored.',
    ),
    [HookEventName.SubagentStart]: t(
      'Input to command is JSON with agent_id and agent_type.',
    ),
    [HookEventName.SubagentStop]: t(
      'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.',
    ),
    [HookEventName.PreCompact]: t(
      'Input to command is JSON with compaction details.',
    ),
    [HookEventName.PostCompact]: t(
      'Input to command is JSON with trigger (manual/auto) and compact_summary. Output is ignored for control purposes.',
    ),
    [HookEventName.StopFailure]: t(
      'Input to command is JSON with error (rate_limit, authentication_failed, billing_error, invalid_request, server_error, max_output_tokens, unknown) and optional error_details. Fire-and-forget: output and exit status are ignored.',
    ),
    [HookEventName.PermissionRequest]: t(
      'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.',
    ),
    [HookEventName.PermissionDenied]: t(
      'Input to command is JSON with tool_name, tool_input, tool_use_id, and reason.',
    ),
    [HookEventName.TodoCreated]: t(
      'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.',
    ),
    [HookEventName.TodoCompleted]: t(
      'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.',
    ),
  };
  return descriptions[eventName] || '';
}

/**
 * Source display mapping (translated)
 *
 * 日本語
 * 設定元（HooksConfigSource）から表示名への対応表（翻訳済み）。
 * 【補足】Project は「Local Settings」と表示される点に注意（プロジェクトの .qwen/settings.json を指す）。
 */
export function getTranslatedSourceDisplayMap(): Record<
  HooksConfigSource,
  string
> {
  return {
    [HooksConfigSource.Project]: t('Local Settings'),
    [HooksConfigSource.User]: t('User Settings'),
    [HooksConfigSource.System]: t('System Settings'),
    [HooksConfigSource.Extensions]: t('Extensions'),
    [HooksConfigSource.Session]: t('Session (temporary)'),
  };
}

// 【補足】ダイアログに表示するイベントの一覧。enum HookEventName の全値を定義順で並べる。
// Object.values() は TS の string enum の値の配列を返す（Java の Enum.values() に相当）。
export const DISPLAY_HOOK_EVENTS: HookEventName[] =
  Object.values(HookEventName);

// 【補足】そのイベントがマッチャー（ツール名などによる絞り込み）に対応しているか。
// 判定はコアの hookEventSupportsMatcher()（packages/core/src/hooks/hookPlanner.ts）に委譲し、実行時の挙動と一致させている。
export function supportsMatchers(eventName: HookEventName): boolean {
  return hookEventSupportsMatcher(eventName);
}

// 【補足】フックがまだ 1 件も入っていない、イベント 1 件分の表示情報を作る。
// HooksManagementDialog.tsx の fetchHooksData() が各イベントについて呼び、その後 matcherGroups にフックを追加していく。
export function createEmptyHookEventInfo(
  eventName: HookEventName,
): HookEventDisplayInfo {
  return {
    event: eventName,
    shortDescription: getHookShortDescription(eventName),
    description: getHookDescription(eventName),
    exitCodes: getHookExitCodes(eventName),
    matcherGroups: [],
  };
}
