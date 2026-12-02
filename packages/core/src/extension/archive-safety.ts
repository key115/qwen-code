/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import { isSubpath } from '../utils/paths.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';

// 【補足】このファイルの役割: 拡張機能のインストール時にダウンロードした tar アーカイブ
// （npm の tarball や GitHub のアーカイブ）を「展開する前に」走査し、危険なエントリを拒否する安全検査。
//   - assertTarArchiveLinksAreSafe(): アーカイブ内のシンボリックリンク/ハードリンクの検査と、
//     エントリ数・展開後サイズの上限（いわゆる zip bomb / tar bomb 対策）。
//   - assertDirectorySymlinksAreSafe(): 展開・移動した後のディレクトリツリーを実ファイルシステム上で再検査。
// 呼び出し元: packages/core/src/extension/npm.ts、packages/core/src/extension/github.ts
// （tar 展開前の検査、github.ts は展開後ツリーの検査も）、packages/core/src/extension/extensionManager.ts
// （ローカルソースツリーの検査）。
// 上限定数は packages/core/src/extension/zip-extraction.ts と managed-package.ts でも共有されている。

// 【補足】エラーメッセージに載せるエントリパスの最大長と、列挙する不正リンク数の上限、
// 許容するリンクエントリ総数。下の export 定数は資源上限（エントリ 10 万件、展開後 1 GiB、
// パス文字列の合計 8 MiB）。
const MAX_REPORTED_ENTRY_PATH_LENGTH = 200;
const MAX_REPORTED_LINK_ENTRIES = 10;
const MAX_LINK_ENTRIES = 100;
export const MAX_ARCHIVE_ENTRIES = 100_000;
export const MAX_ARCHIVE_EXPANDED_BYTES = 1024 * 1024 * 1024;
export const MAX_ARCHIVE_PATH_BYTES = 8 * 1024 * 1024;

export interface TarArchiveSafetyOptions {
  /**
   * Enforce the entry-count and expanded-size ceilings. Kept off by default
   * so local, npm, and release archives keep their pre-existing behavior;
   * enable it only for untrusted network archives such as the older-Git
   * public GitHub archive fallback.
   *
   * 日本語
   * エントリ数と展開後サイズの上限を強制する。ローカル・npm・リリースのアーカイブが
   * 従来どおりの挙動を保つよう既定ではオフ。古い Git 向けの公開 GitHub アーカイブへの
   * フォールバックのような、信頼できないネットワーク由来のアーカイブに対してのみ有効にする。
   */
  enforceResourceLimits?: boolean;
  /**
   * Accept symbolic-link entries that point directly to regular files in the
   * archive, instead of rejecting every link entry. Kept off by default so
   * local, npm, and release archives keep their pre-existing fail-closed
   * behavior; enable it only for the public GitHub archive fallback.
   * Callers that move or flatten the extracted tree must then run
   * `assertDirectorySymlinksAreSafe` against the final layout.
   *
   * Hard links stay unsupported either way: a hard-link entry names another
   * archive entry rather than a path on disk, so it needs a different
   * containment argument than the one made here.
   *
   * 日本語
   * すべてのリンクエントリを拒否する代わりに、アーカイブ内の通常ファイルを直接指す
   * シンボリックリンクのエントリを受け入れる。ローカル・npm・リリースのアーカイブが
   * 従来どおり「疑わしければ拒否（fail-closed）」の挙動を保つよう既定ではオフ。
   * 公開 GitHub アーカイブへのフォールバックでのみ有効にする。
   * 展開したツリーを移動したり平坦化したりする呼び出し側は、その後の最終的な配置に対して
   * `assertDirectorySymlinksAreSafe` を実行しなければならない。
   *
   * ハードリンクはどちらの設定でも非対応のまま: ハードリンクのエントリはディスク上のパスではなく
   * アーカイブ内の別エントリを指すため、ここで行っている封じ込めの論証とは別の論証が必要になる。
   */
  allowContainedSymlinks?: boolean;
}

// 【補足】'C:' のようなドライブ指定、または '\' で始まる Windows の絶対パスを検出する正規表現。
// REGULAR_FILE_TYPES は node-tar が通常ファイルに付けるエントリ種別名の集合。
const WINDOWS_ABSOLUTE_PATH = /^(?:[a-zA-Z]:|\\)/;
const REGULAR_FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

interface AcceptedSymlink {
  entryPath: string;
  targetPath: string;
}

interface ArchiveEntry {
  type: string;
}

// 【補足】アーカイブ内のエントリパスを POSIX 形式に正規化する（Windows では '\' を '/' に置換）。
// 'a/./b/' → 'a/b' のように '.'・'..' を整理し、末尾のスラッシュを除去する（ルート '/' 自体は残す）。
// 重複エントリ検出やリンク先との突き合わせのキーとして使う。
function normalizeArchiveEntryPath(entryPath: string): string {
  const normalized = path.posix.normalize(
    process.platform === 'win32' ? entryPath.replaceAll('\\', '/') : entryPath,
  );
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/**
 * Decide containment from the archive's own entry paths rather than from the
 * extracted tree. The judgement has to hold before anything is written, and
 * the destination directory may not exist yet, so no filesystem state is
 * consulted and no link is ever followed to make this call.
 *
 * 日本語
 * 封じ込め（containment）の判定は、展開後のツリーではなくアーカイブ自身のエントリパスから行う。
 * この判定は何かを書き込む前に成立していなければならず、展開先ディレクトリもまだ存在しない
 * かもしれないので、ファイルシステムの状態は一切参照せず、判定のためにリンクをたどることもしない。
 *
 * 【補足】戻り値: リンク先がアーカイブ内に収まると判断できれば、正規化したリンク先パス
 * （アーカイブルート相対）を返す。次のいずれかなら undefined（＝受け入れ不可）:
 *   - リンク先が空、または '\' を含む / エントリ自体やリンク先が絶対パス / エントリが '.'・'..' やルート外
 *   - 解決結果がルートそのもの・ルート外・リンク自身・リンク自身の祖先ディレクトリ（自己参照ループ）
 */
function resolveContainedSymlinkTarget(
  entryPath: string,
  linkPath: string | undefined,
): string | undefined {
  if (!linkPath || linkPath.includes('\\')) return undefined;
  const normalizedEntry = normalizeArchiveEntryPath(entryPath);
  if (
    normalizedEntry === '.' ||
    normalizedEntry === '..' ||
    normalizedEntry.startsWith('../') ||
    path.posix.isAbsolute(normalizedEntry) ||
    WINDOWS_ABSOLUTE_PATH.test(entryPath) ||
    path.posix.isAbsolute(linkPath) ||
    WINDOWS_ABSOLUTE_PATH.test(linkPath)
  ) {
    return undefined;
  }
  // Resolve the target against the directory holding the link, so that
  // `docs/link.md -> ../real.md` stays inside while a root-level
  // `link.md -> ../real.md` does not.
  // リンク先はリンクを含むディレクトリを基準に解決する。こうすると
  // `docs/link.md -> ../real.md` は内側に収まり、ルート直下の `link.md -> ../real.md` は外に出る（と判定される）。
  const containingDirectory = path.posix.dirname(normalizedEntry);
  const resolved = path.posix.normalize(
    path.posix.join(containingDirectory, linkPath),
  );
  if (
    resolved === '.' ||
    resolved === '..' ||
    resolved.startsWith('../') ||
    normalizedEntry === resolved ||
    normalizedEntry.startsWith(`${resolved}/`)
  ) {
    return undefined;
  }
  return resolved;
}

// 【補足】エラーメッセージ用にエントリパスを整形する。悪意あるアーカイブがパス名に ANSI エスケープや
// 制御文字を仕込んで端末表示を乱すのを防ぐため除去し、長すぎる場合は 200 文字で切り詰める。
function formatEntryPath(entryPath: string): string {
  const sanitized = stripAnsiAndControl(entryPath);
  if (sanitized.length <= MAX_REPORTED_ENTRY_PATH_LENGTH) return sanitized;
  return `${sanitized.slice(0, MAX_REPORTED_ENTRY_PATH_LENGTH - 3)}...`;
}

// 【補足】candidate が root の「真の」配下にあるか（root と同一パスは false）。
function isContainedPath(root: string, candidate: string): boolean {
  return isSubpath(root, candidate) && path.relative(root, candidate) !== '';
}

// 【補足】tar アーカイブを展開せずに一覧（tar.t = list）モードでストリーム読みし、全エントリを検査する。
// 問題があれば Error を投げる（呼び出し側はその場合展開しない）。signal で中断（AbortSignal）可能。
// 処理の流れ:
//   1. onReadEntry コールバックでエントリを 1 件ずつ検査する:
//      - allowContainedSymlinks 時: 重複パスを拒否し、全エントリのパスと種別を archiveEntries に記録
//        （後でリンク先が実在する通常ファイルか確かめるため）。
//      - enforceResourceLimits 時: 通常ファイル/ディレクトリ/リンク以外の種別（デバイスファイル等）を拒否し、
//        エントリ数と展開後サイズの上限を確認。
//      - リンクは総数上限を確認。allowContainedSymlinks なら内側を指すシンボリックリンクを
//        「受け入れ候補」に、それ以外（ハードリンク含む）は「非対応リンク」として記録する。
//   2. 致命的な違反は failValidation でストリームを破棄して即座に読み取りを打ち切る。
//   3. 読み終えたら、受け入れ候補のリンクについて「リンク先が通常ファイルとして存在するか」
//      「リンク自身の配下に別エントリが無いか（リンクをディレクトリのように使う攻撃の防止）」を検査する。
//   4. 非対応リンクが 1 件でもあれば、件数と（最大 10 件の）パスを含むエラーを投げる。
export async function assertTarArchiveLinksAreSafe(
  file: string,
  signal?: AbortSignal,
  options: TarArchiveSafetyOptions = {},
): Promise<void> {
  const enforceResourceLimits = options.enforceResourceLimits === true;
  const allowContainedSymlinks = options.allowContainedSymlinks === true;
  const unsupportedLinkPaths: string[] = [];
  const acceptedSymlinks: AcceptedSymlink[] = [];
  const archiveEntries = new Map<string, ArchiveEntry>();
  let unsupportedLinkCount = 0;
  let linkCount = 0;
  let entryCount = 0;
  let expandedBytes = 0;
  let retainedPathBytes = 0;
  let validationError: Error | undefined;
  const recordUnsupportedLink = (entryPath: string) => {
    unsupportedLinkCount += 1;
    if (unsupportedLinkPaths.length < MAX_REPORTED_LINK_ENTRIES) {
      unsupportedLinkPaths.push(
        formatEntryPath(entryPath) || '<sanitized empty path>',
      );
    }
  };
  // Stop reading as soon as validation fails instead of walking the rest of
  // a potentially hostile archive.
  // 検証が失敗したら、悪意があるかもしれないアーカイブの残りを読み続けず、すぐに読み取りをやめる。
  // 【補足】最初のエラーだけを保持する。`stream` は下で const 宣言されるが、このアロー関数が実行されるのは
  // ストリーム生成後（onReadEntry の中）なので、一時的デッドゾーン（TDZ）の問題は起きない。
  const failValidation = (error: Error) => {
    if (validationError) return;
    validationError = error;
    stream.destroy();
  };
  // Shared by both the entry-path and the accepted-link-target accounting
  // below, so the two stay under one budget instead of silently drifting.
  // 下のエントリパスと、受け入れたリンク先パスの両方の計上で共有する。こうすることで両者が
  // 1 つの予算（budget）の下に収まり、知らないうちに別々に膨らむことがない。
  // 【補足】メモリに保持するパス文字列の合計バイト数が MAX_ARCHIVE_PATH_BYTES を超えたら検証失敗とする
  // （巨大なパス名を大量に含むアーカイブでメモリを食い潰されるのを防ぐ）。
  const exceedsRetainedPathBudget = (value: string): boolean => {
    retainedPathBytes += Buffer.byteLength(value);
    if (retainedPathBytes > MAX_ARCHIVE_PATH_BYTES) {
      failValidation(
        new Error(
          `Tar archive path metadata exceeds ${MAX_ARCHIVE_PATH_BYTES} bytes.`,
        ),
      );
      return true;
    }
    return false;
  };
  const onReadEntry = (entry: tar.ReadEntry) => {
    if (validationError) return;
    const entryPath = normalizeArchiveEntryPath(entry.path);
    if (allowContainedSymlinks) {
      if (archiveEntries.has(entryPath)) {
        failValidation(
          new Error(
            `Tar archive contains duplicate entry path: ${formatEntryPath(entry.path)}`,
          ),
        );
        return;
      }
      if (exceedsRetainedPathBudget(entryPath)) return;
      archiveEntries.set(entryPath, { type: entry.type });
    }
    if (enforceResourceLimits) {
      if (
        !REGULAR_FILE_TYPES.has(entry.type) &&
        !['Directory', 'SymbolicLink', 'Link'].includes(entry.type)
      ) {
        failValidation(
          new Error('Tar archive contains an unsupported resource type.'),
        );
        return;
      }
      entryCount += 1;
      expandedBytes += entry.size;
      if (entryCount > MAX_ARCHIVE_ENTRIES) {
        failValidation(
          new Error(
            `Tar archive contains more than ${MAX_ARCHIVE_ENTRIES} entries.`,
          ),
        );
        return;
      }
      if (expandedBytes > MAX_ARCHIVE_EXPANDED_BYTES) {
        failValidation(
          new Error(
            `Tar archive expands beyond ${MAX_ARCHIVE_EXPANDED_BYTES} bytes.`,
          ),
        );
        return;
      }
    }
    if (entry.type === 'SymbolicLink' || entry.type === 'Link') {
      linkCount += 1;
      if (linkCount > MAX_LINK_ENTRIES) {
        const linkLabel = allowContainedSymlinks
          ? 'link entries.'
          : `unsupported link entries: ${unsupportedLinkPaths.join(', ')}`;
        failValidation(
          new Error(
            `Tar archive contains more than ${MAX_LINK_ENTRIES} ${linkLabel}`,
          ),
        );
        return;
      }
      // Hard links stay unsupported even here: the entry names another
      // archive entry rather than a path on disk, which needs a different
      // containment argument than the one made for symlinks.
      // ハードリンクはここでも非対応のまま: そのエントリはディスク上のパスではなくアーカイブ内の
      // 別エントリを指すため、シンボリックリンクについて行った封じ込めの論証とは別の論証が必要になる。
      if (allowContainedSymlinks && entry.type === 'SymbolicLink') {
        const targetPath = resolveContainedSymlinkTarget(
          entry.path,
          entry.linkpath,
        );
        if (targetPath) {
          if (exceedsRetainedPathBudget(targetPath)) return;
          acceptedSymlinks.push({ entryPath, targetPath });
          return;
        }
      }
      recordUnsupportedLink(entry.path);
    }
  };
  signal?.throwIfAborted();
  // Open the stream only after the abort check: entering with a pre-aborted
  // signal must not leave a live ReadStream behind (an unhandled ENOENT
  // 'error' event for a missing file, or a leaked fd otherwise).
  // ストリームは中断チェックの後に開く: 既に中断済みの signal で入ってきた場合に、生きた ReadStream を
  // 残してはならない（ファイルが無ければ未処理の ENOENT 'error' イベント、そうでなければ fd のリーク）。
  // 【補足】pipeline() は stream/promises 版で、読み取りストリームを tar のパーサーへ流し込み、
  // 完了で resolve、エラーや中断で reject する Promise を返す。failValidation による stream.destroy() でも
  // reject されるので、catch 側で中断を優先し、次に検証エラー、最後にその他のエラーを投げ直している。
  const stream = fs.createReadStream(file);
  try {
    await pipeline(stream, tar.t({ onReadEntry }), { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (validationError) throw validationError;
    throw error;
  }
  signal?.throwIfAborted();
  if (validationError) throw validationError;
  // 【補足】エントリパスをソートし、`<entryPath>/` で始まるパスが存在するかを二分探索で調べる。
  // 受け入れ候補のリンクごとに線形探索すると O(リンク数 × エントリ数) になるのを避けるため。
  // `archiveEntryPaths[middle]!` の `!` は非 null アサーション（範囲内なので undefined にならないと明示）。
  const archiveEntryPaths = [...archiveEntries.keys()].sort();
  const hasArchiveDescendant = (entryPath: string) => {
    const prefix = `${entryPath}/`;
    let low = 0;
    let high = archiveEntryPaths.length;
    while (low < high) {
      signal?.throwIfAborted();
      const middle = Math.floor((low + high) / 2);
      if (archiveEntryPaths[middle]! < prefix) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return archiveEntryPaths[low]?.startsWith(prefix) === true;
  };
  for (const link of acceptedSymlinks) {
    signal?.throwIfAborted();
    const target = archiveEntries.get(link.targetPath);
    if (
      hasArchiveDescendant(link.entryPath) ||
      !target ||
      !REGULAR_FILE_TYPES.has(target.type)
    ) {
      recordUnsupportedLink(link.entryPath);
    }
  }
  if (unsupportedLinkCount > 0) {
    const entryLabel =
      unsupportedLinkCount === 1
        ? 'unsupported link entry'
        : `${unsupportedLinkCount} unsupported link entries`;
    throw new Error(
      `Tar archive contains ${entryLabel}: ${unsupportedLinkPaths.join(', ')}`,
    );
  }
}

// 【補足】展開後（あるいは移動・平坦化後）のディレクトリツリーを再帰的に走査し、実ファイルシステム上で検査する。
//   - ディレクトリは再帰、通常ファイルはサイズを計上、それ以外（FIFO・デバイス等）はエラー。
//   - シンボリックリンクは、相対パスで、root の内側を指し、リンク先が通常ファイルで、
//     realpath（多段リンクを解決した実体）も root の内側にある場合のみ許可。リンク先のサイズも計上する。
//   - options.maxExpandedBytes を指定すると、ファイル＋リンク先サイズの合計に上限を課す。
//   - options.excludePath に一致するパスは走査しない。
// 呼び出し元: packages/core/src/extension/github.ts（GitHub アーカイブ展開後の配置先の検査）、
// packages/core/src/extension/extensionManager.ts（ローカルソースパスの検査）。
export async function assertDirectorySymlinksAreSafe(
  root: string,
  signal?: AbortSignal,
  options: { maxExpandedBytes?: number; excludePath?: string } = {},
): Promise<void> {
  signal?.throwIfAborted();
  const resolvedRoot = path.resolve(root);
  const realRoot = await fs.promises.realpath(root);
  const excludedPath = options.excludePath
    ? path.resolve(options.excludePath)
    : undefined;
  let expandedBytes = 0;
  const accountForMaterializedFile = (size: number) => {
    if (options.maxExpandedBytes === undefined) return;
    expandedBytes += size;
    if (expandedBytes > options.maxExpandedBytes) {
      throw new Error(
        `Tar archive expands beyond ${options.maxExpandedBytes} bytes.`,
      );
    }
  };
  const visit = async (directory: string): Promise<void> => {
    for (const entryName of await fs.promises.readdir(directory)) {
      signal?.throwIfAborted();
      const entryPath = path.join(directory, entryName);
      if (entryPath === excludedPath) continue;
      const entryStat = await fs.promises.lstat(entryPath);
      if (entryStat.isDirectory()) {
        await visit(entryPath);
        continue;
      }
      if (entryStat.isFile()) {
        accountForMaterializedFile(entryStat.size);
        continue;
      }
      if (!entryStat.isSymbolicLink()) {
        throw new Error(
          `Extracted directory tree contains unsupported entry: ${formatEntryPath(path.relative(resolvedRoot, entryPath))}`,
        );
      }
      const linkPath = await fs.promises.readlink(entryPath);
      const targetPath = path.resolve(path.dirname(entryPath), linkPath);
      const rawTargetPath = `${path.dirname(entryPath)}${path.sep}${linkPath}`;
      let targetSize: number | undefined;
      let statError: unknown;
      try {
        if (
          !path.isAbsolute(linkPath) &&
          !WINDOWS_ABSOLUTE_PATH.test(linkPath) &&
          isContainedPath(resolvedRoot, targetPath)
        ) {
          const targetStat = await fs.promises.lstat(rawTargetPath);
          const realTarget = await fs.promises.realpath(entryPath);
          if (targetStat.isFile() && isContainedPath(realRoot, realTarget)) {
            targetSize = targetStat.size;
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        targetSize = undefined;
        // Not-contained is a normal rejection; anything else (EMFILE from fd
        // exhaustion, EACCES from a restrictive mount, a flaky-disk EIO) is a
        // local resource failure, not evidence of a hostile archive. Keep it
        // on the thrown error below so it doesn't get misdiagnosed as one.
        // 「内側に収まらない」は通常の拒否理由だが、それ以外（fd 枯渇による EMFILE、制限の厳しい
        // マウントによる EACCES、不安定なディスクの EIO など）はローカルの資源障害であって、
        // 悪意あるアーカイブの証拠ではない。悪意と誤診されないよう、下で投げるエラーの cause に保持しておく。
        statError = error;
      }
      signal?.throwIfAborted();
      if (targetSize === undefined) {
        throw new Error(
          `Extracted directory tree contains unsupported link entry: ${formatEntryPath(path.relative(resolvedRoot, entryPath))}`,
          { cause: statError },
        );
      }
      accountForMaterializedFile(targetSize);
    }
  };
  await visit(resolvedRoot);
  signal?.throwIfAborted();
}
