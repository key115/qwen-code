/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「ワークスペースメモリ」（QWEN.md / AGENTS.md などの
// コンテキストファイル）の取得・書き込み HTTP ルートを提供する。
// - mountWorkspaceMemoryRoutes: 起動時に紐づいた（bound）ワークスペース向けの /workspace/memory
// - mountWorkspaceQualifiedMemoryRoutes: 複数ワークスペース対応の /workspaces/:workspace/memory
//   どちらも packages/cli/src/serve/server.ts で Express アプリに登録される。
// - collectWorkspaceMemoryStatus: ファイル探索（ACP-over-HTTP の packages/cli/src/serve/acp-http/dispatch.ts からも利用）。
// - 実際の書き込みは core の writeWorkspaceContextFile（ファイルロック付き）に委譲する。
// 書き込み成功時は SSE で `memory_changed` イベントを配信し、クライアントの表示を更新させる。

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  Storage,
  WorkspaceMemoryFileTooLargeError,
  WorkspaceMemoryWriteTimeoutError,
  getAllMemoryFilenames,
  writeWorkspaceContextFile,
} from '@qwen-code/qwen-code-core';
import { detectBOM } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import { openNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { isServeDebugMode } from './debug-mode.js';
import type { WorkspaceEventBridge } from './acp-session-bridge.js';
import {
  createIdleWorkspaceMemoryStatus,
  STATUS_SCHEMA_VERSION,
  type ServeContextFileScope,
  type ServeWorkspaceMemoryFile,
  type ServeWorkspaceMemoryStatus,
} from '@qwen-code/acp-bridge/status';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from './workspace-route-runtime.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { FsError } from './fs/errors.js';
import { resolveWithinWorkspace } from './fs/paths.js';

/**
 * Issue #4175 PR 16: workspace memory CRUD routes.
 *
 * `GET /workspace/memory` returns the daemon's snapshot of explicit
 * `QWEN.md` / `AGENTS.md` files reachable from the bound workspace
 * plus the user's `~/.qwen/` global. Read-only; returns
 * `initialized: false` and an empty `files` list when no files exist
 * (no synthetic 500s, mirroring PR 12's read-only routes).
 * `?content=true` also returns each file's text, which is how a client
 * reads the global file: it lives outside the bound workspace, so the
 * sandboxed `GET /file` refuses it, yet `POST` below can replace it.
 *
 * `POST /workspace/memory` accepts `{ scope, content, mode }` and
 * forwards to `writeWorkspaceContextFile`. Strict mutation gate; on
 * success, fans out a `memory_changed` event onto every active
 * session's bus so adapters can refresh cached snapshots.
 *
 * Both routes are filesystem-only — neither spawns the ACP child.
 *
 * **Absolute filePath disclosure note**: success / 413 / GET-list
 * responses include absolute on-disk paths (`/work/<x>/QWEN.md`,
 * `/Users/<x>/.qwen/QWEN.md`). This is by design for a daemon
 * contract: clients pre-flight `caps.workspaceCwd` to learn the
 * bound workspace root and can compute relative paths if they
 * prefer; the global scope (`~/.qwen/QWEN.md`) is NOT under the
 * workspace root, so rewriting to a workspace-relative form would
 * lose information. Configured bearer auth or the daemon's trusted-loopback
 * binding already defines who can see these paths. If a
 * future deployment shape needs path redaction (e.g. multi-tenant
 * over a shared host), it should land as a `--redact-paths`
 * deployment toggle rather than a per-route default flip — tracked
 * with PR 24's `--redact-errors` policy work, not in PR 16.
 *
 * 日本語
 * Issue #4175 PR 16: ワークスペースメモリの CRUD ルート。
 *
 * `GET /workspace/memory` は、紐づいたワークスペースから到達できる明示的な `QWEN.md` / `AGENTS.md`
 * ファイルと、ユーザーの `~/.qwen/` にあるグローバルファイルについて、デーモンが把握しているスナップショットを返す。
 * 読み取り専用で、ファイルが 1 つも無ければ `initialized: false` と空の `files` を返す
 * （PR 12 の読み取り専用ルートにならい、人工的な 500 は返さない）。
 * `?content=true` を付けると各ファイルの本文も返す。これはクライアントがグローバルファイルを読む手段でもある:
 * グローバルファイルは紐づいたワークスペースの外にあるため、サンドボックス化された `GET /file` では読めないが、
 * 下の `POST` では置き換えられるため。
 *
 * `POST /workspace/memory` は `{ scope, content, mode }` を受け取り、`writeWorkspaceContextFile` に転送する。
 * 厳格な変更ゲート（mutation gate）を通し、成功時は `memory_changed` イベントを全アクティブセッションの
 * バスへ配信して、アダプター（クライアント側）がキャッシュしたスナップショットを更新できるようにする。
 *
 * どちらのルートもファイルシステムのみを扱い、ACP 子プロセスは起動しない。
 *
 * **絶対パス（filePath）開示についての注記**: 成功時 / 413 / GET 一覧のレスポンスは、ディスク上の絶対パス
 * （`/work/<x>/QWEN.md`、`/Users/<x>/.qwen/QWEN.md`）を含む。デーモンの契約として意図的な設計である:
 * クライアントは事前に `caps.workspaceCwd` を取得して紐づいたワークスペースのルートを知り、必要なら相対パスを
 * 計算できる。グローバルスコープ（`~/.qwen/QWEN.md`）はワークスペースルート配下に無いので、ワークスペース相対の
 * 形に書き換えると情報が失われる。誰がこれらのパスを見られるかは、設定済みの Bearer 認証か、
 * デーモンの信頼済みループバック（127.0.0.1 等）バインドによって既に決まっている。
 * 将来の配備形態でパスの秘匿が必要になったら（例: 共有ホスト上のマルチテナント）、ルートごとの既定値の切り替えでなく
 * `--redact-paths` という配備時のトグルとして導入すべきである。これは PR 16 ではなく、
 * PR 24 の `--redact-errors` ポリシー作業と合わせて追跡する。
 */

// 【補足】ルート登録時に server.ts から注入される依存関係（DI: 依存性注入）。
// 認証・変更ゲート・ヘッダー解析などの横断的な判断を server.ts 側に集約し、このファイルを単体テストしやすくしている。
export interface WorkspaceMemoryRouteDeps {
  bridge: WorkspaceEventBridge;
  boundWorkspace: string;
  collectStatus?: typeof collectWorkspaceMemoryStatus;
  /**
   * `mutate({ strict: true })`-style middleware factory from PR 15.
   * Passed in so `server.ts` stays the single composition root for
   * the mutation-gate decisions.
   *
   * 日本語
   * PR 15 で導入された `mutate({ strict: true })` 形式のミドルウェアファクトリ。
   * 変更ゲートの判断を `server.ts` に一元化（唯一のコンポジションルート）しておくため、外から渡す。
   */
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  /**
   * Pre-validated client id parser. Returns `undefined` for absent
   * headers, the parsed id for valid ones, and `null` after sending
   * its own 400 response (so the route handler must short-circuit).
   * Re-uses `parseClientIdHeader` from `server.ts`.
   *
   * 日本語
   * クライアント ID ヘッダーの事前検証付きパーサー。ヘッダーが無ければ `undefined`、有効なら解析した ID、
   * 不正なら自分で 400 応答を送った後に `null` を返す（ルートハンドラはその場で処理を打ち切る必要がある）。
   * `server.ts` の `parseClientIdHeader` を再利用している。
   */
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  /** `safeBody` from `server.ts` — strips prototype-pollution keys. （`server.ts` の `safeBody`。プロトタイプ汚染につながるキー（__proto__ 等）を取り除く） */
  safeBody: (req: Request) => Record<string, unknown>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

// 【補足】ワークスペースが「信頼されていない（untrusted）」と明示されている場合だけ 403 を返す。
// `?.()` はオプショナル呼び出しで、関数未設定なら undefined になり、`!== false` により「信頼済み」扱いになる。
function requireTrustedWorkspace(
  deps: WorkspaceMemoryRouteDeps,
  res: Response,
): boolean {
  if (deps.isWorkspaceTrusted?.() !== false) return true;
  res.status(403).json({
    error: 'Workspace is not trusted.',
    code: 'untrusted_workspace',
  });
  return false;
}

// 【補足】ワークスペースの「世代（generation）」が開いているかの確認関数を取得する。
// 世代はワークスペースの再起動・削除で閉じ、閉じた世代に対する結果を返したり書き込んだりしないために使う。
// リクエスト開始時点で既に閉じていればエラー応答を送って null を返す。開いていれば、
// 後で（await の後などに）再確認するための関数を返す。
function captureOpenGeneration(
  deps: WorkspaceMemoryRouteDeps,
  res: Response,
): (() => void) | null {
  const assertGenerationOpen =
    deps.captureGenerationAssertion?.() ?? (() => {});
  try {
    assertGenerationOpen();
    return assertGenerationOpen;
  } catch (error) {
    sendGenerationClosedError(res, error);
    return null;
  }
}

// 【補足】書き込み本文、および `?content=true` で返す本文の上限（1 MiB）。
const MAX_MEMORY_CONTENT_BYTES = 1024 * 1024;

// 【補足】書き込み失敗を HTTP エラーに変換する共通処理。両方の POST ルートから使う。
// - 世代が閉じた → sendGenerationClosedError が応答
// - ファイルロック取得タイムアウト → 500 memory_write_timeout
// - 既存ファイルが大きすぎて安全に追記できない → 413 memory_file_too_large
// - それ以外 → 500 file_error（OS のエラーコードがあれば osCode に含める）
// デバッグモード（isServeDebugMode）のときだけ詳細メッセージやファイルパスを返し、通常時は情報を絞る。
function sendWorkspaceMemoryWriteError(
  res: Response,
  err: unknown,
  options: {
    route: string;
    scope: ServeContextFileScope;
    mode: 'append' | 'replace';
  },
): void {
  const { route, scope, mode } = options;
  if (sendGenerationClosedError(res, err)) return;
  if (err instanceof WorkspaceMemoryWriteTimeoutError) {
    writeStderrLine(
      `qwen serve: ${route} timeout — file lock at ` +
        `${err.filePath} did not acquire within ${err.timeoutMs}ms ` +
        `(stalled FS / OneDrive / NFS)`,
    );
    const debug = isServeDebugMode();
    res.status(500).json({
      error: debug
        ? err.message
        : 'Workspace memory write timed out waiting for the per-file lock. Retry or restart the daemon.',
      code: 'memory_write_timeout',
      scope,
      mode,
      timeoutMs: err.timeoutMs,
      ...(debug ? { filePath: err.filePath } : {}),
    });
    return;
  }
  if (err instanceof WorkspaceMemoryFileTooLargeError) {
    writeStderrLine(
      `qwen serve: ${route} refused — existing file ` +
        `${err.filePath} is ${err.bytes} bytes (cap ${err.limit})`,
    );
    const debug = isServeDebugMode();
    res.status(413).json({
      error: debug
        ? err.message
        : 'Existing memory file exceeds the safe-append cap. Trim the file or POST with mode=replace.',
      code: 'memory_file_too_large',
      scope,
      mode,
      ...(debug ? { filePath: err.filePath } : {}),
      bytes: err.bytes,
      limit: err.limit,
    });
    return;
  }
  writeStderrLine(
    `qwen serve: ${route} failed (scope=${scope} mode=${mode}): ${
      err instanceof Error ? (err.stack ?? err.message) : String(err)
    }`,
  );
  const osCode =
    err && typeof err === 'object' && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
  const debug = isServeDebugMode();
  res.status(500).json({
    error: 'Failed to write workspace memory',
    code: 'file_error',
    scope,
    mode,
    ...(typeof osCode === 'string' ? { osCode } : {}),
    ...(debug
      ? {
          errorMessage: err instanceof Error ? err.message : String(err),
        }
      : {}),
  });
}

/** Mount the two memory routes on the supplied Express app. （渡された Express アプリに 2 つのメモリルートを登録する） */
export function mountWorkspaceMemoryRoutes(
  app: Application,
  deps: WorkspaceMemoryRouteDeps,
): void {
  app.get('/workspace/memory', async (req, res) => {
    const assertGenerationOpen = captureOpenGeneration(deps, res);
    if (!assertGenerationOpen) return;
    if (!requireTrustedWorkspace(deps, res)) return;
    try {
      const collectStatus = deps.collectStatus ?? collectWorkspaceMemoryStatus;
      const status = await collectStatus(deps.boundWorkspace, {
        includeContent: req.query['content'] === 'true',
      });
      assertGenerationOpen();
      res.status(200).json(status);
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      // Per-file stat failures are caught inside
      // `collectWorkspaceMemoryStatus` and surfaced in-band via
      // `errors[]` with `errorKind: 'stat_failed'`. The outer catch
      // here only fires on programmer error (an upstream helper
      // throws unexpectedly). Return 500 — a 200-with-errors response
      // for a complete-discovery failure would silently look healthy
      // to status dashboards counting non-2xx as failures, which is
      // exactly the silent-failure mode PR 12's read-only routes
      // avoided by routing bridge errors through `sendBridgeError`.
      //
      // 日本語
      // ファイル単位の stat 失敗は `collectWorkspaceMemoryStatus` の内部で捕捉され、
      // `errorKind: 'stat_failed'` 付きで `errors[]` の中に（レスポンス本文内で）報告される。
      // この外側の catch が発火するのはプログラミングエラー（上流ヘルパーが想定外に例外を投げた）の場合だけ。
      // その場合は 500 を返す。探索全体の失敗に対して「200 + errors」を返すと、2xx 以外を失敗として数える
      // ステータスダッシュボードからは正常に見えてしまう。これはまさに、PR 12 の読み取り専用ルートが
      // ブリッジのエラーを `sendBridgeError` 経由にすることで避けた「静かな失敗」のパターンである。
      writeStderrLine(
        `qwen serve: GET /workspace/memory failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to discover workspace memory',
        code: 'memory_discovery_failed',
      });
    }
  });

  // 【補足】POST の処理順: 世代確認 → 信頼確認 → scope / mode / content の入力検証（不正なら 400）
  // → クライアント ID 検証 → writeWorkspaceContextFile で書き込み → 実際に変化した場合のみ SSE 配信 → 200 応答。
  // mode 省略時は 'append'（追記）。content は UTF-8 バイト数で上限を判定する（文字数ではない）。
  app.post(
    '/workspace/memory',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureOpenGeneration(deps, res);
      if (!assertGenerationOpen) return;
      if (!requireTrustedWorkspace(deps, res)) return;
      const body = deps.safeBody(req);

      const scope = body['scope'];
      if (scope !== 'workspace' && scope !== 'global') {
        res.status(400).json({
          error: '`scope` must be "workspace" or "global"',
          code: 'invalid_scope',
        });
        return;
      }

      const modeRaw = body['mode'];
      if (
        modeRaw !== undefined &&
        modeRaw !== 'append' &&
        modeRaw !== 'replace'
      ) {
        res.status(400).json({
          error: '`mode` must be "append", "replace", or omitted',
          code: 'invalid_mode',
        });
        return;
      }
      const mode: 'append' | 'replace' =
        modeRaw === 'replace' ? 'replace' : 'append';

      const content = body['content'];
      if (typeof content !== 'string') {
        res.status(400).json({
          error: '`content` must be a string',
          code: 'invalid_content',
        });
        return;
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_MEMORY_CONTENT_BYTES) {
        res.status(400).json({
          error: `\`content\` exceeds the ${MAX_MEMORY_CONTENT_BYTES}-byte limit`,
          code: 'content_too_large',
        });
        return;
      }

      const clientId = deps.parseClientId(req, res);
      if (clientId === null) return;
      let originatorClientId: string | undefined;
      if (clientId !== undefined) {
        // Mirror the workspace-agents.ts `resolveOriginatorClientId`
        // posture: validate against `bridge.knownClientIds()`, send
        // 400 directly, return `null` so the caller short-circuits.
        // Previously this branch threw `InvalidClientIdError` and
        // caught it locally — wenshao round-6 flagged the
        // throw-vs-direct-400 inconsistency between the two route
        // files. Aligning the call sites now removes the surface
        // divergence; the deeper DRY refactor (one shared helper
        // module) still lands in the cross-Wave-4 sweep with PR
        // 17/19/20/21.
        //
        // 日本語
        // workspace-agents.ts の `resolveOriginatorClientId` の方針にそろえる: `bridge.knownClientIds()` で検証し、
        // 直接 400 を送り、`null` を返して呼び出し元が処理を打ち切れるようにする。
        // 以前はこの分岐で `InvalidClientIdError` を投げてその場で捕捉していたが、レビュー（wenshao 6 回目）で
        // 2 つのルートファイル間の「例外を投げる vs 直接 400」の不一致を指摘された。呼び出し箇所を揃えたことで
        // 表面上の差異はなくなった。より深い DRY 化（共有ヘルパーモジュールへの集約）は、
        // PR 17/19/20/21 とともに Wave 4 横断の整理で行う予定。
        // 【補足】originatorClientId は SSE イベントに付与され、送信元クライアントが自分の変更通知を
        // 識別できるようにするためのもの（【推測】自分が起こした変更の通知を重複表示しないためなど）。
        const known = deps.bridge.knownClientIds();
        if (!known.has(clientId)) {
          res.status(400).json({
            error: `Client id "${clientId}" is not registered for this workspace`,
            code: 'invalid_client_id',
            clientId,
          });
          return;
        }
        originatorClientId = clientId;
      }

      try {
        const result = await writeWorkspaceContextFile({
          scope,
          mode,
          content,
          projectRoot: deps.boundWorkspace,
          assertCanCommit: assertGenerationOpen,
        });
        assertGenerationOpen?.();
        const responseBody = {
          ok: true as const,
          filePath: result.filePath,
          bytesWritten: result.bytesWritten,
          mode,
          changed: result.changed,
        };
        // Only fan out a `memory_changed` event when the helper
        // actually mutated the file. Whitespace-only appends short-
        // circuit upstream (writeContextFile.ts) and would otherwise
        // emit a misleading "memory just changed" toast across every
        // SSE subscriber for a request that did nothing.
        //
        // 日本語
        // ヘルパーが実際にファイルを変更したときだけ `memory_changed` イベントを配信する。
        // 空白だけの追記は上流（writeContextFile.ts）で早期リターンされるため、そうしないと何もしなかった
        // リクエストに対して全 SSE 購読者へ「メモリが変更された」という誤解を招くトーストが出てしまう。
        if (result.changed) {
          deps.bridge.publishWorkspaceEvent({
            type: 'memory_changed',
            data: {
              scope,
              filePath: result.filePath,
              mode,
              bytesWritten: result.bytesWritten,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        res.status(200).json(responseBody);
      } catch (err) {
        sendWorkspaceMemoryWriteError(res, err, {
          route: 'POST /workspace/memory',
          scope,
          mode,
        });
      }
    },
  );
}

// 【補足】ワークスペースを URL パラメータで指定する版（/workspaces/:workspace/memory）。
// WorkspaceRegistry からランタイム（ワークスペースごとのブリッジ・世代ガード等）を解決して使う。
// 上の bound 版との違い: scope は 'workspace' のみ許可（グローバルの ~/.qwen は特定ワークスペースに属さないため 400）。
// `Omit<T, K>` は T から K のプロパティを除いた型（Java には無い型演算）。bridge / boundWorkspace はランタイムから得るため除外している。
export function mountWorkspaceQualifiedMemoryRoutes(
  app: Application,
  deps: Omit<WorkspaceMemoryRouteDeps, 'bridge' | 'boundWorkspace'> & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  app.get('/workspaces/:workspace/memory', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    try {
      const collectStatus = deps.collectStatus ?? collectWorkspaceMemoryStatus;
      const status = await collectStatus(runtime.workspaceCwd, {
        includeContent: req.query['content'] === 'true',
      });
      runtime.generationGuard?.assertOpen();
      res.status(200).json(status);
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/memory failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to discover workspace memory',
        code: 'memory_discovery_failed',
      });
    }
  });

  app.post(
    '/workspaces/:workspace/memory',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const assertGenerationOpen = () => runtime.generationGuard?.assertOpen();
      assertGenerationOpen();
      const body = deps.safeBody(req);
      if (body['scope'] !== 'workspace') {
        res.status(400).json({
          error:
            'workspace-qualified memory routes only support "workspace" scope',
          code: 'global_scope_not_supported_for_workspace_route',
        });
        return;
      }
      const modeRaw = body['mode'];
      if (
        modeRaw !== undefined &&
        modeRaw !== 'append' &&
        modeRaw !== 'replace'
      ) {
        res.status(400).json({
          error: '`mode` must be "append", "replace", or omitted',
          code: 'invalid_mode',
        });
        return;
      }
      const mode: 'append' | 'replace' =
        modeRaw === 'replace' ? 'replace' : 'append';
      const content = body['content'];
      if (typeof content !== 'string') {
        res.status(400).json({
          error: '`content` must be a string',
          code: 'invalid_content',
        });
        return;
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_MEMORY_CONTENT_BYTES) {
        res.status(400).json({
          error: `\`content\` exceeds the ${MAX_MEMORY_CONTENT_BYTES}-byte limit`,
          code: 'content_too_large',
        });
        return;
      }
      const clientId = deps.parseClientId(req, res);
      if (clientId === null) return;
      let originatorClientId: string | undefined;
      if (clientId !== undefined) {
        if (!runtime.bridge.knownClientIds().has(clientId)) {
          res.status(400).json({
            error: `Client id "${clientId}" is not registered for this workspace`,
            code: 'invalid_client_id',
            clientId,
          });
          return;
        }
        originatorClientId = clientId;
      }
      try {
        const result = await writeWorkspaceContextFile({
          scope: 'workspace',
          mode,
          content,
          projectRoot: runtime.workspaceCwd,
          assertCanCommit: assertGenerationOpen,
        });
        assertGenerationOpen();
        if (result.changed) {
          runtime.bridge.publishWorkspaceEvent({
            type: 'memory_changed',
            data: {
              scope: 'workspace',
              filePath: result.filePath,
              mode,
              bytesWritten: result.bytesWritten,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        res.status(200).json({
          ok: true,
          filePath: result.filePath,
          bytesWritten: result.bytesWritten,
          mode,
          changed: result.changed,
        });
      } catch (err) {
        sendWorkspaceMemoryWriteError(res, err, {
          route: 'POST /workspaces/:workspace/memory',
          scope: 'workspace',
          mode,
        });
      }
    },
  );
}

// 【補足】探索で見つかったメモリファイル 1 件分の内部表現。最後にワイヤ形式 ServeWorkspaceMemoryFile へ変換する。
interface DiscoveredFile {
  absolutePath: string;
  scope: ServeContextFileScope;
  bytes: number;
  content?: string;
  truncated?: boolean;
}

export interface CollectWorkspaceMemoryStatusOptions {
  /**
   * Read each discovered file's text, capped at the write route's
   * byte limit. A file that fails to read keeps its entry without
   * `content` and adds a cell to `errors[]`. `content` is also
   * omitted, without an error cell and with `truncated: true`, when the
   * on-disk bytes are not valid BOM-free UTF-8 or a concurrent write
   * invalidates the read snapshot. Retrying unchanged bytes cannot repair
   * an encoding issue; a lossy decode is never served as replaceable text.
   *
   * 日本語
   * 見つかった各ファイルの本文を、書き込みルートのバイト上限までで読み込む。読み込みに失敗したファイルは
   * `content` 無しでエントリを残し、`errors[]` に 1 件追加する。また、ディスク上のバイト列が BOM 無しの
   * 正しい UTF-8 でない場合や、並行書き込みで読み取りスナップショットが無効になった場合も、エラー項目は追加せず
   * `truncated: true` を付けて `content` を省略する。同じバイト列で再試行してもエンコーディングの問題は直らない。
   * 情報が欠落したデコード結果を、置き換え可能なテキストとして返すことは決してしない。
   */
  includeContent?: boolean;
}

/**
 * Filesystem-only discovery of explicit `QWEN.md` / `AGENTS.md`
 * files reachable from the daemon's bound workspace plus the user's
 * `~/.qwen/` global directory.
 *
 * Discovers the bound-workspace-root file(s) (no parent-directory
 * walk in this version) plus the global dir. `walkWorkspaceForMemory`
 * keeps a guarded upward-walk loop body for a future hierarchical
 * mode but breaks after iteration 1 today; callers should treat the
 * surface as "workspace root + global". Auto-memory (the `MEMORY.md`
 * index + per-type files) is intentionally NOT included; that's PR
 * 16.5's responsibility per scope decision in issue #4175. Path-
 * based rules (`.qwen/rules/`) are also out of scope for v1.
 *
 * 日本語
 * デーモンに紐づいたワークスペースと、ユーザーの `~/.qwen/` グローバルディレクトリから到達できる
 * 明示的な `QWEN.md` / `AGENTS.md` ファイルを、ファイルシステムのみで探索する。
 *
 * 紐づいたワークスペースのルートにあるファイル（このバージョンでは親ディレクトリへの遡りは無し）と、
 * グローバルディレクトリを探索する。`walkWorkspaceForMemory` は将来の階層モードのために
 * ガード付きの上方向探索ループを残しているが、現在は 1 回目で抜ける。呼び出し側は対象範囲を
 * 「ワークスペースルート + グローバル」として扱うこと。自動メモリ（`MEMORY.md` のインデックスと種類別ファイル）は
 * 意図的に含めない。issue #4175 のスコープ決定により、それは PR 16.5 の担当。パスベースのルール
 * （`.qwen/rules/`）も v1 の対象外。
 * 【補足】処理の流れ:
 *   1. getAllMemoryFilenames() で対象ファイル名（設定で変更可能）を取得。
 *   2. ワークスペースルートとグローバルディレクトリで各ファイル名を stat し、存在すれば files に追加。
 *      ENOENT（無い）は正常扱い、それ以外の stat 失敗は errors に積む。
 *   3. ファイルもエラーも無ければ idle 状態（initialized: false）を返す。
 *   4. includeContent なら readMemoryFileContent で本文を読み込む。
 *   5. ワイヤ形式（ServeWorkspaceMemoryStatus）に変換して返す。
 * 【補足】【注意: 実装との差異】上の英語文は `walkWorkspaceForMemory` が「上方向探索ループを残している」と述べているが、
 * 現在の walkWorkspaceForMemory の実装（とその JSDoc）にはループは無く、ルート直下のファイル名を stat するだけである。
 */
export async function collectWorkspaceMemoryStatus(
  boundWorkspace: string,
  options: CollectWorkspaceMemoryStatusOptions = {},
): Promise<ServeWorkspaceMemoryStatus> {
  const filenames = new Set(getAllMemoryFilenames());
  const files: DiscoveredFile[] = [];
  const errors: ServeWorkspaceMemoryStatus['errors'] = [];

  const workspaceFiles = await walkWorkspaceForMemory(
    boundWorkspace,
    filenames,
    errors,
  );
  files.push(...workspaceFiles);

  const globalDir = Storage.getGlobalQwenDir();
  for (const filename of filenames) {
    const candidate = path.join(globalDir, filename);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        files.push({
          absolutePath: candidate,
          scope: 'global',
          bytes: stat.size,
        });
      }
    } catch (err) {
      if (!isEnoent(err)) {
        errors.push({
          kind: 'memory_file',
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          errorKind: 'stat_failed',
          hint: candidate,
        });
      }
    }
  }

  if (files.length === 0 && errors.length === 0) {
    return createIdleWorkspaceMemoryStatus(boundWorkspace);
  }

  if (options.includeContent) {
    for (const file of files) {
      try {
        Object.assign(
          file,
          await readMemoryFileContent(
            file.absolutePath,
            file.bytes,
            file.scope === 'workspace' ? boundWorkspace : globalDir,
          ),
        );
      } catch (err) {
        errors.push({
          kind: 'memory_file',
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          hint: file.absolutePath,
        });
      }
    }
  }

  const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0);
  const result: ServeWorkspaceMemoryStatus = {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd: boundWorkspace,
    initialized: true,
    files: files.map(
      (f): ServeWorkspaceMemoryFile => ({
        kind: 'memory_file',
        path: f.absolutePath,
        scope: f.scope,
        bytes: f.bytes,
        ...(f.content !== undefined ? { content: f.content } : {}),
        ...(f.truncated ? { truncated: true } : {}),
      }),
    ),
    totalBytes,
    fileCount: files.length,
    ruleCount: 0,
  };
  if (errors.length > 0) result.errors = errors;
  return result;
}

/**
 * Stat each known memory filename (`QWEN.md`, `AGENTS.md`) at the
 * bound workspace root and return the matches. v1 does not walk
 * parent directories — that's reserved for PR 16.5's hierarchical
 * mode, which will replace this helper with a real upward walk
 * (originally drafted in this file but removed at glm-5.1's review
 * because the loop body was reachable only on its first iteration
 * via `if (cursor === start) break`, making the cap and `seen` set
 * dead code that confused reviewers). When PR 16.5 lifts the cap,
 * the new implementation lands as a fresh upward walk rather than
 * "uncomment lines".
 *
 * 日本語
 * 紐づいたワークスペースのルートで、既知のメモリファイル名（`QWEN.md`、`AGENTS.md`）をそれぞれ stat し、
 * 一致したものを返す。v1 は親ディレクトリを遡らない。それは PR 16.5 の階層モードのために予約されており、
 * そこでこのヘルパーは本物の上方向探索に置き換えられる（当初はこのファイルに下書きされていたが、
 * `if (cursor === start) break` によってループ本体が最初の 1 回しか実行されず、上限値や `seen` セットが
 * レビュアーを混乱させるデッドコードになっていたため、glm-5.1 のレビューで削除された）。
 * PR 16.5 で上限が外れるときは、「コメントアウトを戻す」のではなく新しい上方向探索として実装される。
 * 【補足】見つからない（ENOENT）は正常扱い、それ以外の stat 失敗は errors 配列（呼び出し元と共有）に追記する。
 */
async function walkWorkspaceForMemory(
  start: string,
  filenames: ReadonlySet<string>,
  errors: NonNullable<ServeWorkspaceMemoryStatus['errors']>,
): Promise<DiscoveredFile[]> {
  const out: DiscoveredFile[] = [];
  for (const filename of filenames) {
    const candidate = path.join(start, filename);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        out.push({
          absolutePath: candidate,
          scope: 'workspace',
          bytes: stat.size,
        });
      }
    } catch (err) {
      if (!isEnoent(err)) {
        errors.push({
          kind: 'memory_file',
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          errorKind: 'stat_failed',
          hint: candidate,
        });
      }
    }
  }
  return out;
}

/**
 * Read one memory file for the `?content=true` response. The web-shell
 * memory panel treats any non-`truncated` `content` as the file's full
 * text and may `mode:'replace'` the file from it (an unconditional
 * `fs.writeFile` with no backup), so this read must be lossless or
 * honest — never serve bytes the panel could mistake for the original:
 *
 * - Resolve within the file's own scope and bind the bounded read to one
 *   regular-file descriptor. A changed path, size, or modification time
 *   makes the snapshot unsafe to replace: flag `truncated` and omit text.
 * - Bytes that are not valid BOM-free UTF-8 (GBK, Shift_JIS, UTF-16 from
 *   PowerShell `>` redirection, BOM'd UTF-8) cannot round-trip through
 *   a replace write: omit `content` and flag `truncated` so the panel
 *   stays read-only, even when the file is below the content-size cap.
 *
 * 日本語
 * `?content=true` のレスポンス用にメモリファイルを 1 つ読み込む。web-shell のメモリパネルは
 * `truncated` でない `content` をファイルの全文として扱い、それを元に `mode:'replace'` でファイルを
 * 置き換えることがある（バックアップ無しの無条件な `fs.writeFile`）。そのためこの読み込みは
 * 「欠落なし」か「正直（読めなかったと伝える）」のどちらかでなければならず、パネルが元の内容と
 * 誤認しうるバイト列は決して返さない:
 *
 * - ファイル自身のスコープ内でパスを解決し、上限付きの読み込みを 1 つの通常ファイルのファイルディスクリプタに
 *   束縛する。パス・サイズ・更新時刻のいずれかが変わったら、そのスナップショットは置き換えに使うには危険なので、
 *   `truncated` を立てて本文を省略する。
 * - BOM 無しの正しい UTF-8 でないバイト列（GBK、Shift_JIS、PowerShell の `>` リダイレクトで生じる UTF-16、
 *   BOM 付き UTF-8）は、置き換え書き込みで元どおりに往復できない: ファイルが本文サイズ上限未満であっても
 *   `content` を省略して `truncated` を立て、パネルを読み取り専用のままにする。
 * 【補足】TOCTOU（確認時と使用時の間にファイルがすり替わる競合）対策の手順:
 *   1. resolveWithinWorkspace でスコープ外（シンボリックリンク経由の脱出など）を拒否し、lstat で通常ファイルか確認。
 *   2. openNoFollow（シンボリックリンクを辿らない open）で開き、fstat の dev/ino（デバイス番号/inode 番号）と
 *      サイズが（dev/ino は lstat 時、サイズは探索時の expectedBytes と）一致するか確認。不一致なら truncated: true を返す。
 *   3. 上限 + 1 バイトまで読み込む（+1 は上限超過の検出用）。
 *   4. 読み込み後に再度 fstat と、パスの再解決＋lstat を行い、パス・dev/ino・サイズ・更新時刻（mtime）が
 *      変わっていないことを確認（変わっていれば truncated: true）。
 *   5. BOM があれば truncated: true を返し、TextDecoder の fatal: true（不正なバイト列で例外→truncated: true）で
 *      厳密に UTF-8 デコードする。
 *      上限で切った場合は stream: true にして、末尾で分断されたマルチバイト文字をエラーにしない。
 */
async function readMemoryFileContent(
  filePath: string,
  expectedBytes: number,
  scopeRoot: string,
): Promise<{ content?: string; truncated?: boolean }> {
  const resolved = await resolveWithinWorkspace(filePath, scopeRoot, 'read');
  const before = await fs.lstat(resolved);
  if (!before.isFile()) {
    throw new FsError('parse_error', `path is not a regular file: ${filePath}`);
  }
  const handle = await openNoFollow(resolved);
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== expectedBytes
    ) {
      return { truncated: true };
    }
    const buffer = Buffer.alloc(
      Math.min(opened.size, MAX_MEMORY_CONTENT_BYTES + 1),
    );
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    const after = await handle.stat();
    const current = await resolveWithinWorkspace(filePath, scopeRoot, 'read');
    const currentStat = await fs.lstat(current);
    if (
      bytesRead !== buffer.length ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      current !== resolved ||
      currentStat.dev !== opened.dev ||
      currentStat.ino !== opened.ino ||
      currentStat.size !== opened.size ||
      currentStat.mtimeMs !== opened.mtimeMs
    ) {
      return { truncated: true };
    }
    const truncated = opened.size > MAX_MEMORY_CONTENT_BYTES;
    const slice = buffer.subarray(0, MAX_MEMORY_CONTENT_BYTES);
    if (detectBOM(slice)) return { truncated: true };
    try {
      return {
        content: new TextDecoder('utf-8', { fatal: true }).decode(slice, {
          stream: truncated,
        }),
        truncated,
      };
    } catch {
      return { truncated: true };
    }
  } finally {
    await handle.close();
  }
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === 'ENOENT'
  );
}
