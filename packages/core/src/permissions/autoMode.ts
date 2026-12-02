/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * AUTO approval mode three-layer filter.
 *
 * Layer 1 (L5.1): acceptEdits fast-path — Edit/Write targeting a path inside
 *   the workspace are auto-allowed without invoking the classifier.
 * Layer 2 (L5.2): safe-tool allowlist — built-in read-only / metadata tools
 *   are auto-allowed without invoking the classifier.
 * Layer 3 (L5.3): LLM classifier — see `classifier.ts` (wired in by the
 *   top-level `evaluateAutoMode` orchestrator).
 *
 * All three layers only fire when L4 PermissionManager returned `'default'`
 * (no rule matched). When L4 returns `'ask'` (user wrote an explicit ask
 * rule) the fast-paths are skipped — user intent takes precedence.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Content } from '@google/genai';
import type { TrustedUserAnswerSnapshot } from './trusted-user-answers.js';
import { ApprovalMode, type Config } from '../config/config.js';
import {
  getAllMemoryFilenames,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import type { PermissionDeniedReason } from '../hooks/types.js';
export type { PermissionDeniedReason } from '../hooks/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { getToolCallRepeatKey } from '../tools/tool-call-repeat-key.js';
import type {
  AnyToolInvocation,
  AutoModeFallbackConfirmation,
  ToolCallConfirmationDetails,
} from '../tools/tools.js';
import { normalizeMonitorCommand } from '../utils/shell-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  classifyAction,
  sanitizeClassifierReason,
  type ClassifierResult,
} from './classifier.js';
import { extractShellOperationsAcrossCommand } from './shell-semantics.js';
import {
  consumePendingManualRetry,
  isDenialFallbackReason,
  recordAllow,
  recordBlock,
  recordUnavailable,
  shouldFallback,
  type AutoModeDenialState,
  type DenialFallbackReason,
} from './denialTracking.js';
import {
  isDestructiveCommand,
  extractLastUserPrompt,
  amendNeedsApproval,
} from './destructive-commands.js';
import type { PermissionCheckContext } from './types.js';

const autoModeDebugLogger = createDebugLogger('AUTO_MODE');

const RAW_PROTECTED_WRITE_COMMANDS =
  /\b(?:cp|mv|install|rsync|patch|perl|sed|tee|dd|sort|awk|gawk|node|python3?|ruby|php|curl|wget|tar|unzip|cpio)\b/;

/**
 * Built-in tools whose any-parameter behavior is safe under the AUTO mode
 * classifier's threat model — they never write files, never perform network
 * calls, and never execute arbitrary code.
 *
 * MCP tools are intentionally excluded (third-party code, cannot be statically
 * trusted regardless of name).
 *
 * 日本語
 * AUTO モードの分類器の脅威モデルで、どの有効な引数でも安全に動く組み込みツール。ファイルには書き込まず、ネットワーク通信を行わず、任意のコードも実行しない。
 * MCP ツールは第三者のコードで、名前にかかわらず静的に信頼できないため、意図的に除外する。
 */
export const SAFE_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  // Read-only file / search
  //
  // 日本語
  // 読み取り専用のファイル操作と検索。
  ToolNames.READ_FILE,
  ToolNames.ZOOM_IMAGE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  // Tool introspection
  //
  // 日本語
  // ツールの情報を調べる操作。
  ToolNames.TOOL_SEARCH,
  // Output / session metadata
  //
  // 日本語
  // 出力とセッションのメタデータ。
  ToolNames.TODO_WRITE,
  ToolNames.STRUCTURED_OUTPUT,
  // Inverse tools — hand control back to the user
  //
  // 日本語
  // 利用者へ制御を戻すツール。
  ToolNames.ASK_USER_QUESTION,
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.ENTER_PLAN_MODE,
  // Background task coordination (peers' permission checks still apply)
  //
  // 日本語
  // バックグラウンドタスクの調整。相手側の権限検査は引き続き適用する。
  ToolNames.CRON_LIST,
  ToolNames.TASK_STOP,
  // `send_message` is intentionally NOT in the allowlist: it injects
  // arbitrary text into another running agent as a new instruction. The
  // classifier MUST see the destination + message content so it can
  // judge whether the inter-agent message is steering a peer toward
  // destructive or exfiltrating actions.
  //
  // 日本語
  // `send_message` は意図的に許可リストに含めない。
  // 別の実行中エージェントに、任意のテキストを新しい指示として渡すため。
  // エージェント間のメッセージが相手を破壊的な操作や
  // データの持ち出しへ誘導するものか評価できるように、
  // 分類器には送信先とメッセージの両方を渡す必要がある。
]);

/**
 * Returns true when `toolName` is a built-in tool whose every legal parameter
 * combination is safe enough to skip the classifier. Caller should only
 * consult this when L4 evaluation returned `'default'` — explicit user rules
 * still take precedence.
 *
 * 日本語
 * `toolName` が、どの有効な引数の組み合わせでも分類器を省ける安全な組み込みツールなら true。呼び出し元は L4 の評価が `'default'` を返した場合にだけ参照する。ユーザーの明示ルールは優先する。
 */
export function isInSafeToolAllowlist(toolName: string): boolean {
  return SAFE_TOOL_ALLOWLIST.has(toolName);
}

/** Edit / Write tool names eligible for the acceptEdits fast-path. （acceptEdits の高速経路に入れる Edit または Write のツール名。） */
const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
]);

const PROTECTED_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.NOTEBOOK_EDIT,
]);

const SHELL_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.SHELL,
  ToolNames.MONITOR,
]);

/**
 * Predicate for whether the AUTO mode L5 branch should run for a given call.
 * Centralizes the rule "only when the session is in AUTO and the tool isn't
 * one that always needs direct user attention". Used by both the CLI
 * scheduler and the ACP Session path so they stay in sync.
 *
 * 日本語
 * 対象の呼び出しで AUTO モードの L5 を実行するか判定する。セッションが AUTO で、常にユーザーが直接確認するツールでない場合にだけ実行する。CLI のスケジューラーと ACP の Session が同じ判定を使い、食い違いを防ぐ。
 */
export function shouldRunAutoModeForCall(
  approvalMode: ApprovalMode,
  toolName: string,
): boolean {
  if (approvalMode !== ApprovalMode.AUTO) return false;
  if (toolName === ToolNames.ASK_USER_QUESTION) return false;
  if (toolName === ToolNames.EXIT_PLAN_MODE) return false;
  if (toolName === ToolNames.ENTER_PLAN_MODE) return false;
  return true;
}

/**
 * Workspace paths that can affect later execution and must not take the
 * acceptEdits fast-path. Specific edits can still pass through the AUTO
 * classifier or an explicit `permissions.allow` rule.
 *
 * 日本語
 * 後の実行に影響し得るため、acceptEdits の高速経路で扱わないワークスペース内のパス。個々の編集は、AUTO の分類器や明示的な `permissions.allow` で引き続き許可できる。
 */
const PERSISTENCE_PATH_PATTERNS: readonly RegExp[] = Object.freeze([
  /(^|\/)\.git(?:\/|$)/, // git config, hooks, alias, and worktree .git files（Git の設定、フック、別名、ワークツリーの .git ファイル。）
  /(^|\/)\.husky\//, // git hooks via husky（Husky を介して実行する Git フック。）
  /(^|\/)package\.json$/, // npm scripts (root + nested workspaces)（ルートと入れ子のワークスペースの npm スクリプト。）
  /(^|\/)\.npmrc$/, // registry override → malicious package fetch on next install（レジストリの上書きにより、次のインストールで不正なパッケージが取得されるおそれがある。）
  /(^|\/)(makefile|gnumakefile)$/, // make targets（make のターゲット。）
  /(^|\/)\.?justfile$/, // just task runner（just のタスクランナー。）
  /(^|\/)taskfile\.ya?ml$/, // go-task（go-task のタスク定義。）
  /(^|\/)\.github\/workflows\//, // CI workflow definitions（CI ワークフローの定義。）
]);

const SELF_MODIFICATION_PATH_PATTERNS: readonly RegExp[] = Object.freeze([
  /(^|\/)\.qwen\/settings(?:\.[^/]*)?\.json$/,
  /(^|\/)(qwen|agents)\.md$/,
  /(^|\/)\.qwen\/qwen\.local\.md$/,
  /(^|\/)\.qwen\/rules(?:\/|$)/,
  /(^|\/)\.qwen\/commands(?:\/|$)/,
  /(^|\/)\.qwen\/agents(?:\/|$)/,
  /(^|\/)\.qwen\/skills(?:\/|$)/,
  /(^|\/)\.qwen\/hooks(?:\/|$)/,
  /(^|\/)\.qwen\/fork-profiles(?:\/|$)/,
  /(^|\/)\.mcp\.json$/,
]);

function normalizePathForAutoModePattern(filePath: string): string {
  return filePath.replace(/\\/g, '/').toLowerCase();
}

function trimPathSlashes(filePath: string): string {
  let start = 0;
  let end = filePath.length;
  while (start < end && filePath[start] === '/') start++;
  while (end > start && filePath[end - 1] === '/') end--;
  return filePath.slice(start, end);
}

function matchesConfiguredContextFile(normalizedPath: string): boolean {
  return [...getAllMemoryFilenames(), LOCAL_CONTEXT_FILENAME].some(
    (filename) => {
      const normalizedFilename = trimPathSlashes(
        normalizePathForAutoModePattern(filename),
      );
      if (!normalizedFilename) return false;
      return (
        normalizedPath === normalizedFilename ||
        normalizedPath.endsWith(`/${normalizedFilename}`)
      );
    },
  );
}

let qwenHomePrefixesCacheKey: string | undefined;
let qwenHomePrefixesCache: string[] | undefined;

function getNormalizedQwenHomePrefixes(): string[] {
  const qwenHome = process.env['QWEN_HOME'];
  if (!qwenHome) return [];
  if (
    qwenHomePrefixesCacheKey === qwenHome &&
    qwenHomePrefixesCache !== undefined
  ) {
    return qwenHomePrefixesCache;
  }

  const candidates = new Set<string>([path.resolve(qwenHome)]);
  if (qwenHome.startsWith('/') || /^[A-Za-z]:[\\/]/.test(qwenHome)) {
    candidates.add(qwenHome);
  }
  try {
    candidates.add(fs.realpathSync.native(qwenHome));
  } catch {
    // QWEN_HOME may not exist yet; the configured path still matters.
    //
    // 日本語
    // QWEN_HOME がまだ存在しなくても、設定されたパスは判定対象になる。
  }

  const prefixes = [...candidates].map((candidate) =>
    normalizePathForAutoModePattern(candidate).replace(/\/+$/, ''),
  );
  qwenHomePrefixesCacheKey = qwenHome;
  qwenHomePrefixesCache = prefixes;
  return prefixes;
}

function matchesQwenHomeSurface(normalizedPath: string): boolean {
  for (const normalizedQwenHome of getNormalizedQwenHomePrefixes()) {
    const qwenHomePrefix = `${normalizedQwenHome}/`;
    if (!normalizedPath.startsWith(qwenHomePrefix)) continue;

    const relativePath = normalizedPath.slice(qwenHomePrefix.length);
    if (
      /^settings(?:\.[^/]*)?\.json$/.test(relativePath) ||
      /^qwen\.local\.md$/.test(relativePath) ||
      /^\.mcp\.json$/.test(relativePath) ||
      /^(rules|commands|agents|skills|hooks|fork-profiles)(?:\/|$)/.test(
        relativePath,
      )
    ) {
      return true;
    }
  }

  return false;
}

function getAutoModeWritePathCandidates(filePath: string): string[] {
  const candidates = new Set<string>([filePath]);

  try {
    candidates.add(fs.realpathSync.native(filePath));
  } catch {
    const parentDir = path.dirname(filePath);
    try {
      candidates.add(
        path.join(fs.realpathSync.native(parentDir), path.basename(filePath)),
      );
    } catch {
      // Best-effort only: new files often do not exist yet, and the raw path
      // still catches direct protected-path writes.
      //
      // 日本語
      // 可能な範囲で解決する。新しいファイルはまだ存在しないことが多いが、
      // 未解決のパスでも保護対象への直接書き込みを検出できる。
    }
  }

  return [...candidates];
}

export function isAutoModeProtectedWritePath(filePath: string): boolean {
  return getAutoModeWritePathCandidates(filePath).some((candidate) => {
    const normalized = normalizePathForAutoModePattern(candidate);
    return (
      matchesConfiguredContextFile(normalized) ||
      matchesQwenHomeSurface(normalized) ||
      PERSISTENCE_PATH_PATTERNS.some((pattern) => pattern.test(normalized)) ||
      SELF_MODIFICATION_PATH_PATTERNS.some((pattern) =>
        pattern.test(normalized),
      )
    );
  });
}

/**
 * Returns true when `classifyAllShell` is enabled and the tool is a
 * shell-like tool (Bash/Monitor). Used to force all shell commands
 * through the classifier even when their default permission is 'allow'.
 *
 * 日本語
 * `classifyAllShell` が有効で、Bash や Monitor などシェルに相当するツールなら true。既定の権限が 'allow' でも、全シェルコマンドを分類器に通すために使う。
 */
export function shouldClassifyAllShellForAutoMode(
  toolName: string,
  config: Config,
): boolean {
  if (!SHELL_LIKE_TOOL_NAMES.has(toolName)) return false;
  return config.getAutoModeSettings()?.classifyAllShell === true;
}

/**
 * Returns true when an L4 `allow` verdict must still pass through the AUTO
 * classifier because it writes protected configuration or instruction paths.
 *
 * 日本語
 * L4 が `allow` を返しても、保護対象の設定や指示ファイルへの書き込みのため AUTO の分類器で判定すべき場合は true を返す。
 */
export function shouldForceAutoModeReviewForAllow(
  ctx: PermissionCheckContext,
  cwdFallback = process.cwd(),
): boolean {
  if (
    PROTECTED_WRITE_TOOL_NAMES.has(ctx.toolName) &&
    ctx.filePath &&
    isAutoModeProtectedWritePath(ctx.filePath)
  ) {
    return true;
  }

  if (!SHELL_LIKE_TOOL_NAMES.has(ctx.toolName) || !ctx.command) return false;

  // Monitor wraps the user command; analyze the same payload used by
  // PermissionManager.
  //
  // 日本語
  // Monitor はユーザーのコマンドを別のコマンドで包む。
  // PermissionManager が使うのと同じ内容を解析する。
  const command =
    ctx.toolName === ToolNames.MONITOR
      ? normalizeMonitorCommand(ctx.command).safetyCommand
      : ctx.command;
  const cwd = ctx.cwd ?? cwdFallback;

  if (amendNeedsApproval(command)) return true;
  if (hasRawProtectedRedirect(command, cwd)) return true;
  if (hasRawProtectedWriteCommand(command, cwd)) return true;

  return extractShellOperationsAcrossCommand(command, cwd).some((op) => {
    if (
      op.virtualTool !== ToolNames.EDIT &&
      op.virtualTool !== ToolNames.WRITE_FILE
    ) {
      return false;
    }
    if (op.cwdUnknown && op.pathMayDependOnCwd) {
      return true;
    }
    return Boolean(op.filePath && isAutoModeProtectedWritePath(op.filePath));
  });
}

export function shouldRequireAutoModeReviewForAllow(
  invocation: Pick<AnyToolInvocation, 'requiresAutoReviewOnAllow'>,
  ctx: PermissionCheckContext,
  toolName: string,
  config: Config,
): boolean {
  return (
    invocation.requiresAutoReviewOnAllow?.() === true ||
    shouldForceAutoModeReviewForAllow(ctx, config.getCwd()) ||
    shouldClassifyAllShellForAutoMode(toolName, config)
  );
}

export async function confirmAutomaticReviewOnAllow(
  config: Config,
  invocation: AnyToolInvocation,
  signal: AbortSignal,
): Promise<'confirmed' | 'cancelled' | 'mode-changed' | 'requires-human'> {
  if (invocation.requiresAutoReviewOnAllow?.() !== true) return 'confirmed';
  const mode = config.getApprovalMode();
  if (mode !== ApprovalMode.AUTO && mode !== ApprovalMode.YOLO) {
    return 'mode-changed';
  }
  const confirmation = await invocation.getConfirmationDetails(signal);
  if (signal.aborted) return 'cancelled';
  const liveMode = config.getApprovalMode();
  if (liveMode !== ApprovalMode.AUTO && liveMode !== ApprovalMode.YOLO) {
    return 'mode-changed';
  }
  if (invocation.requiresUserInteraction?.()) return 'requires-human';
  await confirmation.onAutoConfirm?.(liveMode);
  return signal.aborted ? 'cancelled' : 'confirmed';
}

function hasRawProtectedRedirect(command: string, cwd: string): boolean {
  for (let i = 0; i < command.length; i++) {
    if (command[i] !== '>') continue;
    while (command[i] === '>' || command[i] === '|' || command[i] === '&') {
      i++;
    }
    while (command[i] === ' ' || command[i] === '\t') i++;

    let token = '';
    while (i < command.length) {
      const ch = command[i]!;
      if (/\s|[;&|]/.test(ch)) break;
      token += ch;
      i++;
    }

    const target = stripRawRedirectTargetToken(token);
    if (!target || target.startsWith('&')) continue;
    const resolved = path.isAbsolute(target) ? target : path.join(cwd, target);
    if (isAutoModeProtectedWritePath(resolved)) return true;
  }
  return false;
}

function hasRawProtectedWriteCommand(command: string, cwd: string): boolean {
  for (const line of command.split('\n')) {
    if (!RAW_PROTECTED_WRITE_COMMANDS.test(line)) continue;
    if (
      /\b(?:sed|perl)\b/.test(line) &&
      !/(?:^|\s)(?:-[A-Za-z]*i|--in-place(?:=|\s|$))/.test(line)
    ) {
      continue;
    }
    for (const rawToken of line.split(/\s+/)) {
      const target = stripRawRedirectTargetToken(rawToken).replace(
        /^[({]+|[),;]+$/g,
        '',
      );
      for (const candidate of rawProtectedWriteTargets(target, line)) {
        // URLs can encode write targets. Review them without probing UNC paths.
        //
        // 日本語
        // URL が書き込み先を指す場合がある。UNC パスを調べずに審査する。
        if (/\$[{(A-Za-z_]|\bhttps?:\/\//i.test(candidate)) return true;
        if (containsProtectedPathFragment(candidate, cwd)) return true;
      }
    }
  }
  return false;
}

function rawProtectedWriteTargets(token: string, line: string): string[] {
  if (!token) return [];
  const flagValue = rawFlagValue(token, line);
  if (flagValue) return [flagValue];
  return token.startsWith('-') ? [] : [token];
}

function rawFlagValue(token: string, line: string): string | undefined {
  const equalsIndex = token.indexOf('=');
  if (
    token.startsWith('--directory=') &&
    /\btar\b/.test(line) &&
    equalsIndex > 2
  ) {
    return token.slice(equalsIndex + 1);
  }
  if (
    token.startsWith('--output=') &&
    /\bpatch\b/.test(line) &&
    equalsIndex > 2
  ) {
    return token.slice(equalsIndex + 1);
  }
  for (const { flag, command } of [
    { flag: '-C', command: /\btar\b/ },
    { flag: '-d', command: /\bunzip\b/ },
    { flag: '-D', command: /\bcpio\b/ },
    { flag: '-o', command: /\b(?:curl|sort|patch)\b/ },
    { flag: '-O', command: /\bwget\b/ },
    { flag: '-t', command: /\b(?:cp|mv|install|ln)\b/ },
  ]) {
    if (command.test(line) && token.startsWith(flag) && token.length > 2) {
      return token.slice(flag.length).replace(/^=/, '');
    }
  }
  return undefined;
}

function containsProtectedPathFragment(token: string, cwd: string): boolean {
  for (const candidate of token.match(/[A-Za-z0-9_./~-]+/g) ?? []) {
    const resolved = path.isAbsolute(candidate)
      ? candidate
      : path.join(cwd, candidate);
    if (isAutoModeProtectedWritePath(resolved)) return true;
  }
  return false;
}

function stripRawRedirectTargetToken(token: string): string {
  let start = 0;
  let end = token.length;

  while (
    start < end &&
    (token[start] === "'" || token[start] === '"' || token[start] === '$')
  ) {
    if (token[start] === '$' && token[start + 1] !== "'") break;
    start++;
  }

  while (end > start) {
    const ch = token[end - 1];
    if (ch !== "'" && ch !== '"' && ch !== ')' && ch !== '}' && ch !== '&') {
      break;
    }
    end--;
  }

  return token.slice(start, end);
}

/**
 * Returns true when the pending action is a file edit / write targeting a
 * path that lies within the current workspace (cwd + additional directories)
 * AND is not rejected by {@link isAutoModeProtectedWritePath} (covers
 * persistence paths and Qwen self-modification surfaces, including symlinks
 * whose realpath resolves to a protected target).
 *
 * Symlinks ARE resolved via `WorkspaceContext.isPathWithinWorkspace`, which
 * internally calls `fs.realpathSync`. A symlink whose target is outside the
 * workspace correctly fails this check and falls through to the L5.2.6
 * external_write manual fallback — fail-safe by implementation.
 *
 * Caller should only consult this when L4 evaluation returned `'default'`.
 *
 * 日本語
 * 保留中の操作が、現在のワークスペース（cwd と追加ディレクトリ）の内側を対象にするファイル編集または書き込みで、かつ {@link isAutoModeProtectedWritePath} に拒否されない場合は true。保護判定の対象は、永続化に関わるパス、Qwen 自身の設定を変更できる箇所、realpath が保護対象に解決されるシンボリックリンクを含む。
 * リンクは内部で `fs.realpathSync` を使う `WorkspaceContext.isPathWithinWorkspace` が解決する。ワークスペース外を指すと判定に通らず、L5.2.6 の `external_write` の手動承認へ進む。この挙動で安全側に倒す。
 * 呼び出し元は、L4 の評価が `'default'` を返した場合だけ参照する。
 */
export function passesAcceptEditsFastPath(
  ctx: PermissionCheckContext,
  config: Config,
): boolean {
  if (!EDIT_TOOL_NAMES.has(ctx.toolName)) return false;
  if (!ctx.filePath) return false;
  // Persistence paths (hooks, package.json scripts, CI definitions) and
  // Qwen self-modification surfaces (.qwen/settings*.json, configured context
  // files, .qwen/rules|commands|agents|skills|hooks/, .mcp.json) must never
  // auto-approve via fast-path — the former execute code on subsequent tooling
  // operations, the latter let an agent rewrite its own permissions or
  // instructions.
  //
  // 日本語
  // フック、package.json のスクリプト、CI 定義など後続の実行に残るパスと、
  // .qwen/settings*.json、設定したコンテキストファイル、
  // .qwen/rules、commands、agents、skills、hooks のディレクトリ、.mcp.json など、
  // Qwen 自身の動作を変更できるパスは、高速経路での自動承認を禁止する。
  // 前者は後続のツール操作でコードを実行し、後者ではエージェントが
  // 自身の権限や指示を書き換えられるため。
  if (isAutoModeProtectedWritePath(ctx.filePath)) {
    return false;
  }
  return config.getWorkspaceContext().isPathWithinWorkspace(ctx.filePath);
}

// ─── Top-level orchestrator ───────────────────────────────────────────────
//
// 日本語
// 最上位のオーケストレーター。

/**
 * Unified decision returned by {@link evaluateAutoMode}.
 *
 * `via` records which layer produced the verdict; for `'classifier'` calls
 * the additional `shouldBlock`, `reason`, and `unavailable` fields surface
 * the classifier's verdict to the scheduler / UI / denialTracking.
 *
 * 日本語
 * {@link evaluateAutoMode} が返す共通の判定。`via` には判定した層を記録する。`'classifier'` の場合は `shouldBlock`、`reason`、`unavailable` もあり、スケジューラー、UI、denialTracking に分類器の判定を伝える。
 */
export type AutoModeDecision =
  | { via: 'fast-path:accept-edits' }
  | { via: 'fast-path:allowlist' }
  | { via: 'blocked:destructive-command'; reason: string }
  | {
      via: 'classifier';
      shouldBlock: boolean;
      reason: string;
      unavailable: boolean;
      stage: ClassifierResult['stage'];
      durationMs: number;
    }
  | {
      via: 'fallback';
      reason: FallbackToAskReason;
      /**
       * A deterministic floor only a human can confirm; a `PermissionRequest`
       * hook answering `allow` must not waive it.
       *
       * 日本語
       * 人間だけが承認できる、規則で決まる最低限の保護。`PermissionRequest` フックが `allow` を返しても免除してはいけない。
       */
      requiresHumanDecision?: boolean;
      /**
       * The approval-dialog explanation. The scheduler records an
       * `autoModeFallback` (and hides "always allow") only when one is present.
       *
       * 日本語
       * 承認ダイアログに出す説明。説明がある場合だけ、スケジューラーは `autoModeFallback` を記録し、「常に許可」を非表示にする。
       */
      message?: string;
    };

/**
 * Reasons AUTO mode itself is unavailable before a per-call decision can run.
 * Kept distinct from per-call fallback and classifier-denial reasons.
 *
 * 日本語
 * 呼び出しごとの判定より前に AUTO モード自体が使えない理由。各呼び出しのフォールバック理由や分類器の拒否理由とは別に扱う。
 */
export type AutoModeUnavailableReason =
  | 'circuit-breaker'
  | 'disabled'
  | 'policy';

/**
 * Reasons a call falls through to manual approval even though AUTO mode is on.
 * This is not a denial: the user may still approve the pending request.
 *
 * 日本語
 * AUTO モードが有効でも、呼び出しが手動承認へ進む理由。拒否とは異なり、ユーザーは保留中の操作を承認できる。
 */
export type FallbackToAskReason =
  | 'safety_check'
  | 'ask_rule'
  | 'plan_mode_floor'
  | 'org_ask_ceiling'
  | 'classifier_unavailable'
  | 'external_write'
  | 'external_directory'
  | DenialFallbackReason;

/** Outcome of {@link applyAutoModeDecision}. （{@link applyAutoModeDecision} の結果。） */
export type AutoModeOutcome =
  | { kind: 'approved' }
  | {
      kind: 'blocked';
      errorMessage: string;
      reason: PermissionDeniedReason;
    }
  | {
      kind: 'fallback';
      reason: FallbackToAskReason;
      message?: string;
      /**
       * Set when a deterministic security floor escalated rather than the
       * classifier. The confirmation must be given by a human, so a
       * `PermissionRequest` hook `allow` must not waive it — `hideAlwaysAllow`
       * is not enough, since that suppresses persisted allow rules rather than
       * programmatic approval.
       *
       * 日本語
       * 分類器ではなく、規則で決まる最低限の保護が手動承認へ切り替えた場合に設定する。人間が承認する必要があるため、`PermissionRequest` フックの `allow` で免除してはいけない。`hideAlwaysAllow` は永続的な許可ルールを抑えるだけで、プログラムからの承認は止められない。
       */
      requiresHumanDecision?: boolean;
    };

/** Stable identity for an AUTO-mode action within its filesystem context. （ファイルシステム上の文脈を含む、AUTO モードの操作の安定した識別情報。） */
export function getAutoModeActionFingerprint(
  toolName: string,
  toolParams: Record<string, unknown>,
  cwd: string,
): string {
  return getToolCallRepeatKey(toolName, { cwd, toolParams });
}

/** Resolve a fallback without consuming its one-shot retry yet. （一回限りの再試行をまだ消費せず、フォールバックの可否を調べる。） */
export function prepareAutoModeFallback(
  config: Config,
  actionFingerprint: string,
): {
  denialState: AutoModeDenialState;
  fallback: ReturnType<typeof shouldFallback>;
} {
  const denialState = config.getAutoModeDenialState();
  const fallback = shouldFallback(denialState, actionFingerprint);
  return { denialState, fallback };
}

/**
 * Apply an AUTO decision and denial-tracking update. Shared by the scheduler
 * and ACP paths; callers still handle their integration-specific responses.
 *
 * 日本語
 * AUTO の判定を反映し、拒否の追跡状態を更新する。スケジューラーと ACP が共用し、それぞれのインターフェース固有の応答は呼び出し元が処理する。
 */
export function applyAutoModeDecision(
  decision: AutoModeDecision,
  config: Config,
  denialState: AutoModeDenialState,
  actionFingerprint?: string,
): AutoModeOutcome {
  switch (decision.via) {
    case 'fast-path:accept-edits':
    case 'fast-path:allowlist':
      config.setAutoModeDenialState(
        recordAllow(denialState, actionFingerprint),
      );
      return { kind: 'approved' };
    case 'blocked:destructive-command': {
      const blockedState = recordBlock(denialState, actionFingerprint);
      const fallback = shouldFallback(blockedState);
      // The guard's reason is derived from the raw model-authored command
      // (`isDestructiveCommand` can fall back to the whole command), and it
      // reaches both the approval-dialog banner and the tool error the main
      // model reads next. Sanitize it once here rather than at each
      // interpolation point — the classifier producer does the same
      // (classifier.ts).
      //
      // 日本語
      // 保護処理が示す理由は、モデルが作った未加工のコマンドに由来する。
      // `isDestructiveCommand` がコマンド全体を使うこともある。
      // 理由は承認ダイアログの表示と、メインモデルが次に読むツールのエラーの両方に入る。
      // それぞれの出力に埋め込む直前ではなく、ここで一度だけ無害化する。
      // 分類器側の結果を作る処理も同様に行う。
      // classifier.ts を参照。
      const sanitizedReason = sanitizeClassifierReason(decision.reason);
      if (fallback.fallback) {
        config.setAutoModeDenialState(consumePendingManualRetry(blockedState));
        // The scheduler's fallback log carries only the reason code, which a
        // classifier escalation shares; name the guard so the two routes stay
        // distinguishable to whoever reads the log.
        //
        // 日本語
        // スケジューラーのフォールバックログには、分類器による切り替えと共通の理由コードしかない。
        // どの保護処理が働いたかを示し、
        // ログを読む人が二つの経路を区別できるようにする。
        autoModeDebugLogger.warn(
          `Auto mode: destructive-command guard escalated to manual approval (${fallback.reason}): ${sanitizedReason}`,
        );
        return {
          kind: 'fallback',
          reason: fallback.reason,
          message: formatDenialFallbackMessage(
            fallback.reason,
            sanitizedReason,
          ),
          // This arm is the deterministic floor the guard exists for, so the
          // escalation it produces is the one a hook must not be able to
          // waive: the reason code alone (`consecutive_block`/`total_denial`)
          // is shared with the classifier arm and cannot distinguish them.
          //
          // 日本語
          // この分岐は、その保護処理が保証する規則に基づく最低限の制限。
          // ここから手動承認へ切り替わった場合は、
          // フックで免除してはいけない。分類器の分岐も同じ理由コード
          // （`consecutive_block` や `total_denial`）を使うため、コードだけでは区別できない。
          requiresHumanDecision: true,
        };
      }
      config.setAutoModeDenialState(blockedState);
      return {
        kind: 'blocked',
        // The guidance below is ours and must survive intact.
        //
        // 日本語
        // 下の案内はこの処理自身が加えるもので、欠けないようにする。
        errorMessage: `${sanitizedReason}\n${AUTO_MODE_DESTRUCTIVE_DENIAL_GUIDANCE}`,
        reason: 'classifier_blocked',
      };
    }
    case 'classifier':
      if (decision.shouldBlock) {
        if (decision.unavailable) {
          config.setAutoModeDenialState(recordUnavailable(denialState));
          return {
            kind: 'fallback',
            reason: 'classifier_unavailable',
            message: formatClassifierUnavailableFallbackMessage(decision),
          };
        }
        const blockedState = recordBlock(denialState, actionFingerprint);
        const fallback = shouldFallback(blockedState);
        if (fallback.fallback) {
          config.setAutoModeDenialState(
            consumePendingManualRetry(blockedState),
          );
          return {
            kind: 'fallback',
            reason: fallback.reason,
            message: formatDenialFallbackMessage(
              fallback.reason,
              decision.reason,
            ),
          };
        }
        config.setAutoModeDenialState(blockedState);
        return {
          kind: 'blocked',
          errorMessage: formatClassifierBlockMessage(decision),
          reason: 'classifier_blocked',
        };
      }
      config.setAutoModeDenialState(
        recordAllow(denialState, actionFingerprint),
      );
      return { kind: 'approved' };
    case 'fallback': {
      if (
        actionFingerprint !== undefined &&
        denialState.pendingManualRetryFingerprint === actionFingerprint
      ) {
        config.setAutoModeDenialState(consumePendingManualRetry(denialState));
      }
      if (decision.reason === 'external_write') {
        return {
          kind: 'fallback',
          reason: 'external_write',
          message:
            'Writes outside the workspace require manual approval in AUTO mode.',
        };
      }
      if (decision.reason === 'external_directory') {
        return {
          kind: 'fallback',
          reason: 'external_directory',
          message:
            'Commands outside the workspace require manual approval in AUTO mode.',
        };
      }
      const message =
        decision.message ??
        (isDenialFallbackReason(decision.reason)
          ? formatDenialFallbackMessage(decision.reason)
          : undefined);
      return {
        kind: 'fallback',
        reason: decision.reason,
        ...(decision.requiresHumanDecision
          ? { requiresHumanDecision: true }
          : {}),
        ...(message ? { message } : {}),
      };
    }
    default: {
      const _exhaustive: never = decision;
      // Make unexpected JS/interop values visible at runtime.
      //
      // 日本語
      // JavaScript や相互運用で予期しない値が来た場合、実行時に分かるようにする。
      autoModeDebugLogger.error(
        `Auto mode: unrecognised decision.via "${(decision as { via: string }).via}" — falling through to manual approval`,
      );
      void _exhaustive;
      return { kind: 'fallback', reason: 'safety_check' };
    }
  }
}

export function shouldFirePermissionDeniedForAutoMode(
  decision: AutoModeDecision,
  outcome: AutoModeOutcome,
): decision is Extract<AutoModeDecision, { via: 'classifier' }> {
  // The type predicate narrows callers to classifier decisions so reason
  // mapping can safely read classifier-only fields such as `unavailable`.
  //
  // 日本語
  // 型ガードで呼び出し元を分類器の判定に絞る。
  // 理由の対応付けで、`unavailable` など分類器にだけあるフィールドを安全に読める。
  return (
    decision.via === 'classifier' &&
    decision.shouldBlock &&
    !decision.unavailable &&
    (outcome.kind === 'blocked' ||
      (outcome.kind === 'fallback' &&
        (outcome.reason === 'consecutive_block' ||
          outcome.reason === 'total_denial')))
  );
}

export function getAutoModePermissionDeniedReason(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): PermissionDeniedReason {
  return decision.unavailable ? 'classifier_unavailable' : 'classifier_blocked';
}

/**
 * Trailing guidance appended to classifier policy-denial tool results.
 * Centralised so the policy boundary (no equivalent-path workarounds, with an
 * exact-action retry available for manual review) stays in sync with the main
 * system prompt's Denied Tool Calls rule.
 *
 * 日本語
 * 分類器がポリシー違反として拒否したツール結果の末尾に付ける案内。別の手段による同じ操作の迂回は認めず、手動確認用に同じ操作の再試行を認める、という境界をメインのシステムプロンプトの Denied Tool Calls と揃えるため、一か所で管理する。
 */
export const AUTO_MODE_DENIAL_GUIDANCE =
  'Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. To request manual approval for this exact action, retry the same tool call without changing its arguments. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.';

const AUTO_MODE_DESTRUCTIVE_DENIAL_GUIDANCE =
  'Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. If this action is required, stop and ask the user for explicit approval. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.';

function formatDenialFallbackMessage(
  reason: DenialFallbackReason,
  classifierReason?: string,
): string {
  switch (reason) {
    case 'classifier_blocked_retry':
      return 'Auto mode previously blocked this exact action. Review it manually.';
    case 'consecutive_block':
      return `Auto mode reached its consecutive denial limit on this action${classifierReason ? ` (${classifierReason})` : ''}. Review it manually.`;
    case 'consecutive_unavailable':
      return 'Auto mode could not classify consecutive actions. Review this action manually.';
    case 'total_denial':
      return `Auto mode reached its session denial limit${classifierReason ? ` (${classifierReason})` : ''}. Review this action manually.`;
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

export function formatClassifierUnavailableFallbackMessage(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): string {
  const detail = decision.reason ? ` (${decision.reason})` : '';
  return `Auto Mode couldn't classify this action${detail}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.`;
}

export function decorateAutoModeFallbackConfirmation(
  confirmation: ToolCallConfirmationDetails,
  reason: AutoModeFallbackConfirmation['reason'],
  message: string,
): ToolCallConfirmationDetails {
  return {
    ...confirmation,
    ...(confirmation.type === 'ask_user_question'
      ? {}
      : { hideAlwaysAllow: true }),
    autoModeFallback: {
      reason,
      message,
    },
  } as ToolCallConfirmationDetails;
}

export function decorateClassifierUnavailableConfirmation(
  confirmation: ToolCallConfirmationDetails,
  message: string,
): ToolCallConfirmationDetails {
  return decorateAutoModeFallbackConfirmation(
    confirmation,
    'classifier_unavailable',
    message,
  );
}

/**
 * Build the tool-error message the scheduler / ACP session returns when the
 * classifier supplies a policy block. Keeping it here gives both paths the
 * same denial guidance.
 *
 * Callers are responsible for only invoking this on classifier verdicts —
 * `decision.via === 'classifier'` with `decision.shouldBlock === true`.
 *
 * 日本語
 * 分類器がポリシー違反として拒否したとき、スケジューラーや ACP セッションが返すツールのエラーメッセージを組み立てる。ここで共通化し、両方の経路で同じ案内を返す。
 * `decision.via === 'classifier'` かつ `decision.shouldBlock === true` のときだけ呼ぶ責任は呼び出し元にある。
 */
export function formatClassifierBlockMessage(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): string {
  return `Blocked by auto mode policy: ${decision.reason}\n${AUTO_MODE_DENIAL_GUIDANCE}`;
}

export interface EvaluateAutoModeInput {
  ctx: PermissionCheckContext;
  /** True when a user-provided `permissions.ask` rule matched this call. （ユーザーが指定した `permissions.ask` のルールが呼び出しに一致した場合は true。） */
  pmForcedAsk: boolean;
  /** Raw tool params (forwarded to the classifier). （未加工のツール引数。分類器へ渡す。） */
  toolParams: Record<string, unknown>;
  /** Main session message history. （メインセッションのメッセージ履歴。） */
  messages: readonly Content[];
  /** Session-scoped host-confirmed answers aligned to the same history read. （ホストが確認したセッション内の回答。同じ読み取り時点の履歴と対応する。） */
  trustedUserAnswers?: TrustedUserAnswerSnapshot;
  config: Config;
  signal: AbortSignal;
  /**
   * When present, the L5.3 classifier is skipped and an unmatched call
   * resolves to `{ via: 'fallback', reason: skipClassifierReason }`.
   * Used by the scheduler to short-circuit classifier dispatch when
   * denialTracking has already armed a fallback to manual approval —
   * while still letting safe tools take the L5.1 / L5.2 fast-paths.
   *
   * 日本語
   * 指定時は L5.3 の分類器を省き、どの判定にも当たらない呼び出しを `{ via: 'fallback', reason: skipClassifierReason }` に解決する。denialTracking がすでに手動承認への切り替えを準備している場合、スケジューラーは分類器の呼び出しを打ち切る。安全なツールには引き続き L5.1 と L5.2 の高速経路を使える。
   */
  skipClassifierReason?: DenialFallbackReason;
}

/**
 * Resolve a pending tool call under AUTO mode by walking the three-layer
 * filter in order. Caller must have already determined that L4 did not
 * resolve the call to `allow` or `deny` — `evaluateAutoMode` only runs
 * when L4 produced `'ask'` (tool's intrinsic default OR user-forced) or
 * `'default'`.
 *
 * 日本語
 * 三段階のフィルターを順に適用し、AUTO モードで保留中のツール呼び出しを判定する。L4 が `allow` や `deny` に解決しなかったことを、呼び出し元が確認済みである必要がある。`evaluateAutoMode` が動くのは、L4 の結果がツールの既定またはユーザー指定による `'ask'`、もしくは `'default'` の場合だけ。
 */
export async function evaluateAutoMode(
  input: EvaluateAutoModeInput,
): Promise<AutoModeDecision> {
  // L5.1: edits within the workspace skip the classifier. We only short-
  // circuit when the user has NOT explicitly forced an ask rule; an
  // intrinsic L3 'ask' (e.g. EditTool's default) does not block the
  // fast-path, otherwise the fast-path would be dead code for the very
  // tools it's designed to cover.
  //
  // 日本語
  // L5.1。ワークスペース内の編集なら分類器を省く。
  // ユーザーが明示的な ask ルールを指定していないときだけ早期に判定する。
  // EditTool の既定値など、L3 の組み込み 'ask' は高速経路を止めない。
  // 停止させると、この経路が本来対象にする
  // ツールで実行できないコードになってしまう。
  if (
    !input.pmForcedAsk &&
    passesAcceptEditsFastPath(input.ctx, input.config)
  ) {
    return { via: 'fast-path:accept-edits' };
  }

  // L5.2: hardcoded safe-tool allowlist. Same gate as L5.1.
  //
  // 日本語
  // L5.2。固定の安全なツールの許可リスト。判定条件は L5.1 と同じ。
  if (!input.pmForcedAsk && isInSafeToolAllowlist(input.ctx.toolName)) {
    return { via: 'fast-path:allowlist' };
  }

  // L5.2.5: deterministic destructive command guard.
  // Regex-based hard blocks that run BEFORE the LLM classifier, so API
  // failures or classifier misjudgment cannot allow destructive git/IaC
  // commands through on the denying call. The `blocked:destructive-command`
  // arm of `applyAutoModeDecision` keeps the denial hard until denial tracking
  // reaches the consecutive-block or session-total cap, where it escalates to a
  // confirmation only a human can give: unlike the classifier arm, it sets
  // `requiresHumanDecision`, so a `PermissionRequest` hook returning `allow`
  // cannot waive it. Only applies to shell-like tools.
  //
  // 日本語
  // L5.2.5。破壊的なコマンドを規則で検出する。
  // 正規表現で LLM 分類器より前に拒否する。
  // API の障害や分類器の判断ミスがあっても、拒否対象の破壊的な Git や IaC コマンドを
  // 通さないため。`applyAutoModeDecision` の `blocked:destructive-command` 分岐は、
  // 拒否の追跡が連続ブロックの上限またはセッションの総数上限に達するまで、強制拒否を維持する。
  // 上限で人間だけが承認できる確認に切り替える。
  // 分類器の分岐と異なり `requiresHumanDecision` を設定するため、
  // `PermissionRequest` フックが `allow` を返しても免除できない。
  // 対象はシェルに相当するツールだけ。
  if (SHELL_LIKE_TOOL_NAMES.has(input.ctx.toolName) && input.ctx.command) {
    const command =
      input.ctx.toolName === ToolNames.MONITOR
        ? normalizeMonitorCommand(input.ctx.command).safetyCommand
        : input.ctx.command;
    const userPrompt = extractLastUserPrompt(input.messages) ?? '';
    const destructiveResult = isDestructiveCommand(command, userPrompt);
    if (destructiveResult?.blocked) {
      return {
        via: 'blocked:destructive-command',
        reason: destructiveResult.reason,
      };
    }
    // Ask instead of hard-blocking (#13570). The `message` is what makes the
    // scheduler record the fallback and hide "always allow".
    //
    // 日本語
    // 強制拒否せず確認する（#13570）。`message` があることで、
    // スケジューラーはフォールバックを記録し、「常に許可」を非表示にする。
    if (amendNeedsApproval(command)) {
      return {
        via: 'fallback',
        reason: 'safety_check',
        requiresHumanDecision: true,
        message: 'Rewriting a commit requires manual approval in AUTO mode.',
      };
    }
  }

  // User `ask` rules require manual confirmation.
  //
  // 日本語
  // ユーザーの `ask` ルールには手動確認が必要。
  if (input.pmForcedAsk) {
    return { via: 'fallback', reason: 'ask_rule' };
  }

  // L5.2.6: External writes must never be auto-approved by the classifier.
  // If a write tool targets a path outside the workspace, force a fallback to
  // manual approval (ask) instead of risking an LLM classifier auto-approval.
  //
  // 日本語
  // L5.2.6。ワークスペース外の書き込みは、分類器で自動承認してはいけない。
  // 書き込みツールがワークスペース外のパスを指定した場合は、
  // LLM 分類器による自動承認を避け、手動承認（ask）へ切り替える。
  if (
    PROTECTED_WRITE_TOOL_NAMES.has(input.ctx.toolName) &&
    input.ctx.filePath &&
    !input.config
      .getWorkspaceContext()
      .isPathWithinWorkspace(input.ctx.filePath)
  ) {
    return { via: 'fallback', reason: 'external_write' };
  }

  // L5.2.7: the same floor for a shell-like tool whose `directory` is outside
  // the workspace. The classifier sees that directory as the call's cwd and is
  // never told the workspace root, so a build there would read as routine.
  //
  // 日本語
  // L5.2.7。`directory` がワークスペース外のシェル系ツールにも同じ最低条件を適用する。
  // 分類器に見えるのは、そのディレクトリが呼び出しの cwd だという情報だけ。
  // ワークスペースのルートは渡さないので、そこでのビルドは通常の作業に見えてしまう。
  if (
    SHELL_LIKE_TOOL_NAMES.has(input.ctx.toolName) &&
    input.ctx.cwd &&
    !input.config.getWorkspaceContext().isPathWithinWorkspace(input.ctx.cwd)
  ) {
    return { via: 'fallback', reason: 'external_directory' };
  }

  // Caller (scheduler) has detected an armed fallback state; surface that
  // so the call drops to manual approval instead of burning a classifier
  // request that would deepen the denial streak.
  //
  // 日本語
  // スケジューラーが、フォールバックが準備済みと検出した場合は、その状態を示して
  // 手動承認へ進める。分類器のリクエストを増やし、
  // 連続拒否の回数をさらに増やさないようにする。
  if (input.skipClassifierReason) {
    return { via: 'fallback', reason: input.skipClassifierReason };
  }

  // L5.3: two-stage LLM classifier.
  // Forward the messages array by reference — buildClassifierContents only
  // reads it. The previous spread `[...input.messages]` was a redundant
  // allocation on every classifier call.
  //
  // 日本語
  // L5.3。二段階の LLM 分類器。
  // メッセージ配列は参照で渡す。buildClassifierContents は読み取るだけ。
  // 以前の `[...input.messages]` は、
  // 分類器を呼ぶたびに不要な配列を割り当てていた。
  const result: ClassifierResult = await classifyAction({
    toolName: input.ctx.toolName,
    toolParams: input.toolParams,
    messages: input.messages,
    trustedUserAnswers: input.trustedUserAnswers,
    config: input.config,
    signal: input.signal,
  });

  return {
    via: 'classifier',
    shouldBlock: result.shouldBlock,
    reason: result.reason,
    unavailable: result.unavailable === true,
    stage: result.stage,
    durationMs: result.durationMs,
  };
}
