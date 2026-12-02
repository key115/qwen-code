/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンのワークスペース「書き込み系」
// ファイルルートを Express に登録する。
//   - POST /file/write（新規作成 / 置換）、POST /file/edit（文字列置換による編集）
//   - POST /workspaces/:workspace/{file/delete, directory/delete, directory/create,
//     file/write, file/edit}（ワークスペース修飾付き。信頼済みワークスペースのみ）
//   - POST /file/upload と /workspaces/:workspace/file/upload（バイナリアップロード。
//     同名ファイルは上書きせず `name (1).ext` のように自動採番）
// すべて `deps.mutate({ strict: true })`（packages/cli/src/serve/auth.ts の
// createMutationGate）を通すため、運用者権限（Bearer トークン等）が必要。
// 実ファイル操作・パス検証は `../fs/index.js` の WorkspaceFileSystem に委譲し、
// エラー封筒・ヘッダーは workspace-file-read.ts の sendFsError/applyReadHeaders を共有する。
// 登録は packages/cli/src/serve/server.ts の createServeApp() から行われる。

import * as path from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import express from 'express';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  MAX_UPLOAD_BYTES,
  FsError,
  hasSuspiciousPathPattern,
  isContentHash,
  isFsError,
  type ContentHash,
  type ResolvedPath,
  type WorkspaceFileSystem,
  type WorkspaceFileSystemFactory,
  type WriteMode,
} from '../fs/index.js';
import {
  applyReadHeaders,
  sendFsError,
  workspaceRelative,
} from './workspace-file-read.js';
import {
  getWorkspaceRouteContext,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  setWorkspaceRouteContext,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】server.ts から注入される依存。
//   - bridge: ACP セッションブリッジ。登録済みクライアント ID の確認に使う（プライマリ用）。
//   - mutate: 変更系ルート用の認可ゲート（Express ミドルウェア）を作るファクトリ。
//   - parseClientId: X-Qwen-Client-Id ヘッダーの検証。null なら 400 送信済み。
//   - safeBody: req.body を安全な Record として取り出すヘルパー（server/request-helpers.ts）。
//     オブジェクト以外は空オブジェクトにし、`__proto__` 等のプロトタイプ汚染キーを除去する。
interface RegisterDeps {
  bridge: AcpSessionBridge;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
}

// 【補足】以下 getFsFactory / routeName は workspace-file-read.ts と同じ仕組み。
// 修飾付きルートならリクエストに付与されたルートコンテキストのランタイムを、
// そうでなければ app.locals のプライマリ用ファクトリを使う。
// getBridge も同様に、修飾付きならそのワークスペースのブリッジを返す。
function getFsFactory(
  req: Request,
  res: Response,
): WorkspaceFileSystemFactory | null {
  const context = getWorkspaceRouteContext(req);
  if (context) return context.runtime.routeFileSystemFactory;
  const factory = (req.app.locals as { fsFactory?: WorkspaceFileSystemFactory })
    .fsFactory;
  if (!factory) {
    applyReadHeaders(res);
    res.status(500).json({
      errorKind: 'internal_error',
      error: 'workspace filesystem factory is not configured',
      status: 500,
    });
    return null;
  }
  return factory;
}

function routeName(req: Request, legacyRoute: string): string {
  const context = getWorkspaceRouteContext(req);
  if (!context) return legacyRoute;
  return `${context.routePrefix}${legacyRoute.slice('POST '.length)}`;
}

function getBridge(req: Request, deps: RegisterDeps): AcpSessionBridge {
  return getWorkspaceRouteContext(req)?.runtime.bridge ?? deps.bridge;
}

// 【補足】400 parse_error 封筒を送り、常に null を返す。呼び出し側で
// `return sendParseError(...)` と書けば「検証失敗 = null」の規約にそのまま乗れる。
// _route 引数は未使用（先頭の `_` は未使用であることを示す慣習）。
//
// 以下の requireBodyString / optionalBoolean / optionalString / optionalLineEnding /
// requiredHash / optionalHash は、JSON ボディの各フィールド検証ヘルパー。
// 戻り値の規約: 値 = 正常、undefined = 省略（任意項目のみ）、null = 400 送信済み。
function sendParseError(res: Response, _route: string, error: string): null {
  applyReadHeaders(res);
  res.status(400).json({
    errorKind: 'parse_error',
    error,
    status: 400,
  });
  return null;
}

function requireBodyString(
  body: Record<string, unknown>,
  key: string,
  res: Response,
  route: string,
): string | null {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) {
    return sendParseError(res, route, `\`${key}\` must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(
  body: Record<string, unknown>,
  key: string,
  res: Response,
  route: string,
): boolean | undefined | null {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    return sendParseError(res, route, `\`${key}\` must be a boolean`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
  res: Response,
  route: string,
): string | undefined | null {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    return sendParseError(res, route, `\`${key}\` must be a non-empty string`);
  }
  return value;
}

function optionalLineEnding(
  body: Record<string, unknown>,
  res: Response,
  route: string,
): 'crlf' | 'lf' | undefined | null {
  const value = body['lineEnding'];
  if (value === undefined) return undefined;
  if (value !== 'crlf' && value !== 'lf') {
    return sendParseError(res, route, '`lineEnding` must be "lf" or "crlf"');
  }
  return value;
}

// 【補足】expectedHash は楽観的排他制御（optimistic concurrency control）用。
// クライアントが読み取り時に得た `sha256:<hex>` を送り、サーバー側の現在内容の
// ハッシュと一致しなければ書き込みを拒否する（他者の変更を黙って上書きしないため）。
// isContentHash は型ガードで、真なら value は ContentHash 型に絞り込まれる。
function requiredHash(
  body: Record<string, unknown>,
  res: Response,
  route: string,
): ContentHash | null {
  const value = body['expectedHash'];
  if (!isContentHash(value)) {
    return sendParseError(
      res,
      route,
      '`expectedHash` must match sha256:<64 lowercase hex chars>',
    );
  }
  return value;
}

function optionalHash(
  body: Record<string, unknown>,
  res: Response,
  route: string,
): ContentHash | undefined | null {
  const value = body['expectedHash'];
  if (value === undefined) return undefined;
  if (!isContentHash(value)) {
    return sendParseError(
      res,
      route,
      '`expectedHash` must match sha256:<64 lowercase hex chars>',
    );
  }
  return value;
}

// 【補足】ヘッダーで渡されたクライアント ID が、このワークスペースのブリッジに
// 登録済み（knownClientIds）かを確認する。未登録なら 400 invalid_client_id。
// 書き込みの「発信元クライアント」を監査・イベント通知に記録するため、
// 任意の ID を名乗れないようにしている【推測】。ID 省略時は undefined（匿名）で続行。
function resolveOriginatorClientId(
  clientId: string | undefined,
  deps: RegisterDeps,
  res: Response,
  req?: Request,
): string | undefined | null {
  if (clientId === undefined) return undefined;
  const bridge = req ? getBridge(req, deps) : deps.bridge;
  if (!bridge.knownClientIds().has(clientId)) {
    applyReadHeaders(res);
    res.status(400).json({
      error: `Client id "${clientId}" is not registered for this workspace`,
      code: 'invalid_client_id',
      clientId,
    });
    return null;
  }
  return clientId;
}

// 【補足】POST /file/write: テキストファイルをアトミックに書き込む。
//   - mode='create': 新規作成のみ（既存ファイルは上書きしない no-clobber）。expectedHash は任意。
//   - mode='replace': 既存ファイルの置換。expectedHash 必須（楽観ロック）。
// 新規作成時は 201、置換時は 200 を返す。bom / encoding / lineEnding で
// 書き出し形式を指定でき、省略時は fs 層の既定（既存ファイルの形式を維持等）に従う。
async function handlePostFileWrite(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'POST /file/write');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const body = deps.safeBody(req);
  const queryPath = requireBodyString(body, 'path', res, ROUTE);
  if (queryPath === null) return;
  const content = body['content'];
  if (typeof content !== 'string') {
    sendParseError(res, ROUTE, '`content` must be a string');
    return;
  }
  const rawMode = body['mode'];
  if (rawMode !== 'create' && rawMode !== 'replace') {
    sendParseError(res, ROUTE, '`mode` must be "create" or "replace"');
    return;
  }
  const mode: WriteMode = rawMode;
  const expectedHash =
    mode === 'replace'
      ? requiredHash(body, res, ROUTE)
      : optionalHash(body, res, ROUTE);
  if (expectedHash === null) return;
  const bom = optionalBoolean(body, 'bom', res, ROUTE);
  if (bom === null) return;
  const encoding = optionalString(body, 'encoding', res, ROUTE);
  if (encoding === null) return;
  const lineEnding = optionalLineEnding(body, res, ROUTE);
  if (lineEnding === null) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const originatorClientId = resolveOriginatorClientId(
    clientId,
    deps,
    res,
    req,
  );
  if (originatorClientId === null) return;
  const fs = factory.forRequest({
    originatorClientId,
    route: ROUTE,
  });
  try {
    let resolved: ResolvedPath;
    // 【補足】create の場合はまだ存在しないファイルなので、パス全体ではなく
    // 親ディレクトリだけを resolve する。その前に、ディレクトリ形のパス（末尾 `/`）、
    // NUL 文字、`.`/`..` の葉名、および（SSH ワークスペース以外で）怪しいパターンを拒否する。
    if (mode === 'create') {
      const basename = path.basename(queryPath);
      if (
        queryPath.includes('\0') ||
        queryPath.endsWith('/') ||
        queryPath.endsWith(path.sep) ||
        basename === '.' ||
        basename === '..'
      ) {
        throw new FsError('parse_error', '`path` must name a file');
      }
      if (!factory.sshWorkspace && hasSuspiciousPathPattern(queryPath)) {
        throw new FsError(
          'path_outside_workspace',
          'path contains a suspicious pattern',
        );
      }
      // Resolve only the parent so no-clobber checks see the requested leaf.
      // 親だけを解決し、上書き禁止（no-clobber）チェックが要求された葉（ファイル名）そのものを見られるようにする。
      const parent = await fs.resolve(path.dirname(queryPath), 'list');
      resolved = path.join(parent, basename) as ResolvedPath;
    } else {
      resolved = await fs.resolve(queryPath, 'write');
    }
    const out = await fs.writeTextAtomic(resolved, content, {
      mode,
      ...(expectedHash ? { expectedHash } : {}),
      ...(bom !== undefined ? { bom } : {}),
      ...(encoding !== undefined ? { encoding } : {}),
      ...(lineEnding !== undefined ? { lineEnding } : {}),
    });
    applyReadHeaders(res);
    res.status(out.created ? 201 : 200).json({
      kind: 'file_write',
      path: workspaceRelative(req, resolved),
      mode,
      created: out.created,
      sizeBytes: out.sizeBytes,
      hash: out.hash,
      encoding: out.meta.encoding ?? 'utf-8',
      bom: out.meta.bom === true,
      lineEnding: out.meta.lineEnding,
      matchedIgnore: out.meta.matchedIgnore ?? null,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

// 【補足】POST /file/edit: ファイル内の oldText を newText に 1 か所置換する
// （レスポンスの replacements は常に 1）。expectedHash 必須で、読み取り後に
// 他者が変更していれば拒否される。oldText が見つからない/複数ある場合の扱いは
// fs.editAtomic() 側の FsError に委ねる。
async function handlePostFileEdit(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'POST /file/edit');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const body = deps.safeBody(req);
  const queryPath = requireBodyString(body, 'path', res, ROUTE);
  if (queryPath === null) return;
  const oldText = body['oldText'];
  if (typeof oldText !== 'string') {
    sendParseError(res, ROUTE, '`oldText` must be a string');
    return;
  }
  const newText = body['newText'];
  if (typeof newText !== 'string') {
    sendParseError(res, ROUTE, '`newText` must be a string');
    return;
  }
  const expectedHash = requiredHash(body, res, ROUTE);
  if (expectedHash === null) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const originatorClientId = resolveOriginatorClientId(
    clientId,
    deps,
    res,
    req,
  );
  if (originatorClientId === null) return;
  const fs = factory.forRequest({
    originatorClientId,
    route: ROUTE,
  });
  try {
    const resolved = await fs.resolve(queryPath, 'edit');
    const out = await fs.editAtomic(resolved, oldText, newText, {
      expectedHash,
    });
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'file_edit',
      path: workspaceRelative(req, resolved),
      replacements: 1,
      sizeBytes: out.writtenBytes,
      hash: out.hash,
      encoding: out.meta?.encoding ?? 'utf-8',
      bom: out.meta?.bom === true,
      lineEnding: out.meta?.lineEnding ?? 'lf',
      matchedIgnore: out.meta?.matchedIgnore ?? null,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

async function handlePostFileDelete(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = 'POST /workspaces/:workspace/file/delete';
  // Deletion must use the resolved runtime, never the primary fallback.
  // 削除は必ず解決済みのランタイムを使い、プライマリへのフォールバックは決してしない。
  // 【補足】このハンドラーは修飾付きルートからしか登録されないので、ルートコンテキストは
  // 必ず存在する前提。`!` は非 null アサーション（TypeScript に「null ではない」と伝える）。
  const factory = getWorkspaceRouteContext(req)!.runtime.routeFileSystemFactory;
  const filePath = requireBodyString(deps.safeBody(req), 'path', res, ROUTE);
  if (filePath === null) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const originatorClientId = resolveOriginatorClientId(
    clientId,
    deps,
    res,
    req,
  );
  if (originatorClientId === null) return;
  const fs = factory.forRequest({ originatorClientId, route: ROUTE });
  try {
    if (!fs.deleteFile)
      throw new FsError(
        'parse_error',
        'File deletion is unavailable for this workspace',
        { status: 422 },
      );
    const deleted = await fs.deleteFile(filePath);
    applyReadHeaders(res);
    res.json({ kind: 'file_delete', path: workspaceRelative(req, deleted) });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

// 【補足】従来の非修飾ルート（write / edit のみ）を登録する。Express では
// app.post(path, ミドルウェア, ハンドラー) の順に実行され、mutate ゲートで
// 認可に失敗した場合はハンドラーまで到達しない。
export function registerWorkspaceFileWriteRoutes(
  app: Application,
  deps: RegisterDeps,
): void {
  app.post('/file/write', deps.mutate({ strict: true }), (req, res) =>
    handlePostFileWrite(req, res, deps),
  );
  app.post('/file/edit', deps.mutate({ strict: true }), (req, res) =>
    handlePostFileEdit(req, res, deps),
  );
}

export function registerWorkspaceQualifiedFileWriteRoutes(
  app: Application,
  deps: RegisterDeps & { workspaceRegistry: WorkspaceRegistry },
): void {
  // 【補足】修飾付きの書き込みルートを登録する。resolve() は読み取り版と違い、
  // requireTrustedWorkspaceRuntime() で「信頼済みワークスペース」であることも要求し、
  // 未信頼なら 403 を返す（未信頼フォルダへの書き込み・削除を防ぐセキュリティ境界）。
  // 削除・ディレクトリ作成はこの修飾付きルートにしか存在しない。
  const resolve = (req: Request, res: Response): boolean => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return false;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return false;
    setWorkspaceRouteContext(req, {
      runtime,
      routePrefix: 'POST /workspaces/:workspace',
    });
    return true;
  };
  app.post(
    '/workspaces/:workspace/file/delete',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (!resolve(req, res)) return;
      void handlePostFileDelete(req, res, deps);
    },
  );
  app.post(
    '/workspaces/:workspace/directory/delete',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (!resolve(req, res)) return;
      void handlePostDirectoryDelete(req, res, deps);
    },
  );
  app.post(
    '/workspaces/:workspace/directory/create',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (!resolve(req, res)) return;
      void handlePostDirectoryCreate(req, res, deps);
    },
  );
  app.post(
    '/workspaces/:workspace/file/write',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (!resolve(req, res)) return;
      void handlePostFileWrite(req, res, deps);
    },
  );
  app.post(
    '/workspaces/:workspace/file/edit',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (!resolve(req, res)) return;
      void handlePostFileEdit(req, res, deps);
    },
  );
}

// 【補足】POST /workspaces/:workspace/directory/delete: ディレクトリを削除する。
// SSH ワークスペースや deleteDirectory を実装しない fs では 422 で「未対応」を返す。
// `fs?.deleteDirectory` はオプショナルチェーンで、fs が undefined でも例外にならない。
async function handlePostDirectoryDelete(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = 'POST /workspaces/:workspace/directory/delete';
  const directoryPath = requireBodyString(
    deps.safeBody(req),
    'path',
    res,
    ROUTE,
  );
  if (directoryPath === null) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const originatorClientId = resolveOriginatorClientId(
    clientId,
    deps,
    res,
    req,
  );
  if (originatorClientId === null) return;
  try {
    const context = getWorkspaceRouteContext(req);
    if (!context)
      throw new FsError(
        'internal_error',
        'Directory deletion requires a workspace owner',
      );
    const factory = context.runtime.routeFileSystemFactory;
    const fs = factory.sshWorkspace
      ? undefined
      : factory.forRequest({ originatorClientId, route: ROUTE });
    if (!fs?.deleteDirectory) {
      throw new FsError('parse_error', 'Directory deletion is not supported', {
        status: 422,
      });
    }
    const deleted = await fs.deleteDirectory(directoryPath);
    applyReadHeaders(res);
    res.json({
      kind: 'directory_delete',
      path: workspaceRelative(req, deleted),
    });
  } catch (error) {
    sendFsError(res, error, ROUTE);
  }
}

// 【補足】POST /workspaces/:workspace/directory/create: ディレクトリを作成し 201 を返す。
// SSH ワークスペースや createDirectory 未実装の fs では 422。
async function handlePostDirectoryCreate(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = 'POST /workspaces/:workspace/directory/create';
  const queryPath = requireBodyString(deps.safeBody(req), 'path', res, ROUTE);
  if (queryPath === null) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const originatorClientId = resolveOriginatorClientId(
    clientId,
    deps,
    res,
    req,
  );
  if (originatorClientId === null) return;
  try {
    const context = getWorkspaceRouteContext(req);
    if (!context) {
      throw new FsError(
        'internal_error',
        'Directory creation requires a workspace owner',
      );
    }
    const factory = context.runtime.routeFileSystemFactory;
    if (factory.sshWorkspace) {
      throw new FsError('parse_error', 'Directory creation is not supported', {
        status: 422,
      });
    }
    const fs = factory.forRequest({ originatorClientId, route: ROUTE });
    if (!fs.createDirectory) {
      throw new FsError('parse_error', 'Directory creation is not supported', {
        status: 422,
      });
    }
    const created = await fs.createDirectory(queryPath);
    applyReadHeaders(res);
    res.status(201).json({
      kind: 'directory_create',
      path: workspaceRelative(req, created),
    });
  } catch (error) {
    sendFsError(res, error, ROUTE);
  }
}

// ---------------------------------------------------------------------------
// File upload (`POST /file/upload`)
//
// Binary ingress into the workspace. Uploads NEVER overwrite: an occupied
// name (file, directory, or in-workspace final-component symlink) is
// auto-numbered (`name (1).ext`, `name (2).ext`, ...). The fs layer only
// exposes a no-clobber byte create; the numbered-candidate policy lives here.
// ---------------------------------------------------------------------------
//
// 日本語
// ファイルアップロード（`POST /file/upload`）
//
// ワークスペースへのバイナリの取り込み口。アップロードは決して上書きしない:
// 名前が埋まっている場合（ファイル、ディレクトリ、またはワークスペース内を指す
// 最終要素のシンボリックリンク）は自動採番する（`name (1).ext`、`name (2).ext`、…）。
// fs 層が提供するのは「上書きしないバイト列の作成」だけで、番号付き候補の方針はここにある。
//
// 【補足】1 リクエストは次のミドルウェア連鎖で処理される（register*UploadRoutes 参照）:
//   1. mutate({ strict: true }) … 認可
//   2. fileUploadAdmission … ボディを読む前の検証（信頼・Content-Type・パス・サイズ・親ディレクトリ準備）
//   3. fileUploadConcurrencyGate … 同時アップロード数の制限（最大 4、超過は 429）
//   4. fileUploadBodyParser … express.raw でボディをバッファリング（上限 MAX_UPLOAD_BYTES）
//   5. handlePostFileUpload … 番号付き候補名で書き込みを試行
// ボディのバッファリング（メモリ消費）より前に安価な検証を済ませるのが設計意図。

// 【補足】同時アップロード数の上限 / ファイル名のバイト数上限（一般的なファイルシステムの
// 255 バイト制限）/ 自動採番を試す最大回数。
const MAX_CONCURRENT_UPLOADS = 4;
const MAX_UPLOAD_FILENAME_BYTES = 255;
const NUMBERED_CANDIDATE_CAP = 1000;
/**
 * Cap on the number of path components an upload may create recursively
 * (the missing parent directory is materialized by `mkdir -p` before the
 * body is buffered, so a single request must not be able to spin up an
 * unbounded directory tree ahead of the concurrency gate).
 *
 * 日本語
 * 1 回のアップロードで再帰的に作成できるパス要素数の上限。
 * （不足している親ディレクトリはボディをバッファリングする前に `mkdir -p` 相当で
 * 作られるため、同時実行ゲートより前の段階で 1 リクエストが無制限の
 * ディレクトリツリーを作り出せてはならない。）
 */
const MAX_UPLOAD_DIR_DEPTH = 64;

// 【補足】同時実行ゲートの「貸出（lease）」。handlerStarted は最終ハンドラーが
// 実行を開始したかどうか。開始前にレスポンスが終わった（エラー応答・切断）場合は
// ゲート側のイベントリスナーが枠を返却し、開始後はハンドラーの finally が返却する。
interface UploadGateLease {
  handlerStarted: boolean;
  release(): void;
}

// 【補足】WeakMap<Request, ...> はリクエストオブジェクトをキーにした付帯情報の置き場。
// キーが GC されると自動的にエントリも消えるのでメモリリークしにくい
// （Java の WeakHashMap に近い）。ミドルウェア間で状態を受け渡すのに使っている。
const uploadGateLeases = new WeakMap<Request, UploadGateLease>();

// 【補足】同時アップロード数を数える単純なセマフォ（非ブロッキング）。
// tryAcquire() は空きがあれば枠を確保して true、なければ即 false を返す（待機しない）。
// server.ts では 1 つのゲートを従来ルートと修飾付きルートで共有している。
export interface UploadConcurrencyGate {
  tryAcquire(): boolean;
  release(): void;
}

export function createUploadConcurrencyGate(
  max: number = MAX_CONCURRENT_UPLOADS,
): UploadConcurrencyGate {
  let active = 0;
  return {
    tryAcquire() {
      if (active >= max) return false;
      active += 1;
      return true;
    },
    release() {
      if (active > 0) active -= 1;
    },
  };
}

// 【補足】fileUploadAdmission で検証済みの情報。uploadAdmissions（WeakMap）経由で
// 最終ハンドラー handlePostFileUpload に引き渡される。
interface UploadAdmission {
  route: string;
  fs: WorkspaceFileSystem;
  basename: string;
  resolvedDir: ResolvedPath;
  /**
   * The literal request directory admission validated with
   * `fs.resolve(dir, 'write')`. Candidates are re-resolved from THIS string,
   * never from the canonicalized `resolvedDir`: resolution re-runs
   * `hasSuspiciousPathPattern` on its whole input, so canonical segments the
   * client never wrote — the workspace root's own path when it trips the
   * pattern check, or a symlinked parent whose TARGET name does
   * (`docs -> aux`) — would otherwise fail every upload into the directory.
   *
   * 日本語
   * 受け入れ判定（admission）で `fs.resolve(dir, 'write')` により検証した、
   * リクエストに書かれたままのディレクトリ文字列。候補名の再解決は正規化済みの
   * `resolvedDir` からではなく、必ずこの文字列から行う。解決処理は入力全体に対して
   * `hasSuspiciousPathPattern` を再実行するため、クライアントが書いていない
   * 正規化後のセグメント（パターン検査に引っかかるワークスペースルート自身のパスや、
   * リンク先の名前が引っかかるシンボリックリンクの親（`docs -> aux`）など）が
   * 含まれると、そのディレクトリへのアップロードがすべて失敗してしまう。
   * 【補足】`aux` は Windows の予約デバイス名の例。
   */
  queryDir: string;
}

const uploadAdmissions = new WeakMap<Request, UploadAdmission>();

function splitStemExtension(basename: string): { stem: string; ext: string } {
  // A leading dot (`.env`) is part of the stem, not an extension separator.
  // 先頭のドット（`.env`）は拡張子の区切りではなく語幹（stem）の一部として扱う。
  // 【補足】例: 'report.tar.gz' → { stem: 'report.tar', ext: '.gz' }、'.env' → { stem: '.env', ext: '' }。
  const lastDot = basename.lastIndexOf('.');
  if (lastDot <= 0) return { stem: basename, ext: '' };
  return { stem: basename.slice(0, lastDot), ext: basename.slice(lastDot) };
}

/**
 * Trim only the stem — on a Unicode code-point boundary — until
 * `stem + suffix + ext` fits `capBytes`. Never trims the extension and never
 * splits a UTF-8 sequence. Returns null when suffix + ext alone cannot fit.
 *
 * 日本語
 * `stem + suffix + ext` が `capBytes` に収まるまで、語幹（stem）だけを
 * Unicode コードポイント境界で末尾から削る。拡張子は決して削らず、UTF-8 の
 * バイト列を途中で分断することもない。suffix + ext だけで収まらない場合は null を返す。
 * 【補足】Array.from(stem) は文字列をコードポイント単位の配列に分解する
 * （サロゲートペアの絵文字などを 1 文字として扱える）。例: stem='資料', suffix=' (1)', ext='.pdf'。
 */
function fitFilenameToByteCap(
  stem: string,
  suffix: string,
  ext: string,
  capBytes: number,
): string | null {
  if (Buffer.byteLength(suffix + ext, 'utf-8') > capBytes) return null;
  let chars = Array.from(stem);
  while (Buffer.byteLength(chars.join('') + suffix + ext, 'utf-8') > capBytes) {
    if (chars.length === 0) return null;
    chars = chars.slice(0, -1);
  }
  return chars.join('') + suffix + ext;
}

function sendUploadTooLarge(res: Response): void {
  applyReadHeaders(res);
  res.status(413).json({
    errorKind: 'file_too_large',
    error: `Request body too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB)`,
    status: 413,
    maxBytes: MAX_UPLOAD_BYTES,
  });
}

// 【補足】同時実行ゲートのミドルウェア。枠が取れなければ 429 + Retry-After: 1。
// 枠を取れたら lease を登録し、レスポンスの 'finish'（送信完了）/'close'（切断）
// イベントで「ハンドラー開始前に終わった場合だけ」枠を返す。ハンドラー開始後は
// handlePostFileUpload の finally で lease.release() を呼ぶ。release() は released
// フラグで二重返却を防ぐ（冪等）。
function fileUploadConcurrencyGate(
  gate: UploadConcurrencyGate,
): RequestHandler {
  return (req, res, next) => {
    if (!gate.tryAcquire()) {
      applyReadHeaders(res);
      res.status(429).set('Retry-After', '1').json({
        errorKind: 'upload_busy',
        error: 'Too many uploads in progress',
        status: 429,
        retryAfterSeconds: 1,
      });
      return;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      gate.release();
      res.off('finish', releaseBeforeHandler);
      res.off('close', releaseBeforeHandler);
      uploadGateLeases.delete(req);
    };
    const releaseBeforeHandler = () => {
      if (!lease.handlerStarted) release();
    };
    const lease: UploadGateLease = { handlerStarted: false, release };
    uploadGateLeases.set(req, lease);
    res.once('finish', releaseBeforeHandler);
    res.once('close', releaseBeforeHandler);
    next();
  };
}

// `express.raw` rejects only when the buffered body EXCEEDS `limit`, so a body
// of exactly MAX_UPLOAD_BYTES passes and MAX_UPLOAD_BYTES+1 is rejected with
// the upload-specific 413 envelope below. Using MAX (not MAX+1) keeps both the
// parser and `writeBytesAtomic` on the same cap, so no body can slip past the
// parser and then surface a generic, `maxBytes`-less 413 from the fs layer.
//
// 日本語
// `express.raw` はバッファしたボディが `limit` を「超えた」ときだけ拒否するので、
// ちょうど MAX_UPLOAD_BYTES のボディは通り、MAX_UPLOAD_BYTES+1 は下のアップロード専用の
// 413 封筒で拒否される。（MAX+1 ではなく）MAX を使うことで、パーサーと `writeBytesAtomic`
// の上限が一致し、パーサーを通過したボディが fs 層から `maxBytes` 無しの汎用 413 として
// 表面化することがなくなる。
// 【補足】express.raw のエラーを捕まえて、413（大きすぎ）/415（エンコード付きボディ）を
// 独自の封筒に変換するラッパー。
export function fileUploadBodyParser(): RequestHandler {
  const raw = express.raw({
    type: 'application/octet-stream',
    limit: MAX_UPLOAD_BYTES,
    // The endpoint contract is raw octets: decoding a Content-Encoding would
    // publish bytes the client never sent (and hash/size of the decoded form).
    // エンドポイントの契約は「生のオクテット列」。Content-Encoding（gzip 等）を
    // 復号すると、クライアントが送っていないバイト列（と復号後のハッシュ・サイズ）を公開してしまう。
    inflate: false,
  });
  return (req, res, next) => {
    raw(req, res, (err?: unknown) => {
      if (err) {
        const status = (err as { status?: number }).status;
        if (status === 413) {
          sendUploadTooLarge(res);
          return;
        }
        if (status === 415) {
          applyReadHeaders(res);
          res.status(415).json({
            errorKind: 'unsupported_media_type',
            error: 'File uploads do not support encoded request bodies',
            status: 415,
          });
          return;
        }
        // A client aborting mid-body is routine for large uploads; the gate
        // slot is already released by the pre-handler response-close
        // listener, so the abort must not surface as an unhandled error.
        // 大きなアップロードではクライアントがボディ送信中に中断するのはよくあること。
        // ゲートの枠はハンドラー開始前の response 'close' リスナーで既に返却済みなので、
        // 中断を未処理エラーとして表に出してはならない。
        if ((err as { code?: string }).code === 'ECONNABORTED' || req.aborted) {
          return;
        }
        next(err);
        return;
      }
      next();
    });
  };
}

// 【補足】アップロードの受け入れ判定ミドルウェア（ボディを読む前に実行）。
// 手順:
//   1. 修飾付きならワークスペースのランタイム解決＋信頼チェック、従来ルートなら
//      isWorkspaceTrusted() が false のとき 403。
//   2. Content-Type が application/octet-stream 以外なら 415。
//   3. ?path の検証（ディレクトリ形・階層の深さ・NUL・怪しいファイル名・255 バイト超）。
//   4. Content-Length が上限超過なら（ボディを読まずに）413。
//   5. クライアント ID の検証、fs 生成、親ディレクトリを resolve（'write'）し、
//      無ければ再帰的に作成。ディレクトリでなければ 400。
//   6. 結果を uploadAdmissions に保存して next()。
// `void (async () => {...})()` は async の即時実行関数で、Promise は `void` で明示的に捨てる。
// 例外は Express の next(err) 経路に流さず、内側の try-catch で sendFsError により
// 統一のエラー封筒へ変換している。
function fileUploadAdmission(
  deps: RegisterDeps & { workspaceRegistry?: WorkspaceRegistry },
  opts: {
    qualified: boolean;
    isWorkspaceTrusted?: () => boolean;
  },
): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      const ROUTE = opts.qualified
        ? 'POST /workspaces/:workspace/file/upload'
        : 'POST /file/upload';
      try {
        if (opts.qualified) {
          const registry = deps.workspaceRegistry;
          if (!registry) {
            throw new Error('workspace registry is not configured');
          }
          const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
          if (!runtime) return;
          if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
          setWorkspaceRouteContext(req, {
            runtime,
            routePrefix: 'POST /workspaces/:workspace',
          });
        } else if (opts.isWorkspaceTrusted?.() === false) {
          applyReadHeaders(res);
          res.status(403).json({
            errorKind: 'untrusted_workspace',
            error: 'workspace is not trusted; write operations are forbidden',
            status: 403,
          });
          return;
        }

        const contentType = (req.headers['content-type'] ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (contentType !== 'application/octet-stream') {
          applyReadHeaders(res);
          res.status(415).json({
            errorKind: 'unsupported_media_type',
            error: 'File uploads require application/octet-stream',
            status: 415,
          });
          return;
        }

        const queryPath = req.query['path'];
        if (typeof queryPath !== 'string' || queryPath.length === 0) {
          sendParseError(res, ROUTE, '`path` query parameter is required');
          return;
        }
        const dir = path.dirname(queryPath);
        const basename = path.basename(queryPath);
        // `path.dirname`/`path.basename` silently normalize a trailing slash,
        // so a directory-shaped path must be rejected before they run.
        // `path.dirname`/`path.basename` は末尾のスラッシュを黙って正規化してしまうので、
        // ディレクトリ形のパスはそれらの結果を使う前に拒否しなければならない。
        if (
          queryPath.endsWith('/') ||
          basename.length === 0 ||
          basename === '.' ||
          basename === '..'
        ) {
          sendParseError(res, ROUTE, '`path` must name a file');
          return;
        }
        // The missing parent directory is created recursively before the
        // body is buffered; bound how much tree a single request may
        // materialize ahead of the concurrency gate.
        // 不足している親ディレクトリはボディをバッファする前に再帰的に作成されるので、
        // 同時実行ゲートより前に 1 リクエストが作れるツリーの量を制限する。
        if (dir.split('/').filter(Boolean).length > MAX_UPLOAD_DIR_DEPTH) {
          sendParseError(
            res,
            ROUTE,
            `directory path exceeds ${MAX_UPLOAD_DIR_DEPTH} components`,
          );
          return;
        }
        // Reject statically detectable bad names before taking a gate slot
        // and buffering the body; fs.resolve would throw on them anyway.
        // 静的に検出できる不正な名前は、ゲートの枠を取ってボディをバッファする前に拒否する。
        // どのみち fs.resolve でも例外になる。
        if (queryPath.includes('\0')) {
          sendParseError(res, ROUTE, 'path must not contain null bytes');
          return;
        }
        if (hasSuspiciousPathPattern(basename)) {
          sendParseError(res, ROUTE, 'filename contains a suspicious pattern');
          return;
        }
        if (Buffer.byteLength(basename, 'utf-8') > MAX_UPLOAD_FILENAME_BYTES) {
          sendParseError(
            res,
            ROUTE,
            `filename exceeds ${MAX_UPLOAD_FILENAME_BYTES} bytes`,
          );
          return;
        }

        const contentLength = req.headers['content-length'];
        if (contentLength !== undefined) {
          const declared = Number(contentLength);
          if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
            sendUploadTooLarge(res);
            return;
          }
        }

        const clientId = deps.parseClientId(req, res);
        if (clientId === null) return;
        const originatorClientId = resolveOriginatorClientId(
          clientId,
          deps,
          res,
          req,
        );
        if (originatorClientId === null) return;

        const factory = getFsFactory(req, res);
        if (!factory) return;
        const fs = factory.forRequest({
          originatorClientId,
          route: ROUTE,
        });

        const resolvedDir = await fs.resolve(dir, 'write');
        let dirStat;
        try {
          dirStat = await fs.stat(resolvedDir);
        } catch (err) {
          if (isFsError(err) && err.kind === 'path_not_found') {
            // The target directory may not exist yet (e.g. a configured
            // drop folder); create it, including missing parents.
            // 対象ディレクトリがまだ存在しないことがある（例: 設定済みの受け取り用フォルダ）。
            // 不足している親も含めて作成する。
            await fs.mkdir(resolvedDir, { recursive: true });
            dirStat = await fs.stat(resolvedDir);
          } else {
            throw err;
          }
        }
        if (dirStat.kind !== 'directory') {
          sendParseError(res, ROUTE, 'parent path is not a directory');
          return;
        }

        uploadAdmissions.set(req, {
          route: ROUTE,
          fs,
          basename,
          resolvedDir,
          queryDir: dir,
        });
        next();
      } catch (err) {
        sendFsError(
          res,
          err,
          opts.qualified
            ? 'POST /workspaces/:workspace/file/upload'
            : 'POST /file/upload',
        );
      }
    })();
  };
}

// 【補足】アップロードの最終ハンドラー。受け入れ判定の結果を取り出し、
// n=0（元の名前）, 1, 2, … の候補名で順に書き込みを試す:
//   - 候補を resolve した結果が単純結合パスと異なる → ワークスペース内シンボリックリンクが
//     その名前を占有しているので次の番号へ。
//   - ELOOP（シンボリックリンクの循環）→ 名前が埋まっているだけとみなして次へ。
//   - writeBytesAtomic が file_already_exists → 次へ（上書きしない）。
//   - 成功 → 201、上限 NUMBERED_CANDIDATE_CAP 回で空きが無ければ 409。
// finally で WeakMap のエントリ削除とゲート枠の返却を必ず行う。
async function handlePostFileUpload(
  req: Request,
  res: Response,
): Promise<void> {
  const admission = uploadAdmissions.get(req);
  if (!admission) {
    applyReadHeaders(res);
    res.status(500).json({
      errorKind: 'internal_error',
      error: 'upload admission context is missing',
      status: 500,
    });
    return;
  }
  const { route, fs, basename, resolvedDir, queryDir } = admission;
  const { stem, ext } = splitStemExtension(basename);
  const lease = uploadGateLeases.get(req);
  if (lease) lease.handlerStarted = true;
  try {
    // A client disconnect during the async admission window lets the body
    // parser continue with `req.body === undefined`; writing anyway would
    // publish a phantom 0-byte file nobody requested.
    // 非同期の受け入れ判定の間にクライアントが切断すると、ボディパーサーは
    // `req.body === undefined` のまま処理を続ける。それでも書き込むと、
    // 誰も要求していない 0 バイトの幽霊ファイルが公開されてしまう。
    if (req.aborted || res.closed) return;
    const body = req.body;
    const data =
      body === undefined || body === null ? Buffer.alloc(0) : (body as Buffer);
    for (let n = 0; n < NUMBERED_CANDIDATE_CAP; n++) {
      const candidateBasename =
        n === 0
          ? basename
          : fitFilenameToByteCap(
              stem,
              ` (${n})`,
              ext,
              MAX_UPLOAD_FILENAME_BYTES,
            );
      if (candidateBasename === null) {
        sendParseError(
          res,
          route,
          `filename cannot fit within ${MAX_UPLOAD_FILENAME_BYTES} bytes`,
        );
        return;
      }
      const candidateAbs = path.join(resolvedDir as string, candidateBasename);
      let resolved: ResolvedPath;
      try {
        resolved = await fs.resolve(
          path.join(queryDir, candidateBasename),
          'write',
        );
      } catch (err) {
        // A symlink CYCLE occupying the candidate (ELOOP) is merely an
        // occupied name — number on like the other occupied cases. Boundary
        // escapes and other resolution failures stop the loop.
        // 候補名をシンボリックリンクの「循環」（ELOOP）が占有しているのは、単に名前が
        // 埋まっているだけ — 他の占有ケースと同様に次の番号へ進む。境界外への脱出や
        // その他の解決失敗ではループを止める。
        if (
          isFsError(err) &&
          err.kind === 'symlink_escape' &&
          (err.cause as NodeJS.ErrnoException | undefined)?.code === 'ELOOP'
        ) {
          continue;
        }
        sendFsError(res, err, route);
        return;
      }
      if ((resolved as string) !== candidateAbs) {
        // An in-workspace symlink already occupies this name; number on.
        // ワークスペース内のシンボリックリンクがこの名前を既に占有している。次の番号へ。
        continue;
      }
      try {
        const out = await fs.writeBytesAtomic(resolved, data);
        applyReadHeaders(res);
        res.status(201).json({
          kind: 'file_upload',
          path: workspaceRelative(req, resolved as string),
          sizeBytes: out.sizeBytes,
          hash: out.hash,
        });
        return;
      } catch (err) {
        if (isFsError(err) && err.kind === 'file_already_exists') {
          continue;
        }
        sendFsError(res, err, route);
        return;
      }
    }
    applyReadHeaders(res);
    res.status(409).json({
      errorKind: 'file_already_exists',
      error: `could not allocate a free filename for "${basename}"`,
      status: 409,
    });
  } catch (err) {
    sendFsError(res, err, route);
  } finally {
    uploadAdmissions.delete(req);
    lease?.release();
  }
}

// 【補足】アップロードルート登録用の依存。従来ルートは isWorkspaceTrusted（プライマリの
// 信頼判定が権威的な場合のみ server.ts が渡す）、修飾付きルートは workspaceRegistry を持つ。
// どちらも同じ uploadGate インスタンスを共有する。
export interface FileUploadLegacyDeps extends RegisterDeps {
  uploadGate: UploadConcurrencyGate;
  isWorkspaceTrusted?: () => boolean;
}

export interface FileUploadQualifiedDeps extends RegisterDeps {
  uploadGate: UploadConcurrencyGate;
  workspaceRegistry: WorkspaceRegistry;
}

export function registerWorkspaceFileUploadRoutes(
  app: Application,
  deps: FileUploadLegacyDeps,
): void {
  app.post(
    '/file/upload',
    deps.mutate({ strict: true }),
    fileUploadAdmission(deps, {
      qualified: false,
      isWorkspaceTrusted: deps.isWorkspaceTrusted,
    }),
    fileUploadConcurrencyGate(deps.uploadGate),
    fileUploadBodyParser(),
    (req, res) => {
      void handlePostFileUpload(req, res);
    },
  );
}

export function registerWorkspaceQualifiedFileUploadRoutes(
  app: Application,
  deps: FileUploadQualifiedDeps,
): void {
  app.post(
    '/workspaces/:workspace/file/upload',
    deps.mutate({ strict: true }),
    fileUploadAdmission(deps, { qualified: true }),
    fileUploadConcurrencyGate(deps.uploadGate),
    fileUploadBodyParser(),
    (req, res) => {
      void handlePostFileUpload(req, res);
    },
  );
}
