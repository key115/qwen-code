/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Builds rich, tool-specific SerializableConfirmationDetails for the
 * permission confirmation UI.
 *
 * Extracted from ste-bridge.ts so the bridge can focus on wiring
 * StreamingToolExecutor into the Scheduler infrastructure.
 *
 * Each tool type (shell, edit/write, MCP, web-fetch, ask-user,
 * exit-plan-mode) produces a discriminated-union variant that the
 * PermissionQueue and ToolConfirmationMessage components can render
 * with appropriate formatting (bash highlighting, file diffs, etc.).
 *
 * 日本語
 * 権限確認 UI 向けに、ツールごとの詳細な SerializableConfirmationDetails を組み立てる。
 * ste-bridge.ts から切り出したもので、ブリッジ側は StreamingToolExecutor を Scheduler 基盤へ
 * つなぐ配線に専念できる。
 * ツールの種類（shell、edit/write、MCP、web-fetch、ask-user、exit-plan-mode）ごとに判別可能
 * ユニオンの各バリアントを生成し、PermissionQueue や ToolConfirmationMessage コンポーネントが
 * 適切な書式（bash のハイライト、ファイル差分など）で描画できるようにする。
 */

// 【補足】このファイルの役割（補足）: ツール実行前の「実行してよいですか？」ダイアログに表示する内容を作る。
// 例えば Edit ツールなら、承認前に差分（diff）を実際に計算して見せ、ユーザーが何が変わるのかを判断できるようにする。
// 主な呼び出し元（CLI 側）: packages/harness/cli/src/ui/permissions/PermissionQueue.tsx、
// packages/harness/cli/src/headless/controlStream.ts（SDK 経由の外部承認。projectConfirmationDetailsForExternalUse で
// サイズを制限）、packages/harness/cli/src/thread-manager/thread-session/host/sessionPermissionPrompt.ts。
// 出力型は tools/confirmation-details.ts で定義されている。

import type { AnyDeclarativeTool } from './tools.js';
import { Kind } from './tools.js';
import type { SerializableConfirmationDetails } from './confirmation-details.js';
import {
  AUTO_MODE_BREAKER_DECISION_POINT,
  type ToolPermissionReason,
} from './tool-checkers/checker-reasons.js';
import type { Question } from './ask-user-types.js';
import {
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  EDIT_TOOL_NAMES,
  EDIT_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_PARAM_MODE,
  VIDEO_GEN_PARAM_PROMPT,
  VIDEO_GEN_PARAM_MEDIA,
  VIDEO_GEN_PARAM_SIZE,
  VIDEO_GEN_PARAM_DURATION_SECONDS,
} from './tool-names.js';
import { getCommandRoots } from '../utils/shell-utils.js';
import { isCompoundCommand } from './shell-permissions/shellPermissions.js';
import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import { getAllParsedPowerShellCommands, parsePowerShellCommand } from './shell-permissions/powerShellParser.js';
import path from 'node:path';
import { displayPathForWorkspace, expandPath } from '../utils/paths.js';
import * as Diff from 'diff';
import {
  DEFAULT_DIFF_OPTIONS,
  getDiffStatFromPatch,
  adjustPatchLineNumbers,
} from './diffOptions.js';
import { applyEditToFile } from './edit.js';
import {
  readEditContext,
  openForScan,
  readCapped,
  CHUNK_SIZE,
} from '../utils/readEditContext.js';
import {
  normalizeNotebook,
  getCellSourceText,
  findCellByIdOrIndex,
} from '../utils/notebook.js';
import { parseWorkflowScript } from '../workflows/workflow-parser.js';
import { normalizeWorkflowToolArgs } from '../workflows/workflow-args.js';
import {
  createWorkflowRegistryFromConfig,
  WorkflowRegistry,
  type WorkflowRegistryConfigHost,
} from '../workflows/workflow-registry.js';
import { readWorkflowScriptFile } from '../workflows/workflow-storage.js';

// ---------------------------------------------------------------------------
// Edit / Write Diff Computation
// （Edit / Write の差分計算）
// ---------------------------------------------------------------------------


/**
 * Eagerly computes a diff for Edit/Write tools so the confirmation dialog
 * can show the user exactly what will change before they approve.
 *
 * For Edit tools, uses a windowed file scan (readEditContext) that reads
 * only ±3 lines around the old_string match — avoids loading the entire
 * file into memory. Falls back to diffing old_string vs new_string directly
 * when the file is too large, the needle isn't found, or the file doesn't exist.
 *
 * For Write tools, reads the full file (same as CC).
 *
 * Returns null for unsupported tool types (e.g. NotebookEdit).
 *
 * 日本語
 * Edit/Write ツールの差分を事前に計算し、承認前に何が変わるのかを確認ダイアログで正確に見せる。
 * Edit ツールでは、old_string の一致箇所の前後 ±3 行だけを読むウィンドウ走査（readEditContext）を使い、
 * ファイル全体をメモリに読み込まない。ファイルが大きすぎる・検索文字列が見つからない・ファイルが無い
 * 場合は、old_string と new_string を直接比較した差分にフォールバックする。
 * Write ツールではファイル全体を読む（CC と同じ）。
 * 未対応のツール種別では null を返す（例: NotebookEdit）。
 * 【注意: 実装との差異】現在の実装は NotebookEdit にも computeNotebookEditDiff で対応しており、
 * 「NotebookEdit は null」という記述は古い。
 * 【補足】「CC」は Claude Code を指すと思われる【推測】（参考実装との挙動合わせ）。
 */
async function computeEditConfirmationDetails(
  toolName: string,
  input: Record<string, unknown>,
  filePath: string,
  fileName: string,
): Promise<SerializableConfirmationDetails | null> {
  if (!filePath) return null;

  // Write tool: full-file read (CC also reads full file for Write)
  // Write ツール: ファイル全体を読む（CC も Write ではファイル全体を読む）
  if (toolName === WRITE_FILE_TOOL_NAME) {
    return computeWriteDiff(input, filePath, fileName);
  }

  // Edit tool: windowed scan
  // Edit ツール: ウィンドウ走査
  if (toolName === EDIT_TOOL_NAME) {
    return computeEditDiff(input, filePath, fileName);
  }

  // NotebookEdit tool: cell-level diff
  // NotebookEdit ツール: セル単位の差分
  if (toolName === NOTEBOOK_EDIT_TOOL_NAME) {
    return computeNotebookEditDiff(input, filePath, fileName);
  }

  return null;
}

/**
 * Computes diff for Write tool. Reads the current file content (capped at
 * 10 MB) and diffs against the proposed new content.
 *
 * 日本語
 * Write ツールの差分を計算する。現在のファイル内容（上限 10 MB）を読み、提案された新しい内容と比較する。
 * 【補足】ファイルが存在しなければ originalContent は null（新規作成として表示）。readCapped は上限超過で null を返す。
 */
async function computeWriteDiff(
  input: Record<string, unknown>,
  filePath: string,
  fileName: string,
): Promise<SerializableConfirmationDetails> {
  const newContent = (input['content'] as string) ?? '';

  let originalContent: string | null = null;
  const handle = await openForScan(filePath);
  if (handle !== null) {
    try {
      originalContent = await readCapped(handle);
    } finally {
      await handle.close();
    }
  }

  return buildEditDetails(fileName, filePath, originalContent, newContent);
}

/**
 * Computes diff for Edit tool using a windowed file scan.
 *
 * Decision tree (aligned with CC's FileEditToolDiff.loadDiffData):
 * ① old_string >= CHUNK_SIZE (8KB) → diff old_string vs new_string directly
 * ② File doesn't exist (ENOENT)    → diff old_string vs new_string directly
 * ③ replace_all=true or old_string='' → readCapped (full file, 10MB cap)
 * ④ Normal single edit              → readEditContext (±3 lines window)
 * ⑤ Any failure                     → fallback to old_string vs new_string
 *
 * 日本語
 * ウィンドウ走査を使って Edit ツールの差分を計算する。
 * 判定の流れ（CC の FileEditToolDiff.loadDiffData に合わせている）:
 * ① old_string が CHUNK_SIZE（8KB）以上 → old_string と new_string を直接比較
 * ② ファイルが存在しない（ENOENT）   → old_string と new_string を直接比較
 * ③ replace_all=true または old_string='' → readCapped（ファイル全体、上限 10MB）
 * ④ 通常の 1 箇所編集                → readEditContext（±3 行のウィンドウ）
 * ⑤ 何らかの失敗                     → old_string と new_string の比較にフォールバック
 * 【補足】⑤ の例外は呼び出し元 buildConfirmationDetails の try/catch で捕捉され、info 表示になる。
 */
async function computeEditDiff(
  input: Record<string, unknown>,
  filePath: string,
  fileName: string,
): Promise<SerializableConfirmationDetails> {
  const oldString = (input['old_string'] as string) ?? '';
  const newString = (input['new_string'] as string) ?? '';
  const replaceAll = input['replace_all'] === true;

  // ① Large old_string — skip file read entirely
  // ① 大きな old_string — ファイル読み込みを完全に省略する
  if (Buffer.byteLength(oldString, 'utf8') >= CHUNK_SIZE) {
    return buildEditDetails(fileName, filePath, oldString || null, newString);
  }

  // ③ replace_all or empty old_string → need full file content
  // ③ replace_all または空の old_string → ファイル全体の内容が必要
  if (replaceAll || oldString === '') {
    const handle = await openForScan(filePath);
    // ② File doesn't exist
    // ② ファイルが存在しない
    if (handle === null) {
      return buildEditDetails(fileName, filePath, oldString || null, newString);
    }
    try {
      const fullContent = await readCapped(handle);
      if (fullContent === null) {
        // File exceeds 10MB cap
        // ファイルが上限 10MB を超えている
        return buildEditDetails(
          fileName,
          filePath,
          oldString || null,
          newString,
        );
      }
      const newContent = applyEditToFile(
        fullContent,
        oldString,
        newString,
        replaceAll,
      );
      return buildEditDetails(fileName, filePath, fullContent, newContent);
    } finally {
      await handle.close();
    }
  }

  // ④ Normal single edit — windowed scan
  // ④ 通常の 1 箇所編集 — ウィンドウ走査
  const ctx = await readEditContext(filePath, oldString);

  // ② File doesn't exist (ENOENT)
  // ② ファイルが存在しない（ENOENT）
  if (ctx === null) {
    return buildEditDetails(fileName, filePath, oldString || null, newString);
  }

  // Needle not found within scan cap
  // 走査上限内で検索文字列（needle）が見つからなかった
  if (ctx.truncated || ctx.content === '') {
    return buildEditDetails(fileName, filePath, oldString || null, newString);
  }

  // Apply edit within the context window
  // 切り出したウィンドウ内で編集を適用する
  const newWindowContent = applyEditToFile(
    ctx.content,
    oldString,
    newString,
    false,
  );

  let fileDiff = Diff.createPatch(
    fileName,
    ctx.content,
    newWindowContent,
    'Current',
    'Proposed',
    DEFAULT_DIFF_OPTIONS,
  );

  // 【補足】ウィンドウはファイル途中から始まるため、差分の行番号（@@ -a,b +c,d @@）を実際の行番号にずらす。
  if (ctx.lineOffset > 1) {
    fileDiff = adjustPatchLineNumbers(fileDiff, ctx.lineOffset - 1);
  }

  const diffStat = getDiffStatFromPatch(fileDiff);

  return {
    type: 'edit',
    title: `Edit ${fileName}`,
    fileName,
    filePath,
    fileDiff,
    originalContent: ctx.content,
    newContent: newWindowContent,
    diffStat,
  };
}

/**
 * Computes a cell-level diff for NotebookEdit tool confirmation.
 *
 * Reads the current notebook, finds the target cell, and generates a unified
 * diff between the old cell source and the proposed new source.
 *
 * 日本語
 * NotebookEdit ツールの確認用に、セル単位の差分を計算する。
 * 現在のノートブックを読み、対象セルを探して、旧セルのソースと提案された新ソースの unified diff を作る。
 * 【補足】edit_mode: 'replace'（置換）/ 'insert'（挿入: 旧内容は空）/ 'delete'（削除: 新内容は空）。
 * 読み込みや JSON 解析に失敗した場合は旧内容 null として新内容だけを表示する。
 */
async function computeNotebookEditDiff(
  input: Record<string, unknown>,
  filePath: string,
  fileName: string,
): Promise<SerializableConfirmationDetails | null> {
  const newSource = (input['new_source'] as string) ?? '';
  const cellId = input['cell_id'] as string | undefined;
  const editMode = (input['edit_mode'] as string) ?? 'replace';

  const handle = await openForScan(filePath);
  if (handle === null) {
    return buildEditDetails(fileName, filePath, null, newSource);
  }

  let notebookContent: string | null;
  try {
    notebookContent = await readCapped(handle);
  } finally {
    await handle.close();
  }

  if (!notebookContent) {
    return buildEditDetails(fileName, filePath, null, newSource);
  }

  let notebook;
  try {
    notebook = normalizeNotebook(JSON.parse(notebookContent));
  } catch {
    return buildEditDetails(fileName, filePath, null, newSource);
  }

  // Look up existing cell source (shared by delete and replace)
  // 既存セルのソースを探す（delete と replace で共用）
  let originalContent: string | null = null;
  if (cellId && editMode !== 'insert') {
    const found = findCellByIdOrIndex(notebook.cells, cellId);
    if (found) {
      originalContent = getCellSourceText(found.cell);
    }
  }

  const newContent = editMode === 'delete' ? '' : newSource;
  if (editMode === 'insert') originalContent = '';

  return buildEditDetails(fileName, filePath, originalContent, newContent);
}

/** Builds edit confirmation details with diff computation. （差分を計算して、edit 型の確認詳細を組み立てる） */
function buildEditDetails(
  fileName: string,
  filePath: string,
  originalContent: string | null,
  newContent: string,
): SerializableConfirmationDetails {
  const fileDiff = Diff.createPatch(
    fileName,
    originalContent ?? '',
    newContent,
    'Current',
    'Proposed',
    DEFAULT_DIFF_OPTIONS,
  );
  const diffStat = getDiffStatFromPatch(fileDiff);
  return {
    type: 'edit',
    title: `Edit ${fileName}`,
    fileName,
    filePath,
    fileDiff,
    originalContent,
    newContent,
    diffStat,
  };
}

/**
 * Narrows an untyped record value to a string.
 *
 * The lint rule bans `typeof obj['key'] === 'string'` at the property access and asks
 * for a guard instead, which is also the form the rest of the package uses.
 *
 * 日本語
 * 型のないレコードの値を string に絞り込む。
 * lint ルールがプロパティアクセス箇所での `typeof obj['key'] === 'string'` を禁止し、代わりに
 * ガード関数を使うよう求めるため。パッケージの他の箇所もこの形を使っている。
 * 【補足】戻り値型 `value is string` は「型ガード（type guard）」。true を返した分岐では value が string 型として扱われる。
 */
function isString(value: unknown): value is string {
  return typeof value === 'string';
}

// 【補足】Workflow ツールの確認詳細を作る。実行されるスクリプトの出所（scriptPath / インライン script / 登録名 name）を
// 解決し、スクリプトのメタ情報（名前・説明）も解析して、ユーザーが何を実行するのか判断できるようにする。
async function buildWorkflowConfirmationDetails(
  input: Record<string, unknown>,
  message: string | undefined,
  targetDir?: string,
  workflowRegistryHost?: WorkflowRegistryConfigHost,
): Promise<SerializableConfirmationDetails> {
  const rawScript = input['script'];
  const rawName = input['name'];
  const rawScriptPath = input['scriptPath'];
  const inlineScript = isString(rawScript) ? rawScript : undefined;
  const workflowName = isString(rawName) ? rawName : undefined;
  const scriptPath = isString(rawScriptPath) ? rawScriptPath : undefined;

  // Keep confirmation metadata on the same source that Workflow.execute will
  // resolve: scriptPath > script > name. Never fall back to a lower-priority
  // source when the selected source is unreadable; execution will fail too.
  // 確認用メタデータは、Workflow.execute が解決するのと同じ出所に揃える: scriptPath > script > name。
  // 選ばれた出所が読めなくても、優先度の低い出所にフォールバックしてはならない（実行も同様に失敗するため）。
  let script = scriptPath ? undefined : inlineScript;
  let resolvedScriptPath = scriptPath;
  let source: 'inline' | 'name' | 'scriptPath' | 'unknown' = scriptPath
    ? 'scriptPath'
    : inlineScript
      ? 'inline'
      : workflowName
        ? 'name'
        : 'unknown';

  try {
    if (scriptPath && targetDir) {
      const resolved = await readWorkflowScriptFile(scriptPath, targetDir);
      script = resolved.script;
      resolvedScriptPath = resolved.scriptPath;
      source = 'scriptPath';
    } else if (!script && workflowName && targetDir) {
      const registry = workflowRegistryHost
        ? createWorkflowRegistryFromConfig(workflowRegistryHost)
        : WorkflowRegistry.createDefault(targetDir);
      const resolved = await registry.resolve(workflowName);
      script = resolved.script;
      resolvedScriptPath = resolved.scriptPath;
      source = 'name';
    }
  } catch {
    // Validation will surface unreadable scripts separately. The permission UI
    // still shows the available invocation metadata.
    // 読めないスクリプトは検証処理が別途報告する。権限 UI は利用可能な呼び出しメタデータだけでも表示する。
  }

  let meta;
  if (script) {
    try {
      meta = parseWorkflowScript(script).meta;
    } catch {
      // Validation owns syntax/meta errors; keep the confirmation renderable.
      // 構文やメタ情報のエラーは検証処理の担当。ここでは確認画面を描画可能なまま保つ。
    }
  }

  return {
    type: 'workflow',
    title: 'Run a dynamic workflow?',
    prompt: message,
    workflowName: meta?.name ?? workflowName,
    description: meta?.description,
    source,
    script,
    scriptPath: resolvedScriptPath,
    args: normalizeWorkflowToolArgs(input['args']),
    meta,
  };
}

// ---------------------------------------------------------------------------
// Public API
// （公開 API: 他モジュールや CLI から呼ばれる関数・型）
// ---------------------------------------------------------------------------

/** What a prompt tells the details builder beyond the input and message. （入力とメッセージ以外に、確認プロンプトが詳細ビルダーへ伝える情報） */
export interface ConfirmationPresentationOptions {
  /** The prompt's `persistable`; false hides the "always allow" option. （プロンプトの `persistable`。false なら「常に許可」の選択肢を隠す） */
  persistable?: boolean;
  /** The ask's attribution kind, when the check stated one. （チェックが帰属種別を示した場合の、その種別。安全チェック由来の確認かどうかの判別に使う） */
  safetyCheckKind?: string;
}

/**
 * The presentation options a prompt implies, for every channel that builds
 * confirmation details from an ask prompt.
 *
 * 日本語
 * 確認プロンプトから導かれる表示オプション。ask プロンプトから確認詳細を作るすべての経路（チャネル）で使う。
 */
export function presentationOptionsForPrompt(prompt: {
  reason: ToolPermissionReason;
  persistable?: boolean;
}): ConfirmationPresentationOptions {
  const { attribution } = prompt.reason;
  return {
    ...(prompt.persistable === false ? { persistable: false } : {}),
    ...(attribution.type === 'safetyCheck' && attribution.safetyCheckKind
      ? { safetyCheckKind: attribution.safetyCheckKind }
      : {}),
  };
}

/**
 * Builds a rich SerializableConfirmationDetails object based on the tool type.
 * This allows the PermissionQueue UI to render tool-specific information
 * (bash-highlighted commands, MCP server details, file paths, etc.)
 * instead of a generic text message.
 *
 * 日本語
 * ツールの種類に応じて、情報量の多い SerializableConfirmationDetails を組み立てる。
 * これにより PermissionQueue の UI は、汎用的なテキストメッセージではなく、ツール固有の情報
 * （bash ハイライト付きコマンド、MCP サーバーの詳細、ファイルパスなど）を描画できる。
 * 【補足】判定は上から順に: シェル系（exec）→ MCP → Edit/Write（差分）→ Workflow → WebFetch →
 * AskUser → ExitPlanMode → Read（file_read）→ VideoGen → それ以外は info。最初に当てはまった分岐の結果を返す。
 */
export async function buildConfirmationDetails(
  tool: AnyDeclarativeTool,
  input: Record<string, unknown>,
  message: string | undefined,
  planPath?: string,
  targetDir?: string,
  workflowRegistryHost?: WorkflowRegistryConfigHost,
  options?: ConfirmationPresentationOptions,
): Promise<SerializableConfirmationDetails> {
  const toolName = tool.name;

  // Shell tool → exec type (bash-highlighted command). Only when there IS a
  // command: Execute-kind tools may carry their payload in other fields
  // (BashInput sends `chars`, not `command`), and an empty exec detail would
  // hide the ask message. Those fall through to the message-based branches.
  // シェルツール → exec 型（bash ハイライト付きコマンド）。ただし command がある場合に限る。
  // Execute 種別のツールは別のフィールドに中身を持つことがあり（BashInput は `command` ではなく `chars` を送る）、
  // 空の exec 詳細だと ask メッセージが隠れてしまう。そうしたツールはメッセージベースの分岐へ流れる。
  // 【補足】ルートコマンド（例: `git status && npm test` → git, npm）を抽出し、複合コマンドかどうかも判定する。
  // PowerShell は専用パーサーで解析する。
  if (toolName === SHELL_TOOL_NAME || tool.kind === Kind.Execute) {
    const command = (input['command'] as string) ?? '';
    if (command) {
      const rawDesc = input['description'];
      const description =
        typeof rawDesc === 'string' && rawDesc.trim() ? rawDesc : undefined;
      const powerShellParse =
        toolName === POWERSHELL_TOOL_NAME
          ? await parsePowerShellCommand(command)
          : undefined;
      const powerShellCommands = powerShellParse
        ? getAllParsedPowerShellCommands(powerShellParse)
        : undefined;
      const roots = powerShellCommands
        ? powerShellCommands
            .map((entry) => entry.canonicalName ?? entry.name)
            .filter((name): name is string => !!name)
        : getCommandRoots(command, 'bash');
      const uniqueRoots = [...new Set(roots)];
      const compound =
        toolName === POWERSHELL_TOOL_NAME ? false : isCompoundCommand(command);
      const systemMessage =
        options?.safetyCheckKind && message ? message : undefined;
      return {
        type: 'exec',
        title: command,
        command,
        rootCommand:
          uniqueRoots.length > 1
            ? uniqueRoots.join(', ')
            : (uniqueRoots[0] ?? command),
        rootCommands: uniqueRoots,
        commands: [command],
        description,
        isCompound:
          (powerShellCommands ? powerShellCommands.length > 1 : compound) ||
          undefined,
        ...(systemMessage ? { systemMessage } : {}),
        ...(options?.persistable === false ? { persistable: false } : {}),
      };
    }
  }

  // MCP tool → mcp type (server/tool details + args)
  // MCP ツール → mcp 型（サーバー/ツールの詳細と引数）
  if (tool instanceof DiscoveredMCPTool) {
    return {
      type: 'mcp',
      title: `${tool.serverToolName} (${tool.serverName})`,
      serverName: tool.serverName,
      toolName: tool.serverToolName,
      toolDisplayName: tool.displayName,
      toolArgs: input,
      toolDescription: tool.description,
      toolParameterSchema: tool.parameterSchema,
    };
  }

  // Edit/Write tool → eagerly compute diff for confirmation UI
  // Edit/Write ツール → 確認 UI 用に差分を事前計算する
  if (EDIT_TOOL_NAMES.has(toolName)) {
    const filePath =
      (input['file_path'] as string) ??
      (input['notebook_path'] as string) ??
      '';
    const fileName = filePath ? path.basename(filePath) : toolName;

    try {
      const editDetails = await computeEditConfirmationDetails(
        toolName,
        input,
        filePath,
        fileName,
      );
      if (editDetails) {
        if (targetDir && editDetails.type === 'edit') {
          editDetails.displayPath = displayPathForWorkspace(
            filePath,
            targetDir,
          );
        }
        return editDetails;
      }
    } catch {
      // Unexpected error (e.g. diff library bug) — fall through to 'info'
      // 想定外のエラー（例: diff ライブラリの不具合）— 'info' 型にフォールバックする
    }

    return {
      type: 'info',
      title: `Edit ${fileName}`,
      prompt: message || `Allow editing ${filePath}?`,
    };
  }

  if (toolName === WORKFLOW_TOOL_NAME) {
    return buildWorkflowConfirmationDetails(
      input,
      message,
      targetDir,
      workflowRegistryHost,
    );
  }

  // Web fetch → info type with URLs
  // Web 取得 → URL 付きの info 型
  if (toolName === WEB_FETCH_TOOL_NAME) {
    const url = (input['url'] as string) ?? '';
    let hostname = url;
    try {
      hostname = new URL(url).hostname;
    } catch {
      // Keep original url as hostname fallback
      // URL として解析できなければ元の文字列をホスト名代わりに使う
    }
    return {
      type: 'info',
      title: `Fetching ${hostname}`,
      prompt: (input['prompt'] as string) ?? message ?? '',
      urls: url ? [url] : [],
    };
  }

  if (toolName === ASK_USER_TOOL_NAME) {
    const questions = (input['questions'] as Question[]) ?? [];
    return {
      type: ASK_USER_TOOL_NAME,
      title: 'Answer Questions',
      questions,
    };
  }

  // ExitPlanMode → dedicated dialog with plan preview
  // ExitPlanMode → 計画のプレビュー付き専用ダイアログ
  if (toolName === EXIT_PLAN_MODE_TOOL_NAME && planPath) {
    return {
      type: EXIT_PLAN_MODE_TOOL_NAME,
      title: 'Ready to start implementation?',
      planPath,
    };
  }

  // Read tool → dedicated file_read type with workspace-aware display path
  // Read ツール → ワークスペースを考慮した表示パス付きの専用 file_read 型
  if (toolName === READ_FILE_TOOL_NAME && targetDir) {
    const filePath = (input['file_path'] as string) ?? '';
    if (filePath) {
      const resolvedPath = expandPath(filePath, targetDir);
      const displayPath = displayPathForWorkspace(resolvedPath, targetDir);
      return {
        type: 'file_read',
        title: `Read ${displayPath}`,
        filePath: resolvedPath,
        displayPath,
        prompt: message,
      };
    }
  }

  // VideoGen → dedicated cost-confirmation panel (design §5.2)
  // VideoGen → 費用確認用の専用パネル（設計書 §5.2）
  if (toolName === VIDEO_GEN_TOOL_NAME) {
    const mode = input[VIDEO_GEN_PARAM_MODE] as
      | 'text_to_video'
      | 'first_frame_to_video'
      | 'reference_to_video';
    const media = input[VIDEO_GEN_PARAM_MEDIA] as
      | {
          first_frame?: { source?: string };
          references?: Array<{ source?: string }>;
        }
      | undefined;
    const image =
      media?.first_frame?.source ?? media?.references?.[0]?.source ?? undefined;
    return {
      type: 'video',
      title: 'Generate video',
      prompt: (input[VIDEO_GEN_PARAM_PROMPT] as string) ?? '',
      mode,
      image,
      size: (input[VIDEO_GEN_PARAM_SIZE] as string) ?? undefined,
      durationSeconds:
        (input[VIDEO_GEN_PARAM_DURATION_SECONDS] as number) ?? undefined,
    };
  }

  // Default fallback → info type
  // 既定のフォールバック → info 型
  return {
    type: 'info',
    title: message || `Allow ${tool.name}?`,
    prompt: message || `Allow ${tool.name}?`,
  };
}

/** The decision point the auto-mode circuit breaker stamps on its ask. （自動モードのサーキットブレーカーが自身の ask に刻む判定ポイント。再エクスポートしている） */
export { AUTO_MODE_BREAKER_DECISION_POINT } from './tool-checkers/checker-reasons.js';

/**
 * Confirmation details for the auto-mode circuit breaker, or undefined when
 * the ask is not the breaker's. The breaker strips suggestions and replaces
 * the message, so this dedicated info dialog must surface the limit warning.
 *
 * 日本語
 * 自動モードのサーキットブレーカー用の確認詳細。ask がブレーカー由来でなければ undefined。
 * ブレーカーは提案（suggestions）を取り除きメッセージを差し替えるので、この専用 info ダイアログで
 * 上限に関する警告を必ず表示しなければならない。
 * 【補足】サーキットブレーカー: 自動承認モードで一定の上限に達したときに自動承認を止め、
 * 人間に確認を求める安全装置（具体的な条件は tool-checkers/checker-reasons.ts 周辺を参照）。
 */
export function breakerConfirmationDetails(reason: {
  message: string;
  decisionPoint?: string;
  attribution?: { type: string; reason?: unknown };
}): SerializableConfirmationDetails | undefined {
  if (reason.decisionPoint !== AUTO_MODE_BREAKER_DECISION_POINT) {
    return undefined;
  }
  const detail = reason.attribution?.reason;
  return {
    type: 'info',
    // Renders the breaker's Yes/No gate instead of the generic info options.
    // 汎用 info の選択肢ではなく、ブレーカー用の Yes/No ゲートとして描画させる。
    kind: 'auto_mode_breaker',
    title: 'Auto mode classifier requires confirmation',
    prompt: typeof detail === 'string' && detail ? detail : reason.message,
  };
}

// ---------------------------------------------------------------------------
// Transport projection
// （転送用の射影: プロセス外へ送るためのサイズ制限）
// ---------------------------------------------------------------------------

/**
 * Budget for the serialized confirmation details carried on external
 * permission frames (the SDK `can_use_tool` control_request). Comfortably
 * below the 16 MiB JSONL frame limit so the preview fields below can never
 * push a frame over it on their own.
 *
 * 日本語
 * 外部の権限フレーム（SDK の `can_use_tool` control_request）で運ぶ、シリアライズ済み確認詳細の上限バイト数。
 * JSONL フレームの上限 16 MiB を十分下回る値にして、下記のプレビュー用フィールドだけでフレームが
 * 上限を超えることが決してないようにしている。
 */
export const DEFAULT_MAX_WIRE_CONFIRMATION_DETAILS_BYTES = 256 * 1024;

// 【補足】上限超過時に各フィールドを切り詰める長さ（差分は 96KB、元/新内容はそれぞれ 32KB）。
const WIRE_DIFF_PREVIEW_BYTES = 96 * 1024;
const WIRE_CONTENT_PREVIEW_BYTES = 32 * 1024;

// 【補足】文字列を UTF-8 のバイト数で切り詰め、切り詰めたことを示す注記を末尾に付ける。
function truncateUtf8WithMarker(
  value: string,
  maxBytes: number,
  label: string,
): string {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) {
    return value;
  }
  let text = buffer.subarray(0, maxBytes).toString('utf8');
  // A multi-byte code point split by the slice decodes to a replacement
  // char at the tail; drop it so the preview ends on a clean boundary.
  // マルチバイト文字の途中で切ると末尾が置換文字（U+FFFD）にデコードされるので、それを取り除き
  // プレビューがきれいな文字境界で終わるようにする。
  if (text.length > 0 && text.charCodeAt(text.length - 1) === 0xfffd) {
    text = text.slice(0, -1);
  }
  return `${text}\n... [${label} truncated for SDK transport: showing first ${maxBytes} of ${buffer.length} bytes] ...`;
}

/**
 * Bound the details payload that leaves the process on a permission frame.
 *
 * Edit details embed the target file's current body (`originalContent`, read
 * from disk), the proposed body and the full unified patch. Overwriting a
 * large generated file therefore serializes to tens of megabytes — past the
 * headless JSONL frame limit, which refuses the frame and aborts the whole
 * session. The local confirmation UI keeps the unprojected details; only the
 * wire copy is bounded.
 *
 * Details within the budget pass through untouched, so ordinary approvals
 * keep full fidelity on the wire. Over-budget edit details degrade to
 * bounded previews plus a `truncated` marker; other variants have no
 * disk-backed unbounded field and pass through as before.
 *
 * 日本語
 * 権限フレームに載ってプロセス外へ出ていく詳細データの大きさを制限する。
 * edit の詳細には、対象ファイルの現在の本文（`originalContent`、ディスクから読む）、提案後の本文、
 * 完全な unified パッチが含まれる。そのため大きな生成ファイルを上書きする場合、シリアライズ結果が
 * 数十 MB になり、ヘッドレスモードの JSONL フレーム上限を超えてしまう。そうなるとフレームが拒否され
 * セッション全体が中断する。ローカルの確認 UI は射影前の詳細をそのまま使い、制限するのは送信用のコピーだけ。
 * 上限内の詳細は手を加えずに通すので、通常の承認は送信先でも完全な情報を保つ。上限を超えた edit の詳細は
 * 上限付きプレビューと `truncated` 印に縮退させる。他のバリアントにはディスク由来の無制限なフィールドが
 * ないので、従来どおりそのまま通す。
 * 【補足】ジェネリクス T により、渡した型（undefined を含む）と同じ型で返る。呼び出し元: CLI の headless/controlStream.ts 等。
 */
export function projectConfirmationDetailsForExternalUse<
  T extends SerializableConfirmationDetails | undefined,
>(
  details: T,
  maxBytes: number = DEFAULT_MAX_WIRE_CONFIRMATION_DETAILS_BYTES,
): T {
  if (!details) {
    return details;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(details);
  } catch {
    return details;
  }
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return details;
  }
  if (details.type !== 'edit') {
    return details;
  }
  return {
    ...details,
    fileDiff: truncateUtf8WithMarker(
      details.fileDiff,
      WIRE_DIFF_PREVIEW_BYTES,
      'fileDiff',
    ),
    originalContent:
      details.originalContent === null
        ? null
        : truncateUtf8WithMarker(
            details.originalContent,
            WIRE_CONTENT_PREVIEW_BYTES,
            'originalContent',
          ),
    newContent: truncateUtf8WithMarker(
      details.newContent,
      WIRE_CONTENT_PREVIEW_BYTES,
      'newContent',
    ),
    truncated: true,
  } as T;
}
