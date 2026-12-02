/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  fetchGitLog,
  fetchGitCommitDetail,
  MAX_LOG_LIMIT,
  DEFAULT_LOG_LIMIT,
  type GitLogResult,
  type GitCommitDetail,
} from '@qwen-code/qwen-code-core';
import type { SendBridgeError } from '../server/error-response.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';

// 【補足】このファイルの役割: `qwen serve` デーモンのコミット履歴（git log）取得ルートを登録する。
// - コミット一覧: `GET /workspace/git/log`（プライマリ用）/ `GET /workspaces/:workspace/git/log`
//   クエリ: limit, skip（ページング）, range（例 `main..HEAD`）, all=1（全ブランチ）, search, exclude
// - コミット詳細: `GET .../git/log/commit?sha=...`
// git 実行本体は packages/core/src/utils/gitDiff.ts の fetchGitLog / fetchGitCommitDetail。
// 呼び出し元: packages/cli/src/serve/server.ts。クライアント例: Web Shell の
// packages/web-shell/client/components/artifacts/useChangeOverview（excludeRefs を送る）。
// 【注意】プライマリ用 `/workspace/git/log` 系は他の Git ルートと違い isWorkspaceTrusted を
// 受け取っておらず、信頼チェックを行っていない（server.ts も渡していない）。

// 【補足】検索文字列の最大長。長すぎる入力を切り詰めて git の grep 負荷を抑える。
const MAX_SEARCH_CHARS = 200;
// Bound the exclusion list at the transport: an unbounded ref count would
// spawn git with an unbounded `--not` argv (a client could exhaust argv space
// or fan out probes). The hook sends bound PR heads plus two base-branch refs,
// far below this ceiling.
//
// 日本語
// 除外リストの件数を通信層（transport）で制限する。ref 数が無制限だと git を無制限の `--not` 引数
// （argv）付きで起動することになる（クライアントが argv 領域を使い切ったり、プローブを大量に
// 派生させたりできてしまう）。フック（Web Shell の useChangeOverview）が送るのは、紐づいた PR の
// head とベースブランチの ref 2 つ程度で、この上限よりはるかに少ない。
const MAX_EXCLUDE_REFS = 256;

// 【補足】fetchGitLog の結果をレスポンス JSON に変換する。null（リポジトリでない等）なら available: false。
// hasMore は次ページがあるか（skip を増やして再取得できるか）を示す。

function buildLogList(
  workspaceCwd: string,
  result: GitLogResult | null,
): Record<string, unknown> {
  if (!result) {
    return {
      v: 1,
      workspaceCwd,
      available: false,
      entries: [],
      hasMore: false,
    };
  }
  return {
    v: 1,
    workspaceCwd,
    available: true,
    entries: result.entries.map((e) => ({
      sha: e.sha,
      shortSha: e.shortSha,
      authorName: e.authorName,
      authorEmail: e.authorEmail,
      authorDate: e.authorDate,
      subject: e.subject,
      ...(e.refs ? { refs: e.refs } : {}),
      parents: e.parents,
    })),
    hasMore: result.hasMore,
  };
}

// 【補足】1 コミットの詳細（メタ情報 + 変更ファイルごとの増減行数）をレスポンス JSON に変換する。
// hiddenCount は件数上限で files から省かれたファイル数。
function buildCommitDetail(
  workspaceCwd: string,
  result: GitCommitDetail | null,
): Record<string, unknown> {
  if (!result) {
    return { v: 1, workspaceCwd, available: false };
  }
  return {
    v: 1,
    workspaceCwd,
    available: true,
    sha: result.sha,
    shortSha: result.shortSha,
    authorName: result.authorName,
    authorEmail: result.authorEmail,
    authorDate: result.authorDate,
    subject: result.subject,
    body: result.body,
    ...(result.refs ? { refs: result.refs } : {}),
    parents: result.parents,
    files: result.files.map((f) => ({
      path: f.path,
      added: f.added,
      removed: f.removed,
      isBinary: f.isBinary,
    })),
    filesCount: result.filesCount,
    linesAdded: result.linesAdded,
    linesRemoved: result.linesRemoved,
    hiddenCount: result.hiddenCount,
  };
}

// 【補足】`?limit` と `?skip` を数値化する。不正値・未指定は既定値を使い、
// limit は 1〜MAX_LOG_LIMIT（core 側で 200）、skip は 0 以上に丸める（クランプ）。エラーにはしない。
function parsePagination(req: Request): { limit: number; skip: number } {
  const rawLimit = req.query['limit'];
  const rawSkip = req.query['skip'];
  const parsedLimit =
    typeof rawLimit === 'string' ? parseInt(rawLimit, 10) : NaN;
  const parsedSkip = typeof rawSkip === 'string' ? parseInt(rawSkip, 10) : NaN;
  const limit = Math.min(
    Math.max(Number.isNaN(parsedLimit) ? DEFAULT_LOG_LIMIT : parsedLimit, 1),
    MAX_LOG_LIMIT,
  );
  const skip = Math.max(Number.isNaN(parsedSkip) ? 0 : parsedSkip, 0);
  return { limit, skip };
}

// 【補足】コミット一覧ルートの共通処理。クエリを検証・正規化して fetchGitLog に渡す。
// range/search は前後空白を除去し、空なら undefined（指定なし）として扱う。
async function handleLogList(
  req: Request,
  res: Response,
  workspaceCwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
): Promise<void> {
  try {
    applyReadHeaders(res);
    const { limit, skip } = parsePagination(req);
    const rawRange = req.query['range'];
    const range =
      typeof rawRange === 'string' && rawRange.trim()
        ? rawRange.trim()
        : undefined;
    const rawSearch = req.query['search'];
    const search =
      typeof rawSearch === 'string' && rawSearch.trim()
        ? rawSearch.trim().slice(0, MAX_SEARCH_CHARS)
        : undefined;
    const rawExclude = req.query['exclude'];
    let excludeRefs: string[] | undefined;
    if (rawExclude !== undefined) {
      // Fail closed: a repeated key (an array) or an empty value must not
      // silently drop the exclusion and run the walk unfiltered, re-listing
      // the very commits the exclusion exists to remove. Absent stays unset.
      // フェイルクローズ（安全側に倒す）: キーの重複指定（Express では配列になる）や空値で、
      // 除外が黙って無視されフィルタ無しで走査され、除外したかったはずのコミットが再び一覧に
      // 出てしまうことがあってはならない。キー自体が無い場合は未設定のままとする。
      if (typeof rawExclude !== 'string' || !rawExclude.trim()) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'exclude must be a non-empty comma-separated ref list',
          status: 400,
        });
        return;
      }
      excludeRefs = rawExclude
        .split(',')
        .map((ref) => ref.trim())
        .filter((ref) => ref.length > 0);
      // A separator-only value (`,,,`) filters to nothing; treating that as
      // "no exclusion" would run the walk unfiltered, so refuse it too.
      // 区切り文字だけの値（`,,,`）はフィルタ後に空になる。これを「除外なし」と扱うと
      // フィルタ無しで走査してしまうので、これも拒否する。
      if (excludeRefs.length === 0) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'exclude must be a non-empty comma-separated ref list',
          status: 400,
        });
        return;
      }
      if (excludeRefs.length > MAX_EXCLUDE_REFS) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: `exclude accepts at most ${MAX_EXCLUDE_REFS} refs`,
          status: 400,
        });
        return;
      }
    }
    const result = await fetchGitLog(workspaceCwd, {
      limit,
      skip,
      range,
      all: req.query['all'] === '1',
      search,
      excludeRefs,
    });
    res.status(200).json(buildLogList(workspaceCwd, result));
  } catch (err) {
    sendBridgeError(res, err, { route });
  }
}

// 【補足】コミット詳細ルートの共通処理。sha は 7〜40 桁の 16 進数のみ受け付ける（正規表現で検証）。
// ref 名や `--` で始まる値を git に渡させないための入力検証でもある。
async function handleCommitDetail(
  req: Request,
  res: Response,
  workspaceCwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
): Promise<void> {
  const sha = req.query['sha'];
  if (
    typeof sha !== 'string' ||
    sha.length === 0 ||
    !/^[0-9a-f]{7,40}$/i.test(sha)
  ) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: 'sha query parameter is required',
      status: 400,
    });
    return;
  }
  try {
    applyReadHeaders(res);
    const result = await fetchGitCommitDetail(workspaceCwd, sha);
    res.status(200).json(buildCommitDetail(workspaceCwd, result));
  } catch (err) {
    sendBridgeError(res, err, { route });
  }
}

// 【補足】プライマリワークスペース用（legacy-primary）のルート登録。`void` で Promise を投げっぱなしにし、
// エラーは handle* 内の try/catch → sendBridgeError で処理する。
export function registerWorkspaceGitLogRoutes(
  app: Application,
  deps: { boundWorkspace: string; sendBridgeError: SendBridgeError },
): void {
  app.get('/workspace/git/log', (req, res) => {
    void handleLogList(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/log',
    );
  });
  app.get('/workspace/git/log/commit', (req, res) => {
    void handleCommitDetail(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/log/commit',
    );
  });
}

// 【補足】`/workspaces/:workspace/...` 版（selected-runtime スコープ）。信頼済みランタイムの解決と
// `?cwd=`（セッション worktree）の検証を経てから共通処理に委譲する。
// 他の Git ルートと異なり generationGuard の世代チェックは行っていない。
export function registerWorkspaceQualifiedGitLogRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
  },
): void {
  app.get('/workspaces/:workspace/git/log', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/log';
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
    void handleLogList(req, res, cwd, deps.sendBridgeError, route);
  });
  app.get('/workspaces/:workspace/git/log/commit', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/log/commit';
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
    void handleCommitDetail(req, res, cwd, deps.sendBridgeError, route);
  });
}
