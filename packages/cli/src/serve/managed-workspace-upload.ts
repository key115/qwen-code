/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH ランタイムのワークスペースへのファイルアップロードを、
// 検証付き・原子的（アトミック）・冪等に行う。
// - workspaceUploadRequest(): 要求（upload / upload-status）の検証と base64 データの復号・ハッシュ照合
// - writeWorkspaceUpload(): 一時ファイルへ書いて fsync → ハードリンクで宛先に確定（既存ファイルは上書きしない）
// - inspectWorkspaceUpload(): 再試行時などに、宛先が期待どおり書き込み済みかを確認する
// 主な利用元: packages/cli/src/serve/managed-runtime-bootstrap.ts。パス検査は managed-workspace-files.ts を共用。
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MAX_WORKSPACE_UPLOAD_BYTES,
  WorkspaceFileError,
  workspaceFileDirectories,
  workspaceFilePath,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';

// 【補足】アップロードの識別情報。uploadId は UUID、sha256 は内容の 16 進ハッシュ（小文字 64 桁）。
export interface WorkspaceUploadMetadata {
  uploadId: string;
  path: string;
  sizeBytes: number;
  sha256: string;
}

// 【補足】処理結果。state は completed/failed/pending、失敗時は code に理由を入れる。
export interface WorkspaceUploadResult extends WorkspaceUploadMetadata {
  protocolVersion: 1;
  state: 'completed' | 'failed' | 'pending';
  code?: string;
}

function refuse(code: string): never {
  throw new WorkspaceFileError(`ssh_runtime_file_${code}`);
}

// 【補足】例外を failed 結果に変換する。WorkspaceFileError ならその code、EEXIST（宛先が既に存在）なら
// ssh_runtime_file_exists、それ以外は汎用の unavailable にまとめる（内部エラー詳細は返さない）。
function failed(metadata: WorkspaceUploadMetadata, error: unknown) {
  return workspaceUploadResult(
    metadata,
    'failed',
    error instanceof WorkspaceFileError
      ? error.code
      : (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? 'ssh_runtime_file_exists'
        : 'ssh_runtime_file_unavailable',
  );
}

// 【補足】要求を検証する。upload-status は data を持ってはならず metadata のみ返す。
// upload は data（base64）の長さが sizeBytes から計算される長さと一致し、復号結果を再エンコードすると
// 元の文字列に戻る（正規の base64 である）こと、sha256 が一致することを確認して bytes も返す。
export function workspaceUploadRequest(value: unknown): {
  metadata: WorkspaceUploadMetadata;
  bytes?: Buffer;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    refuse('invalid_request');
  const request = value as Record<string, unknown>;
  if (
    request['protocolVersion'] !== 1 ||
    !['upload', 'upload-status'].includes(String(request['operation'])) ||
    typeof request['uploadId'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      request['uploadId'],
    ) ||
    !Number.isSafeInteger(request['sizeBytes']) ||
    Number(request['sizeBytes']) < 0 ||
    Number(request['sizeBytes']) > MAX_WORKSPACE_UPLOAD_BYTES ||
    typeof request['sha256'] !== 'string' ||
    !/^[0-9a-f]{64}$/.test(request['sha256'])
  )
    refuse('invalid_request');
  const relative = workspaceFilePath(request['path']);
  if (relative === '.') refuse('invalid_path');
  const metadata = {
    uploadId: request['uploadId'],
    path: relative,
    sizeBytes: Number(request['sizeBytes']),
    sha256: request['sha256'],
  };
  if (request['operation'] === 'upload-status') {
    if (request['data'] !== undefined) refuse('invalid_request');
    return { metadata };
  }
  const data = request['data'];
  if (
    typeof data !== 'string' ||
    data.length !== Math.ceil(metadata.sizeBytes / 3) * 4
  )
    refuse('invalid_content');
  const bytes = Buffer.from(data, 'base64');
  if (
    bytes.length !== metadata.sizeBytes ||
    bytes.toString('base64') !== data ||
    createHash('sha256').update(bytes).digest('hex') !== metadata.sha256
  )
    refuse('invalid_content');
  return { metadata, bytes };
}

export function workspaceUploadResult(
  metadata: WorkspaceUploadMetadata,
  state: WorkspaceUploadResult['state'],
  code?: string,
): WorkspaceUploadResult {
  return {
    protocolVersion: 1,
    ...metadata,
    state,
    ...(code === undefined ? {} : { code }),
  };
}

// 【補足】一時ファイル名。`.qwen-managed-` 接頭辞なので workspaceFilePath() により外部からは操作・列挙できない。
function temporaryPath(directory: string, metadata: WorkspaceUploadMetadata) {
  return path.join(directory, `.qwen-managed-upload-${metadata.uploadId}.tmp`);
}

async function removeTemporary(temporary: string): Promise<void> {
  try {
    await fs.unlink(temporary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// 【補足】ディレクトリ自体を fsync し、リンク作成・削除などのエントリ変更をディスクに確実に反映させる
// （クラッシュ後にファイルが消える／残る事故を防ぐ）。
async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// 【補足】アップロードを書き込む手順:
// 1. ストレージ検証（verifyStorage）と親ディレクトリの安全な解決。失敗は failed 結果で返す。
// 2. 一時ファイルを 'wx'（排他作成。既存なら失敗）・権限 0600 で作り、書き込んで fsync。
// 3. ディレクトリとストレージを再検証してから fs.link() で宛先にハードリンクを張る。
//    link は宛先が既に存在すると EEXIST で失敗するため、既存ファイルを上書きせず原子的に確定できる。
// 4. finally で一時ファイルを削除し、親ディレクトリを fsync する。
// `Awaited<ReturnType<typeof f>>` は「関数 f の戻り値の Promise を解いた型」を得る型演算。
export async function writeWorkspaceUpload(
  root: string,
  cwd: string,
  metadata: WorkspaceUploadMetadata,
  bytes: Buffer,
  expected: { device: string; inode: string },
  verifyStorage: () => Promise<void>,
  sessionScope?: SessionWorkspaceFileScope,
): Promise<WorkspaceUploadResult> {
  let directories: Awaited<ReturnType<typeof workspaceFileDirectories>>;
  let parent: string;
  try {
    await verifyStorage();
    directories = await workspaceFileDirectories(
      root,
      cwd,
      expected,
      sessionScope,
    );
    parent = await directories.directory(path.posix.dirname(metadata.path));
  } catch (error) {
    return failed(metadata, error);
  }
  const destination = path.join(directories.base, metadata.path);
  const temporary = temporaryPath(parent, metadata);
  let ownsTemporary = false;
  let result: WorkspaceUploadResult;
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    ownsTemporary = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await directories.verify();
    await verifyStorage();
    await fs.link(temporary, destination);
    await directories.verify();
    await verifyStorage();
    result = workspaceUploadResult(metadata, 'completed');
  } catch (error) {
    result = failed(metadata, error);
  } finally {
    if (ownsTemporary) {
      await directories.verify();
      await removeTemporary(temporary);
      await syncDirectory(parent);
    }
  }
  return result;
}

// 【補足】宛先ファイルが期待どおり完成しているかを確認する（upload-status 用）。
// O_NOFOLLOW で開き、サイズ一致・読み取り中に変更なし（dev/ino/mtime/ctime/size）・sha256 一致なら completed。
// ファイルが無い（ENOENT）かシンボリックリンク（ELOOP）なら未完了扱い。最後に残った一時ファイルを片付ける。
export async function inspectWorkspaceUpload(
  root: string,
  cwd: string,
  metadata: WorkspaceUploadMetadata,
  expected: { device: string; inode: string },
  verifyStorage: () => Promise<void>,
  sessionScope?: SessionWorkspaceFileScope,
): Promise<WorkspaceUploadResult> {
  await verifyStorage();
  const directories = await workspaceFileDirectories(
    root,
    cwd,
    expected,
    sessionScope,
  );
  const parent = await directories.directory(path.posix.dirname(metadata.path));
  const destination = path.join(directories.base, metadata.path);
  let completed = false;
  try {
    const handle = await fs.open(
      destination,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat({ bigint: true });
      if (before.isFile() && before.size === BigInt(metadata.sizeBytes)) {
        const bytes = Buffer.alloc(metadata.sizeBytes + 1);
        let size = 0;
        while (size < bytes.length) {
          const read = await handle.read(
            bytes,
            size,
            bytes.length - size,
            size,
          );
          if (!read.bytesRead) break;
          size += read.bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        const current = await fs.lstat(destination, { bigint: true });
        completed =
          size === metadata.sizeBytes &&
          before.dev === current.dev &&
          before.ino === current.ino &&
          before.mtimeNs === after.mtimeNs &&
          before.ctimeNs === after.ctimeNs &&
          before.size === after.size &&
          after.ctimeNs === current.ctimeNs &&
          createHash('sha256').update(bytes.subarray(0, size)).digest('hex') ===
            metadata.sha256;
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (
      !['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      throw error;
  }
  await directories.verify();
  await verifyStorage();
  await removeTemporary(temporaryPath(parent, metadata));
  await syncDirectory(parent);
  return workspaceUploadResult(
    metadata,
    completed ? 'completed' : 'failed',
    completed ? undefined : 'ssh_runtime_file_upload_incomplete',
  );
}
