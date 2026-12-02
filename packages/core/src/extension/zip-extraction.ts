/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { open, type Entry, type ZipFile } from 'yauzl';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARCHIVE_PATH_BYTES,
  type TarArchiveSafetyOptions,
} from './archive-safety.js';

// 【補足】このファイルの役割: 拡張機能のダウンロード物（.zip）を安全に展開する。
// 主な呼び出し元: packages/core/src/extension/github.ts の extractFile()（.zip の場合に extractZipArchive を呼ぶ）。
// ZIP は信頼できない入力なので、以下の攻撃・事故を防ぐ検査を行う:
//   - Zip Slip（`../` や絶対パスで展開先の外へ書き込む）: isWithinRoot / ensureDirectoryWithinRoot で拒否。
//   - シンボリックリンク経由の書き込み: シンボリックリンクのエントリや、既存シンボリックリンクを経由する書き込みを拒否。
//   - Zip Bomb（展開サイズの爆発）: enforceResourceLimits 時にエントリ数・合計サイズ・パス長・重複を制限し、
//     実際の書き込みバイト数が宣言サイズを超えたら中断する。
// 処理は yauzl ライブラリを lazyEntries モード（1 エントリずつ readEntry() で読み進める）で使い、
// 中断シグナル（AbortSignal）でいつでもキャンセルできる。

// 【補足】ZIP の外部属性（externalFileAttributes）上位 16bit に格納される UNIX の st_mode のビット定義。
// 0xf000 でファイル種別部分を取り出し、ディレクトリ(0x4000)/シンボリックリンク(0xa000)/通常ファイル(0x8000)を判定する。
// DOS 由来の ZIP では属性 16（0x10）がディレクトリを意味する。
const ZIP_FILE_TYPE_MASK = 0xf000;
const ZIP_DIRECTORY_TYPE = 0x4000;
const ZIP_SYMBOLIC_LINK_TYPE = 0xa000;
const ZIP_REGULAR_FILE_TYPE = 0x8000;
const ZIP_DOS_DIRECTORY_ATTRIBUTE = 16;
const MAX_REPORTED_ZIP_PATH_LENGTH = 200;

// 【補足】エラーメッセージに埋め込むパスを、制御文字除去＋200 文字で切り詰めて安全な表示用にする。
// 悪意ある ZIP のファイル名で端末表示を乱されないようにするため。
function formatZipPath(value: string): string {
  const sanitized = stripAnsiAndControl(value);
  if (sanitized.length <= MAX_REPORTED_ZIP_PATH_LENGTH) return sanitized;
  return `${sanitized.slice(0, MAX_REPORTED_ZIP_PATH_LENGTH - 3)}...`;
}

// 【補足】candidate が root 自身またはその配下にあるかを判定する（Zip Slip 対策の中核）。
// path.relative の結果が `..` で始まる、または絶対パス（Windows の別ドライブ等）なら root の外。
function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function getEntryMode(entry: Entry): number {
  return (entry.externalFileAttributes >>> 16) & 0xffff;
}

// 【補足】ディレクトリ判定は 3 通り: UNIX モードがディレクトリ、名前が `/` で終わる、
// または作成元が MS-DOS（versionMadeBy 上位バイト 0）で属性がディレクトリ（16）。
function isDirectoryEntry(entry: Entry, mode: number): boolean {
  if ((mode & ZIP_FILE_TYPE_MASK) === ZIP_DIRECTORY_TYPE) return true;
  if (entry.fileName.endsWith('/')) return true;
  const madeBy = entry.versionMadeBy >>> 8;
  return (
    madeBy === 0 && entry.externalFileAttributes === ZIP_DOS_DIRECTORY_ATTRIBUTE
  );
}

function isSymbolicLinkEntry(mode: number): boolean {
  return (mode & ZIP_FILE_TYPE_MASK) === ZIP_SYMBOLIC_LINK_TYPE;
}

// 【補足】コールバック形式の yauzl.open を Promise 化し、AbortSignal に対応させる。
// 中断が先に来たら即 reject し、後から open が完了しても zipFile を close してリークを防ぐ。
// `{ once: true }` でリスナーは 1 回呼ばれたら自動解除される。
function openZipFile(file: string, signal?: AbortSignal): Promise<ZipFile> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    open(file, { lazyEntries: true }, (error, zipFile) => {
      signal?.removeEventListener('abort', onAbort);
      if (aborted || signal?.aborted) {
        zipFile?.close();
        reject(signal?.reason);
      } else if (error) {
        reject(error);
      } else {
        resolve(zipFile);
      }
    });
  });
}

// 【補足】1 エントリ分の展開済みデータを読む Readable ストリームを Promise で取得する。
function openEntryStream(
  zipFile: ZipFile,
  entry: Entry,
  signal?: AbortSignal,
): Promise<Readable> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
      } else if (signal?.aborted) {
        stream.destroy();
        reject(signal.reason);
      } else {
        resolve(stream);
      }
    });
  });
}

// 【補足】書き込み先にすでにシンボリックリンクがあれば拒否する（リンク先＝展開先の外へ書き込まれるのを防ぐ）。
// lstat はリンクを辿らずにリンク自体の情報を返す。ENOENT（存在しない）は正常ケース。
async function rejectExistingSymbolicLink(destination: string): Promise<void> {
  try {
    const stats = await fs.promises.lstat(destination);
    if (stats.isSymbolicLink()) {
      throw new Error(
        `Refusing to extract through existing symbolic link: ${formatZipPath(destination)}`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// 【補足】root から destination までのディレクトリを 1 段ずつ作成・検証する（mkdir -p 相当だが安全版）。
// 各段で: 既存ならシンボリックリンクや非ディレクトリでないことを確認、無ければ mkdir（最後の段だけ mode を指定）。
// mkdir が EEXIST で失敗した場合（並行して作られた等）も再度 lstat で検証する。
// 最後に realpath で正規化したパスが root 配下にあることを再確認する（TOCTOU 的なすり抜けへの最終防御）。
async function ensureDirectoryWithinRoot(
  root: string,
  destination: string,
  mode?: number,
): Promise<void> {
  const relative = path.relative(root, destination);
  const segments = relative.split(path.sep).filter(Boolean);
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    try {
      const stats = await fs.promises.lstat(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(
          `Refusing to extract through non-directory path: ${formatZipPath(current)}`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        await fs.promises.mkdir(current, {
          ...(index === segments.length - 1 && mode !== undefined
            ? { mode }
            : {}),
        });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw mkdirError;
        }
        const stats = await fs.promises.lstat(current);
        if (stats.isSymbolicLink() || !stats.isDirectory()) {
          throw new Error(
            `Refusing to extract through non-directory path: ${formatZipPath(current)}`,
          );
        }
      }
    }
  }
  const canonical = await fs.promises.realpath(destination);
  if (!isWithinRoot(root, canonical)) {
    throw new Error(
      `Out of bound path "${formatZipPath(canonical)}" found while preparing extraction`,
    );
  }
}

// 【補足】1 エントリを展開する。手順:
//   1. macOS が付ける `__MACOSX/` メタデータは無視する。
//   2. シンボリックリンクは常に拒否。enforceResourceLimits 時はディレクトリ/通常ファイル以外（デバイス等）も拒否。
//   3. 展開先パスが root 配下か確認し、親ディレクトリを安全に作成する。
//   4. 通常ファイルなら Transform ストリームで書き込みバイト数を数えつつ書き出す。
//      enforceResourceLimits 時は、宣言サイズ（uncompressedSize）を超えたら中断（ヘッダーを偽装した Zip Bomb 対策）。
// パーミッションは ZIP 内のモードの下位 9bit（rwx）のみ使い、無ければ 755/644 を既定にする。
async function extractEntry(
  zipFile: ZipFile,
  entry: Entry,
  root: string,
  signal?: AbortSignal,
  enforceResourceLimits = false,
): Promise<void> {
  signal?.throwIfAborted();
  if (entry.fileName.startsWith('__MACOSX/')) return;

  const mode = getEntryMode(entry);
  const reportedEntryName = formatZipPath(entry.fileName);
  if (isSymbolicLinkEntry(mode)) {
    throw new Error(
      `Zip archive contains unsupported symbolic link entry: ${reportedEntryName}`,
    );
  }
  if (
    enforceResourceLimits &&
    ![0, ZIP_DIRECTORY_TYPE, ZIP_REGULAR_FILE_TYPE].includes(
      mode & ZIP_FILE_TYPE_MASK,
    )
  )
    throw new Error('Zip archive contains an unsupported resource type.');

  const destination = path.resolve(root, entry.fileName);
  if (!isWithinRoot(root, destination)) {
    throw new Error(
      `Out of bound path "${formatZipPath(destination)}" found while processing file ${reportedEntryName}`,
    );
  }

  const isDirectory = isDirectoryEntry(entry, mode);
  const permissions = (mode || (isDirectory ? 0o755 : 0o644)) & 0o777;
  const destinationDirectory = isDirectory
    ? destination
    : path.dirname(destination);
  await ensureDirectoryWithinRoot(
    root,
    destinationDirectory,
    isDirectory ? permissions : undefined,
  );
  signal?.throwIfAborted();
  if (isDirectory) return;

  await rejectExistingSymbolicLink(destination);
  signal?.throwIfAborted();
  const readStream = await openEntryStream(zipFile, entry, signal);
  try {
    let written = 0;
    await pipeline(
      readStream,
      new Transform({
        transform(chunk, _encoding, done) {
          written += chunk.length;
          if (enforceResourceLimits && written > entry.uncompressedSize)
            done(new Error('Zip entry exceeds its declared size.'));
          else done(null, chunk);
        },
      }),
      fs.createWriteStream(destination, { mode: permissions }),
      { signal },
    );
  } catch (error) {
    readStream.destroy();
    signal?.throwIfAborted();
    throw error;
  }
}

// 【補足】yauzl のイベント（entry / error / close）を Promise にまとめ、全エントリを順番に展開する。
// lazyEntries モードなので、1 エントリの展開完了後に readEntry() を呼んで次の 'entry' イベントを発生させる
// （＝ 直列処理。同時に複数ファイルを書き込まない）。
// settled フラグで resolve/reject を 1 回に限定し、finish でリスナーを解除してリークを防ぐ。
// 'close' イベント（全エントリ読了後に発生）で正常終了とみなす。
function extractEntries(
  zipFile: ZipFile,
  root: string,
  signal?: AbortSignal,
  options: TarArchiveSafetyOptions = {},
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    let count = 0;
    let expanded = 0;
    let pathBytes = 0;
    const paths = new Set<string>();
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      zipFile.removeListener('close', onClose);
      zipFile.removeListener('entry', onEntry);
      if (error === undefined) resolve();
      else reject(error);
    };
    const fail = (error: unknown) => {
      finish(error);
      zipFile.close();
    };
    const onAbort = () => fail(signal?.reason);
    const onError = (error: Error) => fail(error);
    const onClose = () => {
      zipFile.removeListener('error', onError);
      finish();
    };
    const onEntry = (entry: Entry) => {
      // 【補足】リソース制限: エントリ数・展開後合計サイズ・パス名の合計バイト数の上限と、
      // 正規化後に同じパスとなる重複エントリ（上書き攻撃に使われうる）を検査する。
      if (options.enforceResourceLimits) {
        count++;
        expanded += entry.uncompressedSize;
        pathBytes += Buffer.byteLength(entry.fileName);
        const name = path.posix.normalize(entry.fileName).replace(/\/$/u, '');
        if (
          count > MAX_ARCHIVE_ENTRIES ||
          !Number.isSafeInteger(entry.uncompressedSize) ||
          entry.uncompressedSize < 0 ||
          expanded > MAX_ARCHIVE_EXPANDED_BYTES ||
          pathBytes > MAX_ARCHIVE_PATH_BYTES ||
          paths.has(name)
        ) {
          fail(new Error('Zip archive resource limit or duplicate path.'));
          return;
        }
        paths.add(name);
      }
      void extractEntry(
        zipFile,
        entry,
        root,
        signal,
        options.enforceResourceLimits,
      ).then(
        () => {
          if (!settled) zipFile.readEntry();
        },
        (error: unknown) => fail(error),
      );
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    zipFile.on('error', onError);
    zipFile.on('close', onClose);
    zipFile.on('entry', onEntry);
    if (signal?.aborted) onAbort();
    else zipFile.readEntry();
  });
}

// 【補足】公開 API。ZIP ファイル file を絶対パス destination に展開する。
// destination を作成後に realpath で実体パスへ正規化し、それを root として以降の範囲チェックに使う。
// 中断された場合は、他のエラーより中断理由（signal.reason）を優先して投げる（throwIfAborted）。
export async function extractZipArchive(
  file: string,
  destination: string,
  signal?: AbortSignal,
  options: TarArchiveSafetyOptions = {},
): Promise<void> {
  signal?.throwIfAborted();
  if (!path.isAbsolute(destination)) {
    throw new Error('Target directory is expected to be absolute');
  }
  await fs.promises.mkdir(destination, { recursive: true });
  const root = await fs.promises.realpath(destination);
  signal?.throwIfAborted();
  const zipFile = await openZipFile(file, signal);
  try {
    await extractEntries(zipFile, root, signal, options);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
