/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  fetchGitDiff,
  fetchGitDiffHunksForFile,
  type GitDiffFileHunks,
  type GitDiffResult,
} from '@qwen-code/qwen-code-core';
import type { SendBridgeError } from '../server/error-response.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの Git 差分（diff）取得ルートを登録する。
// - 変更ファイル一覧: `GET /workspace/git/diff`（プライマリ用）と `GET /workspaces/:workspace/git/diff`
// - 単一ファイルのハンク（hunk、差分の塊）: `GET .../git/diff/file?path=...&oldPath=...`
// 差分計算本体は packages/core/src/utils/gitDiff.ts の fetchGitDiff / fetchGitDiffHunksForFile。
// このファイルはそれを HTTP レスポンス用の JSON（バージョン `v: 1` 付き）に整形するだけの薄い層。
// 呼び出し元: packages/cli/src/serve/server.ts の register* 呼び出し。

// NOTE: unlike the file-read routes, the single-file diff route does NOT resolve
// the `?path` through the workspace filesystem factory. A diff path can name a
// file that was deleted in the working tree (still present in HEAD, so it must
// still diff), which the factory's `'read'` intent rejects with ENOENT. Instead
// the path is contained by three layers: (1) the qualified route requires a
// trusted workspace; (2) `fetchGitDiffHunksForFile` normalizes the path to a
// git-root-relative form and rejects absolute paths, drive letters, and `..`
// traversal; (3) git itself only diffs inside the repository, the untracked
// synthesis reads with `O_NOFOLLOW`, and it only runs for paths git confirms as
// untracked (`ls-files --others` never lists files reached through a symlinked
// directory). The route is read-only, so this is adequate without realpath
// resolution.
//
// 日本語
// 注意: ファイル読み取り系ルートと違い、単一ファイル diff ルートは `?path` をワークスペースの
// ファイルシステムファクトリ経由で解決しない。diff 対象のパスは作業ツリーで削除済みのファイル
// （HEAD には存在するので diff は出せる必要がある）を指すことがあり、ファクトリの `'read'` 用途では
// ENOENT として拒否されてしまうためである。代わりにパスは 3 層で封じ込める:
// (1) ワークスペース指定版のルートは信頼済みワークスペースを要求する。
// (2) `fetchGitDiffHunksForFile` がパスを Git ルート相対の形に正規化し、絶対パス・ドライブレター・
//     `..` によるトラバーサルを拒否する。
// (3) git 自体はリポジトリ内でしか diff を取らず、未追跡ファイルの差分合成は `O_NOFOLLOW`
//     （シンボリックリンクを辿らない）で読み、しかも git が未追跡と確認したパスに対してのみ実行する
//     （`ls-files --others` はシンボリックリンクされたディレクトリ経由のファイルを列挙しない）。
// ルートは読み取り専用なので、realpath による解決なしでもこれで十分である。

// 【補足】fetchGitDiff の結果を一覧レスポンスに変換する。result が null（Git リポジトリでない等）なら
// available: false の空レスポンスを返す。perFileStats は Map なので、`[...map.entries()]` で配列化してから
// map で変換している。hiddenCount は件数上限により一覧から省かれたファイル数（総数 − 詳細を持つ数）。
function buildDiffList(
  workspaceCwd: string,
  result: GitDiffResult | null,
): Record<string, unknown> {
  if (!result) {
    return {
      v: 1,
      workspaceCwd,
      available: false,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    };
  }
  const files = [...result.perFileStats.entries()].map(([path, s]) => ({
    path,
    oldPath: s.oldPath,
    added: s.added,
    removed: s.removed,
    isBinary: s.isBinary,
    isUntracked: s.isUntracked ?? false,
    isDeleted: s.isDeleted ?? false,
    truncated: s.truncated ?? false,
  }));
  return {
    v: 1,
    workspaceCwd,
    available: true,
    filesCount: result.stats.filesCount,
    linesAdded: result.stats.linesAdded,
    linesRemoved: result.stats.linesRemoved,
    files,
    hiddenCount: Math.max(
      0,
      result.stats.filesCount - result.perFileStats.size,
    ),
  };
}

// 【補足】単一ファイルのハンク一覧レスポンスを作る。ハンクが 0 件なら available: false。
// oldStart/oldLines/newStart/newLines は unified diff の `@@ -a,b +c,d @@` ヘッダーの数値に対応する。
function buildFileHunks(
  workspaceCwd: string,
  queryPath: string,
  result: GitDiffFileHunks | null,
): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd,
    path: queryPath,
    available: result !== null && result.hunks.length > 0,
    hunks: (result?.hunks ?? []).map((h) => ({
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      lines: h.lines,
    })),
    // Only present when the per-file caps actually cut content, so the client
    // can label the diff incomplete; absent otherwise (additive to v=1).
    // ファイルごとの上限で実際に内容が切り詰められたときだけ付与し、クライアントが diff を
    // 「不完全」と表示できるようにする。それ以外では省略する（v=1 への後方互換な追加）。
    ...(result?.truncated ? { truncated: true } : {}),
  };
}

// 【補足】一覧ルートの共通処理（プライマリ版・ワークスペース指定版の両方から使う）。
// assertGenerationOpen は await の前後で呼び、処理中にランタイムの世代が閉じたら例外 → エラー応答にする。
async function handleDiffList(
  res: Response,
  workspaceCwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  try {
    assertGenerationOpen?.();
    applyReadHeaders(res);
    const result = await fetchGitDiff(workspaceCwd);
    assertGenerationOpen?.();
    res.status(200).json(buildDiffList(workspaceCwd, result));
  } catch (err) {
    sendBridgeError(res, err, { route });
  }
}

// 【補足】単一ファイル diff ルートの共通処理。`?path` は必須（無ければ 400）、`?oldPath` は任意。
async function handleDiffFile(
  req: Request,
  res: Response,
  workspaceCwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  const queryPath = req.query['path'];
  if (typeof queryPath !== 'string' || queryPath.length === 0) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: 'path query parameter is required',
      status: 400,
    });
    return;
  }
  // Optional pre-rename path: when present the diff is computed old→new with
  // rename detection so a renamed file shows its actual edit, not all-added.
  // 任意のリネーム前パス: 指定されると、リネーム検出付きで旧→新の diff を計算する。
  // これによりリネームされたファイルが「全行追加」ではなく実際の編集内容として表示される。
  const queryOldPath = req.query['oldPath'];
  const oldPath =
    typeof queryOldPath === 'string' && queryOldPath.length > 0
      ? queryOldPath
      : undefined;
  try {
    assertGenerationOpen?.();
    // Apply the read headers before the await (as handleDiffList does) so the
    // no-store/nosniff headers are also present on the error response if the
    // fetch throws.
    // （handleDiffList と同様に）await より前に読み取り用ヘッダーを付けておく。
    // こうすると取得処理が例外を投げた場合のエラーレスポンスにも no-store/nosniff ヘッダーが付く。
    applyReadHeaders(res);
    const result = await fetchGitDiffHunksForFile(
      workspaceCwd,
      queryPath,
      oldPath,
    );
    assertGenerationOpen?.();
    res.status(200).json(buildFileHunks(workspaceCwd, queryPath, result));
  } catch (err) {
    sendBridgeError(res, err, { route });
  }
}

// 【補足】プライマリワークスペース用（legacy-primary）の diff ルートを登録する。
// ハンドラは同期関数で、`void handleDiffList(...)` により Promise を待たずに投げっぱなしにしている。
// `void` は「戻り値の Promise を意図的に無視する」ことを lint（no-floating-promises）に示す書き方。
// エラーは handle* 内部の try/catch で処理されるので未処理拒否にはならない。
export function registerWorkspaceGitDiffRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    sendBridgeError: SendBridgeError;
    isWorkspaceTrusted?: () => boolean;
    captureGenerationAssertion?: () => (() => void) | undefined;
  },
): void {
  app.get('/workspace/git/diff', (_req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    void handleDiffList(
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/diff',
      deps.captureGenerationAssertion?.(),
    );
  });
  app.get('/workspace/git/diff/file', (req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    void handleDiffFile(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/diff/file',
      deps.captureGenerationAssertion?.(),
    );
  });
}

// 【補足】`/workspaces/:workspace/...` 版（selected-runtime スコープ）。信頼済みランタイムを解決し、
// `?cwd=` があればセッション管理下の worktree かを検証してから diff を取る。
// 世代チェックは runtime.generationGuard をクロージャで包んで渡している。
export function registerWorkspaceQualifiedGitDiffRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
  },
): void {
  app.get('/workspaces/:workspace/git/diff', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/diff';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined) return;
    void handleDiffList(res, cwd, deps.sendBridgeError, route, () =>
      runtime.generationGuard?.assertOpen(),
    );
  });
  app.get('/workspaces/:workspace/git/diff/file', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/diff/file';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined) return;
    void handleDiffFile(req, res, cwd, deps.sendBridgeError, route, () =>
      runtime.generationGuard?.assertOpen(),
    );
  });
}
