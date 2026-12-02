/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモン（HTTP サーバー）の Git 作業ツリー状態取得ルートを登録する。
// - registerWorkspaceGitRoutes: 旧来の単数形ルート `GET /workspace/git`（プライマリ＝起動時に束縛された
//   ワークスペース専用、legacy-primary スコープ）。
// - registerWorkspaceQualifiedGitRoutes: 複数ワークスペース対応の `/workspaces/:workspace/git` 系
//   （URL のワークスペースセレクタで解決したランタイム単位、selected-runtime スコープ）。
//   `GET .../git`（状態取得）と `POST .../git/check-ignore`（.gitignore 判定）を提供する。
// 呼び出し元: packages/cli/src/serve/server.ts で Express アプリ構築時に両関数が呼ばれる。
// 状態のキャッシュ・ファイル監視は ../workspace-git-state.ts の WorkspaceGitState が担う。
// 主なクライアントは Web Shell（ブラウザ UI）の Git パネル【推測】。

import type { Application } from 'express';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { WorkspaceGitState } from '../workspace-git-state.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { parseCallerSuppliedSessionId } from '../../config/session-id.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  isBranchWorktreeCreationSupported,
  resolveBranchWorktreeBaseCheckout,
} from '../branch-worktree-preparation.js';
import { readRuntimeWorktreeRoot } from '../server/worktree-root.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import { getGitIgnoredPaths, isGitIgnorePaths } from '../server/git-ignored.js';
import { safeBody } from '../server/request-helpers.js';
import { applyReadHeaders } from './workspace-file-read.js';

// 【補足】プライマリワークスペース用の `GET /workspace/git` を登録する。
// deps（依存オブジェクト）は server.ts から注入される。Java の DI コンテナの代わりに、
// 必要な依存を引数オブジェクトで受け取る手動 DI の形になっている。
// - boundWorkspace: デーモン起動時に束縛されたワークスペースの絶対パス
// - bridge: ACP（Agent Client Protocol）セッションとの橋渡し。Git 状態取得時に参照される
// - isWorkspaceTrusted: フォルダ信頼（trusted folder）判定。false なら 403 を返す
// - captureGenerationAssertion: ランタイムの「世代（generation）」が閉じていないか確認する関数を
//   リクエスト開始時点で捕捉する。`?.()` はオプショナル呼び出しで、未注入なら undefined になる。
export function registerWorkspaceGitRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    bridge: AcpSessionBridge;
    gitState: WorkspaceGitState;
    sendBridgeError: SendBridgeError;
    isWorkspaceTrusted?: () => boolean;
    captureGenerationAssertion?: () => (() => void) | undefined;
  },
): void {
  app.get('/workspace/git', async (req, res) => {
    // 【補足】リクエスト開始時の世代を捕捉し、await の前後で 2 回確認する。
    // await 中にワークスペースが再起動・削除（世代が閉じる）された場合、古い世代の結果を返さないため。
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    try {
      assertGenerationOpen?.();
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'GET /workspace/git' });
      return;
    }
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    try {
      // 【補足】`?wait=1` のときは新しい状態計算の完了を待ってから返す。
      // 省略時はキャッシュ済みの状態を即座に返し、裏で再計算を起動する（WorkspaceGitState.getStatus）。
      const wait = req.query['wait'] === '1';
      const status = await deps.gitState.getStatus(
        deps.boundWorkspace,
        deps.bridge,
        {
          wait,
        },
      );
      assertGenerationOpen?.();
      res.status(200).json(status);
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'GET /workspace/git' });
    }
  });
}

export function registerWorkspaceQualifiedGitRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    gitState: WorkspaceGitState;
    sendBridgeError: SendBridgeError;
    daemonEnv: Readonly<NodeJS.ProcessEnv>;
  },
): void {
  // 【補足】`POST /workspaces/:workspace/git/check-ignore`: ボディの paths（相対パス配列）のうち
  // .gitignore で無視されるものを返す（内部で `git check-ignore` を実行する ../server/git-ignored.ts）。
  // 読み取り系だが、パス配列をボディで渡すため POST を使っている。
  // 処理の流れ:
  //   1. resolveTrustedRuntime で URL の :workspace を登録済みランタイムに解決し、信頼済みか確認
  //   2. paths の形式を検証（不正なら 400）
  //   3. `?cwd=` が指定されていればセッション管理下の worktree か検証して Git の作業ディレクトリを決定
  //   4. クライアント切断時に Git 子プロセスを中断できるよう AbortController を用意
  //   5. 世代チェックを挟んで結果 `{ v: 1, ignoredPaths }` を返す
  app.post('/workspaces/:workspace/git/check-ignore', async (req, res) => {
    applyReadHeaders(res);
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'POST /workspaces/:workspace/git/check-ignore';
    const paths = safeBody(req)['paths'];
    if (!isGitIgnorePaths(paths)) {
      res.status(400).json({ error: 'invalid_paths', code: 'invalid_paths' });
      return;
    }
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    // 【補足】undefined はヘルパー側でエラー応答済みを意味する。res.destroyed はクライアント切断済み。
    if (cwd === undefined || res.destroyed) return;
    // 【補足】レスポンス送信完了前に接続が閉じた（＝クライアントが切断した）場合だけ abort し、
    // 実行中の git プロセスを止める。正常終了時の close では writableEnded が true なので何もしない。
    // finally で res.off してリスナーを外し、リークを防ぐ。
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);
    try {
      runtime.generationGuard?.assertOpen();
      const ignoredPaths = await getGitIgnoredPaths(
        cwd,
        paths,
        // 【補足】git に渡す環境変数。ランタイム固有の実効環境があればそれを使い、無ければ
        // 親プロセス継承モード（parent-process）のときだけデーモン起動時の環境を使う。
        // それ以外のモードでは空の環境とし、デーモンの環境変数が漏れないようにしている。
        runtime.env.effectiveEnv ??
          (runtime.env.mode === 'parent-process' ? deps.daemonEnv : {}),
        abort.signal,
      );
      runtime.generationGuard?.assertOpen();
      if (!res.destroyed) res.json({ v: 1, ignoredPaths });
    } catch (error) {
      // 【補足】世代クローズ由来のエラーなら sendGenerationClosedError が「ランタイム利用不可」を返す。
      // それ以外（git が無い・タイムアウト等）は詳細を隠して一律 503 とする。
      if (!res.destroyed && !sendGenerationClosedError(res, error)) {
        res.status(503).json({
          code: 'git_ignore_unavailable',
          error: 'Git ignore status is unavailable',
        });
      }
    } finally {
      res.off('close', onClose);
    }
  });
  // 【補足】`GET /workspaces/:workspace/git`: 指定ワークスペース（または `?cwd=` で指定したセッションの
  // worktree）の Git 作業ツリー状態を返す。`?sessionId=` があれば、そのセッションでブランチ用 worktree を
  // 作成できるか（worktreeSupported）も判定してレスポンスに含める。
  app.get('/workspaces/:workspace/git', async (req, res) => {
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/git';
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
      return;
    }
    const gitCwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (gitCwd === undefined) return;
    // 【補足】worktreeSupported は 3 状態: undefined（sessionId が未指定 absent または不正な形式 invalid のため
    // 判定しない＝レスポンスに含めない）、
    // true（作成可能）、false（不可または判定中にエラー）。
    // parseCallerSuppliedSessionId は判別共用体（discriminated union）を返し、kind で分岐する。
    let worktreeSupported: boolean | undefined;
    const parsedSessionId = parseCallerSuppliedSessionId(
      req.query['sessionId'],
    );
    if (parsedSessionId.kind === 'valid') {
      const sessionId = parsedSessionId.sessionId;
      try {
        // 【補足】セッションの実行スナップショットと worktree サイドカーファイルから、新しい worktree の
        // 起点となるチェックアウトを特定する（../branch-worktree-preparation.ts）。null なら作成不可。
        const worktreeRoot = readRuntimeWorktreeRoot(runtime).normalized;
        const base = await resolveBranchWorktreeBaseCheckout({
          workspaceCwd: runtime.workspaceCwd,
          sessionId,
          snapshot: runtime.bridge.getSessionExecutionSnapshot(sessionId),
          sidecarPath:
            createWorkspaceRuntimeSessionService(
              runtime,
            ).getWorktreeSessionPath(sessionId),
          worktreeRoot,
        });
        worktreeSupported =
          base !== null &&
          (await isBranchWorktreeCreationSupported(base, worktreeRoot));
      } catch {
        worktreeSupported = false;
      }
    }
    try {
      if (gitCwd !== runtime.workspaceCwd) {
        // Worktree cwd: call getGitWorkingTreeStatus directly to avoid
        // creating a watcher entry in WorkspaceGitState (which would leak
        // one fs watcher per worktree path, never disposed).
        //
        // 日本語
        // worktree の cwd の場合: WorkspaceGitState にウォッチャー登録を作らないよう、
        // getGitWorkingTreeStatus を直接呼ぶ（登録すると worktree パスごとに fs ウォッチャーが 1 つずつ
        // 作られ、破棄されずにリークするため）。
        // 【補足】失敗時は null とし、branch: null の最小レスポンスを返す（エラーにはしない）。
        // `...(cond ? { key } : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
        const status = await getGitWorkingTreeStatus(gitCwd).catch(() => null);
        runtime.generationGuard?.assertOpen();
        res.status(200).json(
          status
            ? {
                v: 2,
                workspaceCwd: gitCwd,
                branch: status.branch ?? null,
                detached: status.detached,
                staged: status.staged,
                unstaged: status.unstaged,
                untracked: status.untracked,
                conflicted: status.conflicted,
                hasUpstream: status.hasUpstream,
                ahead: status.ahead,
                behind: status.behind,
                stashCount: status.stashCount,
                ...(status.operation ? { operation: status.operation } : {}),
                computedAt: Date.now(),
                ...(worktreeSupported !== undefined
                  ? { worktreeSupported }
                  : {}),
              }
            : {
                v: 2,
                workspaceCwd: gitCwd,
                branch: null,
                ...(worktreeSupported !== undefined
                  ? { worktreeSupported }
                  : {}),
              },
        );
      } else {
        // 【補足】ワークスペース本体の場合はキャッシュ・監視付きの WorkspaceGitState を使う。
        const wait = req.query['wait'] === '1';
        const status = await deps.gitState.getStatus(gitCwd, runtime.bridge, {
          wait,
        });
        runtime.generationGuard?.assertOpen();
        res.status(200).json({
          ...status,
          ...(worktreeSupported !== undefined ? { worktreeSupported } : {}),
        });
      }
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });
}
