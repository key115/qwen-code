/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  appendWorkspaceInputHistory,
  isWorkspaceInputHistoryKind,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS,
  readWorkspaceInputHistory,
  type WorkspaceInputHistoryKind,
} from '../workspace-input-history.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';

// 【補足】このファイルの役割: ワークスペース単位の「入力履歴」（プロンプト入力 / シェルコマンド入力の履歴、
// 上矢印キーで呼び出すもの）を読み書きする HTTP ルートを登録する。
// - `GET/POST /workspace/input-history`              プライマリワークスペース用（legacy-primary）
// - `GET/POST /workspaces/:workspace/input-history`  ワークスペース指定版（workspaceRegistry がある場合のみ）
// GET は ETag / If-None-Match による条件付き取得（変化が無ければ 304 Not Modified）に対応する。
// 永続化（ファイル読み書き・書き込みキュー・revision 計算）は ../workspace-input-history.ts が担う。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceInputHistoryRoutes(app, {...})。

// 【補足】ルート登録に必要な依存。workspaceRegistry が無い構成（単一ワークスペースの埋め込み等【推測】）では
// プライマリ用ルートだけが登録される。
export interface WorkspaceInputHistoryRouteDeps {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  boundWorkspace: string;
  workspaceRegistry?: WorkspaceRegistry;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

// 【補足】`?kind=` を検証する。未指定なら 'prompt'、'prompt' / 'shell' 以外なら 400 を送って null を返す。
// 「null を返したら呼び出し元は即 return する（応答は送信済み）」という約束で使う。
function parseHistoryKindQuery(
  req: Request,
  res: Response,
): WorkspaceInputHistoryKind | null {
  const raw = req.query['kind'];
  if (raw === undefined) return 'prompt';
  if (typeof raw !== 'string' || !isWorkspaceInputHistoryKind(raw)) {
    res.status(400).json({
      error: '`kind` must be "prompt" or "shell"',
      code: 'invalid_input_history_kind',
    });
    return null;
  }
  return raw;
}

// 【補足】`?limit=` を検証する。未指定なら上限値、10 進数字以外や 1〜上限の範囲外なら 400。
// 正規表現 `^\d+$` で事前に弾くので、parseInt の「先頭の数字だけ読む」寛容さに頼らない。
function parseHistoryLimitQuery(req: Request, res: Response): number | null {
  const raw = req.query['limit'];
  if (raw === undefined) return MAX_WORKSPACE_INPUT_HISTORY_ENTRIES;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    res.status(400).json({
      error: `\`limit\` must be an integer between 1 and ${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES}`,
      code: 'invalid_limit',
    });
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1 || parsed > MAX_WORKSPACE_INPUT_HISTORY_ENTRIES) {
    res.status(400).json({
      error: `\`limit\` must be an integer between 1 and ${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES}`,
      code: 'invalid_limit',
    });
    return null;
  }
  return parsed;
}

// 【補足】ETag は引用符付き文字列が HTTP の仕様。`v1:` は将来形式を変えたときに旧 ETag と区別するための接頭辞【推測】。
function formatEtag(revision: string): string {
  return `"v1:${revision}"`;
}

// 【補足】If-None-Match ヘッダー（カンマ区切りの ETag 一覧）に、現在の ETag が含まれるか判定する。
// `*` は「何でも一致」、`W/` 接頭辞（弱い ETag）は取り除いて比較する（弱い比較）。
function matchesIfNoneMatch(
  headerValue: string | undefined,
  etag: string,
): boolean {
  if (!headerValue) return false;
  return headerValue
    .split(',')
    .map((part) => part.trim())
    .some((tag) => {
      if (tag === '*') return true;
      const normalized = tag.startsWith('W/') ? tag.slice(2).trim() : tag;
      return normalized === etag;
    });
}

// 【補足】POST ボディ `{ kind, entry }` を検証する。entry は前後空白を除去し、空または上限超過なら 400。
function parsePostPayload(
  body: Record<string, unknown>,
  res: Response,
): { kind: WorkspaceInputHistoryKind; entry: string } | null {
  const kind = body['kind'];
  if (!isWorkspaceInputHistoryKind(kind)) {
    res.status(400).json({
      error: '`kind` must be "prompt" or "shell"',
      code: 'invalid_input_history_kind',
    });
    return null;
  }
  const rawEntry = body['entry'];
  if (typeof rawEntry !== 'string') {
    res.status(400).json({
      error: '`entry` must be a non-empty string',
      code: 'invalid_entry',
    });
    return null;
  }
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS
  ) {
    res.status(400).json({
      error: `\`entry\` must be a non-empty string of at most ${MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS} characters`,
      code: 'invalid_entry',
    });
    return null;
  }
  return { kind, entry: trimmed };
}

// 【補足】GET の共通処理。
// 1. kind / limit を検証
// 2. 履歴を読む。If-None-Match 付き（＝クライアントが既にキャッシュを持つ）なら、保留中の書き込み完了を
//    待ってから読む（第 4 引数 waitForPendingWrite）。直前の POST の結果を取りこぼさないため。
// 3. ETag を付け、一致すれば 304、そうでなければ 200 でスナップショットを返す
// 内部エラーは詳細を stderr にだけ出し、クライアントには固定文言の 500 を返す。
async function handleGetInputHistory(
  req: Request,
  res: Response,
  workspaceCwd: string,
  assertGenerationOpen: () => void,
  routeLabel: string,
): Promise<void> {
  const kind = parseHistoryKindQuery(req, res);
  if (kind === null) return;
  const limit = parseHistoryLimitQuery(req, res);
  if (limit === null) return;
  try {
    assertGenerationOpen();
    const snapshot = await readWorkspaceInputHistory(
      workspaceCwd,
      kind,
      limit,
      req.header('if-none-match') !== undefined,
    );
    assertGenerationOpen();
    const etag = formatEtag(snapshot.revision);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-store');
    if (matchesIfNoneMatch(req.header('if-none-match'), etag)) {
      res.status(304).end();
      return;
    }
    res.status(200).json(snapshot);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to load workspace input history',
      code: 'internal_error',
    });
  }
}

// 【補足】POST の共通処理。履歴に 1 件追記し、更新後のスナップショットと新しい ETag を返す。
// appendWorkspaceInputHistory が null 相当を返した場合（正規化後に無効なエントリ）は 400。
async function handlePostInputHistory(
  req: Request,
  res: Response,
  workspaceCwd: string,
  safeBody: (req: Request) => Record<string, unknown>,
  assertGenerationOpen: () => void,
  routeLabel: string,
): Promise<void> {
  const parsed = parsePostPayload(safeBody(req), res);
  if (parsed === null) return;
  try {
    assertGenerationOpen();
    const snapshot = await appendWorkspaceInputHistory(
      workspaceCwd,
      parsed.kind,
      parsed.entry,
    );
    assertGenerationOpen();
    if (!snapshot) {
      res.status(400).json({
        error: `\`entry\` must be a non-empty string of at most ${MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS} characters`,
        code: 'invalid_entry',
      });
      return;
    }
    res.setHeader('ETag', formatEtag(snapshot.revision));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(snapshot);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to save workspace input history',
      code: 'internal_error',
    });
  }
}

export function registerWorkspaceInputHistoryRoutes(
  app: Application,
  deps: WorkspaceInputHistoryRouteDeps,
): void {
  // 【補足】分割代入（destructuring）で deps から必要なプロパティを取り出している。
  const { mutate, safeBody, boundWorkspace } = deps;

  // 【補足】プライマリ用ルートでは、プライマリランタイムがあれば runWithWorkspaceRuntimeStorage で
  // 「このランタイムのストレージ基準ディレクトリ」をコンテキストに設定した状態で処理を実行する
  // （core の Storage.runWithResolvedRuntimeBaseDir。非同期処理をまたいで保存先を固定する仕組み）。
  // 世代確認関数が無い場合は `?? (() => {})` で何もしない関数を使う。
  // 外側の catch は世代クローズ由来のエラーだけ応答に変換し、それ以外は Express に再送出する。

  app.get('/workspace/input-history', async (req: Request, res: Response) => {
    const fn = () => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      return handleGetInputHistory(
        req,
        res,
        boundWorkspace,
        assertGenerationOpen,
        'GET /workspace/input-history',
      );
    };
    try {
      const primaryRuntime = deps.workspaceRegistry?.primary;
      if (primaryRuntime) {
        await runWithWorkspaceRuntimeStorage(primaryRuntime, fn);
      } else {
        await fn();
      }
    } catch (err) {
      if (!sendGenerationClosedError(res, err)) throw err;
    }
  });

  app.post(
    '/workspace/input-history',
    mutate(),
    async (req: Request, res: Response) => {
      const fn = () => {
        const assertGenerationOpen =
          deps.captureGenerationAssertion?.() ?? (() => {});
        return handlePostInputHistory(
          req,
          res,
          boundWorkspace,
          safeBody,
          assertGenerationOpen,
          'POST /workspace/input-history',
        );
      };
      try {
        const primaryRuntime = deps.workspaceRegistry?.primary;
        if (primaryRuntime) {
          await runWithWorkspaceRuntimeStorage(primaryRuntime, fn);
        } else {
          await fn();
        }
      } catch (err) {
        if (!sendGenerationClosedError(res, err)) throw err;
      }
    },
  );

  if (deps.workspaceRegistry) {
    // 【補足】ローカル変数に退避するのは、後続のクロージャ内で TypeScript の型の絞り込み
    // （undefined でないこと）を保つため。deps.workspaceRegistry を直接参照すると、コールバック内では
    // 再び `WorkspaceRegistry | undefined` と見なされる。
    const workspaceRegistry = deps.workspaceRegistry;

    app.get(
      '/workspaces/:workspace/input-history',
      async (req: Request, res: Response) => {
        const runtime = resolveWorkspaceRuntimeFromParam(
          workspaceRegistry,
          req,
          res,
        );
        if (!runtime) return;
        if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
        const assertGenerationOpen = () => {
          runtime.generationGuard?.assertOpen();
        };
        await runWithWorkspaceRuntimeStorage(runtime, () =>
          handleGetInputHistory(
            req,
            res,
            runtime.workspaceCwd,
            assertGenerationOpen,
            'GET /workspaces/:workspace/input-history',
          ),
        );
      },
    );

    app.post(
      '/workspaces/:workspace/input-history',
      mutate(),
      async (req: Request, res: Response) => {
        const runtime = resolveWorkspaceRuntimeFromParam(
          workspaceRegistry,
          req,
          res,
        );
        if (!runtime) return;
        if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
        const assertGenerationOpen = () => {
          runtime.generationGuard?.assertOpen();
        };
        await runWithWorkspaceRuntimeStorage(runtime, () =>
          handlePostInputHistory(
            req,
            res,
            runtime.workspaceCwd,
            safeBody,
            assertGenerationOpen,
            'POST /workspaces/:workspace/input-history',
          ),
        );
      },
    );
  }
}
