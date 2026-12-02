/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  FileSystemCapability,
  ReadTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  CoreReadTextFileRequest,
  CoreWriteTextFileRequest,
  FileSystemService,
  ReadTextFileResponse,
} from '@qwen-code/qwen-code-core';
import {
  createDebugLogger,
  getErrorMessage,
  isSubpath,
} from '@qwen-code/qwen-code-core';
import { buildToolWriteOriginMeta } from '@qwen-code/qwen-code-core/toolWriteOrigin';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

// 【補足】このファイルの役割: ACP クライアント（IDE など）が提供するファイル読み書き機能
// （fs/read_text_file, fs/write_text_file）を、core の FileSystemService インターフェースとして
// 使えるようにするアダプター。クライアントが該当機能（capability）を持たない場合はローカルの
// FileSystemService（fallback）にそのまま委譲する。【推測】クライアント経由にすることで、エディタ側の
// 未保存バッファの内容を読める・書き込みをエディタに反映できる、といった利点がある。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts の setupFileSystem() で
// new AcpFileSystemService(...) を生成し config.setFileSystemService() に設定する。
// （packages/harness/cli/src/acp/acpServer.ts が使う同名クラスは同ディレクトリの fileSystemService.ts にある別実装。）

// 【補足】ACP の「リソースが見つからない」エラーコード（errorCodes.ts の RESOURCE_NOT_FOUND と同値）と、
// クライアントが返すエラー種別（errorKind）。ワークスペース外のパス・シンボリックリンクによる脱出で
// 読み取りを拒否された場合だけ、ローカル読み取りへのフォールバックを試みる。
const RESOURCE_NOT_FOUND_CODE = -32002;
const PATH_OUTSIDE_WORKSPACE_KIND = 'path_outside_workspace';
const SYMLINK_ESCAPE_KIND = 'symlink_escape';
const LOCAL_READ_FALLBACK_ERROR_KINDS = new Set([
  PATH_OUTSIDE_WORKSPACE_KIND,
  SYMLINK_ESCAPE_KIND,
]);
const debugLogger = createDebugLogger('ACP_FILE_SYSTEM');

// 【補足】localReadRoots: ローカル読み取りへのフォールバックを許すルートディレクトリの一覧。
// 配列そのものか、呼び出しのたびに一覧を返す関数のどちらでも渡せる（ユニオン型）。
interface AcpFileSystemServiceOptions {
  localReadRoots?: readonly string[] | (() => readonly string[]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】以下の get* ヘルパーは、RequestError（ACP の JSON-RPC エラー）や Node.js のエラー
// （code: 'ENOENT' など）から code / data / data.errorKind を型安全に取り出す。
function getErrorCode(error: unknown): unknown {
  if (error instanceof RequestError) {
    return error.code;
  }

  if (isRecord(error)) {
    return error['code'];
  }

  return undefined;
}

function getErrorData(error: unknown): Record<string, unknown> | undefined {
  const data = isRecord(error) ? error['data'] : undefined;
  return isRecord(data) ? data : undefined;
}

function getErrorKind(error: unknown): string | undefined {
  const data = getErrorData(error);
  if (data && typeof data['errorKind'] === 'string') {
    return data['errorKind'];
  }
  return undefined;
}

// 【補足】Error 以外の値が throw された場合でも Error オブジェクトに揃える（元の値は cause に保持）。
function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error;

  return new Error(getErrorMessage(error), {
    cause: error,
  });
}

// 【補足】ACP の RESOURCE_NOT_FOUND を、Node.js の fs と同じ形の ENOENT エラーに変換する。
// core 側のツールは `code === 'ENOENT'` で「ファイルが無い」を判定するため、形を合わせておく必要がある。
function createEnoentError(filePath: string): NodeJS.ErrnoException {
  const err = new Error(`File not found: ${filePath}`) as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  err.errno = -2;
  err.path = filePath;
  return err;
}

function isLocalReadFallbackErrorKind(errorKind: unknown): boolean {
  return (
    typeof errorKind === 'string' &&
    LOCAL_READ_FALLBACK_ERROR_KINDS.has(errorKind)
  );
}

// 【補足】パスを絶対パス化し、realpath でシンボリックリンクを解決した実パスを返す。
// 存在しない（ENOENT）場合やその他の失敗時は undefined（ENOENT 以外は警告ログを出す）。
async function resolveRealPath(value: string): Promise<string | undefined> {
  if (!value.trim()) return undefined;

  try {
    return await realpath(path.resolve(value));
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      debugLogger.warn('realpath failed during ACP local read fallback check', {
        path: value,
        error: getErrorMessage(error),
      });
    }
    return undefined;
  }
}

function toAcpReadTextFileRequest(
  params: CoreReadTextFileRequest,
  sessionId: string,
): ReadTextFileRequest {
  // `maxOutputBytes`, `signal`, and `stats` are core-local concerns that the
  // current ACP schema cannot represent. Keep this boundary explicit if the
  // schema grows.
  // 日本語
  // `maxOutputBytes`・`signal`・`stats` は core 内部だけの関心事で、現在の ACP スキーマでは表現できない。
  // スキーマが拡張されても、この境界は明示的に保つこと。
  // 【補足】core の行番号（line）は 0 始まり、ACP は 1 始まりなので +1 して変換している。
  const request: ReadTextFileRequest = {
    path: params.path,
    sessionId,
  };
  if (params._meta !== undefined) {
    request._meta = params._meta;
  }
  if (params.limit !== undefined) {
    request.limit = params.limit;
  }
  if (params.line != null) {
    request.line = params.line + 1;
  }
  return request;
}

// 【補足】ACP クライアント経由のファイルシステムサービス。capabilities はクライアントが初期化時に
// 申告した読み書き機能の有無、fallback はローカルディスクを直接扱う既存の FileSystemService。
export class AcpFileSystemService implements FileSystemService {
  constructor(
    private readonly connection: AgentSideConnection,
    private readonly sessionId: string,
    private readonly capabilities: FileSystemCapability,
    private readonly fallback: FileSystemService,
    private readonly options: AcpFileSystemServiceOptions = {},
  ) {}

  async readTextFile(
    params: CoreReadTextFileRequest,
  ): Promise<ReadTextFileResponse> {
    if (!this.capabilities.readTextFile) {
      return this.fallback.readTextFile(params);
    }

    // Everything below — including the localReadRoots retry in the catch — is
    // unreachable under `qwen serve`, which advertises this capability as
    // false. It guards only generic ACP hosts that keep delegation on. Do not
    // read the retry as a live backstop for daemon reads.
    // 日本語
    // 以下のすべて（catch 内の localReadRoots による再試行を含む）は `qwen serve` 配下では到達しない。
    // `qwen serve` はこの機能を false と申告するためである。これは委譲を有効にしたままの一般的な
    // ACP ホストのためだけの保護であり、この再試行をデーモンの読み取りに対する実働の安全網と読まないこと。
    // 【補足】エラー処理の流れ:
    // 1. RESOURCE_NOT_FOUND なら ENOENT エラーに変換して投げる。
    // 2. errorKind がワークスペース外/シンボリックリンク脱出なら、許可されたローカルルート配下の実パスに
    //    限ってローカル読み取りを試みる（ENOENT はそのまま、その他の失敗は両方のエラーを含めて投げる）。
    // 3. それ以外は Error に正規化して投げる。
    let response: ReadTextFileResponse;
    try {
      response = await this.connection.readTextFile(
        toAcpReadTextFileRequest(params, this.sessionId),
      );
    } catch (error) {
      const errorCode = getErrorCode(error);

      if (errorCode === RESOURCE_NOT_FOUND_CODE) {
        throw createEnoentError(params.path);
      }

      const errorKind = getErrorKind(error);
      const shouldTryLocalReadFallback =
        isLocalReadFallbackErrorKind(errorKind);
      const fallbackPath = shouldTryLocalReadFallback
        ? await this.getLocalReadFallbackPath(params.path)
        : undefined;
      if (shouldTryLocalReadFallback && !fallbackPath) {
        debugLogger.debug('Local read fallback skipped - no safe local path', {
          path: params.path,
          errorKind,
        });
      }
      if (shouldTryLocalReadFallback && fallbackPath) {
        debugLogger.debug('Falling back to local read after ACP error', {
          path: params.path,
          resolvedPath: fallbackPath,
          errorKind,
          error: getErrorMessage(error),
        });
        try {
          return await this.fallback.readTextFile({
            ...params,
            path: fallbackPath,
          });
        } catch (fallbackError) {
          if (getErrorCode(fallbackError) === 'ENOENT') {
            throw fallbackError;
          }

          debugLogger.warn('Local read fallback failed after ACP error', {
            path: params.path,
            resolvedPath: fallbackPath,
            errorKind,
            originalError: getErrorMessage(error),
            fallbackError: getErrorMessage(fallbackError),
          });
          throw new Error(
            `Local fallback read failed for ${params.path}: ${getErrorMessage(fallbackError)} (original ACP error: ${getErrorMessage(error)})`,
            { cause: { fallbackError, acpError: error } },
          );
        }
      }

      throw normalizeError(error);
    }

    return response;
  }

  async writeTextFile(
    params: CoreWriteTextFileRequest,
  ): Promise<WriteTextFileResponse> {
    if (!this.capabilities.writeTextFile) {
      return this.fallback.writeTextFile(params);
    }

    // 【補足】分割代入で toolWriteOrigin と _meta を取り除き、残り（path, content など）を wireParams に集める。
    // _meta.bom が真で内容が BOM（U+FEFF）で始まっていなければ BOM を付け足して書き込む。
    // toolWriteOrigin（どのツールによる書き込みか）は buildToolWriteOriginMeta() で _meta に詰め直して送る。
    const { toolWriteOrigin, _meta: requestMeta, ...wireParams } = params;
    const finalContent =
      requestMeta?.['bom'] && params.content.charCodeAt(0) !== 0xfeff
        ? '\uFEFF' + params.content
        : params.content;
    const wireMeta = buildToolWriteOriginMeta(requestMeta, toolWriteOrigin);

    try {
      await this.connection.writeTextFile({
        ...wireParams,
        content: finalContent,
        ...(wireMeta !== undefined ? { _meta: wireMeta } : {}),
        sessionId: this.sessionId,
      });
    } catch (error) {
      if (getErrorCode(error) === RESOURCE_NOT_FOUND_CODE) {
        throw createEnoentError(params.path);
      }
      throw normalizeError(error);
    }

    return { _meta: params._meta };
  }

  findFiles(fileName: string, searchPaths: readonly string[]): string[] {
    return this.fallback.findFiles(fileName, searchPaths);
  }

  // 【補足】設定されたローカル読み取りルートを（関数なら呼び出して）取得し、実パスに解決する。
  // 解決できなかったものは除外する。`(root): root is string` は filter で undefined を除いたことを型に反映させる型ガード。
  private async getResolvedLocalReadRoots(): Promise<string[]> {
    const configuredRoots = this.options.localReadRoots;
    const localReadRoots =
      typeof configuredRoots === 'function'
        ? configuredRoots()
        : configuredRoots;
    const roots = await Promise.all(
      (localReadRoots ?? []).map(resolveRealPath),
    );
    return roots.filter((root): root is string => Boolean(root));
  }

  // 【補足】ファイルの実パス（シンボリックリンク解決後）が、許可ルートのいずれかの配下にあればそのパスを返す。
  // 実パス同士で比較するので、リンク経由でルート外へ抜けるパスはフォールバック対象にならない。
  private async getLocalReadFallbackPath(
    filePath: string,
  ): Promise<string | undefined> {
    const normalizedFilePath = path.resolve(filePath);
    const realFilePath = await resolveRealPath(normalizedFilePath);
    if (!realFilePath) return undefined;

    for (const realRoot of await this.getResolvedLocalReadRoots()) {
      if (isSubpath(realRoot, realFilePath)) {
        return realFilePath;
      }
    }
    return undefined;
  }
}
