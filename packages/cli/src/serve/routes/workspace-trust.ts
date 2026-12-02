/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースの「フォルダー信頼（folder trust）」に関する HTTP ルートを登録する。
// フォルダー信頼とは、プロジェクト内の設定・フック・MCP など任意コード実行につながる要素を
// そのフォルダーで有効にしてよいかというユーザーの判断で、未信頼だと多くの機能が制限される。
//   - GET  /workspace/trust           : 信頼状態の取得（`?statusVersion=2` で詳細な v2 形式）
//   - POST /workspace/trust/request   : 運用者に信頼変更を「依頼」する（プロンプトを出すだけ、202）
//   - POST /workspace/trust/grant     : 信頼を「記録」する（Web Shell / Desktop 向けの回復経路）
//   - 上記の `/workspaces/:workspace/...` 版（WorkspaceRegistry 上の任意ワークスペース向け）
// 実処理は DaemonWorkspaceService（workspace-service/）、信頼ポリシーの評価は
// packages/cli/src/config/daemon-trust-policy.ts。登録元: packages/cli/src/serve/server.ts の createServeApp()。

import type { Application, Request, Response } from 'express';
import { FatalConfigError } from '@qwen-code/qwen-code-core';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { WorkspaceTrustGrantIneffectiveError } from '../workspace-service/types.js';
import { MAX_TRUST_REASON_LENGTH } from '../validation-limits.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from '../workspace-registry.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import {
  evaluateDaemonWorkspaceTrust,
  readDaemonTrustPolicySnapshot,
  type DaemonTrustPolicySnapshot,
} from '../../config/daemon-trust-policy.js';

// 【補足】登録関数の依存。
//   - mutate の戻り値型 `import('express').RequestHandler` はインライン型 import（型のみの参照）。
//   - workspaceRegistry: 複数ワークスペース管理。ある場合は primary の状態（active か）を確認する。
//   - workspaceTrustHotReloadAvailable: 信頼変更をデーモン再起動なしでランタイムに反映（ホットリロード）
//     できるか。true のときだけ v2 形式の状態取得を提供する。
//   - getWorkspaceTrustPolicySnapshot: 信頼ポリシー（設定 + trustedFolders ファイル）のスナップショット取得。
//     同期・非同期どちらの戻り値でもよい（`T | Promise<T>`）。省略時は readDaemonTrustPolicySnapshot。
export interface WorkspaceTrustRouteDeps {
  boundWorkspace: string;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  workspaceRegistry?: WorkspaceRegistry;
  workspaceTrustHotReloadAvailable?: boolean;
  getWorkspaceTrustPolicySnapshot?: () =>
    | DaemonTrustPolicySnapshot
    | Promise<DaemonTrustPolicySnapshot>;
}

// 【補足】ランタイムが active でない（再構築中など）ときの 503 応答。Retry-After: 1 秒で再試行を促す。
function unavailableRuntime(res: Response): void {
  res.set('Retry-After', '1');
  res.status(503).json({
    error: 'Workspace runtime is not active',
    code: 'workspace_runtime_unavailable',
  });
}

// 【補足】v2 形式の信頼状態を組み立てる。3 つの観点を分けて返すのが特徴:
//   - configured: ポリシー（設定・trustedFolders）から評価した「あるべき」信頼状態とその根拠（source）
//   - effective: 実際に動いているランタイムの信頼状態（ランタイムが無ければ 'unavailable'）
//   - reconciliation: 両者の同期状況。
//       'applying' = エントリが遷移中、またはポリシーの revision がまだランタイムに適用されていない
//       'failed'   = エントリがブロック状態 / 再構築エラーあり / ポリシー評価がエラー
//       'stable'   = 適用済みで問題なし
// `as const` はリテラル型（例: 2 や 'trusted'）として推論させ、クライアント向けの型を厳密にするため。
// 戻り値型は明示していないので、TypeScript が return 文から推論する。
function trustStatusV2(
  entry: WorkspaceEntry,
  snapshot: DaemonTrustPolicySnapshot,
) {
  const decision = evaluateDaemonWorkspaceTrust(snapshot, entry.workspaceCwd);
  const current = entry.state === 'active' ? entry.current : undefined;
  const reconciliationState =
    entry.state === 'transitioning' ||
    entry.configuredRevision !== snapshot.revision
      ? 'applying'
      : entry.state === 'blocked' ||
          entry.applyError !== undefined ||
          decision.state === 'error'
        ? 'failed'
        : 'stable';
  const errorCode =
    decision.error?.code ??
    (entry.applyError !== undefined ? 'runtime_rebuild_failed' : undefined);
  return {
    v: 2 as const,
    workspaceCwd: entry.workspaceCwd,
    folderTrustEnabled: snapshot.folderTrustEnabled,
    configured: {
      state: decision.state,
      source: decision.source,
      explicitTrustLevel: decision.explicitTrustLevel,
    },
    effective: current
      ? {
          state: current.runtime.trusted
            ? ('trusted' as const)
            : ('untrusted' as const),
          trusted: current.runtime.trusted,
        }
      : { state: 'unavailable' as const, trusted: null },
    reconciliation: {
      state: reconciliationState,
      revision: snapshot.revision,
      appliedRevision: entry.appliedRevision,
      ...(errorCode ? { error: { code: errorCode } } : {}),
    },
    requiresDaemonRestartForChanges: false as const,
  };
}

// 【補足】信頼系ルート共通のエラー変換。世代クローズは専用応答、それ以外は stderr にログを出した上で:
//   - WorkspaceTrustGrantIneffectiveError（信頼を書き込んだがポリシー上効果が無かった）→ 409
//   - FatalConfigError（trustedFolders ファイルが壊れている等）→ 500 trusted_folders_invalid
//   - その他 → 500 internal_error（内部メッセージはクライアントに漏らさない）
function sendTrustError(res: Response, route: string, err: unknown): void {
  if (sendGenerationClosedError(res, err)) return;
  writeStderrLine(
    `qwen serve: ${route} error: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
  if (err instanceof WorkspaceTrustGrantIneffectiveError) {
    res.status(409).json({
      error: err.message,
      code: 'trust_grant_ineffective',
    });
    return;
  }
  if (err instanceof FatalConfigError) {
    res.status(500).json({
      error: 'Failed to load trusted folders',
      code: 'trusted_folders_invalid',
    });
    return;
  }
  res.status(500).json({
    error: 'Failed to process workspace trust request',
    code: 'internal_error',
  });
}

// 【補足】primary ワークスペース向けの信頼系ルートを登録する。
export function registerWorkspaceTrustRoutes(
  app: Application,
  deps: WorkspaceTrustRouteDeps,
): void {
  // 【補足】分割代入のデフォルト値（`= readDaemonTrustPolicySnapshot`）は、deps 側が undefined のとき使われる。
  const {
    boundWorkspace,
    workspace,
    mutate,
    safeBody,
    parseAndValidateClientId,
    workspaceRegistry,
    workspaceTrustHotReloadAvailable,
    getWorkspaceTrustPolicySnapshot = readDaemonTrustPolicySnapshot,
  } = deps;

  // 【補足】v2 はクライアントが明示的に `?statusVersion=2` を要求し、かつホットリロード対応時のみ。
  // それ以外は従来（v1）形式を workspaceService から返す（後方互換のため）。
  app.get('/workspace/trust', async (req: Request, res: Response) => {
    try {
      if (
        req.query['statusVersion'] === '2' &&
        workspaceRegistry &&
        workspaceTrustHotReloadAvailable === true
      ) {
        res
          .status(200)
          .json(
            trustStatusV2(
              workspaceRegistry.primaryEntry,
              await getWorkspaceTrustPolicySnapshot(),
            ),
          );
        return;
      }
      const status = await workspace.getWorkspaceTrustStatus({
        route: 'GET /workspace/trust',
        workspaceCwd: boundWorkspace,
      });
      res.status(200).json(status);
    } catch (err) {
      sendTrustError(res, 'GET /workspace/trust', err);
    }
  });

  app.post(
    '/workspace/trust/request',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      // 【補足】信頼変更の「依頼」。body: `{ desiredState: 'trusted' | 'untrusted', reason?: string }`。
      // 実際の変更は行わず、運用者（ターミナル側）へプロンプトを出すためのイベントを発行する。
      // 受け付けたことだけを示すため 202 Accepted を返す。フォルダー信頼機能が無効なら 409。
      if (
        workspaceRegistry &&
        workspaceRegistry.primaryEntry.state !== 'active'
      ) {
        unavailableRuntime(res);
        return;
      }
      const body = safeBody(req);
      const desiredState = body['desiredState'];
      if (desiredState !== 'trusted' && desiredState !== 'untrusted') {
        res.status(400).json({
          error: 'desiredState must be "trusted" or "untrusted"',
          code: 'invalid_desired_state',
        });
        return;
      }

      const reason = body['reason'];
      if (
        reason !== undefined &&
        (typeof reason !== 'string' || reason.length > MAX_TRUST_REASON_LENGTH)
      ) {
        res.status(400).json({
          error: `reason must be a string up to ${MAX_TRUST_REASON_LENGTH} characters`,
          code: 'invalid_reason',
        });
        return;
      }

      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;

      // 【補足】clientId が指定されたときだけ originatorClientId を付ける（条件付きスプレッド）。
      const ctx = {
        route: 'POST /workspace/trust/request',
        workspaceCwd: boundWorkspace,
        ...(clientId !== undefined ? { originatorClientId: clientId } : {}),
      };

      try {
        const status = await workspace.getWorkspaceTrustStatus(ctx);
        if (!status.folderTrustEnabled) {
          res.status(409).json({
            error: 'Folder trust is disabled for this workspace',
            code: 'folder_trust_disabled',
          });
          return;
        }
        const result = await workspace.requestWorkspaceTrustChange(ctx, {
          desiredState,
          ...(reason !== undefined ? { reason } : {}),
        });
        res.status(202).json(result);
      } catch (err) {
        sendTrustError(res, 'POST /workspace/trust/request', err);
      }
    },
  );

  // The recovery path for Web Shell / Desktop clients, which cannot render
  // the terminal-only folder-trust prompt (#13130). `/workspace/trust/request`
  // stays request-only; this route records the decision instead of asking for
  // it, and the strict mutation gate above is what limits it to callers that
  // already hold operator authority over this daemon.
  //
  // 日本語
  // ターミナル専用のフォルダー信頼プロンプトを表示できない Web Shell / Desktop クライアント向けの
  // 回復経路（#13130）。`/workspace/trust/request` は依頼のみのまま据え置き、このルートは判断を
  // 尋ねる代わりに記録する。呼び出し元をこのデーモンに対する運用者権限を既に持つ者に限定しているのは、
  // 上の strict な変更系ゲート（mutate({ strict: true })）である。
  // 【補足】書き込むパスは常に boundWorkspace で、クライアントから任意のパスは指定できない
  // （workspace-service/types.ts の grantWorkspaceTrust の説明を参照）。
  app.post(
    '/workspace/trust/grant',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      if (
        workspaceRegistry &&
        workspaceRegistry.primaryEntry.state !== 'active'
      ) {
        unavailableRuntime(res);
        return;
      }
      const route = 'POST /workspace/trust/grant';
      const ctx = { route, workspaceCwd: boundWorkspace };
      try {
        const status = await workspace.getWorkspaceTrustStatus(ctx);
        if (!status.folderTrustEnabled) {
          res.status(409).json({
            error: 'Folder trust is disabled for this workspace',
            code: 'folder_trust_disabled',
          });
          return;
        }
        res.status(200).json(await workspace.grantWorkspaceTrust(ctx));
      } catch (err) {
        sendTrustError(res, route, err);
      }
    },
  );
}

// 【補足】workspace-qualified 版（`/workspaces/:workspace/trust...`）の信頼系ルートを登録する。
// primary 版との違い:
//   - `:workspace` からエントリ/ランタイムを解決する（v2 の状態取得は primary 版と同じくエントリ単位で、
//     ランタイムが再構築中でも状態を返せる。v1 はランタイムの workspaceService に問い合わせる）。
//   - request/grant では runtime.provenance（ワークスペースの出自）を確認し、デーモン管理の
//     スクラッチワークスペース（managed-scratch）やライブ会話用（live-conversation）は信頼が固定なので 409 で拒否。
export function registerWorkspaceQualifiedTrustRoutes(
  app: Application,
  deps: Pick<
    WorkspaceTrustRouteDeps,
    'mutate' | 'safeBody' | 'getWorkspaceTrustPolicySnapshot'
  > & {
    workspaceRegistry: WorkspaceRegistry;
    workspaceTrustHotReloadAvailable?: boolean;
  },
): void {
  const { workspaceRegistry, mutate, safeBody } = deps;
  const getWorkspaceTrustPolicySnapshot =
    deps.getWorkspaceTrustPolicySnapshot ?? readDaemonTrustPolicySnapshot;

  app.get('/workspaces/:workspace/trust', async (req, res) => {
    if (
      req.query['statusVersion'] === '2' &&
      deps.workspaceTrustHotReloadAvailable === true
    ) {
      const entry = resolveWorkspaceEntryFromParam(workspaceRegistry, req, res);
      if (!entry) return;
      try {
        res
          .status(200)
          .json(trustStatusV2(entry, await getWorkspaceTrustPolicySnapshot()));
      } catch (err) {
        sendTrustError(res, 'GET /workspaces/:workspace/trust', err);
      }
      return;
    }
    const runtime = resolveWorkspaceRuntimeFromParam(
      workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/trust';
    try {
      const status = await runtime.workspaceService.getWorkspaceTrustStatus({
        route,
        workspaceCwd: runtime.workspaceCwd,
      });
      res.status(200).json(status);
    } catch (err) {
      sendTrustError(res, route, err);
    }
  });

  app.post(
    '/workspaces/:workspace/trust/request',
    mutate({ strict: true }),
    async (req, res) => {
      // 【補足】まずエントリを解決し（未登録なら 404 等は helper 側で送信）、active でなければ 503。
      // その後ランタイムを取得して出自（provenance）をチェックする。
      const entry = resolveWorkspaceEntryFromParam(workspaceRegistry, req, res);
      if (!entry) return;
      if (entry.state !== 'active' || !entry.current) {
        unavailableRuntime(res);
        return;
      }
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (runtime.provenance === 'managed-scratch') {
        res.status(409).json({
          error: 'Managed scratch workspace trust cannot be changed',
          code: 'managed_scratch_trust_fixed',
        });
        return;
      }
      if (runtime.provenance === 'live-conversation') {
        res.status(409).json({
          error: 'Live conversation workspace trust cannot be changed',
          code: 'live_conversation_trust_fixed',
        });
        return;
      }
      const body = safeBody(req);
      const desiredState = body['desiredState'];
      if (desiredState !== 'trusted' && desiredState !== 'untrusted') {
        res.status(400).json({
          error: 'desiredState must be "trusted" or "untrusted"',
          code: 'invalid_desired_state',
        });
        return;
      }

      const reason = body['reason'];
      if (
        reason !== undefined &&
        (typeof reason !== 'string' || reason.length > MAX_TRUST_REASON_LENGTH)
      ) {
        res.status(400).json({
          error: `reason must be a string up to ${MAX_TRUST_REASON_LENGTH} characters`,
          code: 'invalid_reason',
        });
        return;
      }

      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/trust/request';
      const ctx = {
        route,
        workspaceCwd: runtime.workspaceCwd,
        ...(clientId !== undefined ? { originatorClientId: clientId } : {}),
      };
      try {
        const status =
          await runtime.workspaceService.getWorkspaceTrustStatus(ctx);
        if (!status.folderTrustEnabled) {
          res.status(409).json({
            error: 'Folder trust is disabled for this workspace',
            code: 'folder_trust_disabled',
          });
          return;
        }
        const result =
          await runtime.workspaceService.requestWorkspaceTrustChange(ctx, {
            desiredState,
            ...(reason !== undefined ? { reason } : {}),
          });
        res.status(202).json(result);
      } catch (err) {
        sendTrustError(res, route, err);
      }
    },
  );

  app.post(
    '/workspaces/:workspace/trust/grant',
    mutate({ strict: true }),
    async (req, res) => {
      const entry = resolveWorkspaceEntryFromParam(workspaceRegistry, req, res);
      if (!entry) return;
      if (entry.state !== 'active' || !entry.current) {
        unavailableRuntime(res);
        return;
      }
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (runtime.provenance === 'managed-scratch') {
        res.status(409).json({
          error: 'Managed scratch workspace trust cannot be changed',
          code: 'managed_scratch_trust_fixed',
        });
        return;
      }
      if (runtime.provenance === 'live-conversation') {
        res.status(409).json({
          error: 'Live conversation workspace trust cannot be changed',
          code: 'live_conversation_trust_fixed',
        });
        return;
      }
      const route = 'POST /workspaces/:workspace/trust/grant';
      const ctx = { route, workspaceCwd: runtime.workspaceCwd };
      try {
        const status =
          await runtime.workspaceService.getWorkspaceTrustStatus(ctx);
        if (!status.folderTrustEnabled) {
          res.status(409).json({
            error: 'Folder trust is disabled for this workspace',
            code: 'folder_trust_disabled',
          });
          return;
        }
        res
          .status(200)
          .json(await runtime.workspaceService.grantWorkspaceTrust(ctx));
      } catch (err) {
        sendTrustError(res, route, err);
      }
    },
  );
}
