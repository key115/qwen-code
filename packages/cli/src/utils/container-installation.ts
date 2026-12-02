/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { access, lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from 'node:path';

// 【補足】このファイルの役割: エージェントをコンテナ内で実行する（Container Execution）際に、
// ホスト側の CLI インストール（バンドル済み dist/ と Node.js のモジュール検索パス）のうち
// 「信頼してコンテナにマウントしてよいディレクトリ」の一覧を求め、安全でない構成なら例外で拒否する。
// 呼び出し元: config/agent-execution.ts（結果を ContainerExecutionEnvironment.create() の trustedDirectories に渡す）。
// 拒否する構成: ソース/tsc 実行（cli.js・execution-worker.js が無い）、検索パス上のシンボリックリンク、
// ハードリンクされたファイル、正規化されていないリンク先、保護対象ディレクトリの外を指すリンク。
// 【推測】リンクを禁止するのは、コンテナ境界の外にあるファイルをリンク経由で読み書きされる抜け道を塞ぐため。

// 【補足】child が parent と同じか、その配下にあるかを判定する（relative() の結果が `..` で始まらず絶対パスでもない）。

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path === '' ||
    (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
  );
}

// 【補足】path を根元から 1 階層ずつ realpath で正規化した絶対パスにする（再帰）。
// 途中にシンボリックリンクがあれば例外。存在しない階層はそのまま連結して返す。
async function canonicalDirectory(path: string): Promise<string> {
  if (dirname(path) === path) return realpath(path);
  const canonical = join(
    await canonicalDirectory(dirname(path)),
    basename(path),
  );
  const entry = await lstat(canonical).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (entry?.isSymbolicLink()) {
    throw new Error(
      `Container execution does not support symlinked installation or dependency search paths: ${canonical}. Use an independent CLI installation.`,
    );
  }
  // Missing lookup directories still matter: a later import can search them.
  //
  // 日本語
  // 現時点で存在しない検索ディレクトリも保持する。後続のインポートがそこを検索する可能性がある。
  return entry ? realpath(canonical) : canonical;
}

// 【補足】処理の流れ:
//   1. バンドルディレクトリを正規化し、cli.js と execution-worker.js の存在で「完全なバンドル」か確認する。
//   2. roots（信頼ルート）を起点に、createRequire().resolve.paths() で Node.js のモジュール検索パス
//      （親ディレクトリの node_modules やグローバルパス）を列挙し、既存ルートに含まれないものを追加する。
//      `for...of` の最中に roots へ push しているので、追加したルートの検索パスも続けて調べられる。
//   3. 他のルートに包含されるルートを除いた scanRoots を深さ優先（pending をスタックとして使う）で走査し、
//      ハードリンク・不正なシンボリックリンクを検出したら例外。
//   4. 信頼ルート一覧を返す。各段階で signal.throwIfAborted() により中断（AbortSignal）に即応する。
// `pending.pop()!` の `!` は非 null アサーション（TypeScript に「undefined ではない」と伝えるだけで実行時の検査はない）。
export async function containerTrustedDirectories(
  bundleDirectory: string,
  signal: AbortSignal,
): Promise<string[]> {
  signal.throwIfAborted();
  const bundle = await canonicalDirectory(bundleDirectory);
  try {
    await access(join(bundle, 'cli.js'));
    await access(join(bundle, 'execution-worker.js'));
  } catch (cause) {
    throw new Error(
      'Container execution requires a complete bundled CLI installation; source and tsc launches are unsupported.',
      { cause },
    );
  }
  const roots = [bundle];
  // Close over canonical lookup roots, including Node's global search paths.
  //
  // 日本語
  // Node.js のグローバル検索パスも含め、正規化した検索ルートの閉包（追加したルートからさらに辿れるものまで含めた全体）を求める。
  // 【補足】ここでの "close over" は JavaScript のクロージャーではなく「推移的に辿り尽くす」の意味。
  for (const root of roots) {
    signal.throwIfAborted();
    const lookup = createRequire(join(root, 'cli.js')).resolve.paths(
      '__qwen_container_boundary__',
    );
    for (const path of lookup ?? []) {
      const canonical = await canonicalDirectory(path);
      if (!roots.some((parent) => contains(parent, canonical)))
        roots.push(canonical);
    }
  }
  const scanRoots = roots.filter(
    (root) => !roots.some((other) => other !== root && contains(other, root)),
  );
  const pending = [...scanRoots];
  while (pending.length) {
    signal.throwIfAborted();
    const directory = pending.pop()!;
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' || !scanRoots.includes(directory))
          throw error;
        return [];
      },
    );
    for (const entry of entries) {
      signal.throwIfAborted();
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      // 【補足】nlink > 1 = 同じ実体を指す別名（ハードリンク）がどこかにある。シンボリックリンクと違い
      // リンク先を辿って検証できないため、一律に拒否する。
      if (entry.isFile() && (await lstat(path)).nlink > 1) {
        throw new Error(
          `Container execution does not support hard-linked installation files: ${path}. Use an independent CLI installation.`,
        );
      }
      if (entry.isSymbolicLink()) {
        const link = await readlink(path);
        if (link !== normalize(link)) {
          throw new Error(
            `Container execution requires normalized package links; non-normalized symlink target at ${path}.`,
          );
        }
        // 【補足】リンクの直接の指し先（directTarget）と最終的な実体（realpath の結果）の両方が
        // 信頼ルート内に収まっていることを要求する。
        const directTarget = resolve(directory, link);
        const target = await realpath(path);
        if (
          ![directTarget, target].every((target) =>
            roots.some((root) => contains(root, target)),
          )
        ) {
          throw new Error(
            `Container execution requires an independent CLI installation without links outside its protected dependency directories: ${path}.`,
          );
        }
      }
    }
  }
  return roots;
}
