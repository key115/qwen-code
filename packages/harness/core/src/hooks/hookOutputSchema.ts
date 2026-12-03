/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zod schema for validating hook output JSON.
 *
 * Designed to be permissive enough to accept all valid hook outputs but
 * catch obvious structural errors (e.g. `decision` is a number, `continue`
 * is a string).  Uses Zod's default strip mode — unknown fields are silently
 * discarded, not rejected.
 *
 * 日本語
 * フック出力 JSON を検証するための Zod スキーマ。
 *
 * 正しいフック出力はすべて受け入れられる程度に寛容でありつつ、明らかな構造上の誤り
 * （例: `decision` が数値、`continue` が文字列）は検出するように作られている。
 * Zod のデフォルトの strip モードを使うので、未知のフィールドはエラーにならず黙って捨てられる。
 *
 * 【補足】このファイルの役割:
 * - フック（外部コマンド等）が stdout に出力した JSON を、hookRunner.ts が JSON.parse した後に
 *   validateHookOutput() で検証・正規化する。
 * - Zod は「スキーマ定義から実行時検証と TypeScript 型の両方を得る」ライブラリ
 *   （Java の Bean Validation と DTO クラスを 1 つの定義で兼ねるイメージ）。
 *   z.infer<typeof schema> でスキーマから型を導出できる。
 * - 正規化の例: Claude Code 互換の旧表記 decision:"approve"/"block" を内部表現の "allow"/"deny" に変換する。
 */

import { z } from 'zod';
import { permissionUpdateSchema } from '../permissions/permission-update-schema.js';
import type { HookDecision, HookOutput } from './types.js';

// ---------------------------------------------------------------------------
// Shared primitives
// 共通で使う基本スキーマ
// ---------------------------------------------------------------------------

// 【補足】'approve'/'block' は旧形式（Claude Code 互換）、'allow'/'deny' は新形式。
// 後述の normalizeHookDecision() で新形式に統一される。

const hookDecisionSchema = z
  .enum(['approve', 'block', 'allow', 'deny'])
  .optional();

const elicitationActionSchema = z
  .enum(['accept', 'decline', 'cancel'])
  .optional();

const permissionBehaviorSchema = z.enum(['allow', 'deny', 'ask', 'defer']);

// ---------------------------------------------------------------------------
// hookSpecificOutput variant schemas (discriminated on hookEventName)
// hookSpecificOutput のバリアント（種類別）スキーマ（hookEventName で判別する）
// ---------------------------------------------------------------------------
// 【補足】イベントごとに hookSpecificOutput で使えるフィールドが異なる。例:
// - PreToolUse: permissionDecision（ツール実行の許可/拒否/確認）、updatedInput（ツール入力の書き換え）
// - PostToolUse: updatedToolOutput（ツール出力の書き換え）
// - UserPromptSubmit: sessionTitle（セッションタイトルの設定）
// - FileChanged / CwdChanged: watchPaths（監視パスの動的追加。fileChangedWatcher.ts が使う）
// - PermissionRequest: decision（権限ダイアログをフックが代わりに許可/拒否する）
// z.literal('X') は「値が文字列 'X' と完全一致すること」を要求する。

const preToolUseSpecific = z.object({
  hookEventName: z.literal('PreToolUse'),
  permissionDecision: permissionBehaviorSchema.optional(),
  permissionDecisionReason: z.string().optional(),
  updatedInput: z.record(z.string(), z.unknown()).optional(),
  additionalContext: z.string().optional(),
});

const postToolUseSpecific = z.object({
  hookEventName: z.literal('PostToolUse'),
  additionalContext: z.string().optional(),
  updatedToolOutput: z.unknown().optional(),
  updatedMCPToolOutput: z.unknown().optional(),
});

const subagentStartSpecific = z.object({
  hookEventName: z.literal('SubagentStart'),
  additionalContext: z.string().optional(),
});

const notificationSpecific = z.object({
  hookEventName: z.literal('Notification'),
  additionalContext: z.string().optional(),
});

const subagentStopSpecific = z.object({
  hookEventName: z.literal('SubagentStop'),
  clearContext: z.boolean().optional(),
});

const sessionStartSpecific = z.object({
  hookEventName: z.literal('SessionStart'),
  additionalContext: z.string().optional(),
});

const setupSpecific = z.object({
  hookEventName: z.literal('Setup'),
  additionalContext: z.string().optional(),
});

const postToolUseFailureSpecific = z.object({
  hookEventName: z.literal('PostToolUseFailure'),
  additionalContext: z.string().optional(),
});

const postCompactSpecific = z.object({
  hookEventName: z.literal('PostCompact'),
  additionalContext: z.string().optional(),
});

const stopSpecific = z.object({
  hookEventName: z.literal('Stop'),
  clearContext: z.boolean().optional(),
});

const queryEndSpecific = z.object({
  hookEventName: z.literal('QueryEnd'),
});

const userPromptSubmitSpecific = z.object({
  hookEventName: z.literal('UserPromptSubmit'),
  prompt: z.string().optional(),
  sessionTitle: z.string().optional(),
  additionalContext: z.string().optional(),
});

const configChangeSpecific = z.object({
  hookEventName: z.literal('ConfigChange'),
});

const stopFailureSpecific = z.object({
  hookEventName: z.literal('StopFailure'),
});

const teammateIdleSpecific = z.object({
  hookEventName: z.literal('TeammateIdle'),
});

const instructionsLoadedSpecific = z.object({
  hookEventName: z.literal('InstructionsLoaded'),
});

const cwdChangedSpecific = z.object({
  hookEventName: z.literal('CwdChanged'),
  watchPaths: z.array(z.string()).optional(),
  additionalContext: z.string().optional(),
});

const fileChangedSpecific = z.object({
  hookEventName: z.literal('FileChanged'),
  watchPaths: z.array(z.string()).optional(),
  additionalContext: z.string().optional(),
});

const worktreeCreateSpecific = z.object({
  hookEventName: z.literal('WorktreeCreate'),
  worktreePath: z.string().optional(),
});

const worktreeRemoveSpecific = z.object({
  hookEventName: z.literal('WorktreeRemove'),
  status: z.enum(['removed', 'retained', 'unknown']).optional(),
});

const elicitationSpecific = z.object({
  hookEventName: z.literal('Elicitation'),
  action: elicitationActionSchema,
  content: z.record(z.string(), z.unknown()).optional(),
});

const elicitationResultSpecific = z.object({
  hookEventName: z.literal('ElicitationResult'),
  action: elicitationActionSchema,
  content: z.record(z.string(), z.unknown()).optional(),
});

const taskCreatedSpecific = z.object({
  hookEventName: z.literal('TaskCreated'),
});

const taskCompletedSpecific = z.object({
  hookEventName: z.literal('TaskCompleted'),
});

const permissionRequestSpecific = z.object({
  hookEventName: z.literal('PermissionRequest'),
  decision: z
    .union([
      z.object({
        behavior: z.literal('allow'),
        updatedInput: z.record(z.string(), z.unknown()).optional(),
        updatedPermissions: z.array(permissionUpdateSchema).optional(),
      }),
      z.object({
        behavior: z.literal('deny'),
        message: z.string().optional(),
        interrupt: z.boolean().optional(),
      }),
    ])
    .optional(),
});

const permissionDeniedSpecific = z.object({
  hookEventName: z.literal('PermissionDenied'),
  retry: z.boolean().optional(),
});

const preCompactSpecific = z.object({
  hookEventName: z.literal('PreCompact'),
  additionalContext: z.string().optional(),
});

const sessionEndSpecific = z.object({
  hookEventName: z.literal('SessionEnd'),
});

/**
 * Discriminated union of all hookSpecificOutput variants keyed by
 * hookEventName. Missing or unknown hookEventName values cause validation to
 * fail with an actionable error rather than silently dropping event-specific
 * fields like permissionDecision / updatedToolOutput.
 *
 * 日本語
 * hookEventName をキーとする、すべての hookSpecificOutput バリアントの判別共用体（discriminated union）。
 * hookEventName が無い・未知の値の場合は検証を失敗させ、対処方法の分かるエラーを返す。
 * こうしないと permissionDecision / updatedToolOutput のようなイベント固有フィールドが
 * 黙って捨てられてしまう。
 * 【補足】判別共用体は「共通の判別フィールド（ここでは hookEventName）の値でどの型かが決まる」ユニオン型。
 * Java の sealed interface + 各 record に近い。
 */
const hookSpecificOutputSchema = z.discriminatedUnion('hookEventName', [
  preToolUseSpecific,
  postToolUseSpecific,
  subagentStartSpecific,
  notificationSpecific,
  subagentStopSpecific,
  sessionStartSpecific,
  setupSpecific,
  postToolUseFailureSpecific,
  postCompactSpecific,
  stopSpecific,
  queryEndSpecific,
  userPromptSubmitSpecific,
  configChangeSpecific,
  stopFailureSpecific,
  teammateIdleSpecific,
  instructionsLoadedSpecific,
  cwdChangedSpecific,
  fileChangedSpecific,
  worktreeCreateSpecific,
  worktreeRemoveSpecific,
  elicitationSpecific,
  elicitationResultSpecific,
  taskCreatedSpecific,
  taskCompletedSpecific,
  permissionRequestSpecific,
  permissionDeniedSpecific,
  preCompactSpecific,
  sessionEndSpecific,
]);

/**
 * Lightweight schema used to short-circuit `async: true` payloads.
 * Async hooks declare backgrounding via this top-level marker; the rest of
 * the output (hookSpecificOutput / decision / etc.) is irrelevant to the
 * dispatcher and is stripped by normalizeHookOutput. Validating async output
 * against the strict discriminated union would reject benign payloads like
 * `{async: true, hookSpecificOutput: {additionalContext: 'x'}}`, breaking
 * existing async hook contracts.
 *
 * 日本語
 * `async: true` のペイロードを早期に処理（ショートサーキット）するための軽量スキーマ。
 * 非同期フックは、このトップレベルのマーカーで「バックグラウンド実行に切り替える」ことを宣言する。
 * 出力のそれ以外の部分（hookSpecificOutput / decision など）はディスパッチャーにとって無関係で、
 * normalizeHookOutput によって取り除かれる。非同期フックの出力を厳格な判別共用体で検証すると、
 * `{async: true, hookSpecificOutput: {additionalContext: 'x'}}` のような無害なペイロードまで
 * 拒否してしまい、既存の非同期フックとの取り決め（契約）を壊してしまう。
 * 【補足】.passthrough() は未知のキーを捨てずにそのまま通す指定（strip モードの逆）。
 */
const asyncOnlyHookOutputSchema = z
  .object({
    async: z.literal(true),
    asyncTimeout: z.number().optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Top-level HookOutput schema
// トップレベルの HookOutput スキーマ
// ---------------------------------------------------------------------------

/**
 * Zod schema that validates the top-level shape of a HookOutput object.
 *
 * All fields are optional (a bare `{}` is a valid hook output).
 * Uses Zod's default strip mode — unknown keys are silently discarded.
 *
 * 日本語
 * HookOutput オブジェクトのトップレベルの形を検証する Zod スキーマ。
 * すべてのフィールドは省略可能（空の `{}` も正しいフック出力）。
 * Zod のデフォルトの strip モードを使うので、未知のキーは黙って捨てられる。
 * 【補足】主なフィールド: continue（false で処理停止）、stopReason（停止理由）、
 * suppressOutput（出力を UI に出さない）、systemMessage（ユーザー向けメッセージ）、
 * decision/reason（許可・拒否とその理由）、hookSpecificOutput（イベント固有の出力）。
 */
export const hookOutputSchema = z.object({
  async: z.literal(true).optional(),
  asyncTimeout: z.number().optional(),
  continue: z.boolean().optional(),
  stopReason: z.string().optional(),
  suppressOutput: z.boolean().optional(),
  systemMessage: z.string().optional(),
  decision: hookDecisionSchema,
  reason: z.string().optional(),
  rewakeSummary: z.string().optional(),
  hookSpecificOutput: hookSpecificOutputSchema.optional(),
});

export type ValidatedHookOutput = z.infer<typeof hookOutputSchema>;

type RawHookDecision = z.infer<typeof hookDecisionSchema>;

// 【補足】旧形式の decision を内部表現に変換する（approve → allow、block → deny）。
function normalizeHookDecision(decision: RawHookDecision): HookDecision {
  switch (decision) {
    case 'approve':
      return 'allow';
    case 'block':
      return 'deny';
    default:
      return decision;
  }
}

// 【補足】検証済み出力を内部の HookOutput 型に正規化する。
// - async: true の場合は { async, asyncTimeout } だけを残し、他のフィールドはすべて捨てる。
// - それ以外は decision を正規化し、undefined なら decision キー自体を削除する。
export function normalizeHookOutput(output: ValidatedHookOutput): HookOutput {
  if (output.async === true) {
    const result: HookOutput = { async: true };
    if (output.asyncTimeout !== undefined) {
      result.asyncTimeout = output.asyncTimeout;
    }
    return result;
  }

  const normalized = { ...output } as HookOutput;
  const decision = normalizeHookDecision(output.decision);
  if (decision === undefined) {
    delete normalized.decision;
  } else {
    normalized.decision = decision;
  }
  return normalized;
}

// 【補足】エラーメッセージに含める生出力ダンプの最大文字数と、値を伏せ字にするキー名のパターン
// （token / secret / password / api_key / authorization を大文字小文字無視で検出）。
const REDACTED_RAW_DUMP_MAX_CHARS = 2000;
const SECRET_KEY_PATTERN =
  /(token|secret|password|api[_-]?key|authorization)/i;

// 【補足】`value is Record<...>` は型ガード（type predicate）。true を返したとき、
// 呼び出し側ではコンパイラが value をその型として扱う（Java の instanceof パターンマッチに近い）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stringify hook output for inclusion in user-facing error messages.
 * Redacts values whose key looks like a credential and truncates the dump
 * to keep TUI / SDK / log payloads bounded.
 *
 * 日本語
 * ユーザー向けエラーメッセージに含めるため、フック出力を文字列化する。
 * 認証情報らしきキーの値は伏せ字にし、TUI / SDK / ログのペイロードが大きくなりすぎないよう
 * ダンプを切り詰める。
 * 【補足】JSON.stringify の第 2 引数（replacer）は全キーについて呼ばれ、戻り値で値を置き換えられる。
 * 循環参照などで stringify が失敗した場合は String(value) にフォールバックする。
 */
function redactedRawDump(
  value: unknown,
  maxChars: number = REDACTED_RAW_DUMP_MAX_CHARS,
): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(
      value,
      (key, val: unknown): unknown =>
        SECRET_KEY_PATTERN.test(key) ? '[REDACTED]' : val,
      2,
    );
  } catch {
    serialized = String(value);
  }
  if (serialized.length > maxChars) {
    return (
      serialized.slice(0, maxChars) +
      `\n…[truncated, total ${serialized.length} chars]`
    );
  }
  return serialized;
}

// 【補足】フック出力（JSON.parse 済みの任意の値）を検証・正規化する公開関数。
// hookRunner.ts でフックの stdout を JSON として解釈した直後に呼ばれる。
// 戻り値は success で判別するユニオン型（成功なら output、失敗なら error 文字列を持つ）。
// 失敗時のメッセージは hookAttachmentHelpers.ts の buildDisplayStderr()（failureKind === 'schema'）で表示される。
export function validateHookOutput(
  value: unknown,
): { success: true; output: HookOutput } | { success: false; error: string } {
  // 1) async:true short-circuit — bypass the strict discriminated union so
  //    that async hooks keep their long-standing strip-sync-fields contract
  //    (validateHookOutput({async: true, hookSpecificOutput: {...}}) returns
  //    just `{async: true, asyncTimeout?}`). Async hooks NEVER get
  //    hookEventName strictness applied to their stdout — see
  //    hookEventHandler.ts pendingAsyncContexts injection path.
  //
  // 日本語
  // 1) async:true のショートサーキット。厳格な判別共用体を通さないことで、非同期フックが
  //    従来からの「同期用フィールドは取り除く」という契約を保てるようにする
  //    （validateHookOutput({async: true, hookSpecificOutput: {...}}) は `{async: true, asyncTimeout?}`
  //    だけを返す）。非同期フックの stdout に hookEventName の厳格チェックが適用されることは決してない
  //    （hookEventHandler.ts の pendingAsyncContexts への注入経路を参照）。
  if (isRecord(value) && value['async'] === true) {
    const lite = asyncOnlyHookOutputSchema.safeParse(value);
    if (!lite.success) {
      const issue = lite.error.issues[0];
      const detail = issue
        ? `${issue.path.join('.') || '(root)'}: ${issue.message}`
        : 'unknown error';
      return {
        success: false,
        error:
          `Hook JSON output validation failed — async: ${detail}\n` +
          `The hook's output was: ${redactedRawDump(value)}`,
      };
    }
    return {
      success: true,
      output: normalizeHookOutput({
        async: true,
        asyncTimeout: lite.data.asyncTimeout,
      } as ValidatedHookOutput),
    };
  }

  // 2) Sync path: friendly precheck for missing hookEventName so the error
  //    points the developer directly at the missing field instead of
  //    surfacing a generic "Invalid discriminator value" from zod.
  //
  // 日本語
  // 2) 同期フックの経路: hookEventName が欠けている場合の分かりやすい事前チェック。
  //    zod の汎用的な "Invalid discriminator value" エラーを出す代わりに、欠けているフィールドを
  //    開発者に直接示す。hookSpecificOutput に additionalContext しか無い場合は、
  //    hookEventName を付け忘れた可能性が高いので「もしかして」のヒントも付ける。
  if (isRecord(value)) {
    const hso = value['hookSpecificOutput'];
    if (isRecord(hso) && !('hookEventName' in hso)) {
      const onlyAdditionalContext =
        Object.keys(hso).length === 1 && 'additionalContext' in hso;
      const recoveryHint = onlyAdditionalContext
        ? ' Did you mean hookSpecificOutput.additionalContext (with a hookEventName)?'
        : '';
      return {
        success: false,
        error:
          `hookSpecificOutput is missing required field "hookEventName"${recoveryHint}\n` +
          `The hook's output was: ${redactedRawDump(value)}`,
      };
    }
  }

  // 3) Full strict schema validation.
  // 3) スキーマ全体の厳格な検証。safeParse は例外を投げず、成否を success で返す。
  //    失敗時は最初の問題を見出しに、残りの問題を箇条書きにして、伏せ字済みの生出力を添える。
  const validation = hookOutputSchema.safeParse(value);
  if (!validation.success) {
    const issues = validation.error.issues;
    const head = issues[0]
      ? `${issues[0].path.join('.') || '(root)'}: ${issues[0].message}`
      : 'unknown error';
    const rest = issues
      .slice(1)
      .map(
        (issue) =>
          `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`,
      )
      .join('\n');
    return {
      success: false,
      error:
        `Hook JSON output validation failed — ${head}` +
        (rest ? `\n${rest}` : '') +
        `\nThe hook's output was: ${redactedRawDump(value)}`,
    };
  }

  return { success: true, output: normalizeHookOutput(validation.data) };
}
