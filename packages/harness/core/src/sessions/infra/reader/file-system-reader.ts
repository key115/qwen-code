/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * File-system implementation of {@link SessionRepository}.
 *
 * All Node.js `fs` calls for session transcripts live here. Higher layers
 * receive plain metadata and remain I/O-free.
 *
 * 日本語
 * {@link SessionRepository} のファイルシステム実装。
 *
 * セッション transcript に関する Node.js の `fs` 呼び出しはすべてここに集約する。
 * 上位層（domain 層）は単純なメタデータだけを受け取り、I/O を持たないままでいられる。
 *
 * 【注意: 実装との差異】SessionRepository という型はこのパッケージ内に存在せず、
 * FileSystemSessionReader も何かのインターフェースを implements していない。
 * 実際には StandardSessionManager（domain/impl/manager/standard-session-manager.ts）が
 * この具象クラスを `repository` として直接受け取って使っている。
 */

// 【補足】このファイルの役割: セッション一覧・メタデータ・全エントリの読み書き・削除を行う
// ファイル I/O 層。生成元は factory/session-manager-factory.ts（new FileSystemSessionReader()）。
// ディレクトリ構成の想定: <configHome>/projects/<バケット（プロジェクトごとのディレクトリ）>/<sessionId>.jsonl

import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { SessionFilter } from '../../domain/interface/manager/session-load-options.js';
import { isENOENT, isSafeSessionFileStem } from '../../utils/session-utils.js';
import { decodeTranscriptLine } from '../codec/transcript-entry-codec.js';
import { encodeTranscriptEntry } from '../codec/transcript-entry-codec.js';
import type { TranscriptEntry } from '../entry/transcript-entry.js';
import type { SessionFileMetadata } from '../entry/file-metadata-entry.js';

// 【補足】タイトルやタグなどのメタデータはファイル末尾に追記されるため、末尾 64KiB だけを読んで取得する。
// 巨大なセッションファイルでも一覧表示を高速に保つための工夫。
const TAIL_READ_BUFFER_SIZE = 64 * 1024;

const SESSION_FILE_EXTENSION = '.jsonl';

export class FileSystemSessionReader {
  // 【補足】1 つのバケットディレクトリ内のセッションファイル（*.jsonl）を、更新日時の新しい順に返す。
  // ディレクトリが無ければ空配列。ファイル名（拡張子を除いた部分）が安全な形式でないものは除外する
  // （パストラバーサルなど不正なファイル名を取り込まないため）。
  async listSessionFiles(bucketDir: string): Promise<readonly string[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(bucketDir);
    } catch (error) {
      if (isENOENT(error)) {
        return [];
      }
      throw error;
    }

    const filePaths = entries
      .filter(
        (name) =>
          name.endsWith(SESSION_FILE_EXTENSION) &&
          isSafeSessionFileStem(
            nodePath.basename(name, SESSION_FILE_EXTENSION),
          ),
      )
      .map((name) => nodePath.join(bucketDir, name));

    // 【補足】Promise.all で全ファイルの stat を並行に取得する（逐次 await より速い）。
    const stats = await Promise.all(
      filePaths.map(async (path) => ({
        path,
        stat: await fs.stat(path),
      })),
    );

    return stats
      .sort((a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime())
      .map((item) => item.path);
  }

  // 【補足】全プロジェクト（projects 配下の全バケット）を横断してセッションファイルを集める。
  // filter はバケット単位（entryPath のみ）とセッション単位（sessionId 付き）の 2 段階で呼ばれ、
  // false を返したものは除外される。並行に処理するため戻り値の順序は保証されない（ソートもしない）。
  async listAllSessionFiles(
    configHomeDir: string,
    filter?: SessionFilter,
  ): Promise<readonly string[]> {
    const projectsDir = nodePath.join(configHomeDir, 'projects');
    let bucketNames: string[];
    try {
      bucketNames = await fs.readdir(projectsDir);
    } catch (error) {
      if (isENOENT(error)) {
        return [];
      }
      throw error;
    }

    const filePaths: string[] = [];
    await Promise.all(
      bucketNames.map(async (name) => {
        const bucketDir = nodePath.join(projectsDir, name);
        if (filter && !filter({ entryPath: bucketDir })) {
          return;
        }
        const stat = await fs.stat(bucketDir);
        if (!stat.isDirectory()) {
          return;
        }
        const entries = await fs.readdir(bucketDir);
        for (const entry of entries) {
          if (
            entry.endsWith(SESSION_FILE_EXTENSION) &&
            isSafeSessionFileStem(
              nodePath.basename(entry, SESSION_FILE_EXTENSION),
            )
          ) {
            const sessionPath = nodePath.join(bucketDir, entry);
            const sessionId = nodePath.basename(
              entry,
              SESSION_FILE_EXTENSION,
            );
            if (filter && !filter({ sessionId, entryPath: sessionPath })) {
              continue;
            }
            filePaths.push(sessionPath);
          }
        }
      }),
    );

    return filePaths;
  }

  // 【補足】セッション一覧表示用のメタデータを、ファイル全体を読まずに取得する。
  //   1. stat でサイズと更新日時（updatedAt）を得る。
  //   2. 先頭行から開始時刻（startedAt）・作業ディレクトリ（cwd）・Git ブランチを読む。
  //   3. 末尾 64KiB からタイトル・最後のプロンプト・タグなどを読む。
  // ファイルハンドルは finally で必ず閉じる（Java の try-with-resources 相当を手で書いている）。
  async readSessionMetadata(sessionPath: string): Promise<SessionFileMetadata> {
    const stats = await fs.stat(sessionPath);
    if (!stats.isFile()) {
      throw new Error(`Session path is not a file: ${sessionPath}`);
    }
    const sessionId = nodePath.basename(sessionPath, SESSION_FILE_EXTENSION);
    const updatedAt = stats.mtime.toISOString();

    let startedAt = updatedAt;
    let cwd = '';
    let gitBranch: string | undefined;

    let tailMetadata: TailMetadata;
    const handle = await fs.open(sessionPath, 'r');
    try {
      const firstLine = await readFirstLineFromHandle(handle, stats.size);
      if (firstLine) {
        const timestamp = firstLine['timestamp'];
        startedAt = typeof timestamp === 'string' ? timestamp : startedAt;
        const lineCwd = firstLine['cwd'];
        cwd = typeof lineCwd === 'string' ? lineCwd : cwd;
        const lineGitBranch = firstLine['gitBranch'];
        gitBranch =
          typeof lineGitBranch === 'string' ? lineGitBranch : gitBranch;
      }
      tailMetadata = await readTailMetadataFromHandle(handle, stats.size);
    } finally {
      await handle.close();
    }

    return {
      sessionId,
      sessionPath,
      transcriptBucketDir: nodePath.dirname(sessionPath),
      fileSize: stats.size,
      updatedAt,
      startedAt,
      cwd,
      directories: tailMetadata.directories,
      gitBranch,
      customTitle: tailMetadata.customTitle,
      aiTitle: tailMetadata.aiTitle,
      lastPrompt: tailMetadata.lastPrompt,
      summary: tailMetadata.summary,
      tag: tailMetadata.tag,
    };
  }

  // 【補足】ファイル全体を読み、デコードできた行だけを TranscriptEntry の配列として返す。
  // 壊れた行は黙って捨てる。ファイルが無ければ空配列。
  async readSessionEntries(
    sessionPath: string,
  ): Promise<readonly TranscriptEntry[]> {
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(sessionPath);
    } catch (error) {
      if (isENOENT(error)) {
        return [];
      }
      throw error;
    }

    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);
    const entries: TranscriptEntry[] = [];
    for (const line of lines) {
      if (line.length === 0) {
        continue;
      }
      const decoded = decodeTranscriptLine(line);
      if (decoded.kind === 'entry') {
        entries.push(decoded.entry);
      }
    }
    return entries;
  }

  // 【補足】エントリ配列をエンコードしてファイル全体を上書きする（追記ではない）。
  // StandardSessionManager がセッション内容を書き換える（例: 編集・切り詰め）ときに使う。
  // 親ディレクトリが無ければ作成する。
  async writeSessionEntries(
    sessionPath: string,
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    const bytes = entries
      .map((entry) => encodeTranscriptEntry(entry).bytes)
      .reduce(
        (acc, chunk) => (acc.length === 0 ? chunk : Buffer.concat([acc, chunk])),
        Buffer.alloc(0),
      );
    await fs.mkdir(nodePath.dirname(sessionPath), { recursive: true });
    await fs.writeFile(sessionPath, bytes);
  }

  // 【補足】削除できたら true、元から存在しなければ false。それ以外のエラーは投げる。
  async deleteSessionFile(sessionPath: string): Promise<boolean> {
    try {
      await fs.unlink(sessionPath);
      return true;
    } catch (error) {
      if (isENOENT(error)) {
        return false;
      }
      throw error;
    }
  }
}

interface TailMetadata {
  customTitle: string | undefined;
  aiTitle: string | undefined;
  lastPrompt: string | undefined;
  summary: string | undefined;
  tag: string | undefined;
  directories: readonly string[] | undefined;
}

// 【補足】先頭行の読み取りは 4KiB から始め、改行が見つからなければ倍々に広げて最大 64KiB まで試す。
const FIRST_LINE_INITIAL_BUFFER_SIZE = 4096;
const FIRST_LINE_MAX_BUFFER_SIZE = 64 * 1024;

// 【補足】ファイル先頭の 1 行を JSON として読む。JSON として解析できなければ null。
// `Awaited<ReturnType<typeof fs.open>>` は「fs.open が返す Promise の中身の型（FileHandle）」を取り出す型演算。
async function readFirstLineFromHandle(
  handle: Awaited<ReturnType<typeof fs.open>>,
  fileSize: number,
): Promise<Record<string, unknown> | null> {
  if (fileSize === 0) {
    return null;
  }

  let bufferSize = Math.min(fileSize, FIRST_LINE_INITIAL_BUFFER_SIZE);
  while (bufferSize <= Math.min(fileSize, FIRST_LINE_MAX_BUFFER_SIZE)) {
    const buffer = Buffer.alloc(bufferSize);
    await handle.read(buffer, 0, bufferSize, 0);
    const text = buffer.toString('utf8');
    const firstLine = text.split(/\r?\n/)[0];
    // 【補足】バッファ内に改行が無い場合も firstLine は空でないため、途中で切れた行の JSON.parse に
    // 失敗して null になる。【推測】行が長いときに倍々でバッファを広げるループは、先頭が空行の
    // 場合を除き実質 1 回で終わる。
    if (firstLine) {
      try {
        return JSON.parse(firstLine) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    if (bufferSize === fileSize) {
      break;
    }
    bufferSize = Math.min(fileSize, bufferSize * 2);
  }

  return null;
}

// 【補足】ファイル末尾の最大 64KiB を読み、メタデータ系エントリの最新値を集める。
// 後に現れた行で上書きするので、最後に追記された値が採用される。
async function readTailMetadataFromHandle(
  handle: Awaited<ReturnType<typeof fs.open>>,
  fileSize: number,
): Promise<TailMetadata> {
  const metadata: TailMetadata = {
    customTitle: undefined,
    aiTitle: undefined,
    lastPrompt: undefined,
    summary: undefined,
    tag: undefined,
    directories: undefined,
  };

  if (fileSize === 0) {
    return metadata;
  }

  try {
    const readSize = Math.min(fileSize, TAIL_READ_BUFFER_SIZE);
    const offset = fileSize - readSize;
    const buffer = Buffer.alloc(readSize);
    await handle.read(buffer, 0, readSize, offset);
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);
    // If we did not start at byte 0, the first split line is likely partial.
    // 0 バイト目から読み始めていない場合、分割後の最初の行は途中から切れている可能性が高いので捨てる。
    if (offset > 0 && lines[0].length > 0) {
      lines.shift();
    }

    for (const line of lines) {
      if (line.length === 0) {
        continue;
      }
      const decoded = decodeTranscriptLine(line);
      if (decoded.kind !== 'entry') {
        continue;
      }
      const entry = decoded.entry;
      switch (entry.type) {
        case 'custom-title':
          metadata.customTitle = entry.customTitle;
          break;
        case 'ai-title':
          metadata.aiTitle = entry.aiTitle;
          break;
        case 'last-prompt':
          metadata.lastPrompt = entry.lastPrompt;
          break;
        case 'summary':
          metadata.summary = entry.summary;
          break;
        case 'tag':
          metadata.tag = entry.tag;
          break;
        case 'workspace-directories':
          // 【補足】ディスク上のデータは信用せず、本当に文字列配列のときだけ採用する。
          if (
            Array.isArray(entry.directories) &&
            entry.directories.every((d): d is string => typeof d === 'string')
          ) {
            metadata.directories = entry.directories as readonly string[];
          }
          break;
        default:
          break;
      }
    }
  } catch {
    // Fail-stop: if the tail cannot be read, fall back to metadata-free result.
    // フェイルストップ: 末尾を読めなかった場合は、メタデータ無しの結果にフォールバックする。
    // 【補足】一覧表示のためのベストエフォート処理なので、1 ファイルの読み取り失敗で一覧全体を失敗させない。
  }

  return metadata;
}
