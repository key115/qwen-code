/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メモリ保存ディレクトリ（memory root）を「信頼できる起点
// （trustedAnchor）」の内側に限定して安全に読み書きするためのファイルシステム補助関数群。
// シンボリックリンク（symlink）経由でメモリ領域の外のファイルを読んだり書いたりする
// パストラバーサル系の攻撃・事故を防ぐのが目的。
// - resolveTrustedMemoryRoot: メモリのルートディレクトリを検証して実パス（realpath）を返す。
// - listTrustedMemoryMarkdownFiles: ルート配下の .md ファイルを再帰的に列挙する（symlink は無視）。
// - resolveTrustedMemoryFile: ルート配下の 1 ファイルを検証して実パスを返す。
// 主な呼び出し元: packages/core/src/memory/structured-scan.ts（スキャン）、dream.ts、
// metadata-migration.ts、worktree-migration.ts、store.ts、project-write.ts、forget.ts、
// packages/cli/src/memory-import/service.ts。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// 【補足】candidate が root と同じか、その配下にあるかを判定する。
// path.relative の結果が ".." で始まる／絶対パス（Windows で別ドライブ）なら外側と判定する。
// `..${path.sep}` で比較しているので、"..foo" のような名前のディレクトリは外側扱いにならない。
function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(comparable(root), comparable(candidate));
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

// 【補足】比較用にパスを正規化する。Windows はファイル名の大文字小文字を区別しないため小文字化する。
function comparable(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export interface TrustedMemoryAccessOptions {
  /**
   * Read/scan paths follow a symlinked memory ROOT: it is the user's own
   * layout (e.g. `~/.qwen/memories` linked into a synced dotfiles dir), which
   * the pre-trust scans followed. Migration and write-commit callers omit
   * this and keep the strict rejection. Within-root entries stay
   * symlink-screened either way.
   *
   * 日本語
   * 読み取り／スキャン系の処理は、シンボリックリンクになっているメモリの「ルート」を辿る。
   * これはユーザー自身のディレクトリ構成（例: `~/.qwen/memories` を同期用の dotfiles
   * ディレクトリへリンクしている）であり、信頼チェック導入前のスキャンもこれを辿っていたため。
   * 移行（migration）や書き込み確定（write-commit）の呼び出し元はこのオプションを省略し、
   * 厳格な拒否を維持する。ルート内部のエントリは、どちらの場合でも symlink を除外する。
   * 【補足】実際には structured-scan.ts / dream.ts が `scope === 'user'` のときだけ true を渡す。
   */
  followRootSymlink?: boolean;
  /**
   * Called once per subdirectory whose readdir fails with EACCES. Without
   * this hook the walk skips an unreadable directory silently, so callers
   * would report a partial scan as complete. ENOENT (entry unlinked
   * mid-walk) stays silent.
   *
   * 日本語
   * readdir が EACCES（権限なし）で失敗したサブディレクトリごとに 1 回呼ばれる。
   * このフックが無いと走査は読めないディレクトリを黙ってスキップするため、呼び出し元は
   * 部分的なスキャンを「完了」と報告してしまう。ENOENT（走査中にエントリが削除された）は
   * 引き続き通知しない。
   */
  onUnreadableDir?: (relativeDir: string) => void;
}

// 【補足】メモリのルートディレクトリを検証し、実パス（realpath）を返す。
// 戻り値: ディレクトリが存在しなければ undefined、検証に失敗すれば例外を投げる。
// 検証手順:
// 1. lstat（symlink を辿らない stat）でルート自体を調べる。存在しなければ undefined。
// 2. followRootSymlink 指定時は、ルートが symlink でもリンク先がディレクトリなら許可し realpath を返す
//    （この場合 trustedAnchor 内側かどうかのチェックは行わない）。
// 3. それ以外では symlink／非ディレクトリを拒否する。
// 4. 字面上のパスが trustedAnchor 配下か確認する。
// 5. realpath 解決後も「anchor → anchor 直下のスコープディレクトリ → root」の包含関係が
//    保たれているか確認する（途中のディレクトリが symlink で外へ飛んでいないか）。
// 【補足】`(error as NodeJS.ErrnoException).code` は catch した unknown 型を型アサーションで
// Node のエラー型として扱い、エラーコード（ENOENT 等）を取り出している。
export async function resolveTrustedMemoryRoot(
  root: string,
  trustedAnchor: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<string | undefined> {
  const stats = await fs.lstat(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stats) return undefined;
  if (options.followRootSymlink && stats.isSymbolicLink()) {
    const target = await fs.stat(root).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (!target?.isDirectory()) {
      throw new Error(
        `Refusing symlinked memory root or non-directory: ${root}`,
      );
    }
    return fs.realpath(root);
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Refusing symlinked memory root or non-directory: ${root}`);
  }

  const relative = path.relative(trustedAnchor, root);
  if (!isWithin(path.resolve(trustedAnchor), path.resolve(root))) {
    throw new Error(`Memory root is outside its trusted anchor: ${root}`);
  }
  const resolvedAnchor = await fs.realpath(trustedAnchor);
  const resolved = await fs.realpath(root);
  const [scopeDirectory] = relative.split(path.sep);
  const resolvedScope = await fs.realpath(
    path.join(resolvedAnchor, scopeDirectory),
  );
  if (
    !isWithin(resolvedAnchor, resolvedScope) ||
    !isWithin(resolvedScope, resolved)
  ) {
    throw new Error(
      `Memory root resolves outside its trusted boundary: ${root}`,
    );
  }
  return resolved;
}

// 【補足】relativePath はルートからの相対パス（区切りは常に "/"）、resolvedPath は実パス。
export interface TrustedMemoryFile {
  relativePath: string;
  resolvedPath: string;
}

// 【補足】ルート配下の Markdown（.md）ファイルを再帰的に列挙する。
// - symlink のエントリはファイル／ディレクトリとも無視する。
// - excludedFilename（例: インデックスファイル）は対象外。
// - realpath がルートの外を指すものは除外する。
// - 結果は relativePath の辞書順（コードポイント順）でソートし、決定的な順序にする。
// 【補足】visit は再帰する async 関数。for...of の中で await するので、ディレクトリを
// 1 つずつ順番に処理する（並列化はしていない）。
export async function listTrustedMemoryMarkdownFiles(
  root: string,
  trustedAnchor: string,
  excludedFilename: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<TrustedMemoryFile[]> {
  const resolvedRoot = await resolveTrustedMemoryRoot(
    root,
    trustedAnchor,
    options,
  );
  if (!resolvedRoot) return [];
  const files: TrustedMemoryFile[] = [];

  const visit = async (
    directory: string,
    relativeDir: string,
  ): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relativePath = relativeDir
        ? path.join(relativeDir, entry.name)
        : entry.name;
      const absolutePath = path.join(directory, entry.name);
      try {
        if (entry.isDirectory()) {
          await visit(absolutePath, relativePath);
        } else if (
          entry.isFile() &&
          entry.name.endsWith('.md') &&
          entry.name !== excludedFilename
        ) {
          const resolvedPath = await fs.realpath(absolutePath);
          if (isWithin(resolvedRoot, resolvedPath)) {
            files.push({
              relativePath:
                path.sep === '\\'
                  ? relativePath.replaceAll('\\', '/')
                  : relativePath,
              resolvedPath,
            });
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EACCES') throw error;
        // A subdirectory this process cannot read leaves the walk silently
        // partial; surface it so scan callers can mark the scope incomplete.
        // File-entry EACCES (a realpath race) stays quiet — the per-file
        // read failure counter covers those.
        //
        // 日本語
        // このプロセスが読めないサブディレクトリがあると、走査は黙って不完全になる。
        // それを通知して、スキャンの呼び出し元がそのスコープを「不完全」と記録できるようにする。
        // ファイルエントリでの EACCES（realpath の競合）は通知しない。ファイルごとの
        // 読み込み失敗カウンターがそれをカバーするため。
        // 【補足】サブディレクトリの readdir は再帰呼び出し visit() の中で失敗し、
        // その例外がこの catch（親ディレクトリのループ）まで伝わってくる。
        if (code === 'EACCES' && entry.isDirectory()) {
          options.onUnreadableDir?.(relativePath);
        }
      }
    }
  };

  await visit(root, '');
  return files.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
}

// 【補足】ルート配下の 1 ファイル（relativePath）を検証して実パスを返す。
// ファイルが存在しない・symlink・通常ファイルでない・実パスがルート外、のいずれかなら undefined。
// 呼び出し元: packages/core/src/memory/forget.ts、metadata-migration.ts、
// packages/cli/src/memory-import/service.ts。
export async function resolveTrustedMemoryFile(
  root: string,
  trustedAnchor: string,
  relativePath: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<string | undefined> {
  const resolvedRoot = await resolveTrustedMemoryRoot(
    root,
    trustedAnchor,
    options,
  );
  if (!resolvedRoot) return undefined;
  const candidate = path.join(root, relativePath);
  const stats = await fs.lstat(candidate).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stats?.isFile() || stats.isSymbolicLink()) return undefined;
  const resolved = await fs.realpath(candidate);
  return isWithin(resolvedRoot, resolved) ? resolved : undefined;
}
