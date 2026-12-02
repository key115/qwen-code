/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  LocalPathOpenUnavailableError,
  openPathLocally,
  openTerminalLocally,
} from '../local-path-open.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { resolveTrustedRuntime } from '../workspace-route-runtime.js';

// 【補足】このファイルの役割: `POST /workspaces/:workspace/open` を登録する。
// デーモンが動いているマシン上で、登録済みワークスペースのフォルダを OS のファイルマネージャーで開く、
// またはターミナルを開く（Web Shell の「フォルダを開く / ターミナルで開く」操作用【推測】）。
// 実際の OS 連携（open / xdg-open / explorer 等の起動）は ../local-path-open.ts が担う。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceLocalOpenRoutes(app, {...})。

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体は単なる文字列で実行時コストはない。
type LocalOpenTarget = 'folder' | 'terminal';

// 【補足】deps.mutate は書き込み系ルート用の認可ゲート（ミドルウェア）を作るファクトリ。
// ../auth.ts の createMutationGate で生成されて server.ts から注入され、ループバック・トークン認証などを確認する。
// OS 上でプロセスを起動する副作用があるため、読み取り専用ルートではなく mutate を通している。
export function registerWorkspaceLocalOpenRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    /** Test/embed override for the OS handoff; production uses the util. （テスト・埋め込み用に OS への受け渡し処理を差し替えるためのもの。本番ではユーティリティ関数を使う） */
    openPathLocally?: (path: string) => Promise<void>;
    /** Test/embed override for the OS handoff; production uses the util. （テスト・埋め込み用に OS への受け渡し処理を差し替えるためのもの。本番ではユーティリティ関数を使う） */
    openTerminalLocally?: (path: string) => Promise<void>;
  },
): void {
  // 【補足】`??`（Null 合体演算子）で、注入が無ければ本番実装（import した関数）にフォールバックする。
  const openLocally = deps.openPathLocally ?? openPathLocally;
  const openTerminal = deps.openTerminalLocally ?? openTerminalLocally;

  app.post(
    '/workspaces/:workspace/open',
    deps.mutate(),
    async (req: Request, res: Response) => {
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      // 【補足】ボディの target が 'terminal' のときだけターミナル、それ以外（未指定・不正値含む）は
      // フォルダを開く。不正値を 400 にせず既定動作に寄せている。
      const target: LocalOpenTarget =
        safeBody(req)['target'] === 'terminal' ? 'terminal' : 'folder';
      try {
        // The opened path is always the resolved registered workspace cwd —
        // never client-supplied beyond the route param.
        // 開くパスは常に解決済みの登録ワークスペースの cwd であり、ルートパラメータ以外に
        // クライアントが指定した値は使わない。
        // 【補足】任意パスを開かせないためのセキュリティ上の制約（パス・トラバーサル対策）。
        if (target === 'terminal') {
          await openTerminal(runtime.workspaceCwd);
        } else {
          await openLocally(runtime.workspaceCwd);
        }
        res
          .status(200)
          .json({ kind: 'workspace-local-open', opened: true, target });
      } catch (error) {
        // 【補足】エラー詳細はサーバーの stderr にだけ出し、クライアントには固定メッセージを返す。
        // 開く手段が無い場合（ディスプレイサーバーが無い、対応するコマンドが見つからない、パスが存在しない等。
        // ../local-path-open.ts の LocalPathOpenUnavailableError）は 501 Not Implemented、
        // それ以外の起動失敗は 500 とする。
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof LocalPathOpenUnavailableError) {
          writeStderrLine(`qwen serve: local path open unavailable: ${detail}`);
          res.status(501).json({
            error: 'Local path open is unavailable',
            code: 'local_path_open_unavailable',
          });
          return;
        }
        writeStderrLine(`qwen serve: local path open failed: ${detail}`);
        res.status(500).json({
          error: 'Failed to open workspace locally',
          code: 'local_path_open_failed',
        });
      }
    },
  );
}
