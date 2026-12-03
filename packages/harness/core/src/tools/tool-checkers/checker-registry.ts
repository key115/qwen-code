/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createPowerShellToolChecker } from './checkers/powershell-checker.js';
import {
  AGENT_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  EDIT_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  IMAGE_GEN_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  MONITOR_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  SHELL_TOOL_NAME,
  SKILL_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../tool-names.js';
import { MCP_CALL_TOOL_NAME } from '../mcp-lazy/constants.js';
import { MCP_LIST_TOOL_NAME } from '../mcp-lazy/mcp-list-tool.js';
import { MCP_GET_TOOL_NAME } from '../mcp-lazy/mcp-get-tool.js';
import { withCheckLog } from './check-logger.js';
import {
  withHookAsk,
  withToolLevelRules,
  withReadProbe,
  type HostToolChecker,
} from './rule-precedence.js';
import { isPreapprovedHost } from '../web-fetch-preapproved.js';
import { createReadToolChecker } from './checkers/read-checker.js';
import { createGlobToolChecker } from './checkers/glob-checker.js';
import { createGrepToolChecker } from './checkers/grep-checker.js';
import { createWriteToolChecker } from './checkers/write-checker.js';
import { createEditToolChecker } from './checkers/edit-checker.js';
import { createNotebookEditToolChecker } from './checkers/notebook-edit-checker.js';
import { createShellToolChecker } from './checkers/bash-checker.js';
import type { ShellReadOnlyContext } from '../shell-permissions/gitReadOnlySafety.js';
import { createAgentToolChecker } from './checkers/agent-checker.js';
import { createSkillToolChecker } from './checkers/skill-checker.js';
import type { SkillCheckerDeps } from './content-checkers.js';
import { createWorkflowToolChecker } from './checkers/workflow-checker.js';
import {
  createMcpCallToolChecker,
  type McpCallCheckerDeps,
} from './checkers/mcp-call-checker.js';
import {
  createMcpGetToolChecker,
  createMcpListToolChecker,
} from './checkers/mcp-discovery-checkers.js';
import { createWebFetchToolChecker } from './checkers/web-fetch-checker.js';
import { createWebSearchToolChecker } from './checkers/web-search-checker.js';
import { createImageSearchToolChecker } from './checkers/image-search-checker.js';
import { createImageGenToolChecker } from './checkers/image-gen-checker.js';
import { createSendMessageToolChecker } from './checkers/send-message-checker.js';
import {
  createEnterWorktreeToolChecker,
  createExitWorktreeToolChecker,
} from './checkers/worktree-checkers.js';
import {
  createCronCreateToolChecker,
  createCronDeleteToolChecker,
} from './checkers/cron-checkers.js';
import {
  createEnterPlanModeToolChecker,
  createExitPlanModeToolChecker,
} from './checkers/plan-mode-checkers.js';
import { createAskUserToolChecker } from './checkers/ask-user-checker.js';
import {
  createBashInputToolChecker,
  createBashOutputToolChecker,
  createBashResizeToolChecker,
} from './checkers/bash-pty-checkers.js';
import {
  createDefaultToolChecker,
  SESSION_LOCAL_TOOL_NAMES,
} from './checkers/default-checker.js';
import type { InternalPathDeps } from '../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: 「ツール名 → 権限チェッカー」の対応表（チェック表）を組み立てる。
// 権限マネージャーはツール呼び出しのたびにこの表からツール名でチェッカーを引き、allow / ask / deny を
// 決める。主な呼び出し元は permissions/manager/global-checkers.ts（createToolCheckerMap）と
// permissions/manager/session-permission-manager.ts（ACCEPT_EDITS_TOOL_NAMES）。
// 各ツールの判定ロジック本体は checkers/*.ts にあり、ここでは共通のラッパー
// （ルール優先順位・フック・ログ・読み取りプローブ）を被せて登録するだけ。
// 表に載っていないツールは権限マネージャー側の「未登録時の扱い」になるので、新しいツールを
// 追加したらここ（または pluginCheckers）に登録しないと意図しない判定になる。

/**
 * What the checks need from the rest of the host. Kept to the two things a rule
 * set cannot answer, so assembling the table stays cheap.
 *
 * 日本語
 * チェックがホストの他の部分から必要とするもの。ルール集合だけでは答えられないものに絞って
 * あるので、表の組み立ては軽いままで済む。
 *
 * 【補足】各フィールド: internalPaths=ハーネス内部のパス（セッションファイル等）の判定用、
 * getShellReadOnlyContext=シェルコマンドが読み取り専用か判断するための実行時情報、
 * getSearchCwd=Glob/Grep の検索基準ディレクトリ、skill=Skill ツールのチェックに必要な依存、
 * mcpCall=遅延 MCP ディスパッチャー用の依存。実体は permissions/config-checker-deps.ts で作られる。
 */
export interface ToolCheckerRegistryDeps {
  readonly internalPaths?: InternalPathDeps;
  /** Live host context shared by shell permission and concurrency checks. （シェル権限チェックと並行実行チェックが共有する、実行中ホストのコンテキスト） */
  getShellReadOnlyContext?: () => ShellReadOnlyContext;
  getSearchCwd?: () => string;
  skill: SkillCheckerDeps;
  /** What the lazy MCP dispatcher's check needs to resolve a qualified name. （遅延 MCP ディスパッチャーのチェックが、完全修飾名を解決するのに必要なもの） */
  mcpCall: McpCallCheckerDeps;
}

/** AcceptEdits 覆盖的文件编辑工具；模式落定时需要这条注册期事实。 （AcceptEdits モードの対象となるファイル編集ツール。モードで最終判定するときに、この登録時の事実が必要になる） */
// 【補足】acceptEdits モードは「ファイル編集系の ask を自動許可する」モード。どのツールが編集系かを
// session-permission-manager.ts が ACCEPT_EDITS_TOOL_NAMES.has(toolName) で判定する。
export const ACCEPT_EDITS_TOOL_NAMES: ReadonlySet<string> = new Set([
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
]);

// 【補足】チェック表を作る本体。pluginCheckers はプロダクト側プラグインが提供するチェッカーで、
// 最後に登録するので同名の組み込みチェッカーを上書きできる。戻り値はツール名をキーとする Map。
export function createToolCheckerMap(
  deps: ToolCheckerRegistryDeps,
  pluginCheckers: ReadonlyMap<string, HostToolChecker> = new Map(),
): Map<string, HostToolChecker> {
  const map = new Map<string, HostToolChecker>();

  // 【補足】登録時のラップ構造（外側 → 内側）:
  //   withReadProbe( withCheckLog( withHookAsk( withToolLevelRules(本体) ) ) )
  // 1. withToolLevelRules: ツールレベルの deny/ask/allow ルールと管理ルールを本体の前後に適用
  // 2. withHookAsk: PreToolUse フックの ask を反映
  // 3. withCheckLog: 判定結果を 1 行ログに出す
  // 4. withReadProbe: フック・ログなしの素の版（withToolLevelRules(本体)）を、内部の読み取り
  //    プローブ用に添付する
  const register = (name: string, checker: HostToolChecker): void => {
    const layered = withHookAsk(withToolLevelRules(name, checker));
    map.set(
      name,
      withReadProbe(
        withCheckLog(`main ${name}`, layered),
        withToolLevelRules(name, checker),
      ),
    );
  };

  // ── Analysed by their arguments ───────────────────────────────────────────
  // （引数を分析して判定するツール: パス・コマンド・URL などの中身を見る）
  register(READ_FILE_TOOL_NAME, createReadToolChecker(deps.internalPaths));
  register(
    GLOB_TOOL_NAME,
    createGlobToolChecker(deps.getSearchCwd, deps.internalPaths),
  );
  register(
    GREP_TOOL_NAME,
    createGrepToolChecker(deps.getSearchCwd, deps.internalPaths),
  );
  register(WRITE_FILE_TOOL_NAME, createWriteToolChecker(deps.internalPaths));
  register(EDIT_TOOL_NAME, createEditToolChecker(deps.internalPaths));
  register(
    NOTEBOOK_EDIT_TOOL_NAME,
    createNotebookEditToolChecker(deps.internalPaths),
  );
  // Monitor runs commands too, and its rules are written under its own name.
  // Monitor もコマンドを実行するが、そのルールは自分自身の名前（Monitor(...)）で書かれる。
  // 【補足】そのため同じシェルチェッカーを、照合に使うツール名だけ変えて 2 回作っている。
  register(
    SHELL_TOOL_NAME,
    createShellToolChecker(
      SHELL_TOOL_NAME,
      deps.getShellReadOnlyContext,
      deps.internalPaths,
    ),
  );
  register(
    MONITOR_TOOL_NAME,
    createShellToolChecker(
      MONITOR_TOOL_NAME,
      deps.getShellReadOnlyContext,
      deps.internalPaths,
    ),
  );
  register(
    POWERSHELL_TOOL_NAME,
    createPowerShellToolChecker(
      deps.getShellReadOnlyContext,
      deps.internalPaths,
    ),
  );
  register(AGENT_TOOL_NAME, createAgentToolChecker(AGENT_TOOL_NAME));
  register(
    SKILL_TOOL_NAME,
    createSkillToolChecker(SKILL_TOOL_NAME, deps.skill),
  );
  register(WORKFLOW_TOOL_NAME, createWorkflowToolChecker(WORKFLOW_TOOL_NAME));
  // The lazy MCP dispatcher names its server and tool in the input.
  // 遅延 MCP ディスパッチャーは、呼び出す MCP サーバー名とツール名を入力の中で指定する。
  register(MCP_CALL_TOOL_NAME, createMcpCallToolChecker(deps.mcpCall));
  // Its two discovery helpers only describe what is connected. They stay
  // rule-governed — a user can deny one — but need no prompt of their own.
  // その 2 つの探索用ヘルパー（一覧・詳細取得）は接続中のものを説明するだけ。ルールの対象では
  // あり続ける（ユーザーは deny できる）が、独自のプロンプトは不要。
  register(MCP_LIST_TOOL_NAME, createMcpListToolChecker(MCP_LIST_TOOL_NAME));
  register(MCP_GET_TOOL_NAME, createMcpGetToolChecker(MCP_GET_TOOL_NAME));
  register(
    WEB_FETCH_TOOL_NAME,
    createWebFetchToolChecker(WEB_FETCH_TOOL_NAME, isPreapprovedHost),
  );

  // ── Reach outside the session, keyed only by their own name ───────────────
  // （セッションの外に作用し、細かいキーを持たずツール名だけで判定するツール）
  register(
    WEB_SEARCH_TOOL_NAME,
    createWebSearchToolChecker(WEB_SEARCH_TOOL_NAME),
  );
  register(
    IMAGE_SEARCH_TOOL_NAME,
    createImageSearchToolChecker(IMAGE_SEARCH_TOOL_NAME),
  );
  register(IMAGE_GEN_TOOL_NAME, createImageGenToolChecker(IMAGE_GEN_TOOL_NAME));
  register(
    SEND_MESSAGE_TOOL_NAME,
    createSendMessageToolChecker(SEND_MESSAGE_TOOL_NAME),
  );
  // Worktrees create and remove directories outside the session's own state.
  // worktree はセッション自身の状態の外で、ディレクトリを作成・削除する。
  register(
    ENTER_WORKTREE_TOOL_NAME,
    createEnterWorktreeToolChecker(ENTER_WORKTREE_TOOL_NAME),
  );
  register(
    EXIT_WORKTREE_TOOL_NAME,
    createExitWorktreeToolChecker(EXIT_WORKTREE_TOOL_NAME),
  );
  // A cron entry runs prompts later, on its own.
  // cron エントリーは、後で勝手に（ユーザー不在でも）プロンプトを実行する。
  register(
    CRON_CREATE_TOOL_NAME,
    createCronCreateToolChecker(CRON_CREATE_TOOL_NAME),
  );
  register(
    CRON_DELETE_TOOL_NAME,
    createCronDeleteToolChecker(CRON_DELETE_TOOL_NAME),
  );
  // Plan entry is a mode change the user should see.
  // plan モードへの移行は、ユーザーが目にすべきモード変更である。
  register(
    ENTER_PLAN_MODE_TOOL_NAME,
    createEnterPlanModeToolChecker(ENTER_PLAN_MODE_TOOL_NAME),
  );

  // ── The prompt is the feature ─────────────────────────────────────────────
  // （プロンプトそのものが機能であるツール: 常にユーザーに確認する）
  register(ASK_USER_TOOL_NAME, createAskUserToolChecker(ASK_USER_TOOL_NAME));
  register(
    EXIT_PLAN_MODE_TOOL_NAME,
    createExitPlanModeToolChecker(EXIT_PLAN_MODE_TOOL_NAME),
  );

  // Writing to a PTY session is equivalent to executing commands: never the
  // default allow; with no matching rule the permission mode resolves the
  // gap-shaped ask. Reading output and resizing are observation/viewport only
  // and stay allowed, but keep their own decision points so permission
  // reports can tell them apart.
  // PTY（疑似端末）セッションへの書き込みはコマンド実行と同等: 既定で allow にはしない。一致する
  // ルールがなければ、権限モードがすき間型の ask を処理する。出力の読み取りとリサイズは観察・表示
  // 領域の操作にすぎないので許可のままだが、権限レポートで区別できるよう決定ポイントは別々に持つ。
  register(
    BASH_INPUT_TOOL_NAME,
    createBashInputToolChecker(BASH_INPUT_TOOL_NAME),
  );
  register(
    BASH_OUTPUT_TOOL_NAME,
    createBashOutputToolChecker(BASH_OUTPUT_TOOL_NAME),
  );
  register(
    BASH_RESIZE_TOOL_NAME,
    createBashResizeToolChecker(BASH_RESIZE_TOOL_NAME),
  );

  // ── Session-local: no effect a user needs to approve ──────────────────────
  // （セッション内で完結し、ユーザーが承認すべき影響を持たないツール）
  for (const name of SESSION_LOCAL_TOOL_NAMES) {
    register(name, createDefaultToolChecker(name));
  }

  for (const [name, checker] of pluginCheckers) {
    // Product plugins are trusted host contributions. Register them last so a
    // migrated product tool can replace the legacy checker still shipped by
    // Core during the extraction. Duplicate names between plugins are rejected
    // while their contributions are collected.
    // プロダクトのプラグインは信頼されたホスト側の提供物。最後に登録するので、移行済みの
    // プロダクトツールが、切り出し作業中にまだ Core に残っている旧チェッカーを置き換えられる。
    // プラグイン同士の名前の重複は、提供物を集める段階で拒否される。
    register(name, checker);
  }

  return map;
}
