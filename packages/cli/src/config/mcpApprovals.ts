/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getErrorMessage,
  hashMcpServerConfig,
  isGatedMcpScope,
  Storage,
  atomicWriteFile,
  type MCPServerConfig,
} from '@qwen-code/qwen-code-core';
import stripJsonComments from 'strip-json-comments';
import { normalizeProjectRoot } from './approval-project-root.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

export const MCP_APPROVALS_FILENAME = 'mcpApprovals.json';

/**
 * The user's persisted decision for one project-scoped MCP server. A decision is
 * bound to `hash` — the canonical hash of the exact config the user reviewed. If
 * `.mcp.json` is later edited, the live hash no longer matches and the server is
 * treated as `pending` again (see issue #4615).
 *
 * 日本語
 * プロジェクトに属する 1 つの MCP サーバーについて、ユーザーが保存した判断。
 * `hash` はユーザーが確認した設定そのものの正規化済みハッシュ。後から `.mcp.json` を編集すると
 * 現在のハッシュが一致しなくなり、サーバーは再び `pending` として扱われる（issue #4615）。
 */
export type McpApprovalStatus = 'approved' | 'rejected';

export interface McpApprovalRecord {
  hash: string;
  status: McpApprovalStatus;
}

/** `{ [projectRoot]: { [serverName]: record } }` — user-local, per project. （`{ [projectRoot]: { [serverName]: record } }` 形式。ユーザーごとのローカルに、プロジェクト単位で保存する。） */
export type McpApprovalsConfig = Record<
  string,
  Record<string, McpApprovalRecord>
>;

export type McpApprovalState = McpApprovalStatus | 'pending';

export interface McpApprovalsError {
  message: string;
  path: string;
}

export function getMcpApprovalsPath(): string {
  if (process.env['QWEN_CODE_MCP_APPROVALS_PATH']) {
    return process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
  }
  // Resolve lazily on every call (mirrors getTrustedFoldersPath): a top-level
  // const would be stale after home-env overrides are applied.
  //
  // 日本語
  // 呼び出しのたびにパスを解決する。getTrustedFoldersPath と同様。
  // トップレベルの定数にすると、ホームの環境変数による上書き後も古い値のままになる。
  return path.join(Storage.getGlobalQwenDir(), MCP_APPROVALS_FILENAME);
}

function isApprovalRecordMap(
  value: unknown,
): value is Record<string, McpApprovalRecord> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A win32 absolute path — drive-letter (`D:\...`) or UNC (`\\server\share`).
 * These are the only stored keys whose case is folded at load time: folding
 * every key would corrupt foreign POSIX paths (e.g. a `~/.qwen` synced from a
 * Linux machine), whose case is significant on the filesystem they belong to.
 *
 * 日本語
 * win32 の絶対パス。ドライブ文字（`D:\...`）または UNC（`\\server\share`）の形式。
 * 読み込み時に大文字と小文字を正規化するのはこれらのキーだけ。すべてのキーで正規化すると、
 * Linux マシンから同期した `~/.qwen` などにある別環境の POSIX パスを壊す。
 * そのファイルシステムでは大文字と小文字の違いに意味があるため。
 */
function isWin32AbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);
}

/**
 * Merge two per-project records that collided on case after folding. Stored
 * decisions carry no timestamps and file order does not track recency (older
 * builds appended differently-cased keys at the end), so on conflict keep the
 * conservative outcome: a rejection always wins over an approval, never the
 * reverse, so a stale approval cannot silently re-enable a server the user
 * later rejected.
 *
 * 日本語
 * 大文字と小文字を正規化した結果が同じになった、2 つのプロジェクトレコードをマージする。
 * 保存済みの判断にタイムスタンプはなく、ファイル内の順序も新旧を表さない。
 * 古いビルドでは表記の異なるキーを末尾に追加したため。競合時は安全側に倒し、
 * 承認より拒否を優先する。古い承認によって、ユーザーが後から拒否したサーバーが
 * 通知なしに再有効化されるのを防ぐ。
 */
function mergeApprovalRecords(
  existing: Record<string, McpApprovalRecord>,
  incoming: Record<string, McpApprovalRecord>,
): Record<string, McpApprovalRecord> {
  // Use a null-prototype target so a server literally named `__proto__`
  // keeps its decision as an own property: on a normal object the assignment
  // `merged['__proto__'] = record` goes through the Object.prototype setter,
  // the record becomes the map's prototype and JSON.stringify omits it.
  //
  // 日本語
  // プロトタイプが null のオブジェクトを対象にすると、文字どおり `__proto__` という名前の
  // サーバーへの判断が独自プロパティとして残る。通常のオブジェクトでは、
  // `merged['__proto__'] = record` は Object.prototype のセッターを通り、
  // レコードがマップのプロトタイプになって JSON.stringify で省かれる。
  const merged: Record<string, McpApprovalRecord> = Object.assign(
    Object.create(null),
    existing,
  );
  for (const [name, record] of Object.entries(incoming)) {
    // A stored record value can be `null` (corrupted sync / hand edit /
    // format drift). Reading `record.status` would throw and condemn the
    // whole approvals file — every project degrades to pending and the next
    // save rewrites from a near-empty config — so skip non-record values.
    //
    // 日本語
    // 保存済みレコードの値が `null` の場合がある。同期の破損、手編集、形式のずれなどが原因。
    // `record.status` を読むと例外で承認ファイル全体が無効になる。
    // 全プロジェクトが承認待ちになり、次回保存時にもほぼ空の設定から書き直される。
    // これを避けるため、レコードではない値をスキップする。
    if (!isApprovalRecordMap(record)) {
      continue;
    }
    const current = merged[name];
    if (!current) {
      merged[name] = record;
    } else if (current.status !== record.status) {
      merged[name] = current.status === 'rejected' ? current : record;
    }
  }
  return merged;
}

/**
 * Approvals written by older builds may key a project by a differently-cased
 * path than {@link normalizeProjectRoot} now produces (e.g. an uppercased
 * drive letter recorded by the CLI). Fold stored keys to match at load time so
 * those decisions aren't orphaned; duplicates that differ only in case merge
 * into one entry and are rewritten in normalized form on the next save.
 *
 * 日本語
 * 古いビルドで保存した承認では、{@link normalizeProjectRoot} が現在生成するキーとパスの表記が
 * 異なる場合がある。たとえば CLI が大文字のドライブ文字を記録した場合。読み込み時に既存のキーも正規化し、
 * 過去の判断が見つかるようにする。大文字と小文字だけが異なる項目は 1 件に統合し、
 * 次の保存時に正規化した形式で書き直す。
 */
function normalizeStoredProjectKeys(
  config: McpApprovalsConfig,
): McpApprovalsConfig {
  if (os.platform() !== 'win32') {
    return config;
  }
  const normalized: McpApprovalsConfig = Object.create(null);
  for (const [key, value] of Object.entries(config)) {
    // Stored keys are already absolute and separator-normalized; fold case
    // only — re-resolving here could rewrite foreign keys into unrelated
    // local ones, and folding non-win32 keys would corrupt POSIX paths.
    //
    // 日本語
    // 保存済みのキーはすでに絶対パスで、区切り文字も正規化済み。
    // ここで行うのは大文字と小文字の正規化だけ。パスを解決し直すと、別の環境のキーを
    // 無関係なローカルパスに変えるおそれがあり、win32 以外のキーの正規化は POSIX パスを壊す。
    const projectKey = isWin32AbsolutePath(key) ? key.toLowerCase() : key;
    const existing = normalized[projectKey];
    normalized[projectKey] =
      isApprovalRecordMap(existing) && isApprovalRecordMap(value)
        ? mergeApprovalRecords(existing, value)
        : isApprovalRecordMap(value) || !isApprovalRecordMap(existing)
          ? value
          : existing;
  }
  return normalized;
}

export class LoadedMcpApprovals {
  constructor(
    readonly file: { path: string; config: McpApprovalsConfig },
    readonly errors: McpApprovalsError[],
  ) {}

  /**
   * Live approval state for a project server. Returns `pending` when there is no
   * stored decision OR when the stored decision was bound to a different config
   * hash (i.e. `.mcp.json` changed since approval). This is the hash-binding
   * that makes a config edit require re-approval.
   *
   * 日本語
   * プロジェクトサーバーの現在の承認状態。判断が保存されていないか、保存した判断が別の設定ハッシュに
   * 結び付く場合（承認後に `.mcp.json` が変わった場合）は `pending` を返す。
   * ハッシュに結び付けることで、設定が変われば改めて承認が必要になる。
   */
  getState(
    projectRoot: string,
    serverName: string,
    config: MCPServerConfig,
  ): McpApprovalState {
    const record =
      this.file.config[normalizeProjectRoot(projectRoot)]?.[serverName];
    if (!record) {
      return 'pending';
    }
    if (record.hash !== hashMcpServerConfig(config)) {
      return 'pending';
    }
    return record.status;
  }

  /** Persist an approve/reject decision bound to the current config hash. （現在の設定ハッシュに結び付けて承認または拒否の判断を永続化する。） */
  async setState(
    projectRoot: string,
    serverName: string,
    config: MCPServerConfig,
    status: McpApprovalStatus,
  ): Promise<void> {
    const root = normalizeProjectRoot(projectRoot);
    const existing = this.file.config[root];
    const project: Record<string, McpApprovalRecord> = isApprovalRecordMap(
      existing,
    )
      ? existing
      : Object.create(null);
    Object.defineProperty(project, serverName, {
      value: { hash: hashMcpServerConfig(config), status },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    this.file.config[root] = project;
    await saveMcpApprovals(this.file);
  }
}

let loadedMcpApprovals: LoadedMcpApprovals | undefined;

/** FOR TESTING ONLY. Resets the in-memory cache. （テスト専用。メモリ内キャッシュをリセットする。） */
export function resetMcpApprovalsForTesting(): void {
  loadedMcpApprovals = undefined;
}

export function loadMcpApprovals(): LoadedMcpApprovals {
  if (loadedMcpApprovals) {
    return loadedMcpApprovals;
  }

  const errors: McpApprovalsError[] = [];
  let config: McpApprovalsConfig = {};
  const filePath = getMcpApprovalsPath();

  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf-8');
      const parsed: unknown = JSON.parse(stripJsonComments(content));
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        errors.push({
          message: 'MCP approvals file is not a valid JSON object.',
          path: filePath,
        });
      } else {
        config = normalizeStoredProjectKeys(parsed as McpApprovalsConfig);
      }
    }
  } catch (error: unknown) {
    errors.push({ message: getErrorMessage(error), path: filePath });
  }

  loadedMcpApprovals = new LoadedMcpApprovals(
    { path: filePath, config },
    errors,
  );
  for (const error of errors) {
    writeStderrLine(`Warning: MCP approvals file error: ${error.message}`);
  }
  return loadedMcpApprovals;
}

/**
 * Names of gated servers in `mcpServers` that are NOT approved (pending or
 * rejected) for `projectRoot`. Only checked-in / shareable scopes are gated —
 * project `.mcp.json` and workspace `.qwen/settings.json` (see
 * {@link isGatedMcpScope}); user/system/extension servers are ignored. The
 * returned list is what the discovery layer skips
 * (`Config.isMcpServerPendingApproval`). See issue #4615.
 *
 * 日本語
 * `projectRoot` で承認が必要な `mcpServers` のうち、未承認（保留または拒否）のサーバー名。
 * 承認対象はリポジトリに登録または共有できるスコープだけで、プロジェクトの `.mcp.json` と
 * ワークスペースの `.qwen/settings.json` が該当する（{@link isGatedMcpScope} を参照）。
 * ユーザー、システム、拡張機能のサーバーは対象外。この一覧は探索層がスキップする対象
 * （`Config.isMcpServerPendingApproval`）として使う。issue #4615 を参照。
 */
export function getPendingGatedMcpServers(
  mcpServers: Record<string, MCPServerConfig>,
  projectRoot: string,
): string[] {
  const approvals = loadMcpApprovals();
  const pending: string[] = [];
  for (const [name, config] of Object.entries(mcpServers)) {
    if (!isGatedMcpScope(config.scope)) {
      continue;
    }
    if (approvals.getState(projectRoot, name, config) !== 'approved') {
      pending.push(name);
    }
  }
  return pending;
}

/**
 * Names of gated servers in `mcpServers` whose state is strictly `pending` —
 * i.e. awaiting a first decision OR a re-decision because a config edit changed
 * the hash their prior decision was bound to. This is what the interactive
 * approval dialog should prompt for.
 *
 * Distinct from {@link getPendingGatedMcpServers}, which is `!== 'approved'` and
 * so also includes `rejected` servers: discovery must keep skipping those, but
 * the dialog must NOT re-prompt them. Using this stricter set to drive the
 * prompt is what lets a config edit re-surface a previously *rejected* server
 * (its hash no longer matches → `pending`) without nagging about a settled
 * rejection. See issue #4615.
 *
 * 日本語
 * `mcpServers` の承認対象のうち、状態が厳密に `pending` のサーバー名。
 * 初回の判断を待つ場合、または設定が変わり、以前の判断が結び付くハッシュが変わって
 * 再判断を待つ場合が該当する。対話の承認ダイアログで確認するのはこの一覧。
 * {@link getPendingGatedMcpServers} は `!== 'approved'` を調べ、`rejected` も含む。
 * 探索処理では引き続き拒否済みをスキップするが、ダイアログで再確認はしない。
 * この厳密な条件を使うことで、拒否が変わっていないときに繰り返し確認せず、
 * 設定の変更で以前に*拒否*されたサーバーのハッシュが変わり `pending` に戻ったときだけ確認できる。
 * issue #4615 を参照。
 */
export function getPromptableMcpServers(
  mcpServers: Record<string, MCPServerConfig>,
  projectRoot: string,
): string[] {
  const approvals = loadMcpApprovals();
  const promptable: string[] = [];
  for (const [name, config] of Object.entries(mcpServers)) {
    if (!isGatedMcpScope(config.scope)) {
      continue;
    }
    if (approvals.getState(projectRoot, name, config) === 'pending') {
      promptable.push(name);
    }
  }
  return promptable;
}

export async function saveMcpApprovals(file: {
  path: string;
  config: McpApprovalsConfig;
}): Promise<void> {
  try {
    const dirPath = path.dirname(file.path);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    await atomicWriteFile(file.path, JSON.stringify(file.config, null, 2), {
      mode: 0o600,
    });
  } catch (error) {
    writeStderrLine('Error saving MCP approvals file.');
    writeStderrLine(error instanceof Error ? error.message : String(error));
  }
}
