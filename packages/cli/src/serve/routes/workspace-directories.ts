/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースの「追加ディレクトリ」（設定 `context.includeDirectories`。
// CLI の /directory コマンド相当）を参照・追加・削除する HTTP ルートを登録する。
//   GET    /workspaces/:workspace/directories           設定ファイルから直接読んで一覧を返す
//   POST   /workspaces/:workspace/directories           { path } を追加
//   DELETE /workspaces/:workspace/directories?path=...  指定を削除
// 追加・削除はデーモン自身では行わず、ワークスペースの ACP 子プロセスへ制御コマンド
// `SERVE_CONTROL_EXT_METHODS.workspaceDirectories`（'qwen/control/workspace/directories'）として転送する。
// 受け側は packages/cli/src/acp-integration/acpAgent.ts。
// 呼び出し元は packages/cli/src/serve/server.ts の `registerWorkspaceDirectoriesRoutes(app, {...})`。

import type { Application, Request, RequestHandler, Response } from 'express';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { expandHomeDir } from '@qwen-code/qwen-code-core/utils/paths.js';
import { readSettingsSnapshot } from '../../config/settings.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

export interface WorkspaceDirectoriesRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  /**
   * Shared bridge-error mapper, used as the fallback for failures this route
   * does not classify itself. A freshly opened workspace spawns its control
   * channel on the first mutation, and that spawn can time out, be refused
   * while the child starts, or hit the child cap; those carry none of this
   * feature's error kinds, and a flat 500 would hide a retryable state the
   * shared mapper answers as 503/504 with `Retry-After`.
   *
   * 日本語
   * 共有のブリッジエラー変換関数。このルート自身が分類しない失敗のフォールバックとして使う。
   * 新しく開いたワークスペースは最初の変更操作で制御チャネル（子プロセス）を起動するが、その
   * 起動はタイムアウトしたり、子の起動中に拒否されたり、子プロセス数の上限に達したりし得る。
   * それらはこの機能固有のエラー種別をまったく持たず、一律の 500 にすると、共有変換関数なら
   * `Retry-After` 付きの 503/504 として返せる「再試行可能な状態」を隠してしまう。
   */
  sendBridgeError?: SendBridgeError;
}

// 【補足】ACP 子プロセスから返る追加・削除の結果。primaryDirectory はワークスペースのルート、
// directories は変更後の追加ディレクトリ一覧、changed は実際に変化があったか、warnings は警告文。
interface DirectoriesResult {
  primaryDirectory: string;
  directories: string[];
  changed: boolean;
  warnings: string[];
}

/** Resolve a persisted entry the way runtime configuration reads it. （保存済みのエントリを、ランタイムの設定読み込みと同じ方法で解決する。） */
// 【補足】手順: `~` をホームディレクトリに展開 → 相対パスならワークスペースルート基準で絶対パス化 →
// realpathSync でシンボリックリンクを解決（存在しない等で失敗したら絶対パスのまま返す）。
function resolveWorkspaceDirectory(
  workspaceCwd: string,
  entry: string,
): string {
  const expanded = expandHomeDir(entry);
  const absolute = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(workspaceCwd, expanded);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** Extra directories persisted at workspace scope. （ワークスペーススコープに保存された追加ディレクトリ。） */
// 【補足】ユーザースコープ等ではなく、ワークスペース設定（settings.workspace）の値だけを返す。
function readWorkspaceDirectories(
  workspaceCwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  workspaceTrusted: boolean,
): string[] {
  // Read through the selected runtime's environment, not the daemon's: a
  // variable defined only in the workspace's `.env` reaches the ACP child and
  // its settings but not the daemon process, so resolving against `process.env`
  // would list the unresolved placeholder while live sessions use the real
  // directory.
  // （デーモンではなく、選択されたランタイムの環境変数を通して読む。ワークスペースの `.env`
  // だけで定義された変数は ACP 子プロセスとその設定には届くがデーモンプロセスには届かないので、
  // `process.env` に対して解決すると、ライブセッションは実際のディレクトリを使っているのに、
  // こちらは未解決のプレースホルダー（`${VAR}` のまま）を一覧に出してしまう。）
  const settings = readSettingsSnapshot(workspaceCwd, {
    environment,
    workspaceTrusted,
  });
  const configured = settings.workspace.settings.context?.includeDirectories;
  // 【補足】`(entry): entry is string => ...` は filter に型ガードを渡す書き方で、
  // 以降の要素型が string に絞り込まれる（文字列以外の不正な設定値は黙って捨てる）。
  return Array.isArray(configured)
    ? configured
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => resolveWorkspaceDirectory(workspaceCwd, entry))
    : [];
}

// 【補足】ACP（JSON-RPC）エラーの `data.errorKind` を取り出す。子プロセス側が付けた
// 機能固有のエラー種別で、sendDirectoriesError の分岐に使う。
function readBridgeErrorKind(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return undefined;
  const kind = (data as { errorKind?: unknown }).errorKind;
  return typeof kind === 'string' ? kind : undefined;
}

// 【補足】追加・削除の失敗を HTTP 応答に変換する。判定の順序:
//   1. errorKind による機能固有エラー（未信頼 403、制限的サンドボックス 409、未検出 404、
//      ルートディレクトリの削除/追加 400、非対応 409）
//   2. JSON-RPC の invalid params（-32602）→ 400 invalid_path
//   3. それ以外は共有の sendBridgeError（あれば）。無ければログを出して汎用 500
function sendDirectoriesError(
  res: Response,
  error: unknown,
  route: string,
  sendBridgeError?: SendBridgeError,
): void {
  switch (readBridgeErrorKind(error)) {
    case 'untrusted_workspace':
      res.status(403).json({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      });
      return;
    case 'restrictive_sandbox':
      res.status(409).json({
        error: 'Restrictive sandbox mode is active.',
        code: 'restrictive_sandbox',
      });
      return;
    case 'directory_not_found':
      res
        .status(404)
        .json({ error: 'Directory not found.', code: 'directory_not_found' });
      return;
    case 'initial_directory':
      res.status(400).json({
        error: 'The primary workspace directory cannot be removed.',
        code: 'initial_directory',
      });
      return;
    case 'primary_directory':
      res.status(400).json({
        error:
          'The primary workspace directory is already part of the workspace.',
        code: 'primary_directory',
      });
      return;
    case 'directory_management_unsupported':
      res.status(409).json({
        error: 'This workspace cannot manage extra directories.',
        code: 'directory_management_unsupported',
      });
      return;
    default:
      break;
  }
  if ((error as { code?: unknown }).code === -32602) {
    res
      .status(400)
      .json({ error: 'Invalid directory request.', code: 'invalid_path' });
    return;
  }
  if (sendBridgeError) {
    // Lifecycle and transport failures (a control-channel spawn that times
    // out, a runtime still starting, the child cap) carry none of the kinds
    // above; the shared mapper answers them with their retryable semantics.
    // （ライフサイクルや通信の失敗（制御チャネルの起動タイムアウト、起動中のランタイム、
    // 子プロセス数の上限）は上記のどの種別も持たない。共有の変換関数が、それらを
    // 再試行可能という意味を保ったまま応答する。）
    sendBridgeError(res, error, { route });
    return;
  }
  writeStderrLine(
    `qwen serve: ${route} error: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  res.status(500).json({
    error: 'Failed to update workspace directories',
    code: 'runtime_error',
  });
}

function sendUnsupported(res: Response): void {
  res.status(409).json({
    error: 'This workspace cannot manage extra directories.',
    code: 'directory_management_unsupported',
  });
}

// 【補足】全ルート共通の前処理: URL の :workspace をランタイムに解決し、信頼済みか確認し、
// SSH ワークスペースなら 409（非対応）を返す。失敗時は応答を書いて null。
function resolveTarget(
  deps: WorkspaceDirectoriesRouteDeps,
  req: Request,
  res: Response,
): WorkspaceRuntime | null {
  const runtime = resolveWorkspaceRuntimeFromParam(
    deps.workspaceRegistry,
    req,
    res,
  );
  if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return null;
  // SSH workspaces validate paths on the remote host; the daemon cannot stat
  // them, and the CLI blocks /directory for them as well. Registration rewrites
  // an `ssh://` URL to a local mirror directory, so the cwd never carries that
  // scheme: the runtime's own SSH marker is the signal the rest of the tree
  // uses (`capabilities.ts`, `memory-import.ts`).
  // （SSH ワークスペースではパスの検証はリモートホスト上で行われる。デーモンはそれらを
  // stat できず、CLI もそれらに対する /directory をブロックしている。登録時に `ssh://` URL は
  // ローカルのミラーディレクトリに書き換えられるので、cwd がそのスキームを持つことはない。
  // ツリー内の他の箇所（`capabilities.ts`、`memory-import.ts`）と同様に、ランタイム自身の
  // SSH マーカーを判定材料にする。）
  if (runtime.routeFileSystemFactory.sshWorkspace) {
    sendUnsupported(res);
    return null;
  }
  return runtime;
}

// 【補足】追加用のパスを検証する。空でない文字列で、NUL 文字（`\0`）を含まず、絶対パスであること。
// 【推測】NUL 文字はファイルシステム API でパスを途中で切り詰める攻撃に使われ得るため、早めに拒否している。
function readAbsolutePath(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    !path.isAbsolute(value)
  ) {
    return null;
  }
  return value;
}

/**
 * Removal accepts the spelling GET returned or a relative/`~` entry persisted
 * by settings; the runtime resolves it against the workspace root.
 *
 * 日本語
 * 削除では、GET が返した表記か、設定に保存された相対パス / `~` 付きのエントリを受け付ける。
 * ランタイムがそれをワークスペースルート基準で解決する。
 * 【補足】そのため追加（readAbsolutePath）と違い、絶対パスであることは要求しない。
 */
function readRemovalPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    return null;
  }
  return value;
}

// 【補足】ルートの登録関数。server.ts から、実験的なペアエンジン（experimentalPairedEngines）が
// 無効な構成でのみ呼ばれる（ペアエンジンでは 2 つ目の ACP 子プロセスにこの変更が届かないため）。
export function registerWorkspaceDirectoriesRoutes(
  app: Application,
  deps: WorkspaceDirectoriesRouteDeps,
): void {
  // 【補足】GET: 子プロセスを起動せず、設定ファイルを直接読んで一覧を返す（`v: 1` は形式バージョン）。
  app.get('/workspaces/:workspace/directories', (req, res) => {
    const runtime = resolveTarget(deps, req, res);
    if (!runtime) return;
    try {
      res.status(200).json({
        v: 1,
        primaryDirectory: runtime.workspaceCwd,
        // Only the runtime overlay carries a workspace `.env`. A
        // parent-process runtime without one has no overlay to offer, and the
        // route must not fall back to the daemon's ambient `process.env`.
        // （ワークスペースの `.env` を持つのはランタイムのオーバーレイだけ。オーバーレイの無い
        // 親プロセス側ランタイムには渡せるものが無く、このルートがデーモンの周囲の
        // `process.env` にフォールバックしてはならない。）
        // 【補足】そのため `?? {}`（空の環境）を使い、process.env は使わない。
        directories: readWorkspaceDirectories(
          runtime.workspaceCwd,
          runtime.env.effectiveEnv ?? {},
          runtime.trusted,
        ),
      });
    } catch (error) {
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/directories error: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace directories',
        code: 'internal_error',
      });
    }
  });

  // 【補足】POST: 絶対パスを検証し、ACP 子プロセスに `action: 'add'` を送る。
  // invokeWorkspaceCommand<DirectoriesResult> の `<...>` はジェネリクスで、戻り値の型を指定している
  // （実行時の検証ではなく型注釈にすぎない点は Java のジェネリクスと同様）。
  app.post(
    '/workspaces/:workspace/directories',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = resolveTarget(deps, req, res);
      if (!runtime) return;
      const target = readAbsolutePath(
        (req.body as { path?: unknown } | undefined)?.path,
      );
      if (!target) {
        res.status(400).json({
          error: 'path must be an absolute directory path',
          code: 'invalid_path',
        });
        return;
      }
      try {
        const result =
          await runtime.bridge.invokeWorkspaceCommand<DirectoriesResult>(
            SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
            { action: 'add', path: target },
          );
        res.status(200).json({ v: 1, ...result });
      } catch (error) {
        sendDirectoriesError(
          res,
          error,
          'POST /workspaces/:workspace/directories',
          deps.sendBridgeError,
        );
      }
    },
  );

  // 【補足】DELETE: クエリ `path` で対象を受け取り、ACP 子プロセスに `action: 'remove'` を送る。
  app.delete(
    '/workspaces/:workspace/directories',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = resolveTarget(deps, req, res);
      if (!runtime) return;
      const target = readRemovalPath(req.query['path']);
      if (!target) {
        res.status(400).json({
          error: 'path is required',
          code: 'invalid_path',
        });
        return;
      }
      try {
        const result =
          await runtime.bridge.invokeWorkspaceCommand<DirectoriesResult>(
            SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
            { action: 'remove', path: target },
          );
        res.status(200).json({ v: 1, ...result });
      } catch (error) {
        sendDirectoriesError(
          res,
          error,
          'DELETE /workspaces/:workspace/directories',
          deps.sendBridgeError,
        );
      }
    },
  );
}
