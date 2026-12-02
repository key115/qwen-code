/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime で使う拡張機能（extension）パッケージ（tar.gz アーカイブ）の
// ローカルキャッシュ。SHA-256 ダイジェストをキーにアーカイブを保存し、セッションごとに専用ディレクトリへ
// 展開（materialize）し、展開後のファイルツリーが改ざん・変化していないかを検証する。
// 利用元: managed-extension-runtime.ts（ManagedExtensionRuntime がディレクトリ <runtime>/packages で生成し、
// パッケージのアップロード API で upload()、ピン留め時に materialize()/restoreMaterialized()、
// ツール読み取り時に verifyMaterialized() を呼ぶ）。
// 安全対策: サイズ上限 100MiB、ダイジェスト照合、tar エントリの種類・パス（絶対パスや '..'）・件数・
// 展開後サイズの検証（上限値は core の archive-safety.ts と共有）、展開時のパーミッション無視。
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARCHIVE_PATH_BYTES,
} from '@qwen-code/qwen-code-core/extension/archive-safety.js';

export const MANAGED_EXTENSION_ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/u;

// 【補足】キャッシュディレクトリの構成:
//   <digest>.tar.gz              アップロード済みアーカイブ
//   <digest>-<UUID>/             展開済みディレクトリ（展開のたびに新規作成）
//   <digest>-<UUID>.integrity    展開ツリーのダイジェスト（verifyMaterialized の比較基準）
//   .upload-<UUID> / .quarantine-<UUID>  アップロード途中・差し替え中の一時ファイル
// `constructor(readonly directory: string)` はパラメータプロパティ（フィールド宣言と代入を兼ねる）。
export class ManagedExtensionCache {
  constructor(readonly directory: string) {
    if (!path.isAbsolute(directory)) throw new Error('Invalid package cache.');
  }

  // 【補足】ストリーム source からアーカイブを受け取って保存する。手順:
  //   1. Transform ストリームでバイト数を数えつつ SHA-256 を計算し、100MiB を超えたらエラーで中断
  //   2. 一時ファイル .upload-<UUID> に排他作成（flags 'wx' = 既存なら失敗）で書き込む
  //   3. 計算したダイジェストが指定 digest と一致し、tar の内容が安全なら <digest>.tar.gz に rename
  // rename は同一ファイルシステム内でアトミックなので、途中状態のアーカイブが見えることはない。
  // finally で一時ファイルを必ず削除する（rename 済みなら既に存在せず force: true で無視される）。
  // pipeline() はストリームを連結し、どこかでエラーが起きれば全体を破棄して reject する Promise 版 API。
  async upload(digest: string, source: Readable): Promise<void> {
    this.assertDigest(digest);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `.upload-${randomUUID()}`);
    const hash = createHash('sha256');
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.byteLength;
        if (bytes > MANAGED_EXTENSION_ARCHIVE_MAX_BYTES) {
          callback(new Error('Package archive exceeds its size limit.'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        source,
        limit,
        createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
      );
      if (hash.digest('hex') !== digest)
        throw new Error('Package archive digest mismatch.');
      await this.validateArchive(temporary);
      await fs.rename(temporary, this.archivePath(digest));
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  // 【補足】アーカイブを新しいディレクトリに展開し、そのパスを返す（公開 API。digest の形式だけ先に検証する）。
  materialize(digest: string): Promise<string> {
    this.assertDigest(digest);
    return this.extract(digest);
  }

  // 【補足】展開の実処理: キャッシュ済みアーカイブのダイジェストと安全性を再検証してから、
  // <digest>-<UUID> に tar を展開し（strict: 警告もエラー扱い、noChmod: アーカイブ内のモードを適用しない）、
  // 展開ツリーのダイジェストを .integrity ファイルに記録する。失敗時は展開途中のディレクトリを削除する。
  private async extract(digest: string): Promise<string> {
    const archive = this.archivePath(digest);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest('hex') !== digest)
      throw new Error('Cached package archive digest mismatch.');
    await this.validateArchive(archive);
    // Each materialization has its own directory: a caller never replaces a
    // directory another Session has pinned.
    // 展開ごとに専用のディレクトリを使う。これにより、ある呼び出し元が、別のセッションがピン留め
    // している（使用中の）ディレクトリを置き換えてしまうことがない。
    const destination = path.join(this.directory, `${digest}-${randomUUID()}`);
    await fs.mkdir(destination, { mode: 0o700 });
    try {
      await tar.x({
        file: archive,
        cwd: destination,
        strict: true,
        noChmod: true,
      });
      await fs.writeFile(
        `${destination}.integrity`,
        await this.treeDigest(destination),
        { mode: 0o600, flag: 'wx' },
      );
      return destination;
    } catch (error) {
      await fs.rm(destination, { recursive: true, force: true });
      throw error;
    }
  }

  // 【補足】既存の展開ディレクトリ directory を検証し、壊れて（変化して）いれば作り直す修復処理。
  // 1. directory がキャッシュ直下の <digest>-<UUID 36 文字> であることを確認（範囲外のパスを触らない）
  // 2. verifyMaterialized() が通ればそのまま終了
  // 3. 通らなければ新しく展開し、古いディレクトリと .integrity を .quarantine-<UUID> に退避してから、
  //    新しい展開物を元の名前に rename し、再検証してから退避物を削除する
  // finally で新規展開側の残骸（rename 済みなら存在しない）を必ず消す。
  // 呼び出し元: managed-extension-runtime.ts の ManagedExtensionRuntime.prepare()（下記英語コメントの「明示的な準備」）。
  async restoreMaterialized(digest: string, directory: string): Promise<void> {
    this.assertDigest(digest);
    if (
      path.dirname(directory) !== this.directory ||
      !new RegExp(`^${digest}-[0-9a-f-]{36}$`, 'u').test(
        path.basename(directory),
      ) ||
      !(await fs.lstat(this.directory)).isDirectory()
    )
      throw new Error('Extension cache scope conflicts.');
    try {
      await this.verifyMaterialized(digest, directory);
      return;
    } catch {
      // Only explicit preparation repairs assets; ordinary tool reads only verify.
      // 資産を修復するのは明示的な準備処理（このメソッド）だけで、通常のツール読み取りは検証のみを行う。
    }
    const fresh = await this.materialize(digest);
    const quarantine = path.join(this.directory, `.quarantine-${randomUUID()}`);
    const moveIfPresent = async (source: string, target: string) => {
      try {
        await fs.rename(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    };
    try {
      await moveIfPresent(directory, quarantine);
      await moveIfPresent(`${directory}.integrity`, `${quarantine}.integrity`);
      await fs.rename(fresh, directory);
      await fs.rename(`${fresh}.integrity`, `${directory}.integrity`);
      await this.verifyMaterialized(digest, directory);
      await fs.rm(quarantine, { recursive: true, force: true });
      await fs.rm(`${quarantine}.integrity`, { force: true });
    } finally {
      await fs.rm(fresh, { recursive: true, force: true });
      await fs.rm(`${fresh}.integrity`, { force: true });
    }
  }

  // 【補足】展開ディレクトリが改変されていないかを検証する（修復はしない）。キャッシュ直下で名前が
  // <digest>- で始まり、シンボリックリンクでない実ディレクトリであり、ツリーのダイジェストが
  // .integrity の記録と一致すること。不一致なら 'drifted'（ずれた）として例外を投げる。
  async verifyMaterialized(digest: string, directory: string): Promise<void> {
    this.assertDigest(digest);
    if (
      path.dirname(directory) !== this.directory ||
      !path.basename(directory).startsWith(`${digest}-`)
    )
      throw new Error('Extension cache scope conflicts.');
    if (!(await fs.lstat(directory)).isDirectory())
      throw new Error('Extension cache root is unsafe.');
    const expected = await fs.readFile(`${directory}.integrity`, 'utf8');
    if ((await this.treeDigest(directory)) !== expected)
      throw new Error('Extension package assets drifted.');
  }

  // 【補足】ディレクトリツリー全体の決定的なダイジェストを計算する。各エントリを名前順（ロケール 'en' 固定）に
  // 再帰で巡回し、「相対パス + 種別」と、ファイルなら中身の SHA-256 を順に 1 つのハッシュへ投入する。
  // ファイル・ディレクトリ以外（シンボリックリンク等）が見つかったら安全でないとして拒否する。
  private async treeDigest(directory: string): Promise<string> {
    const hash = createHash('sha256');
    const visit = async (relative: string): Promise<void> => {
      const entries = await fs.readdir(path.join(directory, relative), {
        withFileTypes: true,
      });
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      )) {
        const child = path.posix.join(relative, entry.name);
        if (!entry.isDirectory() && !entry.isFile())
          throw new Error('Extension assets contain an unsafe entry.');
        hash.update(
          JSON.stringify([child, entry.isDirectory() ? 'directory' : 'file']),
        );
        if (entry.isDirectory()) await visit(child);
        else {
          const content = createHash('sha256');
          for await (const chunk of createReadStream(
            path.join(directory, child),
          ))
            content.update(chunk);
          hash.update(content.digest());
        }
      }
    };
    await visit('');
    return hash.digest('hex');
  }

  // 【補足】tar を展開せずに一覧（tar.t）だけ読み、各エントリを検査する。拒否条件:
  // 通常ファイル/ディレクトリ以外（シンボリックリンク・ハードリンク・デバイス等）、バックスラッシュや NUL を含む、
  // 絶対パス・Windows のドライブ指定（C: 等）、'..' による親ディレクトリへの脱出（Zip Slip 対策）、
  // 同じパスの重複、エントリ数・展開後合計サイズ・パス合計長の上限超過。
  // 違反を見つけたら読み取りストリームを destroy して打ち切り、最後に例外を投げる。
  private async validateArchive(file: string): Promise<void> {
    let count = 0;
    let bytes = 0;
    let pathBytes = 0;
    let invalid = false;
    const seen = new Set<string>();
    const source = createReadStream(file);
    const parser = tar.t({
      strict: true,
      onReadEntry(entry) {
        const normalized = path.posix.normalize(entry.path).replace(/\/$/u, '');
        count++;
        bytes += entry.size;
        pathBytes += Buffer.byteLength(entry.path);
        if (
          !['File', 'Directory', 'OldFile', 'ContiguousFile'].includes(
            entry.type,
          ) ||
          entry.path.includes('\\') ||
          entry.path.includes('\0') ||
          path.posix.isAbsolute(entry.path) ||
          /^[a-zA-Z]:/u.test(entry.path) ||
          normalized === '..' ||
          normalized.startsWith('../') ||
          seen.has(normalized) ||
          count > MAX_ARCHIVE_ENTRIES ||
          bytes > MAX_ARCHIVE_EXPANDED_BYTES ||
          pathBytes > MAX_ARCHIVE_PATH_BYTES
        ) {
          invalid = true;
          source.destroy(new Error('Unsafe package archive.'));
        }
        seen.add(normalized);
      },
    });
    await pipeline(source, parser);
    if (invalid) throw new Error('Unsafe package archive.');
  }

  private archivePath(digest: string): string {
    return path.join(this.directory, `${digest}.tar.gz`);
  }

  private assertDigest(digest: string): void {
    if (!DIGEST.test(digest)) throw new Error('Invalid package digest.');
  }
}
