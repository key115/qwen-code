/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Copy-on-Write Overlay Filesystem
 *
 * Provides file isolation for speculative execution. Writes go to a temporary
 * overlay directory while reads resolve to overlay (if previously written)
 * or the real filesystem.
 */

import { mkdir, copyFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: 先行実行（speculation）用のコピーオンライト（Copy-on-Write）オーバーレイ FS。
// （上のヘッダー内の説明の訳: 先行実行のためのファイル隔離を提供する。書き込みは一時的なオーバーレイ
// ディレクトリに行い、読み取りは（以前書き込んでいれば）オーバーレイ、そうでなければ実ファイルシステムを参照する。）
// 主な呼び出し元: packages/core/src/followup/speculation.ts（先行実行開始時に new OverlayFs(config.getCwd()) を作成）。
// ユーザーが候補を採用すると applyToReal() で実ファイルに反映し、破棄されたら cleanup() で一時ディレクトリを消す。
// 先行実行が勝手に実ファイルを書き換えないための安全装置。

/**
 * Copy-on-write overlay filesystem for speculation safety.
 *
 * 日本語
 * 先行実行の書き込みを隔離する、コピーオンライト方式のオーバーレイファイルシステムです。
 */
export class OverlayFs {
  private readonly overlayDir: string;
  private readonly writtenFiles = new Map<string, string>(); // relPath -> overlayPath （cwd からの相対パス → オーバーレイ上のパス）

  constructor(private readonly realCwd: string) {
    // 【補足】オーバーレイは `<tmpdir>/qwen-speculation/<pid>/<8 文字の乱数>` に置く。
    // pid とランダム ID で、同一マシン上の別プロセス・別の先行実行と衝突しないようにしている。
    const id = randomUUID().slice(0, 8);
    this.overlayDir = join(
      tmpdir(),
      'qwen-speculation',
      String(process.pid),
      id,
    );
  }

  /** Get the overlay directory path （オーバーレイのディレクトリパスを取得します。） */
  getOverlayDir(): string {
    return this.overlayDir;
  }

  /**
   * Resolve a read path: return overlay path if the file was previously written,
   * otherwise return the real path.
   *
   * 日本語
   * 読み取りパスを解決します。先に書き込んだファイルならオーバーレイ上のパスを返し、
   * それ以外は実ファイルのパスを返します。
   */
  resolveReadPath(realPath: string): string {
    const rel = this.toRelative(realPath);
    if (rel && this.writtenFiles.has(rel)) {
      return this.writtenFiles.get(rel)!;
    }
    return realPath;
  }

  /**
   * Redirect a write to the overlay. On first write to a file, copies the
   * original to the overlay (if it exists). Returns the overlay path to write to.
   *
   * 日本語
   * 書き込みをオーバーレイへ振り向けます。ファイルに初めて書き込むときは、実ファイルがあればオーバーレイへコピーします。
   * 書き込み先のオーバーレイパスを返します。
   */
  async redirectWrite(realPath: string): Promise<string> {
    const rel = this.toRelative(realPath);
    if (!rel) {
      throw new Error(`Cannot redirect write outside cwd: ${realPath}`);
    }

    // Already in overlay
    //
    // 日本語
    // すでにオーバーレイにあります。
    if (this.writtenFiles.has(rel)) {
      return this.writtenFiles.get(rel)!;
    }

    const overlayPath = join(this.overlayDir, rel);
    await mkdir(dirname(overlayPath), { recursive: true });

    // Copy-on-write: copy original to overlay if it exists
    //
    // 日本語
    // コピーオンライト方式で、実ファイルが存在する場合はオーバーレイへコピーします。
    const originalPath = join(this.realCwd, rel);
    if (existsSync(originalPath)) {
      try {
        await copyFile(originalPath, overlayPath);
      } catch {
        // Original may be a directory or unreadable — proceed without copy
        //
        // 日本語
        // 元のパスがディレクトリの場合や読み取れない場合は、コピーせずに処理を続けます。
      }
    }
    // For new files: the overlay path is created but empty — the tool will write to it
    //
    // 日本語
    // 新規ファイル用のオーバーレイパスを作ります。内容は空のままで、ツールが書き込みます。

    this.writtenFiles.set(rel, overlayPath);
    return overlayPath;
  }

  /**
   * Get all files that were written to the overlay.
   *
   * 日本語
   * オーバーレイに書き込まれたすべてのファイルを取得します。
   */
  getWrittenFiles(): Map<string, string> {
    return new Map(this.writtenFiles);
  }

  /**
   * Copy all overlay files back to the real filesystem.
   * Returns the list of real paths that were updated.
   *
   * 日本語
   * オーバーレイ上のすべてのファイルを実ファイルシステムへ書き戻します。
   * 更新した実ファイルのパス一覧を返します。
   */
  async applyToReal(): Promise<string[]> {
    const applied: string[] = [];

    for (const [rel, overlayPath] of this.writtenFiles) {
      const realPath = join(this.realCwd, rel);
      try {
        await mkdir(dirname(realPath), { recursive: true });
        await copyFile(overlayPath, realPath);
        applied.push(realPath);
      } catch {
        // Best-effort — ignore errors and continue
        //
        // 日本語
        // 可能な範囲で処理します。エラーになった項目は飛ばして続けます。
      }
    }

    return applied;
  }

  /**
   * Clean up the overlay directory.
   *
   * 日本語
   * オーバーレイのディレクトリを削除します。
   */
  async cleanup(): Promise<void> {
    try {
      await rm(this.overlayDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
      //
      // 日本語
      // 可能な範囲で後片付けします。
    }
  }

  /**
   * Convert an absolute path to a relative path within cwd.
   * Returns null if the path is outside cwd.
   *
   * 日本語
   * 絶対パスを cwd 内の相対パスに変換します。
   * cwd の外にあるパスなら null を返します。
   */
  private toRelative(inputPath: string): string | null {
    // Resolve relative paths against realCwd (not process.cwd())
    //
    // 日本語
    // 相対パスは realCwd を基準に解決します。process.cwd() は使いません。
    const abs = isAbsolute(inputPath)
      ? inputPath
      : join(this.realCwd, inputPath);
    const rel = relative(this.realCwd, abs);
    if (isAbsolute(rel) || rel.startsWith('..')) {
      return null;
    }
    return rel;
  }
}
