/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  fetchGitRemotes,
  gitRemoteAdd,
  gitRemoteRemove,
  isRemovableRemoteName,
  isValidRemoteName,
  isValidRemoteUrl,
} from '@qwen-code/qwen-code-core/utils/git-remotes.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveContainedCwd,
  resolveContainedCwdOrFail,
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { sendGitError } from './workspace-git-branches.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの Git リモート（remote）管理ルートを登録する。
// - `GET  /workspaces/:workspace/git/remotes`        リモート一覧（読み取り）
// - `POST /workspaces/:workspace/git/remote`         リモート追加（ボディ: name, url）
// - `POST /workspaces/:workspace/git/remote/remove`  リモート削除（ボディ: name）
// git 操作と入力検証は packages/core/src/utils/git-remotes.ts（fetchGitRemotes / gitRemoteAdd /
// gitRemoteRemove / isValidRemoteName 等）。git エラーの HTTP 変換は ./workspace-git-branches.ts の
// sendGitError を共用する。呼び出し元: packages/cli/src/serve/server.ts。
// 変更系 2 ルートは mutate({ strict: true })（auth.ts の createMutationGate）で認可を厳格化している。

// 【補足】リモート一覧の取得処理。env はランタイムの実効環境変数（git 子プロセスに渡す）。
// 世代クローズ由来のエラーは sendGenerationClosedError、それ以外の git エラーは sendGitError で応答する。
async function handleRemotes(
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  assertGenerationOpen?: () => void,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    assertGenerationOpen?.();
    const remotes = await fetchGitRemotes(cwd, env);
    assertGenerationOpen?.();
    res.status(200).json({ v: 1, workspaceCwd: cwd, available: true, remotes });
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// Both mutations answer with the fresh remote list: the scoped config read
// costs milliseconds server-side and saves the client a second round trip
// before it can re-render.
//
// 日本語
// 追加・削除のどちらも、最新のリモート一覧を応答として返す。スコープを絞った config 読み取りは
// サーバー側で数ミリ秒で済み、クライアントが再描画する前に 2 回目の往復をしなくて済む。
// 【補足】name は isValidRemoteName、url は isValidRemoteUrl（先頭 `-` によるオプション注入や
// 実行系 transport-helper 形式、制御文字・不可視文字を拒否）で検証し、不正なら 400 を返す。
async function handleRemoteAdd(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const name = body['name'];
  if (typeof name !== 'string' || !isValidRemoteName(name)) {
    res
      .status(400)
      .json({ error: 'invalid_remote_name', message: 'Invalid remote name' });
    return;
  }
  const url = body['url'];
  if (typeof url !== 'string' || !isValidRemoteUrl(url.trim())) {
    res
      .status(400)
      .json({ error: 'invalid_remote_url', message: 'Invalid remote URL' });
    return;
  }
  try {
    const remotes = await gitRemoteAdd(cwd, name, url, env);
    res.status(200).json({ v: 1, workspaceCwd: cwd, remotes });
  } catch (err) {
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】リモート削除。isRemovableRemoteName は `/` を含む名前を拒否する（追跡ブランチ ref の
// 名前空間が入れ子になり、削除後の掃除で他リモートの ref を消しかねないため。詳細は core 側コメント）。
async function handleRemoteRemove(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const name = body['name'];
  if (typeof name !== 'string' || !isRemovableRemoteName(name)) {
    res
      .status(400)
      .json({ error: 'invalid_remote_name', message: 'Invalid remote name' });
    return;
  }
  try {
    const remotes = await gitRemoteRemove(cwd, name, env);
    res.status(200).json({ v: 1, workspaceCwd: cwd, remotes });
  } catch (err) {
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// Scoped-only by design (same precedent as the GitHub-PRs routes): the sole
// consumer is the Web Shell, which always addresses a workspace by cwd.
//
// 日本語
// 設計上、ワークスペース指定版（scoped）のみを提供する（GitHub PR ルートと同じ前例）。
// 唯一の利用者は Web Shell で、常に cwd でワークスペースを指定するため。
// 【補足】読み取り（GET）では resolveContainedCwd（不正な `?cwd=` はワークスペースルートに
// フォールバック）を、変更系では resolveContainedCwdOrFail（不正なら null → 400）を使い分けている。
// 変更操作が意図しないディレクトリ（ルート）で黙って実行されるのを防ぐためのフェイルクローズ設計。
export function registerWorkspaceQualifiedGitRemotesRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  app.get('/workspaces/:workspace/git/remotes', (req, res) => {
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    void handleRemotes(
      res,
      resolveContainedCwd(req, runtime.workspaceCwd),
      deps.sendBridgeError,
      'GET /workspaces/:workspace/git/remotes',
      () => runtime.generationGuard?.assertOpen(),
      runtime.env.effectiveEnv,
    );
  });
  app.post(
    '/workspaces/:workspace/git/remote',
    deps.mutate({ strict: true }),
    (req, res) => {
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, {
          route: 'POST /workspaces/:workspace/git/remote',
        });
        return;
      }
      const cwd = resolveContainedCwdOrFail(req, runtime.workspaceCwd);
      if (cwd === null) {
        res.status(400).json({
          error: 'invalid_cwd',
          message: 'The supplied cwd is invalid or outside the workspace',
        });
        return;
      }
      void handleRemoteAdd(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        'POST /workspaces/:workspace/git/remote',
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/remote/remove',
    deps.mutate({ strict: true }),
    (req, res) => {
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, {
          route: 'POST /workspaces/:workspace/git/remote/remove',
        });
        return;
      }
      const cwd = resolveContainedCwdOrFail(req, runtime.workspaceCwd);
      if (cwd === null) {
        res.status(400).json({
          error: 'invalid_cwd',
          message: 'The supplied cwd is invalid or outside the workspace',
        });
        return;
      }
      void handleRemoteRemove(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        'POST /workspaces/:workspace/git/remote/remove',
        runtime.env.effectiveEnv,
      );
    },
  );
}
