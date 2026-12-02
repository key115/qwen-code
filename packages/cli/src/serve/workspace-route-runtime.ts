/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';
import { WORKTREE_SESSION_FILE } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { isWithinRoot } from '../config/path-comparison.js';
import { canonicalizeWorkspace } from './acp-session-bridge.js';
import { parseCallerSuppliedSessionId } from '../config/session-id.js';
import type { SendBridgeError } from './server/error-response.js';
import { tryReadRuntimeWorktreeRoot } from './server/worktree-root.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
  WorkspaceRuntimeGeneration,
} from './workspace-registry.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';

// 【補足】このファイルの役割: serve デーモンの HTTP ルートが、リクエスト中のワークスペース指定
// （`/workspaces/:workspace/...` の :workspace＝ワークスペース ID または絶対パス）や `?cwd=` クエリから、
// 対象の WorkspaceRuntime と安全な作業ディレクトリを解決するための共通ヘルパー群。
// - resolve*FromParam: パスパラメータ → ランタイム（見つからなければ 400/503 応答を送って null）。
// - send*: 定型のエラー応答（workspace_mismatch / workspace_runtime_unavailable / untrusted_workspace 等）。
// - resolveContainedCwd*: `?cwd=` をワークスペース内に閉じ込める（パストラバーサル防止）。
// - resolveSessionManagedGitCwd*: git 操作ルート用に、ワークスペース直下またはセッション管理 worktree 内の
//   cwd だけを許可する厳格な検証。
// 主な利用箇所: serve/server.ts、serve/routes/workspace-git*.ts、serve/routes/session.ts、
// serve/routes/goals.ts、serve/workspace-memory.ts など多数のルート。

// 【補足】promisify で、コールバック形式の execFile を Promise を返す関数に変換する（await で使えるようにする）。
const execFileAsync = promisify(execFile);

// 【補足】git コマンド実行の失敗が「デーモン側のインフラ障害」（タイムアウトで kill された、git が見つからない・
// 実行権限がない、リソース不足など）かどうかを判定する。そうでなければ「git が非 0 で終了した＝通常の否定結果」とみなす。
function isGitProbeInfrastructureError(error: unknown): boolean {
  const failure = error as { code?: unknown; killed?: unknown };
  return (
    failure.killed === true ||
    (typeof failure.code === 'string' &&
      ['ENOENT', 'EACCES', 'EAGAIN', 'ENOMEM', 'ETIMEDOUT'].includes(
        failure.code,
      ))
  );
}

/**
 * A spawn ENOENT/EACCES can mean "the daemon cannot run git" (missing or
 * unexecutable binary — an infrastructure fault) or "git cannot start in
 * this cwd" (an unsearchable client-supplied directory — a validation
 * failure). Only the former is rethrown; when the probe cwd itself fails an
 * access check the probe reports its ordinary negative result so the route
 * answers 400 instead of 500.
 *
 * 日本語
 * spawn の ENOENT/EACCES は「デーモンが git を実行できない」（バイナリが無い・実行不可 — インフラ障害）か、
 * 「この cwd で git を起動できない」（クライアントが指定した検索不可のディレクトリ — 入力検証の失敗）の
 * どちらかを意味する。前者のみ再スローする。プローブの cwd 自体がアクセスチェックに失敗した場合は
 * 通常の否定結果を返し、ルートが 500 ではなく 400 を返すようにする。
 * 【補足】判定方法: cwd に実行（検索）権限 X_OK があれば cwd は問題なく、git 側の問題＝インフラ障害と判断する。
 */
async function isGitInfrastructureFault(
  error: unknown,
  cwd: string,
): Promise<boolean> {
  if (!isGitProbeInfrastructureError(error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code !== 'ENOENT' && code !== 'EACCES') return true;
  try {
    await fsPromises.access(cwd, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 【補足】リクエストに付与される「どのワークスペースのルートとして処理中か」の情報。
// set/getWorkspaceRouteContext で Express の req オブジェクトに載せて、後続ハンドラへ受け渡す。
export interface WorkspaceRouteContext {
  readonly runtime: WorkspaceRuntime;
  readonly routePrefix: string;
}

// 【補足】パスパラメータ（既定 :workspace）からワークスペースエントリを解決する。
// 見つからない場合、絶対パス形式でなければ 400（形式エラー）、絶対パスなら 400 workspace_mismatch を送って null を返す。
// 戻り値 null は「エラー応答済み」の合図で、呼び出し側は即 return する（このファイル全体で共通の規約）。
export function resolveWorkspaceEntryFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceEntry | null {
  const selector = req.params[paramName] ?? '';
  const entry = resolveWorkspaceEntryBySelector(registry, selector);
  if (entry) return entry;

  if (!isPortableAbsolutePath(selector)) {
    res.status(400).json({
      error: `\`:${paramName}\` must decode to a workspace id or absolute path`,
      code: 'workspace_mismatch',
    });
    return null;
  }
  sendWorkspaceMismatch(res, registry);
  return null;
}

// 【補足】セレクター（ID またはパス）からエントリを探す。照合の優先順:
// 1. ワークスペース ID の完全一致
// 2. cwd の完全一致
// 3. シンボリックリンク等を解決した正規化パス（canonicalizeWorkspace）での一致（UNC パスはネットワークアクセスを避けて省略）
// 4. 字句的な正規化（Windows 形式なら小文字化、POSIX なら path.resolve）での一致
export function resolveWorkspaceEntryBySelector(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceEntry | undefined {
  const byId = registry.getEntryByWorkspaceId(selector);
  if (byId) return byId;
  if (!isPortableAbsolutePath(selector)) return undefined;

  const exact = registry.getEntryByWorkspaceCwd(selector);
  if (exact) return exact;
  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = canonicalizeWorkspace(selector);
      const canonicalMatch = registry.getEntryByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch) return canonicalMatch;
      for (const candidate of registry.listEntries()) {
        if (
          canonicalizeWorkspace(candidate.workspaceCwd) === canonicalSelector
        ) {
          return candidate;
        }
      }
    } catch {
      // Fall through to lexical matching for unavailable paths.
      // 存在しない（解決できない）パスの場合は、字句的な照合へ進む。
    }
  }
  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return registry
    .listEntries()
    .find(
      (candidate) =>
        normalizePortableAbsolutePath(candidate.workspaceCwd) ===
        normalizedSelector,
    );
}

// 【補足】OS に依存せず「絶対パスらしい」か判定する。現在の OS の絶対パスに加え、
// Windows のドライブ形式（C:\ や C:/）と UNC 形式（\\server\share）も受け付ける。
// （デーモンと異なる OS のクライアントからのパスでも形式として受理するため【推測】）
export function isPortableAbsolutePath(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\[^\\]+\\[^\\]+/.test(value)
  );
}

function isUncPath(value: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function normalizePortableAbsolutePath(value: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)) {
    return path.win32.normalize(value).toLowerCase();
  }
  return path.resolve(value);
}

// 【補足】パスから「公開・active な」ランタイムを解決する（照合順は resolveWorkspaceEntryBySelector と同様）。
// serve/server.ts や serve/create-sub-session.ts から使われる。
export function resolveRegisteredWorkspaceRuntimeByPathSelector(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceRuntime | undefined {
  const exact = registry.getByWorkspaceCwd(selector);
  if (exact) return exact;

  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = canonicalizeWorkspace(selector);
      const canonicalMatch = registry.getByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch) return canonicalMatch;
      for (const runtime of registry.list()) {
        if (canonicalizeWorkspace(runtime.workspaceCwd) === canonicalSelector) {
          return runtime;
        }
      }
    } catch {
      // Fall through to lexical matching; unresolved selectors still return
      // workspace_mismatch without probing UNC/network paths.
      //
      // 日本語
      // 字句的な照合へ進む。解決できないセレクターでも、UNC/ネットワークパスを探索せずに
      // workspace_mismatch を返す。
    }
  }

  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return registry
    .list()
    .find(
      (runtime) =>
        normalizePortableAbsolutePath(runtime.workspaceCwd) ===
        normalizedSelector,
    );
}

// 【補足】管理向け版: active 以外（ドレイン中など）のランタイムも対象にするが、内部ランタイムは除外する。
export function resolveManagedWorkspaceRuntimeByPathSelector(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceRuntime | undefined {
  const exact = registry.getManagedByWorkspaceCwd(selector);
  if (exact && !isInternalWorkspaceRuntime(exact)) return exact;

  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = canonicalizeWorkspace(selector);
      const canonicalMatch =
        registry.getManagedByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch && !isInternalWorkspaceRuntime(canonicalMatch)) {
        return canonicalMatch;
      }
      for (const runtime of registry.listManaged()) {
        if (isInternalWorkspaceRuntime(runtime)) continue;
        if (canonicalizeWorkspace(runtime.workspaceCwd) === canonicalSelector) {
          return runtime;
        }
      }
    } catch {
      // Fall through to lexical matching for unavailable paths.
      // 存在しない（解決できない）パスの場合は、字句的な照合へ進む。
    }
  }

  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return registry
    .listManaged()
    .find(
      (runtime) =>
        !isInternalWorkspaceRuntime(runtime) &&
        normalizePortableAbsolutePath(runtime.workspaceCwd) ===
          normalizedSelector,
    );
}

// 【補足】パスパラメータからエントリを解決し、active ならそのランタイムを返す。
// エントリはあるが active でない（差し替え中・ドレイン中・blocked）場合は 503 + Retry-After を返す。
export function resolveWorkspaceRuntimeFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  const entry = resolveWorkspaceEntryFromParam(registry, req, res, paramName);
  if (!entry) return null;
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (!runtime) {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return null;
  }
  return runtime;
}

// 【補足】resolveWorkspaceRuntimeFromParam に加えて、信頼済みワークスペースであることを要求する（未信頼なら 403）。
export function resolveTrustedRuntime(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  const runtime = resolveWorkspaceRuntimeFromParam(
    registry,
    req,
    res,
    paramName,
  );
  if (!runtime) return null;
  return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
}

// 【補足】内部ランタイム（live-conversation）にもアクセスできる版。routes/goals.ts や routes/scheduled-tasks.ts で使用。
// 1. レジストリが管理向けメソッドを持たない（テスト用の簡易実装など）なら通常の解決にフォールバック。
// 2. 指定が内部エントリでなければ通常の解決。
// 3. 内部エントリなら active なランタイムを返し、そうでなければ conversation_runtime_unavailable（503）を返す。
export function resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  if (
    typeof registry.getManagedEntryByWorkspaceId !== 'function' ||
    typeof registry.getManagedEntryByWorkspaceCwd !== 'function'
  ) {
    return resolveWorkspaceRuntimeFromParam(registry, req, res, paramName);
  }
  const selector = req.params[paramName] ?? '';
  let entry = registry.getManagedEntryByWorkspaceId(selector);
  if (!entry && isPortableAbsolutePath(selector)) {
    entry = registry.getManagedEntryByWorkspaceCwd(selector);
  }
  if (!entry?.internal) {
    return resolveWorkspaceRuntimeFromParam(registry, req, res, paramName);
  }
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (!runtime) {
    sendConversationRuntimeUnavailable(res);
    return null;
  }
  return runtime;
}

// 【補足】会話用内部ランタイムが一時的に使えないことを示す 503 応答（retryable: true）。
export function sendConversationRuntimeUnavailable(res: Response): void {
  res.set('Retry-After', '1');
  res.status(503).json({
    error: 'The Conversations runtime is temporarily unavailable.',
    code: 'conversation_runtime_unavailable',
    retryable: true,
  });
}

/** Maps a ConversationRuntimeActivityGate rejection to the declared 503.
 * Shared by every surface that runs work inside the gate so the draining
 * response stays byte-identical across them. Returns false for any other
 * error, leaving the caller's own handling in charge.
 *
 * 日本語
 * ConversationRuntimeActivityGate による拒否を、宣言済みの 503 に変換する。
 * ゲート内で処理を行うすべての経路で共有し、ドレイン中の応答をバイト単位で同一に保つ。
 * それ以外のエラーなら false を返し、呼び出し側のエラー処理に任せる。 */
export function sendDaemonDrainingError(
  res: Response,
  error: unknown,
): boolean {
  if (
    !error ||
    typeof error !== 'object' ||
    (error as { code?: unknown }).code !== 'daemon_draining'
  ) {
    return false;
  }
  res.status(503).json({
    error: 'The daemon is draining and no longer accepts work.',
    code: 'daemon_draining',
  });
  return true;
}

// 【補足】ワークスペースランタイムが active でないことを示す 503 応答。Retry-After: 1 で再試行を促す。
export function sendWorkspaceRuntimeUnavailable(
  res: Response,
  entry?: Pick<WorkspaceEntry, 'workspaceCwd' | 'workspaceId'>,
): void {
  res.set('Retry-After', '1');
  res.status(503).json({
    error: 'Workspace runtime is not active.',
    code: 'workspace_runtime_unavailable',
    ...(entry
      ? { workspaceCwd: entry.workspaceCwd, workspaceId: entry.workspaceId }
      : {}),
  });
}

// Shared bounds of the plural batch routes (`POST /sessions/catalog`,
// `POST /sessions/live-state`).
// 複数形のバッチルート（`POST /sessions/catalog`、`POST /sessions/live-state`）で共有する上限値。
// 【補足】1 リクエストで指定できるワークスペース数、セレクター文字列長、1 メンバー分の応答バイト数の上限。
export const MAX_BATCH_WORKSPACES = 20;
export const MAX_SELECTOR_CHARS = 4096;
export const MAX_MEMBER_BYTES = 512 * 1024;

// 【補足】バッチルートでワークスペース 1 件分が失敗したときの結果要素（全体は 200 で返し、メンバーごとにエラーを持つ）。
export interface BatchMemberFailure {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export function failedBatchMember(
  workspace: string,
  entry: WorkspaceEntry | undefined,
  status: number,
  code: string,
  message: string,
): BatchMemberFailure {
  return {
    workspace,
    ...(entry
      ? { workspaceId: entry.workspaceId, cwd: entry.workspaceCwd }
      : {}),
    error: { code, message, status },
  };
}

/**
 * Capture the entry's current generation so a batch member read can fail
 * closed when the registry no longer holds this exact entry, the entry left
 * the active state, or the generation was replaced or closed — each unknown,
 * draining, removed, or replaced state must follow the member error semantics
 * rather than serve a snapshot from a stale runtime.
 *
 * 日本語
 * エントリの現在の世代を捕捉し、レジストリがもはやこのエントリそのものを保持していない、エントリが
 * active 状態を離れた、または世代が置き換えられた・閉じられた場合に、バッチメンバーの読み取りを
 * 安全側に失敗させる。不明・ドレイン中・削除済み・置き換え済みのいずれの状態でも、古いランタイムの
 * スナップショットを返すのではなくメンバーエラーの規則に従わなければならない。
 * 【補足】使い方: 非同期処理の前に capture し、処理後に isCurrent() が false なら結果を捨ててエラーにする
 * （routes/session-catalog.ts、routes/session.ts で使用）。
 */
export function captureWorkspaceEntryCurrency(
  registry: WorkspaceRegistry,
  entry: WorkspaceEntry,
): {
  generation: WorkspaceRuntimeGeneration | undefined;
  isCurrent: () => boolean;
} {
  const generation = entry.current;
  return {
    generation,
    isCurrent: () =>
      registry.getEntryByWorkspaceId(entry.workspaceId) === entry &&
      entry.state === 'active' &&
      entry.current?.generationId === generation?.generationId &&
      generation !== undefined &&
      !generation.guard.closed,
  };
}

// 【補足】WorkspaceGenerationClosedError（workspace-registry.ts）かどうかを code で判定する（instanceof ではなく
// ダックタイピングにしているのは、別モジュール経由のエラーでも判定できるようにするため【推測】）。
export function isGenerationClosedError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'workspace_generation_closed',
  );
}

export function sendGenerationClosedError(
  res: Response,
  error: unknown,
): boolean {
  if (!isGenerationClosedError(error)) return false;
  sendWorkspaceRuntimeUnavailable(res);
  return true;
}

// 【補足】管理向けにパスパラメータからランタイムを解決する（active 以外も対象、内部ランタイムは除外）。
// routes/workspace-voice.ts で使用。
export function resolveManagedWorkspaceRuntimeFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  const selector = req.params[paramName] ?? '';
  const byId = registry.getManagedByWorkspaceId(selector);
  if (byId && !isInternalWorkspaceRuntime(byId)) return byId;

  if (!isPortableAbsolutePath(selector)) {
    res.status(400).json({
      error: `\`:${paramName}\` must decode to a workspace id or absolute path`,
      code: 'workspace_mismatch',
    });
    return null;
  }

  const runtime = resolveManagedWorkspaceRuntimeByPathSelector(
    registry,
    selector,
  );
  if (!runtime) {
    res.status(400).json({
      error:
        'Workspace mismatch: the requested workspace is not registered with this daemon.',
      code: 'workspace_mismatch',
    });
    return null;
  }
  return runtime;
}

export function requireTrustedWorkspaceRuntime(
  runtime: WorkspaceRuntime,
  res: Response,
): boolean {
  if (runtime.trusted) return true;
  sendUntrustedWorkspaceResponse(res);
  return false;
}

export function sendUntrustedWorkspaceResponse(
  res: Response,
  extra?: { sessionId?: string; workspaceCwd?: string; workspaceId?: string },
): void {
  res.status(403).json({
    error: 'Workspace is not trusted.',
    code: 'untrusted_workspace',
    ...extra,
  });
}

// 【補足】Express の Request 型に無い独自プロパティを、型アサーション（as）で読み書きしている。
export function getWorkspaceRouteContext(
  req: Request,
): WorkspaceRouteContext | undefined {
  return (req as { workspaceRouteContext?: WorkspaceRouteContext })
    .workspaceRouteContext;
}

export function setWorkspaceRouteContext(
  req: Request,
  context: WorkspaceRouteContext,
): void {
  (
    req as { workspaceRouteContext?: WorkspaceRouteContext }
  ).workspaceRouteContext = context;
}

export function sendWorkspaceMismatch(
  res: Response,
  registry: WorkspaceRegistry,
): void {
  res.status(400).json({
    error:
      'Workspace mismatch: the requested workspace is not registered with this daemon.',
    code: 'workspace_mismatch',
    workspaceCount: registry.listEntries().length,
  });
}

/**
 * Resolve an optional `?cwd=` query parameter to a path contained within the
 * workspace root. Returns the workspace root itself when the parameter is
 * absent, unresolvable, or escapes the workspace boundary.
 *
 * 日本語
 * 省略可能な `?cwd=` クエリパラメータを、ワークスペースルート内に収まるパスに解決する。
 * パラメータが無い、解決できない、またはワークスペースの境界外に出る場合は、ワークスペースルート自体を返す。
 * 【補足】realpathSync でシンボリックリンクを解決してから包含判定するので、リンク経由の脱出も防げる。
 * 読み取り系ルート向け。
 */
export function resolveContainedCwd(
  req: Request,
  workspaceCwd: string,
): string {
  const rawCwd = req.query['cwd'];
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) {
    return workspaceCwd;
  }
  try {
    const resolved = fs.realpathSync(path.resolve(rawCwd));
    const root = fs.realpathSync(workspaceCwd);
    if (isWithinRoot(resolved, root)) {
      return resolved;
    }
  } catch {
    // Path doesn't exist or can't be resolved — fall back to workspace root.
    // パスが存在しない、または解決できない — ワークスペースルートにフォールバックする。
  }
  return workspaceCwd;
}

/**
 * Strict variant of {@link resolveContainedCwd} for mutation routes. Returns
 * `null` when a supplied `?cwd=` is invalid, inaccessible, or escapes the
 * workspace boundary, so the caller can reject the request instead of
 * silently operating on the workspace root.
 *
 * 日本語
 * 変更系ルート向けの {@link resolveContainedCwd} の厳格版。指定された `?cwd=` が不正・アクセス不可・
 * ワークスペース境界外の場合は `null` を返し、呼び出し側がワークスペースルートで黙って処理するのではなく
 * リクエストを拒否できるようにする。
 */
export function resolveContainedCwdOrFail(
  req: Request,
  workspaceCwd: string,
): string | null {
  const rawCwd = req.query['cwd'];
  // Default to the workspace root only when the parameter is genuinely
  // absent. A supplied-but-malformed value — an array (a duplicated
  // ?cwd= param), an object, or an empty string — must fail closed so a
  // mutation never silently runs in the registered root.
  //
  // 日本語
  // パラメータが本当に存在しない場合に限り、ワークスペースルートを既定値とする。
  // 指定されたが不正な値 — 配列（?cwd= の重複指定）、オブジェクト、空文字列 — は安全側に失敗させ、
  // 変更操作が登録済みルートで黙って実行されることがないようにする。
  if (rawCwd === undefined) {
    return workspaceCwd;
  }
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) {
    return null;
  }
  try {
    const resolved = fs.realpathSync(path.resolve(rawCwd));
    const root = fs.realpathSync(workspaceCwd);
    if (isWithinRoot(resolved, root)) {
      return resolved;
    }
  } catch {
    // Path doesn't exist or can't be resolved.
    // パスが存在しない、または解決できない。
  }
  return null;
}

// 【補足】`git rev-parse --git-common-dir` でリポジトリ共通の .git ディレクトリ（worktree 間で共有）を実パスで返す。
// git でない・失敗時は null、インフラ障害なら例外。gitEnv() は git 実行用に整えた環境変数。
async function resolveGitCommonDir(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--git-common-dir'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: gitEnv(),
      },
    ));
  } catch (error) {
    if (await isGitInfrastructureFault(error, cwd)) throw error;
    return null;
  }
  return fsPromises
    .realpath(path.resolve(cwd, stdout.trim()))
    .catch(() => null);
}

// 【補足】`git rev-parse --absolute-git-dir` で、その作業ツリー固有の git ディレクトリ
// （linked worktree なら .git/worktrees/<name>）を実パスで返す。
async function resolveAbsoluteGitDir(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--absolute-git-dir'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: gitEnv(),
      },
    ));
  } catch (error) {
    if (await isGitInfrastructureFault(error, cwd)) throw error;
    return null;
  }
  return fsPromises.realpath(stdout.trim()).catch(() => null);
}

// 【補足】サイズ上限付きで通常ファイルを安全に読む。条件を満たさなければ null（lstat/open 自体の失敗は例外のまま呼び出し側へ）。
// 1. lstat で通常ファイル・ハードリンク数 1（既定）・サイズ上限を確認。
// 2. O_NOFOLLOW で開き（リンクを辿らない）、fstat で lstat と同じファイル（dev/ino 一致）かを確認。
// 3. 上限 + 1 バイトまでループで読み、超えたら null。
// 4. 最後にもう一度 lstat して、読み込み中に差し替えられていないことを確認する（TOCTOU 対策）。
async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  options?: { allowHardLinks?: boolean },
): Promise<string | null> {
  // `allowHardLinks` is for the session sidecar only: createWorktreeSession
  // publishes by linking the staged sibling onto the sidecar path and only
  // then unlinking the sibling, so a crash leaves a complete, fsync'd
  // sidecar at nlink 2 (matching core's readWorktreeSession, which
  // deliberately omits the nlink check). The marker and gitdir readers keep
  // the nlink === 1 gate.
  //
  // 日本語
  // `allowHardLinks` はセッションのサイドカーファイル専用: createWorktreeSession は、準備した兄弟ファイルを
  // サイドカーのパスにハードリンクしてから兄弟ファイルを unlink する方式で公開するため、途中でクラッシュすると
  // 完全かつ fsync 済みのサイドカーが nlink 2 で残る（core の readWorktreeSession も意図的に nlink チェックを
  // 省いているのと同じ）。マーカーと gitdir の読み取りでは nlink === 1 の条件を維持する。
  const pathStat = await fsPromises.lstat(filePath);
  if (
    !pathStat.isFile() ||
    (!options?.allowHardLinks && pathStat.nlink !== 1) ||
    pathStat.size > maxBytes
  ) {
    return null;
  }
  const handle = await fsPromises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      (!options?.allowHardLinks && openedStat.nlink !== 1) ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino ||
      openedStat.size > maxBytes
    ) {
      return null;
    }
    // Looped bounded read: POSIX permits short reads on regular files
    // (FUSE/NFS), and a truncated document must not be misread as complete.
    // 日本語
    // ループによる上限付き読み込み: POSIX は通常ファイルでも短い読み込み（short read）を許容する
    // （FUSE/NFS）ため、途中で切れた内容を完全なものとして誤読してはならない。
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > maxBytes) return null;
    const finalStat = await fsPromises.lstat(filePath);
    if (
      !finalStat.isFile() ||
      (!options?.allowHardLinks && finalStat.nlink !== 1) ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      return null;
    }
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

// 【補足】worktree 内のマーカーファイル（WORKTREE_SESSION_FILE）の中身が指定セッション ID と一致するかを確認する。
async function markerIsOwnedBy(
  markerPath: string,
  sessionId: string,
): Promise<boolean> {
  try {
    return (
      (await readBoundedRegularFile(markerPath, 256))?.trim() === sessionId
    );
  } catch {
    return false;
  }
}

// 【補足】cwd が linked worktree（`git worktree add` で作った別作業ツリー）か、判定不能なら true を返す。
// common-dir と git-dir が一致すれば通常のチェックアウト（false）。git リポジトリでないと明示された場合も false。
// 判定できないときは true（＝安全側に「許可しない」方向へ倒す）。
async function isLinkedWorktreeOrUnknown(cwd: string): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--git-common-dir', '--absolute-git-dir'],
      { cwd, encoding: 'utf8', timeout: 30_000, env: gitEnv() },
    ));
  } catch (error) {
    if (await isGitInfrastructureFault(error, cwd)) throw error;
    const stderr = (error as { stderr?: unknown }).stderr;
    return !(
      typeof stderr === 'string' && /not a git repository/i.test(stderr)
    );
  }
  const [common, absolute] = stdout.trim().split('\n');
  if (!common || !absolute) return true;
  try {
    const [commonDir, gitDir] = await Promise.all([
      fsPromises.realpath(path.resolve(cwd, common)),
      fsPromises.realpath(absolute),
    ]);
    return commonDir !== gitDir;
  } catch {
    return true;
  }
}

// 【補足】git 操作ルート用に `?cwd=` を検証し、許可できる実パスを返す（不可なら null）。
// 許可されるのは次のいずれか:
// A. `?cwd=` 省略 → ワークスペースルート（git 管理下で cwd がワークスペースルートそのものの場合もそのまま許可）。
// B. ワークスペースが git 管理外: ワークスペース内かつ linked worktree でないパス。
// C. ワークスペース内で、セッション管理用 worktree ルート（設定 worktree.root、既定は repo 内の所定ディレクトリ）の外:
//    linked worktree でないパス、またはワークスペース自身と同じ git-dir を持つパス。
// D. 管理 worktree ルート内: 次をすべて満たすセッション所有の worktree のみ。
//    - 同じリポジトリ（common-dir 一致）
//    - セッション ID（`?sessionId=` または worktree 内のマーカーファイル）が有効で、ブリッジ上の実行中セッションが
//      このワークスペースに属し、その worktree が要求パスを含む
//    - サイドカーファイル（SessionService 管理）の worktreePath、マーカーファイル、
//      .git/worktrees/<name>/gitdir の逆参照がすべて一致する
// ファイル系の典型エラー（ENOENT 等）は null、それ以外は例外として呼び出し側（…ForRoute）でエラー応答にする。
export async function resolveSessionManagedGitCwd(
  req: Request,
  runtime: WorkspaceRuntime,
): Promise<string | null> {
  const rawCwd = req.query['cwd'];
  if (rawCwd === undefined) return runtime.workspaceCwd;
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) return null;

  let requested: string;
  let workspace: string;
  try {
    requested = await fsPromises.realpath(path.resolve(rawCwd));
    workspace = await fsPromises.realpath(runtime.workspaceCwd);
  } catch {
    return null;
  }

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 30_000,
      env: gitEnv(),
    }));
  } catch (error) {
    if (isGitProbeInfrastructureError(error)) throw error;
    const stderr = (error as { stderr?: unknown }).stderr;
    if (
      typeof stderr === 'string' &&
      /not a git repository/i.test(stderr) &&
      isWithinRoot(requested, workspace) &&
      !(await isLinkedWorktreeOrUnknown(requested))
    ) {
      return requested;
    }
    return null;
  }
  const repoTop = await fsPromises.realpath(stdout.trim()).catch(() => null);
  if (repoTop === null) return null;
  if (requested === workspace) return requested;
  const parsedWorktreeRoot =
    tryReadRuntimeWorktreeRoot(runtime) ?? parseWorktreeRoot(undefined);
  const candidateManagedRoot = path.join(
    repoTop,
    ...parsedWorktreeRoot.segments,
  );
  const contained = await assertWorktreeRootContainment(
    repoTop,
    candidateManagedRoot,
    parsedWorktreeRoot,
    path.join(repoTop, '.git'),
  ).then(
    () => true,
    () => false,
  );
  const managedRoot: string | null = contained ? candidateManagedRoot : null;
  if (
    isWithinRoot(requested, workspace) &&
    (managedRoot === null || !isWithinRoot(requested, managedRoot))
  ) {
    if (!(await isLinkedWorktreeOrUnknown(requested))) {
      return requested;
    }
    // A workspace that is itself a linked worktree reports every contained
    // path as one; a path resolving to the workspace's own git dir is the
    // same checkout and keeps the plain-subdirectory allowance. A nested
    // worktree of another repo resolves elsewhere and stays rejected.
    //
    // 日本語
    // ワークスペース自体が linked worktree の場合、配下のすべてのパスが linked worktree と判定される。
    // ワークスペース自身の git dir に解決されるパスは同じチェックアウトなので、通常のサブディレクトリとして許可する。
    // 別リポジトリの入れ子 worktree は別の場所に解決されるため、引き続き拒否される。
    const [workspaceGitDir, requestedGitDir] = await Promise.all([
      resolveAbsoluteGitDir(workspace),
      resolveAbsoluteGitDir(requested),
    ]);
    if (workspaceGitDir !== null && requestedGitDir === workspaceGitDir) {
      return requested;
    }
  }
  if (managedRoot === null || !isWithinRoot(requested, managedRoot)) {
    return null;
  }
  const [workspaceCommonDir, requestedCommonDir] = await Promise.all([
    resolveGitCommonDir(workspace),
    resolveGitCommonDir(requested),
  ]);
  if (
    workspaceCommonDir === null ||
    requestedCommonDir === null ||
    requestedCommonDir !== workspaceCommonDir
  ) {
    return null;
  }

  try {
    let rawSessionId: unknown = req.query['sessionId'];
    if (rawSessionId === undefined) {
      const [slug] = path.relative(managedRoot, requested).split(path.sep);
      if (!slug) return null;
      rawSessionId = (
        await readBoundedRegularFile(
          path.join(managedRoot, slug, WORKTREE_SESSION_FILE),
          256,
        )
      )?.trim();
    }
    const parsedSessionId = parseCallerSuppliedSessionId(rawSessionId);
    if (parsedSessionId.kind !== 'valid') return null;
    const sessionId = parsedSessionId.sessionId;
    let snapshot: ReturnType<typeof runtime.bridge.getSessionExecutionSnapshot>;
    try {
      snapshot = runtime.bridge.getSessionExecutionSnapshot(sessionId);
    } catch {
      return null;
    }
    if (
      (await fsPromises.realpath(snapshot.workspaceCwd)) !== workspace ||
      !snapshot.worktree
    ) {
      return null;
    }
    const worktreeRoot = await fsPromises.realpath(snapshot.worktree.path);
    if (
      path.dirname(worktreeRoot) !== managedRoot ||
      !isWithinRoot(requested, worktreeRoot)
    ) {
      return null;
    }
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    const sidecarRaw = await readBoundedRegularFile(sidecarPath, 64 * 1024, {
      allowHardLinks: true,
    });
    if (sidecarRaw === null) return null;
    let sidecar: unknown;
    try {
      sidecar = JSON.parse(sidecarRaw);
    } catch {
      return null;
    }
    if (
      !sidecar ||
      typeof sidecar !== 'object' ||
      Array.isArray(sidecar) ||
      typeof (sidecar as Record<string, unknown>)['worktreePath'] !==
        'string' ||
      (await fsPromises.realpath(
        (sidecar as { worktreePath: string }).worktreePath,
      )) !== worktreeRoot
    ) {
      return null;
    }
    const markerPath = path.join(worktreeRoot, WORKTREE_SESSION_FILE);
    if (!(await markerIsOwnedBy(markerPath, sessionId))) {
      return null;
    }
    const requestedGitDir = await resolveAbsoluteGitDir(requested);
    if (requestedGitDir === null) return null;
    const metadataRoot = await fsPromises.realpath(
      path.join(workspaceCommonDir, 'worktrees'),
    );
    if (path.dirname(requestedGitDir) !== metadataRoot) return null;
    const backpointer = await readBoundedRegularFile(
      path.join(requestedGitDir, 'gitdir'),
      4096,
    );
    if (backpointer === null) return null;
    const actualGitFile = await fsPromises.realpath(
      path.resolve(requestedGitDir, backpointer.trim()),
    );
    const expectedGitFile = await fsPromises.realpath(
      path.join(worktreeRoot, '.git'),
    );
    if (actualGitFile !== expectedGitFile) return null;
    return requested;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === 'ELOOP' ||
      code === 'ENOTDIR'
    ) {
      return null;
    }
    throw error;
  }
}

// 【補足】resolveSessionManagedGitCwd のルート用ラッパー。解決後にランタイム世代がまだ有効かも確認する。
// 例外は sendBridgeError で HTTP エラーに変換し、null（不正な cwd）は 400 invalid_cwd を返す。
// 戻り値 undefined は「エラー応答済み」。routes/workspace-git*.ts や routes/workspace-github-prs.ts から呼ばれる。
export async function resolveSessionManagedGitCwdForRoute(
  req: Request,
  res: Response,
  runtime: WorkspaceRuntime,
  route: string,
  sendBridgeError: SendBridgeError,
): Promise<string | undefined> {
  let cwd: string | null;
  try {
    cwd = await resolveSessionManagedGitCwd(req, runtime);
    runtime.generationGuard?.assertOpen();
  } catch (error) {
    sendBridgeError(res, error, { route });
    return undefined;
  }
  if (cwd === null) {
    res.status(400).json({
      error: 'invalid_cwd',
      message: 'The supplied cwd is invalid or outside the workspace',
    });
    return undefined;
  }
  return cwd;
}
