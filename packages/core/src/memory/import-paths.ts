/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 取り込み（import）したプロジェクトメモリの保存先ディレクトリを決める。
// 保存先は「Git リポジトリの実体（.git ディレクトリ、または linked worktree の共通 Git ディレクトリ）」の
// 実パスを SHA-256 したもので、ランタイムディレクトリ（既定は ~/.qwen、QWEN_RUNTIME_DIR 等で変更可能）
// 配下の imported-project-memory/<hash> になる。
// これにより同じリポジトリの複数 worktree が同じ取り込みメモリを共有し、別リポジトリは混ざらない。
// .git ファイルの改ざん（コピーされた .git ファイルで他リポジトリの ID を詐称する等）も検証する。
// 主な呼び出し元: packages/core/src/memory/paths.ts、packages/cli/src/memory-import/service.ts。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Storage } from '../config/storage.js';

// 【補足】Git のメタデータファイル（.git ポインタ、commondir、gitdir）を安全に読む。
// O_NOFOLLOW でシンボリックリンクを辿らず、O_NONBLOCK で FIFO 等による待ち（ハング）を避け、
// 通常ファイルかつ 4096 バイト以下でなければ拒否する。fd は finally で必ず閉じる。
function readMetadata(file: string): string {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096)
      throw new Error('Invalid Git metadata.');
    return fs.readFileSync(fd, 'utf8').trim();
  } finally {
    fs.closeSync(fd);
  }
}

// A recorded metadata path (commondir, gitdir backlink) may name a directory
// that no longer exists — git still considers a moved worktree valid. Resolve
// to the real path when possible, but keep the unresolved path otherwise so
// the registration check below reaches its own diagnostic instead of leaking
// a raw ENOENT. Never ACCEPT an unresolvable backlink: the equality check
// against the real .git path is what stops a copied .git file from inheriting
// another repository's imported-memory identity.
//
// 日本語
// 記録されたメタデータパス（commondir や gitdir のバックリンク）は、もう存在しないディレクトリを
// 指していることがある（移動された worktree も git は有効とみなす）。可能なら実パスへ解決するが、
// 解決できなければ未解決のパスをそのまま返す。そうすることで生の ENOENT を漏らさず、後段の登録チェックが
// 独自の診断メッセージを出せる。ただし解決できないバックリンクを「受け入れる」ことはしない:
// 実際の .git パスとの一致チェックこそが、コピーされた .git ファイルが別リポジトリの
// 取り込みメモリ ID を引き継ぐことを防いでいる。
function resolveMetadataPath(
  base: string,
  target: string,
  realpath: (file: string) => string,
): string {
  const resolved = path.resolve(base, target);
  try {
    return realpath(resolved);
  } catch {
    return resolved;
  }
}

// 【補足】キャッシュ無効化用の「スタンプ」。ファイルの dev/ino/mode（ディレクトリならこれだけ）と、
// ファイルなら size/mtime/ctime（ナノ秒、bigint）を連結した文字列。存在しなければ 'missing'。
// 識別に関わるファイルがどれか変われば文字列が変わり、キャッシュが再計算される。
function dependencyStamp(file: string): string {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}:${stat.mode}`;
    return stat.isDirectory()
      ? identity
      : `${identity}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw error;
  }
}

function dependenciesMatch(dependencies: Map<string, string>): boolean {
  for (const [file, stamp] of dependencies) {
    if (dependencyStamp(file) !== stamp) return false;
  }
  return true;
}

// 【補足】projectRoot から親方向へ .git を探し、リポジトリの「ID となるパス」を返す。
// dependencies を渡すと、途中で参照したファイル・親ディレクトリのスタンプを記録する（キャッシュ検証用）。
// 分岐:
// - .git がシンボリックリンク → 拒否（例外）
// - .git がディレクトリ → 通常のリポジトリ。その実パスが ID
// - .git がファイル（"gitdir: <path>"）→ worktree またはサブモジュール
//   - commondir が無い → サブモジュール等とみなし、現在のディレクトリの実パスを ID にする
//   - commondir がある → linked worktree。gitdir のバックリンクが自分の .git を指し、かつ
//     worktree ディレクトリが <共通dir>/worktrees 直下にあることを確認してから共通 Git ディレクトリを ID にする
// - ルートまで .git が無い → projectRoot の実パスを ID にする
function resolveRepositoryIdentity(
  projectRoot: string,
  dependencies?: Map<string, string>,
): string {
  const observe = (file: string) => {
    if (dependencies && !dependencies.has(file))
      dependencies.set(file, dependencyStamp(file));
  };
  const observeParents = (file: string) => {
    if (!dependencies) return;
    let current = path.resolve(file);
    while (true) {
      observe(current);
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
    }
  };
  const realpath = (file: string) => {
    observeParents(file);
    const resolved = fs.realpathSync(file);
    observeParents(resolved);
    return resolved;
  };
  const metadata = (file: string) => {
    observe(file);
    return readMetadata(file);
  };
  let current = realpath(projectRoot);
  while (true) {
    const git = path.join(current, '.git');
    observe(git);
    if (fs.existsSync(git)) {
      const stat = fs.lstatSync(git);
      if (stat.isSymbolicLink())
        throw new Error(
          'Symlinked Git metadata is not supported for memory import.',
        );
      if (stat.isDirectory()) return realpath(git);
      const pointer = metadata(git);
      if (!pointer.startsWith('gitdir: '))
        throw new Error('Invalid Git directory pointer.');
      const directory = realpath(path.resolve(current, pointer.slice(8)));
      const common = path.join(directory, 'commondir');
      observe(common);
      if (!fs.existsSync(common)) return realpath(current);
      const commonDirectory = realpath(
        path.resolve(directory, metadata(common)),
      );
      const backlink = resolveMetadataPath(
        directory,
        metadata(path.join(directory, 'gitdir')),
        realpath,
      );
      if (
        backlink !== realpath(git) ||
        realpath(path.dirname(directory)) !==
          realpath(path.join(commonDirectory, 'worktrees'))
      )
        throw new Error('Invalid linked worktree registration.');
      return commonDirectory;
    }
    const parent = path.dirname(current);
    if (parent === current) return realpath(projectRoot);
    current = parent;
  }
}
// 【補足】キャッシュを使わずにリポジトリ ID パスを返す公開関数。
export function memoryImportRepositoryIdentity(projectRoot: string): string {
  return resolveRepositoryIdentity(projectRoot);
}
// 【補足】projectRoot（絶対パス）→ { リポジトリ ID, 依存ファイルのスタンプ } のプロセス内キャッシュ。
// 最大 256 件で、超えたら Map の挿入順で最も古いものを捨てる（簡易 FIFO）。
const identities = new Map<
  string,
  { repository: string; dependencies: Map<string, string> }
>();
export function clearMemoryImportIdentityCache(): void {
  identities.clear();
}
// 【補足】取り込みプロジェクトメモリのルートディレクトリを返す。refresh=true ならキャッシュを無視する。
// キャッシュが無いか依存ファイルが変化していれば再解決し、解決直後にもう一度スタンプを照合して、
// 解決中に Git メタデータが変わった（競合）場合は例外で再試行を促す。
// 結果は <ランタイムベース>/imported-project-memory/<リポジトリ ID パスの sha256>。
export function getImportedProjectMemoryRoot(
  projectRoot: string,
  refresh = false,
): string {
  const key = path.resolve(projectRoot);
  let entry = refresh ? undefined : identities.get(key);
  if (!entry || !dependenciesMatch(entry.dependencies)) {
    identities.delete(key);
    const dependencies = new Map<string, string>();
    const repository = resolveRepositoryIdentity(projectRoot, dependencies);
    if (!dependenciesMatch(dependencies))
      throw new Error(
        'Git metadata changed while resolving memory import identity. Retry the operation.',
      );
    entry = { repository, dependencies };
    if (identities.size >= 256)
      identities.delete(identities.keys().next().value!);
    identities.set(key, entry);
  }
  const identity = createHash('sha256').update(entry.repository).digest('hex');
  return path.join(
    Storage.getRuntimeBaseDir(),
    'imported-project-memory',
    identity,
  );
}
