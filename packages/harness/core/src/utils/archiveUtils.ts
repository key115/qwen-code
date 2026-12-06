/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type * as yauzl from 'yauzl';

// 【補足】このファイルの役割: ZIP アーカイブ（プラグインやスキルの配布物）を安全に展開する。
// 信頼できない ZIP を展開する際の典型的な攻撃を防ぐ:
// - Zip Slip（ディレクトリトラバーサル）: "../../etc/passwd" のようなエントリ名で展開先の外に書き込む
// - Zip 爆弾（decompression bomb）: 圧縮率が極端に高く、展開すると巨大になるファイル
// - シンボリックリンク（symlink）経由の脱出: 展開先の外を指すリンクを作り、その先に書き込ませる
// 主な呼び出し元: plugins/management/pluginZipUtils.ts（プラグイン ZIP のインストール）、
// cli/src/utils/skillUtils.ts（スキルのインストール）。
// 処理全体の流れは末尾の extractArchiveSafely を参照。

/** Cap on total uncompressed archive size, guarding against zip bombs. （展開後の合計サイズの上限。Zip 爆弾への対策） */
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;

/** Cap on the number of entries in an archive. （アーカイブ内のエントリ数の上限） */
const MAX_ARCHIVE_ENTRIES = 5000;

/** Symlink targets are paths, not a place to hide arbitrarily large data. （シンボリックリンクのリンク先はパスであり、任意の大きなデータを隠す場所ではない → リンク先文字列の長さ上限） */
const MAX_SYMLINK_TARGET_BYTES = 4096;

// 【補足】ZIP の外部属性に入っている Unix のファイルモード（st_mode）からファイル種別を判定するためのビットマスク。
// (mode & FILE_TYPE_MASK) が SYMLINK_TYPE ならシンボリックリンク、DIRECTORY_TYPE ならディレクトリ。
// 0o で始まる数値は 8 進数リテラル。
const FILE_TYPE_MASK = 0o170000;
const SYMLINK_TYPE = 0o120000;
const DIRECTORY_TYPE = 0o040000;

// 【補足】事前検査（preflightArchive）済みの 1 エントリ。target はシンボリックリンクの場合のリンク先文字列。
interface ArchiveEntry {
  entry: yauzl.Entry;
  mode: number;
  directory: boolean;
  target?: string;
}

// 【補足】後回しにして展開するエントリ。afterLink は「このエントリが依存する（親パスにある）リンク」。
// リンクを先に作って実体を検証してからでないと、そのリンクの下にあるエントリは書き込めない。
interface DeferredEntry {
  item: ArchiveEntry;
  afterLink?: ArchiveEntry;
}

// 【補足】展開中に作成したリンクの記録。key はファイルシステムの大文字小文字の扱いに合わせたパス正規化関数、
// targets はリンクのパス → 実体パス（ディレクトリへのリンク）または null（ファイルへのリンク）。
interface ArchiveLinks {
  key: (file: string) => string;
  targets: Map<string, string | null>;
}

export interface ExtractArchiveOptions {
  /** Reject all links by default; plugin ZIPs may opt into contained links. （既定ではリンクをすべて拒否する。プラグイン ZIP は展開先内に収まるリンクを許可する設定を選べる） */
  symlinkPolicy?: 'reject' | 'allow-contained';
}

/**
 * Rejects paths that escape `root`. Uses `path.relative` rather than a string
 * prefix check, which can be fooled by sibling directories sharing a prefix.
 *
 * 日本語
 * `root` の外に出るパスを拒否する。文字列の前方一致ではなく `path.relative` を使う。
 * 前方一致だと、同じ接頭辞を持つ兄弟ディレクトリ（例: /plugins/foo と /plugins/foo-evil）に騙されるため。
 */
export function assertInside(root: string, candidate: string): void {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Invalid path: Directory traversal not allowed.');
  }
}

// 【補足】candidate が root 自身またはその配下なら true（assertInside の例外を投げない版。root 自身も含む）。
function isContained(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

// 【補足】yauzl（ZIP 読み取りライブラリ）で ZIP を開く。コールバック API を Promise に包んでいる。
// `await import('yauzl')` は動的インポート: 展開が必要になったときだけライブラリを読み込み、起動を速くする。
// - lazyEntries: エントリを 1 件ずつ明示的に要求（readEntry）して読む
// - strictFileNames: 不正なファイル名（"\" を含む等）をエラーにする
// - validateEntrySizes: 宣言サイズと実際の展開サイズが一致しなければエラーにする（サイズ偽装の Zip 爆弾対策）
async function openZip(archivePath: string): Promise<yauzl.ZipFile> {
  const { default: zip } = await import('yauzl');
  return new Promise((resolve, reject) => {
    zip.open(
      archivePath,
      {
        autoClose: false,
        lazyEntries: true,
        strictFileNames: true,
        validateEntrySizes: true,
      },
      (error, zipFile) => {
        if (error) reject(error);
        else resolve(zipFile);
      },
    );
  });
}

// 【補足】次のエントリを 1 件読む。yauzl はイベント（entry / end / error）で結果を返すので、
// いずれか 1 つを受けたら全リスナーを外して Promise を解決する（null は終端）。
function readNextEntry(zipFile: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zipFile.off('entry', onEntry);
      zipFile.off('end', onEnd);
      zipFile.off('error', onError);
    };
    const onEntry = (entry: yauzl.Entry) => {
      cleanup();
      resolve(entry);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    zipFile.once('entry', onEntry);
    zipFile.once('end', onEnd);
    zipFile.once('error', onError);
    zipFile.readEntry();
  });
}

// 【補足】シンボリックリンクのエントリの中身（= リンク先パス文字列）を読み取る。
// 宣言サイズと、実際に読んだバイト数の両方で上限を確認し、不正な UTF-8 も拒否する。
async function readSymlinkTarget(
  zipFile: yauzl.ZipFile,
  entry: yauzl.Entry,
): Promise<string> {
  if (entry.uncompressedSize > MAX_SYMLINK_TARGET_BYTES) {
    throw new Error(
      `Refusing to install: symlink target is too large (${entry.fileName}).`,
    );
  }

  const target = await new Promise<Buffer>((resolve, reject) => {
    zipFile.openReadStream(entry, (error, readStream) => {
      if (error) {
        reject(error);
        return;
      }

      const chunks: Buffer[] = [];
      let length = 0;
      readStream.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += buffer.length;
        if (length > MAX_SYMLINK_TARGET_BYTES) {
          readStream.destroy();
          reject(
            new Error(
              `Refusing to install: symlink target is too large (${entry.fileName}).`,
            ),
          );
          return;
        }
        chunks.push(buffer);
      });
      readStream.once('error', reject);
      readStream.once('end', () => resolve(Buffer.concat(chunks)));
    });
  });

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(target);
  } catch {
    throw new Error(
      `Refusing to install: symlink target is not valid UTF-8 (${entry.fileName}).`,
    );
  }
}

// 【補足】リンク先を「文字列として」検査し、アーカイブの外を指していないことを確認する（実ファイルは見ない）。
// 絶対パス（/..., C:\...）、NUL 文字、空文字、親方向への脱出（../）を拒否する。
function assertLexicallyContainedSymlink(
  entryName: string,
  target: string,
): void {
  // ZIP entry names are POSIX paths. Reject backslashes as separators too so
  // an archive has the same containment behavior on every supported OS.
  //
  // 日本語
  // ZIP のエントリ名は POSIX 形式のパス。バックスラッシュも区切り文字とみなして拒否対象にし、
  // どの OS でも同じ包含判定になるようにする。
  const portableTarget = target.replaceAll('\\', '/');
  if (
    target.length === 0 ||
    target.includes('\0') ||
    path.posix.isAbsolute(portableTarget) ||
    path.win32.isAbsolute(target) ||
    /^[A-Za-z]:/u.test(target)
  ) {
    throw new Error(
      `Refusing to install: symlink points outside the archive (${entryName}).`,
    );
  }

  // 【補足】例: entryName="a/b/link", target="../../x" → "x"（OK）。target="../../../x" → "../x"（外へ出るので拒否）。
  const resolvedTarget = path.posix.normalize(
    path.posix.join(path.posix.dirname(entryName), portableTarget),
  );
  if (
    resolvedTarget === '..' ||
    resolvedTarget.startsWith('../') ||
    path.posix.isAbsolute(resolvedTarget)
  ) {
    throw new Error(
      `Refusing to install: symlink points outside the archive (${entryName}).`,
    );
  }
}

/**
 * Validate sizes and link targets before extraction. Preserve entry order to
 * identify files that depend on an earlier archive link.
 *
 * 日本語
 * 展開の前に、サイズとリンク先を検証する。エントリの順序は保持し、
 * アーカイブ内で前に出てきたリンクに依存するファイルを特定できるようにする。
 * 【補足】1 バイトも書き込む前に全エントリを検査するので、不正な ZIP なら何も展開されずに失敗する。
 * 検査内容: エントリ数上限、展開後合計サイズ上限、不正なパス文字（NUL、:）、リンクの扱い（ポリシー・リンク先）。
 */
async function preflightArchive(
  zipFile: yauzl.ZipFile,
  symlinkPolicy: NonNullable<ExtractArchiveOptions['symlinkPolicy']>,
): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  let entryCount = 0;
  let totalUncompressed = 0;

  for (;;) {
    const entry = await readNextEntry(zipFile);
    if (!entry) break;

    entryCount += 1;
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw new Error(
        `Refusing to install: archive has too many entries (> ${MAX_ARCHIVE_ENTRIES}).`,
      );
    }

    totalUncompressed += entry.uncompressedSize;
    if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Refusing to install: archive is too large when decompressed (> ${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes).`,
      );
    }

    // 【補足】外部属性の上位 16 ビットが Unix のファイルモード。ディレクトリ判定は次のいずれか:
    // モードがディレクトリ / 名前が "/" で終わる / MS-DOS 形式で作られ属性値が 16（ディレクトリ属性）。
    const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
    const directory =
      (mode & FILE_TYPE_MASK) === DIRECTORY_TYPE ||
      entry.fileName.endsWith('/') ||
      (entry.versionMadeBy >>> 8 === 0 && entry.externalFileAttributes === 16);
    if (entry.fileName.includes('\0') || entry.fileName.includes(':')) {
      throw new Error(
        `Refusing to install: invalid archive path (${entry.fileName}).`,
      );
    }
    let target: string | undefined;
    // 【補足】シンボリックリンクはポリシーが 'reject' なら即エラー。許可時もリンク先文字列を検査する。
    if ((mode & FILE_TYPE_MASK) === SYMLINK_TYPE) {
      if (symlinkPolicy === 'reject') {
        throw new Error(
          `Refusing to install: archive contains a symlink (${entry.fileName}).`,
        );
      }
      target = await readSymlinkTarget(zipFile, entry);
      assertLexicallyContainedSymlink(entry.fileName, target);
    }
    entries.push({ entry, mode, directory, target });
  }

  return entries;
}

// 【補足】一時ディレクトリに "a" を作り、"A" で見つかるかで判定する（macOS/Windows の既定は区別しない）。
// 区別しない FS で "Link" と "link" を別物と扱うと、リンク経由の脱出検査をすり抜けられるため。
/** Match ASCII case variants only when the extraction filesystem does. （展開先のファイルシステムが大文字小文字を区別しない場合に限り、ASCII の大文字小文字違いを同一視する） */
async function archivePathKey(root: string): Promise<ArchiveLinks['key']> {
  const probe = await fs.mkdtemp(path.join(root, '.zip-case-'));
  try {
    await fs.writeFile(path.join(probe, 'a'), '', { flag: 'wx' });
    const insensitive = await fs.lstat(path.join(probe, 'A')).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
    return insensitive
      ? (file) => file.replace(/[A-Z]/g, (char) => char.toLowerCase())
      : (file) => file;
  } finally {
    await fs.rm(probe, { recursive: true, force: true });
  }
}

// 【補足】root から dir まで 1 階層ずつディレクトリを作る（mkdir -p に相当）。途中の各階層で:
// 1. 自分が作ったファイルへのリンク（null）なら、その下にディレクトリは作れないのでエラー
// 2. 自分が作ったディレクトリへのリンクなら、実体（realpath）が記録と一致するか確認してたどる
// 3. それ以外は mkdir し、結果が本物のディレクトリであること（既存のリンクでないこと）を lstat で確認する
// 戻り値は実際に書き込むべき（リンク解決後の）ディレクトリパス。
/** Resolve only links already checked and created by this extraction. （この展開処理で検査・作成済みのリンクだけをたどる） */
async function ensureArchiveDirectory(
  root: string,
  dir: string,
  mode = 0o755,
  links?: ArchiveLinks,
): Promise<string> {
  assertInside(root, dir);
  let current = root;
  for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const target = links?.targets.get(links.key(current));
    if (target === null) {
      throw new Error(
        `Refusing to install: archive entries require a directory symlink (${current}).`,
      );
    }
    if (target !== undefined) {
      if ((await fs.realpath(current)) !== target) {
        throw new Error(
          `Refusing to install: archive symlink target changed (${current}).`,
        );
      }
      current = target;
      continue;
    }
    try {
      await fs.mkdir(current, { mode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (!(await fs.lstat(current)).isDirectory()) {
      throw new Error(
        `Refusing to install: archive directory is not a real directory (${current}).`,
      );
    }
  }
  return current;
}

// 【補足】通常のファイル/ディレクトリのエントリを 1 つ展開する。モードは 0o777 でマスクし、
// setuid などの特殊ビットは付けない。
async function extractRegularEntry(
  zipFile: yauzl.ZipFile,
  item: ArchiveEntry,
  root: string,
  dest: string,
  links?: ArchiveLinks,
): Promise<void> {
  assertInside(root, dest);
  const mode = (item.mode || (item.directory ? 0o755 : 0o644)) & 0o777;
  const parent = await ensureArchiveDirectory(
    root,
    item.directory ? dest : path.dirname(dest),
    item.directory ? mode : undefined,
    links,
  );
  if (item.directory) return;

  // Exclusive creation also rejects existing symlinks and hard links.
  // Open the destination first so a rejected path never starts decompression.
  //
  // 日本語
  // 排他的作成（'wx' フラグ）により、既存のシンボリックリンクやハードリンクへの上書きも拒否される。
  // 先に書き込み先を開くことで、拒否されるパスに対して展開（解凍）処理を始めないようにしている。
  const output = await fs.open(
    path.join(parent, path.basename(dest)),
    'wx',
    mode,
  );
  try {
    const input = await new Promise<Readable>((resolve, reject) => {
      zipFile.openReadStream(item.entry, (error, stream) => {
        if (error) reject(error);
        else resolve(stream);
      });
    });
    // 【補足】pipeline は読み取りストリームから書き込みストリームへ流し込み、両方の終了/エラーを待つ。
    await pipeline(input, output.createWriteStream());
  } finally {
    await output.close();
  }
}

// 【補足】後回しにしたエントリを、依存関係が解決するまで複数回のパスで処理する:
// 1. 依存するリンク（afterLink）がまだ作られていなければ次のパスへ回す。
// 2. 通常エントリなら展開する。リンクなら、リンク先の実体（realpath）を確認する。
//    リンク先がまだ存在しなければ（ENOENT）次のパスへ回す（後のエントリで作られるかもしれない）。
// 3. リンク先が展開先の外・特殊ファイル・自分の祖先ディレクトリ（循環）なら拒否し、問題なければリンクを作成する。
// 4. 1 パスで何も進まなければ打ち切り、残りは壊れた/循環リンクとしてエラーにする。
/** Replay links and their dependent entries once their parents exist. （親が揃った段階で、リンクとそれに依存するエントリを再実行して展開する） */
async function extractDeferredEntries(
  zipFile: yauzl.ZipFile,
  entries: DeferredEntry[],
  root: string,
  links: ArchiveLinks,
): Promise<void> {
  let pending = entries;
  const createdLinks = new Set<ArchiveEntry>();
  // Bound dependency retries. Native filesystems also limit symlink chains.
  // （日本語）依存関係による再試行の回数に上限を設ける。OS のファイルシステムもリンクの連鎖数を制限している。
  for (let pass = 0; pending.length > 0 && pass < 40; pass++) {
    const deferred: DeferredEntry[] = [];
    for (const entry of pending) {
      const { item, afterLink } = entry;
      if (afterLink && !createdLinks.has(afterLink)) {
        deferred.push(entry);
        continue;
      }
      const archivePath = path.resolve(root, item.entry.fileName);
      if (item.target === undefined) {
        await extractRegularEntry(zipFile, item, root, archivePath, links);
        continue;
      }
      const parent = await ensureArchiveDirectory(
        root,
        path.dirname(archivePath),
        undefined,
        links,
      );
      const dest = path.join(parent, path.basename(archivePath));
      let canonicalTarget: string;
      let targetStat;
      try {
        // Do not use path.join/resolve: normalizing '..' before following
        // intermediate links would validate a different path than the OS.
        //
        // 日本語
        // path.join/resolve は使わないこと: 途中のリンクをたどる前に '..' を正規化してしまうと、
        // OS が実際にたどるのとは別のパスを検証することになる。
        canonicalTarget = await fs.realpath(
          `${parent}${path.sep}${item.target}`,
        );
        targetStat = await fs.stat(canonicalTarget);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        deferred.push(entry);
        continue;
      }
      if (!isContained(canonicalTarget, root)) {
        throw new Error(
          `Refusing to install: symlink points outside the containment root (${item.entry.fileName}).`,
        );
      }
      if (!targetStat.isFile() && !targetStat.isDirectory()) {
        throw new Error(
          `Refusing to install: symlink targets an unsupported file type (${item.entry.fileName}).`,
        );
      }
      if (targetStat.isDirectory() && isContained(parent, canonicalTarget)) {
        throw new Error(
          `Refusing to install: source contains a cyclic directory symlink (${item.entry.fileName}).`,
        );
      }
      await fs.symlink(
        item.target,
        dest,
        targetStat.isDirectory() ? 'dir' : 'file',
      );
      // 【補足】ディレクトリへのリンクは実体パスを、ファイルへのリンクは null を記録する（ensureArchiveDirectory が参照）。
      links.targets.set(
        links.key(dest),
        targetStat.isDirectory() ? canonicalTarget : null,
      );
      createdLinks.add(item);
    }
    if (deferred.length === pending.length) break;
    pending = deferred;
  }
  if (pending.length > 0) {
    throw new Error(
      `Refusing to install: source contains a broken or cyclic symlink (${pending[0].item.entry.fileName}).`,
    );
  }
}

/**
 * Validates every link in a source tree against a canonical containment root.
 * Broken links, link cycles, special-file targets, and directory links back to
 * one of their own ancestors are rejected before any cache copy starts.
 *
 * 日本語
 * ソースツリー内のすべてのリンクを、正規化された包含ルート（containment root）に対して検証する。
 * 壊れたリンク、リンクの循環、特殊ファイルを指すリンク、自分の祖先ディレクトリを指すディレクトリリンクは、
 * キャッシュへのコピーを始める前に拒否する。
 * 【補足】ディレクトリを再帰的にたどる。展開後の最終確認（extractArchiveSafely）のほか、
 * ローカルディレクトリからのインストール時の検査にも使われる【推測】。
 */
export async function assertContainedSymlinks(
  dir: string,
  containmentRoot = dir,
): Promise<void> {
  const canonicalRoot = await fs.realpath(containmentRoot);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      let canonicalTarget: string;
      let targetStat;
      try {
        canonicalTarget = await fs.realpath(full);
        targetStat = await fs.stat(full);
      } catch {
        throw new Error(
          `Refusing to install: source contains a broken or cyclic symlink (${entry.name}).`,
        );
      }
      if (!isContained(canonicalTarget, canonicalRoot)) {
        throw new Error(
          `Refusing to install: symlink points outside the containment root (${entry.name}).`,
        );
      }
      if (!targetStat.isFile() && !targetStat.isDirectory()) {
        throw new Error(
          `Refusing to install: symlink targets an unsupported file type (${entry.name}).`,
        );
      }
      if (targetStat.isDirectory()) {
        const canonicalParent = await fs.realpath(path.dirname(full));
        if (isContained(canonicalParent, canonicalTarget)) {
          throw new Error(
            `Refusing to install: source contains a cyclic directory symlink (${entry.name}).`,
          );
        }
      }
      continue;
    }
    if (entry.isDirectory()) {
      await assertContainedSymlinks(full, canonicalRoot);
    }
  }
}

/**
 * Extracts a zip archive while defending against decompression bombs. The
 * download byte cap only bounds compressed size, so this also bounds the total
 * uncompressed size and entry count before writing files. Entries under an
 * earlier link wait until its real target has been checked.
 * The ZIP library loads only when extraction is requested, keeping it out
 * of Core's startup path.
 *
 * 日本語
 * Zip 爆弾（展開爆弾）を防ぎながら ZIP アーカイブを展開する。ダウンロード時のバイト数上限は
 * 圧縮後のサイズしか制限しないため、ここでファイルを書き込む前に展開後の合計サイズとエントリ数も制限する。
 * 前に出てきたリンクの配下にあるエントリは、そのリンクの実体が検査されるまで待たせる。
 * ZIP ライブラリは展開が要求されたときだけ読み込み、Core の起動経路から外している。
 * 【補足】処理手順:
 * 1. openZip → preflightArchive で全エントリを事前検査（ここで失敗すれば何も書き込まない）。
 * 2. 展開先を作り realpath で正規化。リンクがあれば大文字小文字の扱いを判定する。
 * 3. 各エントリについて、自身がリンク、または親パスが先行リンクの配下なら後回し（pending）、それ以外は即展開。
 *    macOS が作る __MACOSX/ メタデータは無視する。
 * 4. extractDeferredEntries で後回し分を依存順に展開する。
 * 5. リンク許可モードなら、最後に assertContainedSymlinks でツリー全体を再検証する。
 * 6. 成功・失敗に関わらず finally で ZIP を閉じる。
 */
export async function extractArchiveSafely(
  archivePath: string,
  destDir: string,
  options: ExtractArchiveOptions = {},
): Promise<void> {
  const symlinkPolicy = options.symlinkPolicy ?? 'reject';
  const zipFile = await openZip(archivePath);
  try {
    const entries = await preflightArchive(zipFile, symlinkPolicy);
    await fs.mkdir(destDir, { recursive: true });
    const root = await fs.realpath(destDir);
    const key = entries.some(({ target }) => target !== undefined)
      ? await archivePathKey(root)
      : (file: string) => file;
    const declaredLinks = new Map<string, ArchiveEntry>();
    const pending: DeferredEntry[] = [];
    for (const item of entries) {
      if (item.entry.fileName.startsWith('__MACOSX/')) continue;
      const dest = path.resolve(root, item.entry.fileName);
      assertInside(root, dest);
      let parent = dest;
      // A directory record for an earlier link also belongs to its target.
      // （日本語）先行するリンクと同じ名前のディレクトリレコードは、そのリンク先にも属する（リンクに依存させる）。
      // 【補足】その後、親方向へたどって最も近い「宣言済みリンク」を探し、見つかれば依存先とする。
      let afterLink =
        item.directory && item.target === undefined
          ? declaredLinks.get(key(dest))
          : undefined;
      while (parent !== root && !afterLink) {
        parent = path.dirname(parent);
        afterLink = declaredLinks.get(key(parent));
      }
      if (item.target !== undefined) declaredLinks.set(key(dest), item);
      if (item.target !== undefined || afterLink)
        pending.push({ item, afterLink });
      else await extractRegularEntry(zipFile, item, root, dest);
    }
    await extractDeferredEntries(zipFile, pending, root, {
      key,
      targets: new Map(),
    });
    if (symlinkPolicy === 'allow-contained') {
      await assertContainedSymlinks(root);
    }
  } finally {
    zipFile.close();
  }
}
