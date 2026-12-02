/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル（Skill）を ZIP アーカイブからインストールする API で、
// 入力 ZIP を安全に一時ファイルへコピーし、SHA-256 ハッシュを計算するモジュール。
// 入力は 2 種類:
// - HTTP リクエストボディのストリーム（アップロード）
// - デーモンホスト上の ZIP ファイルパス（SkillZipFileSource）
// サイズ上限（MAX_SKILL_ARCHIVE_BYTES = 50 MiB）、シンボリックリンク/FIFO の拒否、コピー中のファイル
// 差し替え検出、期待ハッシュとの照合を行う。
// 呼び出し元: routes/skill-archive-install.ts（acquireSkillArchive / validateSkillZipFileSource）。

import { createHash } from 'node:crypto';
import { constants, createWriteStream, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  WorkspaceSkillManagementError,
} from './workspace-skill-management.js';

// 【補足】ホスト上の ZIP ファイルを指す入力。sha256 を指定するとコピー後に照合する。
// `type: 'zip-file'` はリテラル型で、Readable との判別（`'type' in input`）に使う。
export interface SkillZipFileSource {
  type: 'zip-file';
  path: string;
  sha256?: string;
}

// 【補足】準備済みアーカイブ。path は一時ディレクトリ内のコピー、dispose() で一時ディレクトリごと削除する。
// 呼び出し側は使い終わったら必ず dispose() を呼ぶ責任がある。
export interface PreparedSkillArchive {
  path: string;
  sha256: string;
  dispose(): Promise<void>;
}

// 【補足】入力の事前検証。パスは絶対パス必須（デーモンのカレントディレクトリに依存させない）、
// sha256 は 16 進 64 桁。違反は 'invalid_skill_source' エラー（HTTP 400 相当）【推測】。
export function validateSkillZipFileSource(source: SkillZipFileSource): void {
  if (!path.isAbsolute(source.path)) {
    throw new WorkspaceSkillManagementError(
      'invalid_skill_source',
      'ZIP path must be absolute on the daemon host',
    );
  }
  if (source.sha256 !== undefined && !/^[a-fA-F0-9]{64}$/.test(source.sha256)) {
    throw new WorkspaceSkillManagementError(
      'invalid_skill_source',
      'Expected SHA-256 must contain 64 hexadecimal digits',
    );
  }
}

// 【補足】ZIP を一時ファイルへコピーしてハッシュを返す。手順:
// 1. ファイル入力なら lstat でリンクや特殊ファイルでないことを確認し、O_NOFOLLOW|O_NONBLOCK で開く。
//    開いた後の stat（inode/デバイス番号）が lstat と一致するか確認し、検査と open の間の
//    差し替え（TOCTOU: time-of-check to time-of-use 競合）を検出する。サイズ上限も先に確認。
// 2. 一時ディレクトリ（qwen-skill-archive-XXXX）を作り、ストリームを
//    source → bridge(PassThrough) → guard(Transform: サイズ計測とハッシュ) → 書き込み
//    の順にパイプする。書き込みは 'wx'（既存なら失敗）と 0o600（所有者のみ読み書き）。
// 3. ファイル入力ならコピー後に再度 stat し、サイズ・inode・更新時刻などが変わっていないか確認する。
// 4. 期待ハッシュがあれば照合する。
// 失敗時は一時ディレクトリを削除。finally で必ずストリームとファイルハンドルを後始末する。
// signal（AbortSignal）が中断されると pipeline も途中で止まる。
// bigint: true の stat は inode やナノ秒時刻を精度を落とさず BigInt で得るため（`0n` は BigInt リテラル）。
export async function acquireSkillArchive(
  input: Readable | SkillZipFileSource,
  signal: AbortSignal,
): Promise<PreparedSkillArchive> {
  signal.throwIfAborted();
  const fileSource = 'type' in input ? input : undefined;
  if (fileSource) validateSkillZipFileSource(fileSource);
  let handle: FileHandle | undefined;
  let directory: string | undefined;
  let source: Readable | undefined;
  const bridge = new PassThrough();
  const forwardError = (error: Error) => bridge.destroy(error);
  try {
    let before;
    if (fileSource) {
      const named = await fs.lstat(fileSource.path, { bigint: true });
      if (!named.isFile()) {
        throw new WorkspaceSkillManagementError(
          'invalid_skill_source',
          'ZIP source must be a regular file, not a link or special file',
        );
      }
      // NONBLOCK also prevents a raced-in FIFO from hanging the open forever.
      // Identity checks cover platforms without O_NOFOLLOW.
      // NONBLOCK は、競合で差し込まれた FIFO（名前付きパイプ）によって open が永遠に止まるのも防ぐ。
      // O_NOFOLLOW が無いプラットフォームは、同一性チェック（inode/デバイス比較）でカバーする。
      handle = await fs.open(
        fileSource.path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      before = await handle.stat({ bigint: true });
      if (
        !before.isFile() ||
        before.ino === 0n ||
        before.ino !== named.ino ||
        before.dev !== named.dev
      ) {
        throw new WorkspaceSkillManagementError(
          'invalid_skill_source',
          'ZIP source changed while opening',
        );
      }
      if (before.size > BigInt(MAX_SKILL_ARCHIVE_BYTES)) {
        throw new WorkspaceSkillManagementError(
          'skill_archive_too_large',
          'ZIP archive exceeds 50 MiB',
          413,
        );
      }
      source = handle.createReadStream({ autoClose: false });
    } else {
      source = input as Readable;
    }
    signal.throwIfAborted();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-archive-'));
    const archivePath = path.join(directory, 'archive.zip');
    const hash = createHash('sha256');
    let bytes = 0;
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_SKILL_ARCHIVE_BYTES) {
          callback(
            new WorkspaceSkillManagementError(
              'skill_archive_too_large',
              'ZIP archive exceeds 50 MiB',
              413,
            ),
          );
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    // 【補足】入力ストリームのエラーを bridge へ転送し、pipeline 全体を失敗させる。
    // bridge を挟むのは、呼び出し元所有のストリーム（HTTP リクエスト）を pipeline に直接渡して
    // 破棄されないようにするため【推測】。
    source.on('error', forwardError);
    source.pipe(bridge);
    await pipeline(
      bridge,
      guard,
      createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    signal.throwIfAborted();
    if (handle && before) {
      const after = await handle.stat({ bigint: true });
      if (
        BigInt(bytes) !== before.size ||
        before.size !== after.size ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      ) {
        throw new WorkspaceSkillManagementError(
          'skill_archive_changed',
          'ZIP source changed while copying',
        );
      }
    }
    const sha256 = hash.digest('hex');
    if (fileSource?.sha256 && fileSource.sha256.toLowerCase() !== sha256) {
      throw new WorkspaceSkillManagementError(
        'skill_archive_digest_mismatch',
        'ZIP archive does not match the expected SHA-256',
      );
    }
    const ownedDirectory = directory;
    return {
      path: archivePath,
      sha256,
      dispose: () => fs.rm(ownedDirectory, { recursive: true, force: true }),
    };
  } catch (error) {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    if (source) {
      source.unpipe(bridge);
      source.removeListener('error', forwardError);
      if (fileSource) source.destroy();
    }
    bridge.destroy();
    await handle?.close();
  }
}
