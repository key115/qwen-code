/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared permission-evaluation and persistence helpers.
 *
 * These are used by both `coreToolScheduler` (CLI mode) and the ACP
 * `Session` (VS Code / browser mode) so that the L3→L4→L5 permission flow
 * and the "Always Allow" persistence logic stay in sync.
 *
 * 日本語
 * 権限評価と永続化のための共有ヘルパー群。
 *
 * `coreToolScheduler`（CLI モード）と ACP の `Session`（VS Code / ブラウザーモード）の両方から使われ、
 * L3→L4→L5 の権限フローと「常に許可（Always Allow）」の永続化ロジックを両者で一致させる。
 * 【補足】このファイルの役割: ツール呼び出しの引数から権限チェック用コンテキストを作り（L3/L4 の入力）、
 * PermissionManager（settings.json の allow/ask/deny ルール）で評価し、ユーザーが「常に許可」を
 * 選んだときや PermissionRequest フックがルール追加を返したときに、ルールを settings.json と
 * メモリ上の PermissionManager に反映する。
 * 階層の意味: L3 = ツール固有の既定権限、L4 = PermissionManager のルールによる上書き、
 * L5 = 承認モード（YOLO / AUTO_EDIT / PLAN）による上書き（permissionFlow.ts 参照）。
 * 主な呼び出し元: ./permissionFlow.ts の evaluatePermissionFlow()、./coreToolScheduler.ts、
 * packages/cli/src/acp-integration/session/Session.ts。
 */

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import type { PermissionCheckContext } from '../permissions/types.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
} from '../tools/tools.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { buildPermissionRules } from '../permissions/rule-parser.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('PERMISSIONS');

// ─────────────────────────────────────────────────────────────────────────────
// Context building
// （コンテキストの構築）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a {@link PermissionCheckContext} from raw tool invocation parameters.
 *
 * Extracts `command`, `filePath`, `domain`, and `specifier` fields from the
 * tool's params, resolving relative paths against `targetDir`.
 *
 * 日本語
 * ツール呼び出しの生パラメーターから {@link PermissionCheckContext} を組み立てる。
 *
 * ツールのパラメーターから `command`・`filePath`・`domain`・`specifier` を取り出し、相対パスは
 * `targetDir` を基準に解決する。
 * 【補足】これらのフィールドが、`Bash(npm *)`・`Read(./src/**)`・`WebFetch(domain:example.com)`・
 * `Skill(name)` のようなルールの括弧内（specifier）との照合対象になる。
 * toolAliases はツール名の別名、mcpIdentity は MCP ツールのサーバー名と元のツール名。
 */
export function buildPermissionCheckContext(
  toolName: string,
  toolParams: Record<string, unknown>,
  targetDir: string,
  toolAliases?: readonly string[],
  mcpIdentity?: { serverName: string; serverToolName: string },
): PermissionCheckContext {
  const rawCommand =
    'command' in toolParams ? String(toolParams['command']) : undefined;
  // Monitor command normalization is handled by
  // PermissionManager.normalizePermissionContext — single point of truth.
  // （Monitor コマンドの正規化は PermissionManager.normalizePermissionContext が担う。そこが唯一の
  // 正となる場所なので、ここでは生のコマンドをそのまま使う）
  const command = rawCommand;
  const cwd =
    typeof toolParams['directory'] === 'string'
      ? path.isAbsolute(toolParams['directory'])
        ? toolParams['directory']
        : path.resolve(targetDir, toolParams['directory'])
      : undefined;

  // Extract file path — tools use 'file_path', 'notebook_path', or
  // 'path' (LS / grep / glob).
  // （ファイルパスを取り出す。ツールによって 'file_path'・'notebook_path'・'path'（LS / grep / glob）の
  // いずれかを使う。上から順に優先）
  let filePath =
    typeof toolParams['file_path'] === 'string'
      ? toolParams['file_path']
      : undefined;
  if (
    filePath === undefined &&
    typeof toolParams['notebook_path'] === 'string'
  ) {
    filePath = toolParams['notebook_path'];
  }
  if (filePath === undefined && typeof toolParams['path'] === 'string') {
    // LS uses absolute paths; grep/glob may be relative to targetDir.
    // （LS は絶対パスを使うが、grep/glob は targetDir からの相対パスの場合がある）
    filePath = path.isAbsolute(toolParams['path'])
      ? toolParams['path']
      : path.resolve(targetDir, toolParams['path']);
  }

  let domain: string | undefined;
  if (typeof toolParams['url'] === 'string') {
    try {
      domain = new URL(toolParams['url']).hostname;
    } catch {
      // malformed URL — leave domain undefined
      // （不正な URL。domain は undefined のままにする）
    }
  }

  // Generic specifier for literal matching (Skill name, Task subagent type,
  // read_mcp_resource server name, etc.)
  // （リテラル一致用の汎用 specifier。Skill 名、Task のサブエージェント種別、read_mcp_resource の
  // サーバー名など。ネストした三項演算子で skill → subagent_type → server_name の順に採用）
  const specifier =
    typeof toolParams['skill'] === 'string'
      ? toolParams['skill']
      : typeof toolParams['subagent_type'] === 'string'
        ? toolParams['subagent_type']
        : typeof toolParams['server_name'] === 'string'
          ? toolParams['server_name']
          : undefined;

  return {
    toolName,
    toolAliases,
    mcpIdentity,
    command,
    cwd,
    filePath,
    domain,
    specifier,
    toolParams,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PM evaluation
// （PermissionManager（PM）による評価）
// ─────────────────────────────────────────────────────────────────────────────

/** Result of {@link evaluatePermissionRules}. （{@link evaluatePermissionRules} の結果） */
export interface PermissionEvalResult {
  /** The final permission after PM override. （PM による上書き後の最終的な権限） */
  finalPermission: string;
  /**
   * `true` when PM explicitly forces `'ask'`.  In that case "Always Allow"
   * buttons should be hidden because allow rules can never override the
   * higher-priority ask rule.
   *
   * 日本語
   * PM が明示的に `'ask'` を強制した場合に `true`。その場合は「常に許可」ボタンを隠すべきである。
   * allow ルールを追加しても、より優先度の高い ask ルールを上書きできないため。
   */
  pmForcedAsk: boolean;
}

/**
 * L4 — evaluate {@link PermissionManager} rules against the given context.
 *
 * Returns the final permission decision and whether PM forced 'ask'.
 * When `defaultPermission` is already `'deny'`, PM evaluation is skipped.
 *
 * 日本語
 * L4 — 指定されたコンテキストに対して {@link PermissionManager} のルールを評価する。
 *
 * 最終的な権限判定と、PM が 'ask' を強制したかどうかを返す。`defaultPermission` がすでに `'deny'`
 * なら PM の評価は行わない（ツール自身の拒否はルールで覆せない）。
 * 【補足】pm.evaluate() が 'default'（該当ルール無し）を返した場合は L3 の既定権限を維持する。
 */
export async function evaluatePermissionRules(
  pm: PermissionManager | null | undefined,
  defaultPermission: string,
  pmCtx: PermissionCheckContext,
): Promise<PermissionEvalResult> {
  let finalPermission = defaultPermission;
  let pmForcedAsk = false;

  if (pm && defaultPermission !== 'deny') {
    if (pm.hasRelevantRules(pmCtx)) {
      const pmDecision = await pm.evaluate(pmCtx);
      if (pmDecision !== 'default') {
        finalPermission = pmDecision;
        // If PM explicitly forces 'ask', adding allow rules won't help
        // because ask has higher priority. Hide "Always allow" options.
        // （PM が明示的に 'ask' を強制する場合、allow ルールを追加しても ask の方が優先度が高いので
        // 意味が無い。「常に許可」の選択肢を隠す）
        if (pmDecision === 'ask' && pm.hasMatchingAskRule(pmCtx)) {
          pmForcedAsk = true;
        }
      }
    }
  }

  return { finalPermission, pmForcedAsk };
}

// ─────────────────────────────────────────────────────────────────────────────
// Centralised rule injection
// （ルールの一元的な注入）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Inject centralized permission rules into confirmation details when the tool
 * doesn't provide its own.  This ensures "Always Allow" persists a properly
 * scoped rule rather than nothing.
 *
 * Only `exec` / `mcp` / `info` types support the `permissionRules` field.
 * Mutates `confirmationDetails` in place.
 *
 * 日本語
 * ツールが自前の権限ルールを提供しない場合に、一元的に生成した権限ルールを確認詳細
 * （confirmationDetails）へ注入する。これにより「常に許可」が何も保存しないのではなく、適切な
 * スコープのルールを永続化できる。
 *
 * `permissionRules` フィールドを持てるのは `exec` / `mcp` / `info` 型のみ。`confirmationDetails` を
 * その場で書き換える。
 */
export function injectPermissionRulesIfMissing(
  confirmationDetails: ToolCallConfirmationDetails,
  pmCtx: PermissionCheckContext,
): void {
  if (
    (confirmationDetails.type === 'exec' ||
      confirmationDetails.type === 'mcp' ||
      confirmationDetails.type === 'info') &&
    !confirmationDetails.permissionRules
  ) {
    confirmationDetails.permissionRules = buildPermissionRules(pmCtx);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Permission persistence
// （権限の永続化）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persist permission rules for `ProceedAlwaysProject` / `ProceedAlwaysUser`
 * outcomes.
 *
 * Reads rules from `confirmationDetails.permissionRules` (set by the tool or
 * by {@link injectPermissionRulesIfMissing}), falling back to
 * `payload.permissionRules` for backward compatibility.
 *
 * Writes to disk via `persistFn` and updates the in-memory
 * {@link PermissionManager}.  No-op for other outcomes.
 *
 * 日本語
 * 確認ダイアログの結果が `ProceedAlwaysProject` / `ProceedAlwaysUser`（「常に許可」）のときに
 * 権限ルールを永続化する。
 *
 * ルールは `confirmationDetails.permissionRules`（ツール自身または {@link injectPermissionRulesIfMissing}
 * が設定）から読み、後方互換のため `payload.permissionRules` にフォールバックする。
 *
 * `persistFn` 経由でディスク（settings.json）に書き込み、メモリ上の {@link PermissionManager} も更新する。
 * それ以外の結果では何もしない。
 * 【補足】【注意: 実装との差異】実装は `payloadRules ?? detailsRules` であり、payload 側を先に採用し、
 * confirmationDetails 側はフォールバックになっている（コメントの記述と優先順が逆）。
 * 【補足】isActive は、await の間に呼び出し元の状態（セッション等）が無効になっていないかを確認する
 * コールバック。無効になったら途中で書き込みを打ち切る。scope は ProceedAlwaysUser なら 'user'、
 * それ以外（ProceedAlways / ProceedAlwaysProject）は 'project'。
 */
export async function persistPermissionOutcome(
  outcome: ToolConfirmationOutcome,
  confirmationDetails: ToolCallConfirmationDetails,
  persistFn:
    | ((
        scope: 'project' | 'user',
        ruleType: 'allow' | 'ask' | 'deny',
        rule: string,
      ) => Promise<void>)
    | undefined,
  pm: PermissionManager | null | undefined,
  payload?: ToolConfirmationPayload,
  isActive: () => boolean = () => true,
): Promise<void> {
  if (
    confirmationDetails.type !== 'exec' &&
    confirmationDetails.type !== 'mcp' &&
    confirmationDetails.type !== 'info'
  ) {
    return;
  }
  if (
    outcome !== ToolConfirmationOutcome.ProceedAlways &&
    outcome !== ToolConfirmationOutcome.ProceedAlwaysProject &&
    outcome !== ToolConfirmationOutcome.ProceedAlwaysUser
  ) {
    return;
  }

  const scope =
    outcome === ToolConfirmationOutcome.ProceedAlwaysUser ? 'user' : 'project';

  // Read permissionRules from the stored confirmation details first,
  // falling back to payload for backward compatibility.
  // （保存済みの確認詳細から permissionRules をまず読み、後方互換のため payload にフォールバックする）
  // 【補足】【注意: 実装との差異】下の `payloadRules ?? detailsRules` は payload を優先している。
  const detailsRules = (
    confirmationDetails as unknown as Record<string, unknown>
  )?.['permissionRules'] as string[] | undefined;
  const payloadRules = payload?.permissionRules;
  const rules = payloadRules ?? detailsRules ?? [];

  if (rules.length > 0) {
    for (const rule of rules) {
      if (!isActive()) return;
      // 1. Persist to disk (settings.json)
      // （1. ディスク（settings.json）へ永続化）
      if (persistFn) {
        await persistFn(scope, 'allow', rule);
        if (!isActive()) return;
      }
      // 2. Immediately update in-memory PermissionManager so the
      //    new rule takes effect without restart.
      // （2. メモリ上の PermissionManager を即座に更新し、再起動なしで新ルールを有効にする）
      pm?.addPersistentRule(rule, 'allow');
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PermissionRequest hook updates
// （PermissionRequest フックによるルール更新）
// ─────────────────────────────────────────────────────────────────────────────

// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、`(typeof X)[number]` でその要素の
// ユニオン型（'allow' | 'deny' | 'ask'）を取り出している（Java の enum 値一覧から型を作るイメージ）。
// HOOK_RULE_SCOPES はフックが返す destination 名を内部のスコープ名へ対応付ける。localSettings も
// 'project' として扱う点に注意。
const HOOK_RULE_BEHAVIORS = ['allow', 'deny', 'ask'] as const;
type HookRuleBehavior = (typeof HOOK_RULE_BEHAVIORS)[number];
const HOOK_RULE_SCOPES = new Map<unknown, 'session' | 'project' | 'user'>([
  ['session', 'session'],
  ['projectSettings', 'project'],
  ['localSettings', 'project'],
  ['userSettings', 'user'],
]);

/**
 * Apply the `updatedPermissions` entries an allowing PermissionRequest hook
 * returned. Only `addRules` entries are applied: `session` adds in-memory
 * rules, `projectSettings` and `localSettings` persist to the project scope
 * (where "Always allow" for the project writes), and `userSettings` to the
 * user scope. Other entries are skipped.
 *
 * 日本語
 * 許可を返した PermissionRequest フックの `updatedPermissions` エントリを適用する。適用するのは
 * `addRules` エントリのみ: `session` はメモリ上のルールを追加し、`projectSettings` と `localSettings` は
 * プロジェクトスコープ（プロジェクト向け「常に許可」が書き込む場所）へ、`userSettings` はユーザー
 * スコープへ永続化する。それ以外のエントリはスキップする。
 * 【補足】フックの出力は外部プロセス由来で信頼できないため、型・形式を逐一検証し、不正なものは
 * 警告してスキップする（ツール名に括弧を含むものも拒否）。standalone セッションではプロジェクト
 * スコープへの永続化を行わない。signal（AbortSignal）が中断されたら即座に処理を打ち切る。
 * `Pick<Config, ...>` は Config から指定メソッドだけを抜き出した型で、【推測】テストでモックしやすくするため。
 */
export async function applyPermissionRequestHookUpdates(
  updates: readonly unknown[],
  config: Pick<
    Config,
    | 'getOnPersistPermissionRule'
    | 'getPermissionManager'
    | 'getSessionSourceType'
  >,
  signal: AbortSignal,
): Promise<void> {
  const persistFn = config.getOnPersistPermissionRule?.();
  const pm = config.getPermissionManager?.();
  for (const update of updates) {
    const entry = (update ?? {}) as Record<string, unknown>;
    const behavior = entry['behavior'] as HookRuleBehavior;
    const scope = HOOK_RULE_SCOPES.get(entry['destination']);
    if (
      entry['type'] !== 'addRules' ||
      !HOOK_RULE_BEHAVIORS.includes(behavior) ||
      !scope ||
      !Array.isArray(entry['rules'])
    ) {
      debugLogger.warn(
        `Skipping unsupported PermissionRequest hook permission update: ${JSON.stringify(update)}`,
      );
      continue;
    }
    if (
      scope === 'project' &&
      config.getSessionSourceType?.() === 'standalone'
    ) {
      continue;
    }
    for (const rule of entry['rules'] as unknown[]) {
      if (signal.aborted) return;
      const { toolName, ruleContent } = (rule ?? {}) as Record<string, unknown>;
      if (
        typeof toolName !== 'string' ||
        !toolName.trim() ||
        /[()]/.test(toolName) ||
        (ruleContent !== undefined &&
          (typeof ruleContent !== 'string' || !ruleContent.trim()))
      ) {
        debugLogger.warn('Skipping malformed PermissionRequest hook rule.');
        continue;
      }
      const raw =
        ruleContent === undefined ? toolName : `${toolName}(${ruleContent})`;
      if (scope === 'session') {
        if (behavior === 'allow') pm?.addSessionAllowRule(raw);
        else if (behavior === 'deny') pm?.addSessionDenyRule(raw);
        else pm?.addSessionAskRule(raw);
        continue;
      }
      try {
        await persistFn?.(scope, behavior, raw);
      } catch (error) {
        debugLogger.warn(
          `Could not persist PermissionRequest hook rule ${raw}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (signal.aborted) return;
      pm?.addPersistentRule(raw, behavior);
    }
  }
}
