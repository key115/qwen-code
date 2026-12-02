/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモン（HTTP サーバー）のうち、ワークスペースの
// 「状態参照系」ルートを Express アプリに登録する。MCP サーバー/ツール/リソース一覧、スキル、
// ACP 子プロセスの状態と事前起動（preheat）、ツール一覧、プロバイダー、環境変数・プリフライト診断、
// プロジェクトフック（hooks）の状態と承認を扱う。
// ルートは 2 系統ある:
//   - 単数形 `/workspace/...`: デーモン起動時に束縛された primary ワークスペース（boundWorkspace）向け。
//   - 複数形 `/workspaces/:workspace/...`: WorkspaceRegistry に登録された任意のワークスペース向け
//     （workspace-qualified ルート）。パラメータから実行時ランタイム（WorkspaceRuntime）を解決する。
// 登録関数は packages/cli/src/serve/server.ts の createServeApp() から呼ばれる。
// 実処理は DaemonWorkspaceService（../workspace-service/）と AcpSessionBridge（../acp-session-bridge.ts）に委譲する。

import type { Application, RequestHandler } from 'express';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  MAX_SERVER_NAME_LENGTH,
} from '../server/request-helpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  WorkspaceProjectHooksChangedError,
  WorkspaceProjectHooksNotPendingError,
} from '../workspace-service/types.js';
import {
  resolveTrustedRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】POST /workspace/acp/preheat の `timeoutMs` クエリで受け付ける上限（60 秒）。
// 異常に長い待機でリクエストが張り付くのを防ぐ。
const MAX_ACP_PREHEAT_TIMEOUT_MS = 60_000;

// 【補足】登録関数に渡す依存オブジェクト（DI 用の引数束）。Java のコンストラクタインジェクションに近い。
//   - boundWorkspace: primary ワークスペースの絶対パス（単数形ルートの ctx に使う）
//   - bridge: ACP 子プロセスとの橋渡し（MCP ツール/リソース・ツール一覧の取得に使う）
//   - workspace: ワークスペースサービス（状態取得・フック承認などの本体）
//   - mutate: 変更系ルート用の認可ミドルウェアを作るファクトリ（auth.ts の createMutationGate()）。
//     `{ strict: true }` だと運用者権限（Bearer/ペアリング/信頼済みループバック）を要求する。
//   - sendBridgeError: 例外を HTTP エラーレスポンスへ変換する共通関数
//   - captureGenerationAssertion: primary ワークスペースの「世代（generation）」が閉じていないかを
//     検査する関数を捕捉する。省略可能（`?:`）。server.ts の capturePrimaryGenerationAssertion が渡される。
interface RegisterWorkspaceStatusRoutesDeps {
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

// 【補足】primary ワークスペース用の「世代チェック付き実行」ヘルパー。
// 1. リクエスト開始時点の世代を capture し、その世代が開いていることを確認する。
// 2. task（非同期処理）を await する。
// 3. 完了後にもう一度確認し、処理中にワークスペースが差し替え・終了（generation close）されていたら
//    例外（WorkspaceGenerationClosedError）を投げて古いランタイム由来の結果を返さないようにする。
// capture が undefined（世代管理なし）の場合は `?.()` によりチェックはスキップされる。
// `<T>` はジェネリクスで、task の戻り値型をそのまま返す（Java の <T> と同じ考え方）。
async function runInCapturedGeneration<T>(
  capture: (() => (() => void) | undefined) | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const assertGenerationOpen = capture?.();
  assertGenerationOpen?.();
  const result = await task();
  assertGenerationOpen?.();
  return result;
}

// 【補足】workspace-qualified ルート用の同等ヘルパー。解決済みの WorkspaceRuntime が持つ
// generationGuard で処理の前後をチェックする（guard が無い runtime ではスキップ）。
async function runInRuntimeGeneration<T>(
  runtime: WorkspaceRuntime,
  task: () => Promise<T>,
): Promise<T> {
  runtime.generationGuard?.assertOpen();
  const result = await task();
  runtime.generationGuard?.assertOpen();
  return result;
}

// 【補足】primary ワークスペース向けの状態参照ルート群を登録する。
// 各ハンドラーは共通して「ctx（ルート名・ワークスペースパス）を作る → 世代チェック付きで
// サービスを呼ぶ → 200 で JSON を返す / 例外は sendBridgeError で HTTP エラー化」という流れ。
export function registerWorkspaceStatusRoutes(
  app: Application,
  deps: RegisterWorkspaceStatusRoutesDeps,
): void {
  // 【補足】分割代入（destructuring）で deps から必要なプロパティを取り出している。
  const { boundWorkspace, bridge, workspace, mutate, sendBridgeError } = deps;
  // 【補足】ルート名を渡すと WorkspaceRequestContext を返す関数（request-helpers.ts）。
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);

  // 【補足】GET /workspace/mcp: 設定済み MCP サーバー群の接続状態などを返す。
  app.get('/workspace/mcp', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/mcp');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceMcpStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/mcp' });
    }
  });

  // 【補足】GET /workspace/mcp/:server/tools: 指定 MCP サーバーが提供するツール一覧。
  // サーバー名は必須かつ MAX_SERVER_NAME_LENGTH 文字以下でなければ 400 を返す（入力検証）。
  app.get('/workspace/mcp/:server/tools', async (req, res) => {
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    try {
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            bridge.getWorkspaceMcpToolsStatus(serverName),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/mcp/:server/tools' });
    }
  });

  // 【補足】GET /workspace/mcp/:server/resources: 指定 MCP サーバーのリソース（MCP resources）一覧。
  // 検証内容は tools 版と同じ。
  app.get('/workspace/mcp/:server/resources', async (req, res) => {
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    try {
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            bridge.getWorkspaceMcpResourcesStatus(serverName),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, {
        route: 'GET /workspace/mcp/:server/resources',
      });
    }
  });

  // 【補足】GET /workspace/skills: ワークスペースで利用可能なスキルの状態を返す。
  app.get('/workspace/skills', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/skills');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceSkillsStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/skills' });
    }
  });

  // 【補足】POST /workspace/acp/preheat: ACP 子プロセス（エージェント本体）を事前起動して、
  // 最初のセッション作成時の起動待ちを短縮する。状態を変えるので mutate()（非 strict）を通す。
  // `?timeoutMs=` は任意。指定された場合は 1〜60000 の整数のみ許可し、それ以外は 400。
  app.post('/workspace/acp/preheat', mutate(), async (req, res) => {
    try {
      const ctx = buildWorkspaceCtx('POST /workspace/acp/preheat');
      const timeoutMsRaw = req.query['timeoutMs'];
      // 【補足】空文字・空白のみ・文字列以外（配列など）は undefined 扱いにし、下の検証で弾く。
      const timeoutMs =
        typeof timeoutMsRaw === 'string' && timeoutMsRaw.trim()
          ? Number(timeoutMsRaw)
          : undefined;
      if (
        timeoutMsRaw !== undefined &&
        (timeoutMs === undefined ||
          !Number.isFinite(timeoutMs) ||
          !Number.isInteger(timeoutMs) ||
          timeoutMs <= 0 ||
          timeoutMs > MAX_ACP_PREHEAT_TIMEOUT_MS)
      ) {
        res.status(400).json({
          error: '`timeoutMs` must be a positive integer no greater than 60000',
          code: 'invalid_timeout',
        });
        return;
      }
      // 【補足】`...(cond ? { timeoutMs } : {})` は条件付きでプロパティを含めるスプレッド構文。
      // 未指定時はキー自体を付けず、サービス側のデフォルトを使わせる。
      res.status(200).json(
        await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
          workspace.preheatAcpChild(ctx, {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          }),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/acp/preheat' });
    }
  });

  // 【補足】GET /workspace/acp/status: ACP 子プロセスの起動状態を返す。
  app.get('/workspace/acp/status', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/acp/status');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceAcpStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/acp/status' });
    }
  });

  // 【補足】GET /workspace/tools: エージェントが使えるツール（組み込み + MCP）の状態一覧。
  // ACP 子プロセス側の情報なので workspace サービスではなく bridge から取得する。
  app.get('/workspace/tools', async (_req, res) => {
    try {
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            bridge.getWorkspaceToolsStatus(),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/tools' });
    }
  });

  // 【補足】GET /workspace/providers: LLM プロバイダー（モデル提供元）の設定状態を返す。
  app.get('/workspace/providers', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/providers');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceProvidersStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/providers' });
    }
  });
}

// 【補足】workspace-qualified（`/workspaces/:workspace/...`）版の状態参照ルートを登録する。
// `:workspace` から WorkspaceRegistry のランタイムを解決し、そのランタイム自身の
// workspaceService / bridge に処理させる（primary ランタイムへフォールバックしない）。
// 大半のルートは resolveTrustedRuntime() で「信頼済み（trusted）ワークスペース」であることを要求し、
// 未信頼なら 403（untrusted_workspace）を返す。
// deps の型 `Pick<T, 'a' | 'b'> & {...}` は、既存インターフェースから一部プロパティだけを抜き出し、
// 追加プロパティと合成（交差型 &）したもの。
export function registerWorkspaceQualifiedStatusRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceStatusRoutesDeps,
    'sendBridgeError' | 'mutate'
  > & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  const { workspaceRegistry, sendBridgeError, mutate } = deps;

  // Workspace-qualified twin of POST /workspace/hooks/approve. Uses the
  // runtime's trust as-is: the decision is needed exactly when folder trust
  // has not been granted, so it must not require a trusted runtime.
  //
  // 日本語
  // POST /workspace/hooks/approve の workspace-qualified 版。ランタイムの信頼状態をそのまま使う:
  // この判断が必要になるのはまさにフォルダー信頼（folder trust）が未付与のときなので、
  // 信頼済みランタイムを要求してはならない。
  // 【補足】body: `{ decision: 'approve' | 'reject', hash?: string }`。hash はフック状態 API が返した
  // ハッシュで、確認した内容から変更されていないことを保証する（楽観的同時実行制御に近い）。
  // エラー対応: 保留中のフックが無い → 400 project_hooks_not_pending、
  // ハッシュ不一致（承認待ちの間にフック定義が変わった）→ 409 project_hooks_changed。
  app.post(
    '/workspaces/:workspace/hooks/approve',
    mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      // 【補足】解決できなかった場合はヘルパー側で既にエラーレスポンス送信済みなので return するだけ。
      if (!runtime) return;
      const body = req.body as Record<string, unknown> | undefined;
      const decision = body?.['decision'];
      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({
          error: '`decision` must be "approve" or "reject"',
          code: 'invalid_hooks_decision',
        });
        return;
      }
      const hash = body?.['hash'];
      if (hash !== undefined && typeof hash !== 'string') {
        res.status(400).json({
          error: '`hash` must be the hash string from the hooks status',
          code: 'invalid_hooks_hash',
        });
        return;
      }
      const route = 'POST /workspaces/:workspace/hooks/approve';
      try {
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
        const result = await runInRuntimeGeneration(runtime, () =>
          runtime.workspaceService.approveProjectHooks(ctx, decision, hash),
        );
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof WorkspaceProjectHooksNotPendingError) {
          res.status(400).json({
            error: err.message,
            code: 'project_hooks_not_pending',
          });
          return;
        }
        if (err instanceof WorkspaceProjectHooksChangedError) {
          res.status(409).json({
            error: err.message,
            code: 'project_hooks_changed',
          });
          return;
        }
        sendBridgeError(res, err, { route });
      }
    },
  );

  // 【補足】以下は単数形ルートの qualified 版。いずれも信頼済みランタイムが必要。
  app.get('/workspaces/:workspace/mcp', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/mcp';
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.workspaceService.getWorkspaceMcpStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/mcp/:server/tools', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    const route = 'GET /workspaces/:workspace/mcp/:server/tools';
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.bridge.getWorkspaceMcpToolsStatus(serverName),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/mcp/:server/resources', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    const route = 'GET /workspaces/:workspace/mcp/:server/resources';
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.bridge.getWorkspaceMcpResourcesStatus(serverName),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/skills', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/skills';
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.workspaceService.getWorkspaceSkillsStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/tools', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/tools';
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.bridge.getWorkspaceToolsStatus(),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/providers', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/providers';
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.workspaceService.getWorkspaceProvidersStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });
}

// 【補足】primary ワークスペース向けの診断系ルート（env / preflight / hooks / hooks 承認）を登録する。
// server.ts では registerWorkspaceStatusRoutes() とは別のタイミングで呼ばれる。
export function registerWorkspaceDiagnosticStatusRoutes(
  app: Application,
  deps: RegisterWorkspaceStatusRoutesDeps,
): void {
  const { boundWorkspace, workspace, mutate, sendBridgeError } = deps;
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);
  // TODO(#4175 PR 24 — PermissionMediator audit log): emit an
  // `audit.diagnostic_read` event from these two routes so a security
  // operator can correlate "who read what when". Read-only diagnostic
  // surfaces are reconnaissance vectors (env: secret-var presence;
  // preflight: workspace path + CLI entry + Node version) and the absence
  // of audit emission here is a deliberate scope deferral, not an
  // oversight — the audit topic does not yet exist; PR 24 lands the
  // shared `bridge.emitAudit` infrastructure that this and PR 18's
  // `fs.access` events will both use.
  //
  // 日本語
  // TODO(#4175 PR 24 — PermissionMediator 監査ログ): これら 2 つのルートから
  // `audit.diagnostic_read` イベントを発行し、セキュリティ運用者が「誰が・いつ・何を読んだか」を
  // 突き合わせられるようにする。読み取り専用の診断エンドポイントは偵察（reconnaissance）の経路に
  // なりうる（env: 秘密変数が存在するか、preflight: ワークスペースパス + CLI エントリ + Node バージョン）。
  // ここで監査イベントを出していないのは意図的なスコープ先送りであり見落としではない — 監査トピックが
  // まだ存在しないため。PR 24 で共通の `bridge.emitAudit` 基盤が入り、これと PR 18 の `fs.access`
  // イベントの両方がそれを使う予定。
  // 【補足】GET /workspace/env: 環境変数まわりの診断（値そのものではなく有無などを返す想定）。
  app.get('/workspace/env', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/env');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceEnvStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/env' });
    }
  });

  // 【補足】GET /workspace/preflight: 起動前提条件（パス・CLI エントリ・Node バージョン等）の診断。
  app.get('/workspace/preflight', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/preflight');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspacePreflightStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/preflight' });
    }
  });

  // GET /workspace/hooks — read-only hook configuration status.
  // GET /workspace/hooks — 読み取り専用のフック設定状態。
  app.get('/workspace/hooks', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/hooks');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceHooksStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/hooks' });
    }
  });

  // POST /workspace/hooks/approve — explicit user trust decision for the
  // workspace's pending project hooks. Deliberately not gated on workspace
  // trust: the untrusted state is exactly when this decision is needed.
  // Not session/request_permission: automation clients auto-answer those.
  //
  // 日本語
  // POST /workspace/hooks/approve — ワークスペースの保留中プロジェクトフックに対する、ユーザーの
  // 明示的な信頼判断。意図的にワークスペース信頼でゲートしていない: 未信頼状態こそがこの判断の
  // 必要な場面だから。session/request_permission（ACP の権限確認）を使わないのは、
  // 自動化クライアントがそれらに自動応答してしまうため。
  // 【補足】プロジェクトフックは任意コマンドを実行できるため、人間の明示的承認が必要になる。
  // strict な mutate で運用者権限を要求している点もこの安全性のため。
  app.post(
    '/workspace/hooks/approve',
    mutate({ strict: true }),
    async (req, res) => {
      const decision = (req.body as Record<string, unknown> | undefined)?.[
        'decision'
      ];
      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({
          error: '`decision` must be "approve" or "reject"',
          code: 'invalid_hooks_decision',
        });
        return;
      }
      const hash = (req.body as Record<string, unknown> | undefined)?.['hash'];
      if (hash !== undefined && typeof hash !== 'string') {
        res.status(400).json({
          error: '`hash` must be the hash string from the hooks status',
          code: 'invalid_hooks_hash',
        });
        return;
      }
      try {
        const ctx = buildWorkspaceCtx('POST /workspace/hooks/approve');
        const result = await runInCapturedGeneration(
          deps.captureGenerationAssertion,
          () => workspace.approveProjectHooks(ctx, decision, hash),
        );
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof WorkspaceProjectHooksNotPendingError) {
          res.status(400).json({
            error: err.message,
            code: 'project_hooks_not_pending',
          });
          return;
        }
        if (err instanceof WorkspaceProjectHooksChangedError) {
          res.status(409).json({
            error: err.message,
            code: 'project_hooks_changed',
          });
          return;
        }
        sendBridgeError(res, err, { route: 'POST /workspace/hooks/approve' });
      }
    },
  );
}

export function registerWorkspaceQualifiedDiagnosticStatusRoutes(
  app: Application,
  deps: Pick<RegisterWorkspaceStatusRoutesDeps, 'sendBridgeError'> & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  const { workspaceRegistry, sendBridgeError } = deps;
  // 【補足】[パス末尾, サービスのメソッド名] の組を `as const` でリテラル型のタプルとして固定し、
  // ループで 3 つの GET ルートをまとめて登録する。`as const` により methodName は
  // 'getWorkspaceEnvStatus' | ... のユニオン型になり、下の switch で網羅的に分岐できる。
  for (const [pathSuffix, methodName] of [
    ['env', 'getWorkspaceEnvStatus'],
    ['preflight', 'getWorkspacePreflightStatus'],
    ['hooks', 'getWorkspaceHooksStatus'],
  ] as const) {
    app.get(`/workspaces/:workspace/${pathSuffix}`, async (req, res) => {
      // The hooks status reports the pending trust decision, so it must
      // stay readable exactly when the workspace is untrusted — same
      // posture as the qualified approve POST. Env/preflight keep the
      // trusted gate.
      // 日本語
      // hooks の状態は保留中の信頼判断を報告するので、ワークスペースが未信頼のときにこそ読めなければ
      // ならない — qualified 版の approve POST と同じ方針。env/preflight は信頼済みゲートを維持する。
      const runtime =
        methodName === 'getWorkspaceHooksStatus'
          ? resolveWorkspaceRuntimeFromParam(workspaceRegistry, req, res)
          : resolveTrustedRuntime(workspaceRegistry, req, res);
      if (!runtime) return;
      const route = `GET /workspaces/:workspace/${pathSuffix}`;
      const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
      try {
        // 【補足】メソッド名を動的にインデックスアクセスせず switch で呼び分けているのは、
        // 型安全性を保つため【推測】。default は `as const` の組からは到達しない防御的分岐。
        let result;
        switch (methodName) {
          case 'getWorkspaceEnvStatus':
            result = await runInRuntimeGeneration(runtime, () =>
              runtime.workspaceService.getWorkspaceEnvStatus(ctx),
            );
            break;
          case 'getWorkspacePreflightStatus':
            result = await runInRuntimeGeneration(runtime, () =>
              runtime.workspaceService.getWorkspacePreflightStatus(ctx),
            );
            break;
          case 'getWorkspaceHooksStatus':
            result = await runInRuntimeGeneration(runtime, () =>
              runtime.workspaceService.getWorkspaceHooksStatus(ctx),
            );
            break;
          default:
            throw new Error(
              `Unsupported workspace status method: ${methodName}`,
            );
        }
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, { route });
      }
    });
  }
}
