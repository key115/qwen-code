/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: デーモン（qwen serve）の「メモリインポート」用 HTTP ルート群
// （/workspaces/:workspace/memory/import/...）を登録する。外部の資料をプレビューし、モデルに
// 取り込み計画（MemoryImportBatchProposal）を立てさせ、バッチとして非同期に取り込む。
// 実処理は MemoryImportService（packages/cli/src/memory-import/service.ts）が担い、ここでは
// ワークスペースランタイムの選択・有効性確認・エラーの HTTP 変換を行う。
// 呼び出し元: packages/cli/src/serve/server.ts の mountMemoryImportRoutes(app, { workspaceRegistry, mutate })。
import type { Application, Request, Response, RequestHandler } from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import type { MemoryImportBatchProposal } from '@qwen-code/qwen-code-core/memory/import-model.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  previewSource,
  MemoryImportRequestError,
} from '../memory-import/source.js';
import {
  MemoryImportService,
  MemoryImportNotFoundError,
} from '../memory-import/service.js';
import { runWithWorkspaceRuntimeStorage } from './workspace-runtime-storage.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from './workspace-route-runtime.js';
import { WorkspaceGenerationClosedError } from './workspace-registry.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';

const debugLogger = createDebugLogger('MEMORY_IMPORT');

// 【補足】起動時などのリカバリ（中断バッチの復旧）失敗を表す内部例外。sendError() で 503 + Retry-After に変換する。
class MemoryImportRecoveryError extends Error {}

export function mountMemoryImportRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  // 【補足】ランタイムごとにサービスとリカバリ Promise をキャッシュする。WeakMap なので、
  // ランタイムが破棄されればエントリも GC で自動的に消える（Java の WeakHashMap に近い）。
  const services = new WeakMap<WorkspaceRuntime, MemoryImportService>();
  const recoveries = new WeakMap<WorkspaceRuntime, Promise<void>>();
  // 【補足】ランタイムが現在も利用可能かを確認し、不可なら例外を投げる。条件: レジストリ上で 'active' かつ
  // 現行世代のランタイム、信頼済み（trusted）、SSH ワークスペースでない、世代ガードが開いている。
  // 非同期処理の前後で何度も呼び、途中でワークスペースが閉じられた場合に結果を返さないようにしている。
  function active(runtime: WorkspaceRuntime): void {
    const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
      runtime.workspaceId,
    );
    if (
      !entry ||
      entry.state !== 'active' ||
      entry.current?.runtime !== runtime ||
      !runtime.trusted ||
      runtime.routeFileSystemFactory.sshWorkspace
    )
      throw new WorkspaceGenerationClosedError(
        'Workspace memory import is unavailable.',
      );
    entry.current.guard.assertOpen();
    // These legacy process-global overrides cannot safely describe a selected
    // runtime with different memory settings. Refuse rather than use primary.
    // これらのレガシーなプロセス全体の上書き設定（環境変数）では、メモリ設定の異なる選択ランタイムを
    // 安全に表現できない。プライマリの設定を流用するのではなく拒否する。
    for (const key of ['QWEN_CODE_MEMORY_BASE_DIR', 'QWEN_CODE_MEMORY_LOCAL']) {
      if ((runtime.env.effectiveEnv?.[key] ?? process.env[key]) !== undefined)
        throw new MemoryImportRequestError(
          'Memory import does not support legacy memory path overrides.',
        );
    }
  }
  // 【補足】ランタイム固有のセッション保存先（sessionRuntimeBaseDir）を有効にした文脈で run を実行する
  // （workspace-runtime-storage.ts → core の Storage.runWithResolvedRuntimeBaseDir）。
  // `<T>` はジェネリクスで、run の戻り値型をそのまま返す。
  function withRuntime<T>(runtime: WorkspaceRuntime, run: () => T): T {
    return runWithWorkspaceRuntimeStorage(runtime, run);
  }
  // 【補足】ランタイム用の MemoryImportService を取得（なければ生成）し、初回リカバリの完了を待って返す。
  // propose は取り込み計画の生成で、ACP ブリッジ経由でワークスペース側のコマンド
  // （workspaceMemoryImportPlan、最大 130 秒）を呼ぶ。前後で中断シグナル（AbortSignal）と active() を確認する。
  // リカバリが失敗したら Promise を捨てて次回の要求で再試行できるようにする。
  async function service(
    runtime: WorkspaceRuntime,
  ): Promise<MemoryImportService> {
    active(runtime);
    let value = services.get(runtime);
    if (!value) {
      value = new MemoryImportService({
        projectRoot: runtime.workspaceCwd,
        assertActive: () => active(runtime),
        propose: async (input, signal) => {
          signal.throwIfAborted();
          active(runtime);
          const response =
            await runtime.bridge.invokeWorkspaceCommand<MemoryImportBatchProposal>(
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan,
              { ...input },
              { timeoutMs: 130_000 },
            );
          signal.throwIfAborted();
          active(runtime);
          return response;
        },
      });
      services.set(runtime, value);
    }
    let recovery = recoveries.get(runtime);
    if (!recovery) {
      recovery = value.recover().catch((cause: unknown) => {
        recoveries.delete(runtime);
        debugLogger.warn('Workspace memory import recovery failed.', cause);
        throw new MemoryImportRecoveryError(
          'Memory import recovery is unavailable.',
          { cause },
        );
      });
      recoveries.set(runtime, recovery);
    }
    await recovery;
    return value;
  }
  // 【補足】ルートハンドラーを生成する高階関数。no-store を付け、信頼済みランタイムを解決し、
  // active() 確認 → ランタイム文脈で action 実行 →（202 以外は）再確認 → JSON 応答、例外は sendError() へ。
  const handle =
    (
      action: (
        req: Request,
        runtime: WorkspaceRuntime,
      ) => Promise<unknown> | unknown,
      status = 200,
    ): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        active(runtime);
        const result = await withRuntime(runtime, () => action(req, runtime));
        // Admission already persisted a 202 receipt; closing afterward must not
        // hide its task ID. Reads still recheck access before returning content.
        // 受付（admission）は 202 の受領を既に永続化している。その後にクローズされてもタスク ID を
        // 隠してはならない。読み取り系は内容を返す前に引き続きアクセスを再確認する。
        if (status !== 202) active(runtime);
        res.status(status).json(result);
      } catch (error) {
        sendError(res, error);
      }
    };
  // 【補足】マネージドメモリへの書き込み（remember）がブリッジ側で利用可能かを確認する。
  // 実際にモデル/取り込み処理を走らせる submit と retry でのみ要求する。
  const assertManagedMemoryAvailable = async (
    runtime: WorkspaceRuntime,
  ): Promise<void> => {
    if (!(await runtime.bridge.isWorkspaceMemoryRememberAvailable()))
      throw new MemoryImportRequestError(
        'Managed memory import is unavailable.',
      );
  };
  // 【補足】ルート一覧: preview（取り込み前の内容確認）、batches の作成（202）/一覧/取得、
  // セクション単位のソース取得、cancel、retry（202）。変更系は mutate({ strict: true }) で保護する。
  const base = '/workspaces/:workspace/memory/import';
  app.post(
    `${base}/preview`,
    deps.mutate({ strict: true }),
    handle((req) => previewSource(req.body)),
  );
  app.post(
    `${base}/batches`,
    deps.mutate({ strict: true }),
    handle(async (req, runtime) => {
      await assertManagedMemoryAvailable(runtime);
      return (await service(runtime)).submit(
        req.body?.source,
        req.body?.selection,
        req.body?.idempotencyKey,
      );
    }, 202),
  );
  app.get(
    `${base}/batches`,
    handle(async (_req, runtime) => (await service(runtime)).list()),
  );
  app.get(
    `${base}/batches/:batch`,
    handle(async (req, runtime) =>
      (await service(runtime)).get(String(req.params['batch'])),
    ),
  );
  app.get(
    `${base}/batches/:batch/sources/:section`,
    handle(async (req, runtime) =>
      (await service(runtime)).source(
        String(req.params['batch']),
        String(req.params['section']),
      ),
    ),
  );
  app.post(
    `${base}/batches/:batch/cancel`,
    deps.mutate({ strict: true }),
    handle(async (req, runtime) =>
      (await service(runtime)).cancel(String(req.params['batch'])),
    ),
  );
  app.post(
    `${base}/batches/:batch/retry`,
    deps.mutate({ strict: true }),
    handle(async (req, runtime) => {
      await assertManagedMemoryAvailable(runtime);
      return (await service(runtime)).retry(String(req.params['batch']));
    }, 202),
  );
  // Recover registered trusted runtimes at daemon startup; later runtimes recover
  // on their first import request. No source/model work occurs for previews.
  // デーモン起動時に登録済みの信頼済みランタイムをリカバリする。後から追加されたランタイムは
  // 最初のインポート要求でリカバリされる。プレビューではソース取得やモデル処理は行われない。
  for (const runtime of deps.workspaceRegistry.list()) {
    void withRuntime(runtime, () => service(runtime)).catch(() => {
      // Recovery failures are logged and retried by the next import request.
      // Unsupported runtimes stay unavailable.
      // リカバリの失敗はログに記録され、次のインポート要求で再試行される。
      // 非対応のランタイムは利用不可のままとなる。
    });
  }
}
// 【補足】例外を HTTP 応答に変換する。リカバリ失敗→503（Retry-After: 1）、世代クローズ→
// sendGenerationClosedError の規定、未発見→404、要求不正→400（メッセージを返す）、その他→500（詳細はログのみ）。
function sendError(res: Response, error: unknown): void {
  if (error instanceof MemoryImportRecoveryError) {
    res.set('Retry-After', '1');
    res.status(503).json({
      code: 'memory_import_recovery_unavailable',
      error: 'Import recovery failed. Check workspace storage and retry.',
    });
    return;
  }
  if (sendGenerationClosedError(res, error)) return;
  if (error instanceof MemoryImportNotFoundError) {
    res.status(404).json({
      code: 'memory_import_not_found',
      error: 'Import batch not found.',
    });
    return;
  }
  if (error instanceof MemoryImportRequestError) {
    res.status(400).json({
      code: 'memory_import_rejected',
      error: error.message,
    });
    return;
  }
  debugLogger.warn('Workspace memory import request failed.', error);
  res.status(500).json({
    code: 'memory_import_failed',
    error:
      'Import request failed. Check daemon logs and retry using the same idempotency key or batch ID.',
  });
}
