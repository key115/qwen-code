/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Per-agent persistent memory — scoped memory directories
 * that survive across sessions.
 *
 * Three scopes are supported:
 *   - `user`:    <config-root>/agent-memory/<agentName>/
 *   - `project`: <cwd>/${CONFIG_DIR}/agent-memory/<agentName>/
 *   - `local`:   <cwd>/${CONFIG_DIR}/agent-memory-local/<agentName>/
 *
 * Each directory contains a MEMORY.md entrypoint plus individual topic files.
 * The agent reads/writes these files via standard FileRead/FileWrite/FileEdit
 * tools, guided by behavioral instructions injected into the system prompt.
 *
 * 日本語
 * エージェントごとの永続メモリ。セッションをまたいで残る、スコープ別のメモリディレクトリ。
 *
 * 対応するスコープは 3 つ:
 *   - `user`:    <設定ルート>/agent-memory/<agentName>/
 *   - `project`: <cwd>/${CONFIG_DIR}/agent-memory/<agentName>/
 *   - `local`:   <cwd>/${CONFIG_DIR}/agent-memory-local/<agentName>/
 *
 * 各ディレクトリには入口となる MEMORY.md と、トピックごとの個別ファイルが置かれる。
 * エージェントは標準の FileRead/FileWrite/FileEdit ツールでこれらを読み書きし、その振る舞いは
 * システムプロンプトに注入される指示によって誘導される。
 *
 * 【補足】このファイルの役割: エージェント定義の frontmatter に `memory: user|project|local` が
 * 指定されたサブエージェント向けに、(1) メモリディレクトリのパス解決、(2) 権限判定用のパス判定、
 * (3) システムプロンプトに注入するメモリ説明文の生成を行う。
 * 主な呼び出し元: src/agents/agent-setup.ts（buildSubagentSystemPrompt / ツール自動注入）、
 * src/config/config.ts（isAgentMemoryPath による読み書きの自動許可）。
 * `project` はバージョン管理に含める想定、`local` は含めない（.gitignore 対象の想定）という違いがある。
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { CONFIG_DIR, getConfigHomeDir } from '../utils/paths.js';
import {
  AGENT_MEMORY_DISPLAY_NAME,
  buildMemoryPromptBody,
} from '../memory/auto-memory-prompt.js';
import { truncateIndexContent } from '../memory/memory-index.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

export type AgentMemoryScope = 'user' | 'project' | 'local';

export const VALID_MEMORY_SCOPES: ReadonlySet<string> = new Set<string>([
  'user',
  'project',
  'local',
]);

// 【補足】型ガード。任意の文字列（frontmatter から読んだ値など）が有効なスコープかを判定し、
// true なら value を AgentMemoryScope 型として扱えるようにする。
export function isValidMemoryScope(
  value: string | undefined,
): value is AgentMemoryScope {
  return value !== undefined && VALID_MEMORY_SCOPES.has(value);
}

// ---------------------------------------------------------------------------
// Constants
// 定数の定義
// ---------------------------------------------------------------------------

const AGENT_MEMORY_SUBDIR = 'agent-memory';
const AGENT_MEMORY_LOCAL_SUBDIR = 'agent-memory-local';
const MEMORY_ENTRYPOINT = 'MEMORY.md';

// ---------------------------------------------------------------------------
// Path resolution
// パス解決
// ---------------------------------------------------------------------------

/**
 * Sanitize an agent name for use as a directory name.
 * Replaces colons (used in plugin-namespaced agent types) with dashes,
 * and removes any path-traversal segments.
 *
 * 日本語
 * エージェント名をディレクトリ名として使えるように無害化する。
 * コロン（プラグインの名前空間付きエージェント種別 `plugin:agent` で使われる）をダッシュに置換し、
 * パストラバーサル（ディレクトリ外への脱出）につながる要素を取り除く。
 * 【注意: 実装との差異】実装はコロンと `/`・`\` をダッシュに置換するだけで、`..` そのもの
 * （名前全体が `..` の場合など）は除去していない。
 */
function sanitizeAgentNameForPath(agentName: string): string {
  return agentName.replace(/:/g, '-').replace(/[/\\]/g, '-');
}

/**
 * Returns the memory directory for a given agent name and scope.
 *
 * - `user`:    <config-root>/agent-memory/<agentName>/
 * - `project`: <cwd>/${CONFIG_DIR}/agent-memory/<agentName>/
 * - `local`:   <cwd>/${CONFIG_DIR}/agent-memory-local/<agentName>/
 *
 * 日本語
 * 指定したエージェント名とスコープに対応するメモリディレクトリを返す（パス一覧は上記のとおり）。
 * 【補足】switch の default は型上は到達しないはずの分岐（網羅性チェックの保険）。
 * `scope as string` は never 型になった値をテンプレート文字列に埋め込むための型アサーション。
 */
export function getAgentMemoryDir(
  agentName: string,
  scope: AgentMemoryScope,
  cwd: string,
): string {
  const dirName = sanitizeAgentNameForPath(agentName);
  switch (scope) {
    case 'user': {
      return path.join(getConfigHomeDir(), AGENT_MEMORY_SUBDIR, dirName);
    }
    case 'project':
      return path.join(cwd, CONFIG_DIR, AGENT_MEMORY_SUBDIR, dirName);
    case 'local':
      return path.join(cwd, CONFIG_DIR, AGENT_MEMORY_LOCAL_SUBDIR, dirName);
    default:
      throw new Error(`Unknown agent memory scope: ${scope as string}`);
  }
}

/**
 * Returns the MEMORY.md entrypoint path for a given agent.
 *
 * 日本語
 * 指定したエージェントの入口ファイル MEMORY.md のパスを返す。
 */
export function getAgentMemoryEntrypoint(
  agentName: string,
  scope: AgentMemoryScope,
  cwd: string,
): string {
  return path.join(getAgentMemoryDir(agentName, scope, cwd), MEMORY_ENTRYPOINT);
}

/**
 * Checks if an absolute path is within any agent memory directory.
 * Used by the permission system to auto-allow reads/writes.
 *
 * 日本語
 * 絶対パスがいずれかのエージェントメモリディレクトリ配下にあるかを判定する。
 * 権限システムが読み書きを自動許可するために使う
 * （呼び出し元: src/config/config.ts）。
 * 【補足】末尾に path.sep を付けて前方一致させるのは、`agent-memory-other/` のような
 * 似た名前のディレクトリを誤って一致させないため。path.normalize で `a/../b` も解決してから比較する。
 */
export function isAgentMemoryPath(absolutePath: string, cwd: string): boolean {
  const normalized = path.normalize(absolutePath);

  // User scope: <config-root>/agent-memory/
  // user スコープ: <設定ルート>/agent-memory/
  const userMemBase =
    path.join(getConfigHomeDir(), AGENT_MEMORY_SUBDIR) + path.sep;
  if (normalized.startsWith(userMemBase)) {
    return true;
  }

  // Project scope: <cwd>/${CONFIG_DIR}/agent-memory/
  // project スコープ: <cwd>/${CONFIG_DIR}/agent-memory/
  const projectMemBase =
    path.join(cwd, CONFIG_DIR, AGENT_MEMORY_SUBDIR) + path.sep;
  if (normalized.startsWith(projectMemBase)) {
    return true;
  }

  // Local scope: <cwd>/${CONFIG_DIR}/agent-memory-local/
  // local スコープ: <cwd>/${CONFIG_DIR}/agent-memory-local/
  const localMemBase =
    path.join(cwd, CONFIG_DIR, AGENT_MEMORY_LOCAL_SUBDIR) + path.sep;
  if (normalized.startsWith(localMemBase)) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Memory directory creation
// メモリディレクトリの作成
// ---------------------------------------------------------------------------

/**
 * Ensures the agent memory directory exists.
 * Fire-and-forget — the agent won't try to write until after a full API
 * round-trip, by which time mkdir will have completed.
 *
 * 日本語
 * エージェントのメモリディレクトリが存在することを保証する。
 * 撃ちっぱなし（fire-and-forget、完了を待たない）で使う。エージェントが書き込もうとするのは
 * API の往復が 1 回終わった後なので、その頃には mkdir は完了している。
 */
export async function ensureAgentMemoryDirExists(dir: string): Promise<void> {
  try {
    await fsPromises.mkdir(dir, { recursive: true });
  } catch {
    // Best-effort; FileWrite also does its own mkdir.
    // ベストエフォート。FileWrite ツール側でも自前で mkdir するので失敗しても問題ない。
  }
}

// ---------------------------------------------------------------------------
// Memory prompt construction
// メモリ用プロンプトの構築
// ---------------------------------------------------------------------------

/**
 * Per-scope guidance bullet appended to the shared memory prompt.
 *
 * 日本語
 * 共通のメモリプロンプトの末尾に付け加える、スコープごとの説明の箇条書き 1 行。
 */
function getScopeNote(scope: AgentMemoryScope): string {
  switch (scope) {
    case 'user':
      return '- This user-scope memory contains context shared across all projects.';
    case 'project':
      return '- This project-scope memory contains project context shared with your team via version control.';
    case 'local':
    default:
      return '- This local-scope memory contains context specific to this project and machine and is not checked into version control.';
  }
}

/**
 * Builds the full memory prompt for injection into a subagent's system prompt.
 *
 * Delegates the body to `buildMemoryPromptBody` (shared with the main agent's
 * `loadAutoMemoryPrompt`), passing a per-scope guidance bullet via
 * `extraGuidelines`. The only differences vs the main agent prompt are:
 *   - Heading: `# Persistent Agent Memory` instead of `# auto memory`.
 *   - Trailing scope note explaining user/project/local semantics.
 *
 * Synchronous: the calling site (agent-setup.ts) is sync. Directory creation
 * is fire-and-forget; MEMORY.md is read synchronously.
 *
 * 日本語
 * サブエージェントのシステムプロンプトに注入する、メモリ用プロンプト全文を構築する。
 *
 * 本文は `buildMemoryPromptBody`（メインエージェントの `loadAutoMemoryPrompt` と共用）に委譲し、
 * スコープごとの説明を `extraGuidelines` で渡す。メインエージェント用プロンプトとの違いは次だけ:
 *   - 見出し: `# auto memory` ではなく `# Persistent Agent Memory`
 *   - 末尾に user/project/local の意味を説明するスコープ注記
 *
 * 同期関数: 呼び出し側（agent-setup.ts）が同期だから。ディレクトリ作成は撃ちっぱなしで、
 * MEMORY.md は同期的に読む。
 * 【注意: 実装との差異】現在の呼び出し元 buildSubagentSystemPrompt()（agent-setup.ts）は async 関数であり、
 * 「呼び出し側が同期」という前提はもう成り立たない（同期のままでも動作上の問題はない）。
 * 【補足】MEMORY.md が大きすぎる場合は truncateIndexContent で切り詰め、コンテキストウィンドウを圧迫しないようにする。
 */
export function buildAgentMemoryPrompt(
  agentName: string,
  scope: AgentMemoryScope,
  cwd: string,
): string {
  const memoryDir = getAgentMemoryDir(agentName, scope, cwd);
  const entrypointPath = getAgentMemoryEntrypoint(agentName, scope, cwd);

  // Preserve directory initialization for the agent's memory lifecycle.
  // エージェントのメモリのライフサイクルのため、ディレクトリの初期化を維持する。
  // 【補足】`void` 演算子は「Promise を意図的に待たない」ことを示し、lint の未処理 Promise 警告を避ける。
  void ensureAgentMemoryDirExists(memoryDir);

  let raw = '';
  try {
    raw = fs.readFileSync(entrypointPath, { encoding: 'utf-8' });
  } catch {
    // No memory file yet — leave empty.
    // まだメモリファイルが無い — 空のままにする。
  }
  const indexContent = raw.trim() ? truncateIndexContent(raw) : '';

  return buildMemoryPromptBody({
    displayName: AGENT_MEMORY_DISPLAY_NAME,
    writePolicy: 'automatic',
    // Per-agent memory is single-root; map its own scope onto the project slot
    // (no USER/PROJECT auto-memory routing applies here).
    // エージェントごとのメモリはルートが 1 つだけなので、自身のスコープを project 枠に割り当てる
    // （ここでは USER/PROJECT の自動メモリ振り分けは適用されない）。
    roots: [{ scope: 'project', dir: memoryDir, indexContent }],
    extraGuidelines: [getScopeNote(scope)],
  });
}
