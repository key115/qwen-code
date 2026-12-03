/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ADAPTER,
  ExplorerError,
  MAX_SNAPSHOT_BYTES,
  MAX_SOURCE_BYTES,
  reportSnapshotSchema,
} from './contracts.js';
import type { ReportSnapshot } from './contracts.js';
import { parseVitestReport } from './vitest-report.js';

// 【補足】このファイルの役割: レポートの取り込みと、不変（immutable）スナップショットの保存・読込を担う
// ReportStore を定義する。mcp.ts の test_report_import が importReport() を、test_report_query /
// test_report_show が load() を呼ぶ。main.ts で起動時に 1 インスタンスだけ作られる。
// 保存先: <workspaceRoot>/.qwen/test-failure-explorer/reports/<reportId>.json
//
// 【補足】セキュリティ上の主な配慮（LLM が渡すパスやレポートは信頼できない前提）:
// - ワークスペース外のファイルを読まない（.. の禁止、realpath でシンボリックリンク解決後に範囲チェック）
// - シンボリックリンクを辿らない（O_NOFOLLOW、キャッシュディレクトリも lstat で実ディレクトリか確認）
// - サイズ上限を守りながら読む（巨大ファイルでメモリを使い切らない）
// - 読んでいる途中にファイルが書き換わったら拒否する（書き込み途中のレポートを取り込まない）
// - 保存はテンポラリファイル → ハードリンクで公開（不完全なファイルが見えない・並行取り込みで上書きしない）
const reportIdPattern = /^r1_[0-9a-f]{64}$/;

// 【補足】文字列またはバイト列の SHA-256 を 16 進文字列で返す。
function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// 【補足】path が root の「内側」（root 自身は含まない）にあるかを判定する。
// relative() の結果が '' なら同一、絶対パスなら別ドライブ（Windows）、'..' で始まれば外側。
function inside(root: string, path: string): boolean {
  const tail = relative(root, path);
  return (
    tail !== '' &&
    !isAbsolute(tail) &&
    tail !== '..' &&
    !tail.startsWith(`..${sep}`)
  );
}

// 【補足】snapshotChecksum フィールドを除いた本体を JSON 化して SHA-256 を取る。
// 分割代入の `snapshotChecksum: _checksum, ...body` で、そのフィールドだけ取り除いた残りを body に得ている
// （先頭 `_` は「使わない変数」を示す慣習で、lint の未使用変数警告を避ける）。
function checksum(snapshot: ReportSnapshot): string {
  const { snapshotChecksum: _checksum, ...body } = snapshot;
  return digest(JSON.stringify(body));
}

// 【補足】スナップショットを JSON.stringify したときのバイト数を、実際に文字列を作らずに見積もる。
// 再帰的に値を辿り、配列/オブジェクトは括弧 2 文字 + カンマ数、キーは "key": の分、プリミティブは
// その JSON 表現のバイト数を加算し、上限を超えた時点で即座に例外を投げる。
// 同じ長い文字列が大量に繰り返されるレポートだと、正規化後の JSON が元ファイルより何倍も大きくなり
// 得るため、巨大な文字列を確保する前に止める目的（下の英語コメント参照）。
function checkSnapshotSize(snapshot: ReportSnapshot): void {
  let bytes = 0;
  const add = (count: number) => {
    bytes += count;
    if (bytes > MAX_SNAPSHOT_BYTES)
      throw new ExplorerError(
        'REPORT_TOO_LARGE',
        'Normalized snapshot exceeds the byte limit.',
      );
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      add(2 + Math.max(0, value.length - 1));
      for (const entry of value) visit(entry);
    } else if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value).filter(
        ([, entry]) => entry !== undefined,
      );
      add(2 + Math.max(0, entries.length - 1));
      for (const [key, entry] of entries) {
        add(Buffer.byteLength(JSON.stringify(key)) + 1);
        visit(entry);
      }
    } else {
      add(Buffer.byteLength(JSON.stringify(value)));
    }
  };
  // 【補足】↓ 訳: 完全な JSON スナップショット文字列を確保する前に、繰り返し出現する元文字列の分も数えておく。
  // Count repeated source strings before allocating a complete JSON snapshot.
  visit(snapshot);
}

// 【補足】ファイルを上限 max バイトまで安全に読む。手順:
// 1. O_NOFOLLOW（シンボリックリンクなら open 失敗）、O_NONBLOCK（FIFO などで読み込みが固まらない）で開く
//    （`?? 0` はその定数が無い OS（Windows など）では 0、つまりフラグなしにするため）
// 2. 通常ファイルか、サイズが上限以下かを確認
// 3. 64 KiB ずつ読み、合計が max を超えたら中断（stat のサイズを信用せず実際の読み取り量でも確認）
// 4. 読み終えたら再度 stat/lstat し、サイズ・更新時刻・inode などが読み始めと同じか確認
//    （途中で書き換え・差し替えがあれば拒否）
// checkCtime=false は load() 用。ctime（inode 変更時刻）はハードリンク数の変化でも変わるため。
// signal が中断されたら throwIfAborted() で AbortError を投げて途中で止まる。
async function readBounded(
  path: string,
  max: number,
  signal?: AbortSignal,
  checkCtime = true,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await file.stat();
    if (!before.isFile())
      throw new ExplorerError(
        'INVALID_REPORT',
        'Expected a regular JSON file.',
      );
    if (before.size > max)
      throw new ExplorerError(
        'REPORT_TOO_LARGE',
        'File exceeds the byte limit.',
      );
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= max) {
      signal?.throwIfAborted();
      const chunk = Buffer.alloc(Math.min(64 * 1024, max + 1 - size));
      const { bytesRead } = await file.read(chunk);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > max)
        throw new ExplorerError(
          'REPORT_TOO_LARGE',
          'File exceeds the byte limit.',
        );
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const after = await file.stat();
    const current = await lstat(path);
    if (
      size !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      (checkCtime && after.ctimeMs !== before.ctimeMs) ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      current.isSymbolicLink()
    ) {
      throw new ExplorerError(
        'INVALID_REPORT',
        'File changed during reading; import it again when writing has finished.',
      );
    }
    return Buffer.concat(chunks, size);
  } finally {
    await file.close();
  }
}

// 【補足】UTF-8 として厳密にデコード（不正バイト列は fatal: true で例外）し、JSON として解析する。
// 失敗理由の詳細は出さず INVALID_REPORT にまとめる。
function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ExplorerError('INVALID_REPORT', 'Expected complete UTF-8 JSON.');
  }
}

// 【補足】レポートストア本体。コンストラクタは private で、非同期の検証が必要なため
// static ファクトリ create() からのみ生成する（コンストラクタは async にできないため。Java の
// static ファクトリメソッドと同じパターン）。workspaceRoot は realpath で正規化済みの絶対パス。
export class ReportStore {
  private constructor(readonly workspaceRoot: string) {}

  // 【補足】root は環境変数 QWEN_TEST_EXPLORER_WORKSPACE_ROOT の値。未設定・相対パス・
  // "${" を含む（拡張マニフェストの ${workspacePath} が展開されずに渡された）場合は拒否する。
  // カレントディレクトリへのフォールバックはしない（意図しない場所を読まないため）。
  static async create(root: string | undefined): Promise<ReportStore> {
    if (!root || !isAbsolute(root) || root.includes('${')) {
      throw new ExplorerError(
        'PATH_OUTSIDE_WORKSPACE',
        'QWEN_TEST_EXPLORER_WORKSPACE_ROOT must be an expanded absolute directory.',
      );
    }
    try {
      const canonical = await realpath(root);
      if (!(await lstat(canonical)).isDirectory())
        throw new Error('Not a directory');
      return new ReportStore(canonical);
    } catch {
      throw new ExplorerError(
        'PATH_OUTSIDE_WORKSPACE',
        'The configured workspace root is not an accessible directory.',
      );
    }
  }

  // 【補足】reportId を決定的に計算する。ID 形式バージョン 1・変換器情報・ワークスペースルート・
  // 正規化済み相対パス・元ファイルの SHA-256 をまとめてハッシュするので、
  // 同じ場所の同じ内容のファイルは何度取り込んでも同じ ID になる（冪等）。
  private id(relativePath: string, sourceHash: string): string {
    return `r1_${digest(JSON.stringify([1, ADAPTER, this.workspaceRoot, relativePath, sourceHash]))}`;
  }

  // 【補足】.qwen/test-failure-explorer/reports を 1 階層ずつ辿り、各階層が本物のディレクトリで
  // シンボリックリンクでないことを確認する（リンク経由でワークスペース外に書かされるのを防ぐ）。
  // create=true なら存在しない階層を所有者のみアクセス可（0o700）で作成し、既存（EEXIST）は無視する。
  private async cacheDirectory(create: boolean): Promise<string> {
    let directory = this.workspaceRoot;
    for (const part of ['.qwen', 'test-failure-explorer', 'reports']) {
      directory = join(directory, part);
      if (create)
        await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'EEXIST'
            )
          )
            throw error;
        });
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ExplorerError(
          'PATH_OUTSIDE_WORKSPACE',
          'The report cache must contain real workspace directories, not symlinks.',
        );
      }
    }
    return directory;
  }

  // 【補足】保存済みスナップショットを読み込み、整合性を検証して返す。
  // 1. reportId の形式チェック（パストラバーサル防止も兼ねる）
  // 2. ファイルを上限付きで読み、zod スキーマで検証
  // 3. 中の reportId・パスとハッシュから再計算した ID・チェックサムがすべて一致するか確認
  // 途中のどんな失敗も（ワークスペース外アクセス以外は）REPORT_UNAVAILABLE に統一する。
  // catch 内の signal?.throwIfAborted() は、キャンセルが原因の失敗ならエラー変換せず中断として扱うため。
  async load(reportId: string, signal?: AbortSignal): Promise<ReportSnapshot> {
    if (!reportIdPattern.test(reportId))
      throw new ExplorerError('INVALID_QUERY', 'Invalid reportId.');
    try {
      const directory = await this.cacheDirectory(false);
      const snapshot = reportSnapshotSchema.parse(
        parseJson(
          await readBounded(
            join(directory, `${reportId}.json`),
            MAX_SNAPSHOT_BYTES,
            signal,
            // Removing the publication hard link changes ctime, not bytes.
            // （訳）公開に使ったハードリンク（一時ファイル側）を削除すると ctime は変わるが中身のバイトは変わらないため、ctime は比較しない。
            false,
          ),
        ),
      );
      if (
        snapshot.reportId !== reportId ||
        this.id(snapshot.source.relativePath, snapshot.source.sha256) !==
          reportId ||
        checksum(snapshot) !== snapshot.snapshotChecksum
      ) {
        throw new Error('Snapshot integrity mismatch');
      }
      signal?.throwIfAborted();
      return snapshot;
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error instanceof ExplorerError &&
        error.code === 'PATH_OUTSIDE_WORKSPACE'
      )
        throw error;
      throw new ExplorerError(
        'REPORT_UNAVAILABLE',
        'Report snapshot is missing or corrupt. Check the cache and import the source report again.',
      );
    }
  }

  // 【補足】ワークスペース相対パスの Vitest JSON を取り込み、スナップショットとして保存して返す。手順:
  // 1. パスの形式チェック（絶対パス・".."・.json 以外を拒否）
  // 2. realpath でシンボリックリンクを解決し、実体がワークスペース内か確認
  // 3. 上限付きで読み、読み終えた後も realpath が変わっていないか確認
  // 4. parseVitestReport()（vitest-report.ts）で正規化し、reportId を計算してスナップショットを構築
  //    （checksum は一旦ダミーの 0 埋めでスキーマ検証を通し、サイズ確認後に本当の値を入れる）
  // 5. 既に同じ reportId のファイルがあれば保存せず load() して返す（冪等）
  // 6. 無ければ一時ファイルに書いて fsync し、link() でターゲット名に公開して load() で読み直す
  // 7. finally で一時ファイルを必ず削除する
  async importReport(
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<ReportSnapshot> {
    if (
      typeof relativePath !== 'string' ||
      !relativePath ||
      isAbsolute(relativePath) ||
      relativePath.split(/[\\/]/).includes('..') ||
      extname(relativePath).toLowerCase() !== '.json'
    ) {
      throw new ExplorerError(
        'PATH_OUTSIDE_WORKSPACE',
        'Provide a workspace-relative .json path without traversal.',
      );
    }
    let sourcePath: string;
    try {
      sourcePath = await realpath(resolve(this.workspaceRoot, relativePath));
    } catch {
      throw new ExplorerError(
        'INVALID_REPORT',
        'Source report is not accessible.',
      );
    }
    if (!inside(this.workspaceRoot, sourcePath))
      throw new ExplorerError(
        'PATH_OUTSIDE_WORKSPACE',
        'Source report resolves outside this workspace.',
      );
    const normalizedPath = relative(this.workspaceRoot, sourcePath)
      .split(sep)
      .join('/');
    let bytes: Buffer;
    try {
      bytes = await readBounded(sourcePath, MAX_SOURCE_BYTES, signal);
      if ((await realpath(sourcePath)) !== sourcePath)
        throw new ExplorerError(
          'PATH_OUTSIDE_WORKSPACE',
          'Source path changed during reading.',
        );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ExplorerError) throw error;
      throw new ExplorerError(
        'INVALID_REPORT',
        'Could not read a regular source report.',
      );
    }
    const normalized = parseVitestReport(parseJson(bytes));
    const sourceHash = digest(bytes);
    const reportId = this.id(normalizedPath, sourceHash);
    const snapshot = reportSnapshotSchema.parse({
      ...normalized,
      schemaVersion: 1,
      reportId,
      source: {
        relativePath: normalizedPath,
        sha256: sourceHash,
        bytes: bytes.length,
      },
      importedAt: new Date().toISOString(),
      snapshotChecksum: '0'.repeat(64),
    });
    checkSnapshotSize(snapshot);
    snapshot.snapshotChecksum = checksum(snapshot);
    const serialized = JSON.stringify(snapshot);
    signal?.throwIfAborted();
    let temporary: string | undefined;
    try {
      const directory = await this.cacheDirectory(true);
      const target = join(directory, `${reportId}.json`);
      try {
        await lstat(target);
        return await this.load(reportId, signal);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )
        )
          throw error;
      }
      // 【補足】'wx' は「新規作成のみ（既存なら失敗）」、0o600 は所有者のみ読み書き可。
      // handle.sync() でディスクへの書き込み完了を待ってから公開する。
      temporary = join(directory, `.import-${randomUUID()}.tmp`);
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(serialized, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      signal?.throwIfAborted();
      // 【補足】公開直前にもう一度、キャッシュディレクトリがシンボリックリンクに差し替えられていないか確認する。
      await this.cacheDirectory(false);
      try {
        // link publishes a complete file without replacing a concurrent import.
        // （訳）link（ハードリンク作成）なら書き込み完了済みのファイルを一度に公開でき、並行して行われた
        // 別の取り込み結果を上書きもしない（既に存在すれば EEXIST になり、その既存ファイルを使う）。
        // rename だと既存ファイルを置き換えてしまう点が異なる。
        await link(temporary, target);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            'code' in error &&
            error.code === 'EEXIST'
          )
        )
          throw error;
      }
      return await this.load(reportId, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ExplorerError) throw error;
      throw new ExplorerError(
        'STORAGE_ERROR',
        'Could not persist the report snapshot. Check the workspace cache directory.',
      );
    } finally {
      if (temporary) await unlink(temporary).catch(() => undefined);
    }
  }
}
