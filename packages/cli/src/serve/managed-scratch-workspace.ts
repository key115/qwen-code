/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンが管理する「スクラッチワークスペース」
// （使い捨ての作業ディレクトリ）のルート（~/.qwen/scratch-workspaces）を安全に受け入れ、
// その直下に `scratch-XXXX` という一時ディレクトリを作成するためのユーティリティ。
// - prepareManagedScratchRoot(): run-qwen-serve.ts の起動処理から呼ばれ、ルートを作成・検証し、
//   デバイス番号と inode（ファイルシステム上の同一性）を記録する。
// - createManagedScratchDirectory(): routes/workspace-management.ts から呼ばれ、新規スクラッチ
//   ディレクトリを作成する。
// - isScratchRootCompatible()/isManagedScratchChild(): server.ts や run-qwen-serve.ts で、
//   ワークスペース登録時にスクラッチルートとの入れ子（nesting）を防ぐ判定に使われる。
// セキュリティ上の狙いは「シンボリックリンク差し替えや他ユーザーによるディレクトリ乗っ取り
// （path substitution）を検出したら fail-closed（安全側に失敗）させる」こと。

import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdtemp } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';

// 【補足】ワークスペースランタイムの「出自（provenance）」を表す文字列リテラルのユニオン型。
// Java の enum に近いが、実体はただの文字列。'existing' は既存ディレクトリ、'managed-scratch' は
// 本ファイルで作るスクラッチ、'live-conversation' は会話に紐づくワークスペースを表す。
// run-qwen-serve.ts ではこの値が 'managed-scratch' のとき、cwd が受け入れ済みルートの直下かを再確認する。
export type WorkspaceRuntimeProvenance =
  | 'existing'
  | 'managed-scratch'
  | 'live-conversation';

/** Filesystem identity captured when the daemon accepts its private root. （デーモンが専用ルートを受け入れた時点で取得したファイルシステム上の同一性情報） */
// 【補足】canonicalRoot は realpath で解決済みの正規パス。device/inode は後から「同じパスが
// 別ディレクトリに差し替えられていないか」を比較するための値（revalidateManagedScratchRoot で使用）。
export interface ManagedScratchRoot {
  readonly canonicalRoot: string;
  readonly device: number;
  readonly inode: number;
}

/** Compares already-canonical paths using the host platform's case rules. （正規化済みパス同士を、ホスト OS の大文字小文字ルールに従って比較する。Windows は大小無視） */
const isSamePath = (left: string, right: string): boolean =>
  process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;

/** Tests strict path containment without relying on string prefixes. （文字列の前方一致に頼らず、パスが厳密に root の内側にあるかを判定する） */
// 【補足】`startsWith` で判定すると `/a/root-evil` が `/a/root` の内側と誤判定されるため、
// path.relative() の結果が '..' で始まらず絶対パスでもない（＝下位）かで判定する。
// rel が空文字（同一パス）の場合は「内側」とみなさない（strict）。
const isWithinRoot = (candidate: string, root: string): boolean => {
  const rel = relative(root, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
};

/** Returns whether a canonical path is a daemon-shaped direct scratch child. */
// 正規化済みパスが、デーモンが作る形（ルート直下の `scratch-*`）のスクラッチ子ディレクトリかを返す。
export function isManagedScratchChild(
  canonicalCwd: string,
  canonicalRoot: string,
): boolean {
  return (
    isSamePath(dirname(canonicalCwd), canonicalRoot) &&
    /^scratch-.+/.test(basename(canonicalCwd))
  );
}

/**
 * Protects the scratch root from workspace nesting while allowing retained
 * `scratch-*` children to be registered again as ordinary workspaces.
 *
 * 日本語
 * スクラッチルートをワークスペースの入れ子から守りつつ、保持されている `scratch-*` 子ディレクトリは
 * 通常のワークスペースとして再登録できるようにする。
 *
 * 【補足】判定順序: (1) ルートそのものは不可 → (2) ルート直下の scratch-* は可 →
 * (3) それ以外は「cwd がルートの内側」でも「ルートが cwd の内側」でもない場合のみ可。
 * 例: ルート=/home/u/.qwen/scratch-workspaces のとき、cwd=/home/u は (3) でルートを含むため不可。
 */
export function isScratchRootCompatible(
  canonicalCwd: string,
  canonicalRoot: string,
): boolean {
  if (isSamePath(canonicalCwd, canonicalRoot)) return false;
  if (isManagedScratchChild(canonicalCwd, canonicalRoot)) return true;
  return (
    !isWithinRoot(canonicalCwd, canonicalRoot) &&
    !isWithinRoot(canonicalRoot, canonicalCwd)
  );
}

/** Rejects roots that another user or a path substitution could control. （他ユーザーやパス差し替えで制御され得るルートを拒否する） */
// 【補足】3 つの条件をチェックする: (1) シンボリックリンクでない実ディレクトリ、
// (2) POSIX ではデーモン実行ユーザーが所有者、(3) POSIX ではグループ・その他に権限がない（mode & 0o077 == 0）。
// Windows は uid/mode の概念が異なるためスキップする。
function validateRootStats(stats: Stats): void {
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error('Managed scratch root must be a non-symlink directory');
  }
  if (
    process.platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    stats.uid !== process.getuid()
  ) {
    throw new Error('Managed scratch root must be owned by the daemon user');
  }
  if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) {
    throw new Error(
      'Managed scratch root must be accessible only to its owner',
    );
  }
}

// Restates core's `hasVerifiableInode()` (packages/core/src/utils/
// file-identity.ts) rather than importing it: this module is loaded from the
// serve entry, and a core barrel import would pull the whole core module
// graph into that bundle closure — the same trade-off
// conversation-directory-identity.ts documents for its restatement.
//
// 日本語
// core の `hasVerifiableInode()`（packages/core/src/utils/file-identity.ts）を import せずに
// ここで再定義している。このモジュールは serve のエントリから読み込まれるため、core のバレル
// （barrel: index で全部を再エクスポートするモジュール）を import するとバンドルの依存閉包に core の
// モジュールグラフ全体が入り込んでしまう。conversation-directory-identity.ts が同様の再定義について
// 記している取捨選択と同じ理由である。
// 【補足】一部のファイルシステム（ネットワークドライブ等）では inode が 0 で返り、同一性比較が
// 意味を成さないため、その場合は検証不能として扱う。
function hasVerifiableInode(ino: number): boolean {
  return Number(ino) !== 0;
}

/**
 * Creates and accepts the daemon's scratch root, recording its identity so
 * later requests can fail closed if the path is replaced.
 *
 * 日本語
 * デーモンのスクラッチルートを作成・受け入れし、その同一性（identity）を記録する。これにより、
 * 後続のリクエストでパスが差し替えられていた場合に fail-closed（安全側で失敗）できる。
 *
 * 【補足】手順:
 * 1. mkdirSync で権限 0o700（所有者のみ）として再帰作成（既存なら何もしない）。
 * 2. lstat（シンボリックリンクを辿らない stat）で検証。
 * 3. realpath で正規パスを得て、再度 lstat・検証。
 * 4. inode が検証可能か、前後で dev/ino が一致するか（検証中の差し替え＝TOCTOU 対策）を確認。
 * 5. 起動時に登録されているワークスペースとルートが入れ子になっていないか確認。
 * 失敗時は例外を投げ、呼び出し元（run-qwen-serve.ts）は stderr に警告を出してスクラッチ機能を無効化する。
 */
export function prepareManagedScratchRoot(
  root: string,
  startupWorkspaceCwds: readonly string[],
): ManagedScratchRoot {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const before = lstatSync(root);
  validateRootStats(before);
  const canonicalRoot = realpathSync.native(resolve(root));
  const after = lstatSync(canonicalRoot);
  validateRootStats(after);
  if (!hasVerifiableInode(after.ino)) {
    throw new Error(
      'Managed scratch root identity cannot be verified on this volume',
    );
  }
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Managed scratch root identity changed during validation');
  }
  if (
    startupWorkspaceCwds.some(
      (cwd) => !isScratchRootCompatible(cwd, canonicalRoot),
    )
  ) {
    throw new Error('Managed scratch root conflicts with a startup workspace');
  }
  return {
    canonicalRoot,
    device: after.dev,
    inode: after.ino,
  };
}

/** Verifies that the accepted path still names the original private root. （受け入れ済みのパスが今も元の専用ルートを指しているかを検証する） */
// 【補足】起動時に記録した device/inode と現在の lstat 結果を比較し、さらに realpath が変わって
// いないか（途中のディレクトリがシンボリックリンクに差し替えられていないか）も確認する。
async function revalidateManagedScratchRoot(
  root: ManagedScratchRoot,
): Promise<void> {
  const stats = await lstat(root.canonicalRoot);
  validateRootStats(stats);
  if (stats.dev !== root.device || stats.ino !== root.inode) {
    throw new Error('Managed scratch root identity changed');
  }
  const canonical = realpathSync.native(root.canonicalRoot);
  if (!isSamePath(canonical, root.canonicalRoot)) {
    throw new Error('Managed scratch root canonical path changed');
  }
}

/** Atomically creates one private, canonical direct child of the accepted root. */
// 受け入れ済みルートの直下に、非公開で正規パスの子ディレクトリを 1 つアトミックに作成する。
// 【補足】mkdtemp は `scratch-` の後ろにランダムな接尾辞を付けて衝突なく作成する（Node.js では
// 権限 0o700 で作られる）。作成の前後でルートを再検証し、作成結果がルート直下から外れていれば例外を投げる。
export async function createManagedScratchDirectory(
  root: ManagedScratchRoot,
): Promise<string> {
  await revalidateManagedScratchRoot(root);
  const created = await mkdtemp(join(root.canonicalRoot, 'scratch-'));
  const canonical = realpathSync.native(created);
  if (!isManagedScratchChild(canonical, root.canonicalRoot)) {
    throw new Error('Managed scratch directory escaped its accepted root');
  }
  await revalidateManagedScratchRoot(root);
  return canonical;
}
