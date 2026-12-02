/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import {
  assertSandboxFileVersion,
  type SandboxFileVersion,
} from '../sandbox/file-version.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';
import { rebuildProjectMemoryIndexLocked } from './indexer.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getMemoryRootTrustedAnchor,
  type ProjectMemoryOwner,
} from './paths.js';
import {
  markProjectMemoryIndexPendingLocked,
  withProjectMemoryCommit,
} from './project-commit.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';

// 【補足】このファイルの役割: write_file / edit ツール（packages/core/src/tools/write-file.ts、
// edit.ts）や worktree-migration.ts が、プロジェクト層メモリ（トピックファイル *.md）へ安全に
// 書き込むための入口。
// - MEMORY.md（インデックス）は自動生成なので、モデルによる直接書き込みを拒否する。
// - 書き込み対象がメモリディレクトリ内に実体解決されること、シンボリックリンクでないこと、
//   読み込み時点からファイルが変わっていないこと（楽観的並行性制御: SandboxFileVersion）を検証する。
// - project-commit.ts の withProjectMemoryCommit() でロックを取り、「インデックス再構築保留」を
//   記録 → 原子的書き込み → MEMORY.md 再構築、の順で実行する。

const debugLogger = createDebugLogger('PROJECT_MEMORY_WRITE');

// 【補足】MEMORY.md へ書こうとしたモデルに返すエラーメッセージ（「インデックスは自動生成なので
// トピックファイルに書け」）。ツール結果としてモデルに見える文言なので変更しない。
const INDEX_WRITE_ERROR =
  'The project MEMORY.md index is generated automatically. Write a topic file.';

// 【補足】filePath が root（メモリルート）の中にあれば root を、無ければ undefined を返す。
// followAliases=true のときは、字面上は外でもシンボリックリンク等を実体解決して内側なら内側とみなす。
// write-file.ts / edit.ts が「この書き込みはプロジェクトメモリ向けか」を判定するのに使う。
export function getProjectMemoryWriteRoot(
  root: string,
  filePath: string,
  followAliases = true,
): string | undefined {
  if (
    isSubpath(root, filePath) ||
    (followAliases &&
      isSubpath(
        realpathNearestExisting(root),
        realpathNearestExisting(filePath),
      ))
  ) {
    return root;
  }
  return undefined;
}

// 【補足】書き込み先がメモリルート直下の MEMORY.md なら INDEX_WRITE_ERROR を、そうでなければ
// undefined を返す。write-file.ts / edit.ts の validateToolParamValues()（ツール入力検証段階）で使われる。
export function projectMemoryIndexWriteError(
  memoryRoot: string,
  filePath: string,
  followAliases = true,
): string | undefined {
  const root = getProjectMemoryWriteRoot(memoryRoot, filePath, followAliases);
  return root &&
    isIndex(
      path.join(root, AUTO_MEMORY_INDEX_FILENAME),
      filePath,
      followAliases,
    )
    ? INDEX_WRITE_ERROR
    : undefined;
}

// 【補足】candidate が indexPath（MEMORY.md）と同一かを判定する。大文字小文字を無視して比較する
// のは、macOS / Windows の大文字小文字を区別しないファイルシステムで `memory.md` などの別表記に
// よる回避を防ぐため【推測】。followAliases なら実体パスでも比較する。
function isIndex(
  indexPath: string,
  candidate: string,
  followAliases = true,
): boolean {
  return (
    path.relative(indexPath.toLowerCase(), candidate.toLowerCase()) === '' ||
    (followAliases &&
      path.relative(
        realpathNearestExisting(indexPath),
        realpathNearestExisting(candidate),
      ) === '')
  );
}

// 【補足】トピックファイル書き込み前の検証。違反なら例外を投げる:
//   1. 実体パスがメモリルート（resolvedRoot）の内側であること（ルートそのものも不可）
//   2. MEMORY.md ではないこと
//   3. 対象自体がシンボリックリンクではないこと
//   4. assertSandboxFileVersion: ファイルの現在のバージョンが expected と一致すること
//      （expected=null は「まだ存在しないはず」の意味。モデルが読んだ後に誰かが変更していたら失敗する）
function assertTopicVersion(
  root: string,
  resolvedRoot: string,
  filePath: string,
  expected: SandboxFileVersion | null,
): void {
  const resolvedFile = realpathNearestExisting(filePath);
  if (resolvedFile === resolvedRoot || !isSubpath(resolvedRoot, resolvedFile)) {
    throw new Error(
      'Project memory topic must resolve inside its memory directory.',
    );
  }
  if (isIndex(path.join(root, AUTO_MEMORY_INDEX_FILENAME), filePath)) {
    throw new Error(INDEX_WRITE_ERROR);
  }
  if (lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Project memory topic is a symbolic link.');
  }
  assertSandboxFileVersion(filePath, expected);
}

// 【補足】メモリルートを信頼アンカー内で検証済みの実体パスに解決する。ルートがまだ存在しない
// 場合は最も近い既存パスで代用する。
async function resolveWriteRoot(
  root: string,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  return (
    (await resolveTrustedMemoryRoot(
      root,
      getMemoryRootTrustedAnchor(root, owner),
    )) ?? realpathNearestExisting(root)
  );
}

// 【補足】単一ファイルの書き込みコミット。write-file.ts / edit.ts の実行時に呼ばれる。
// expected が undefined（バージョン情報が無い＝事前にファイル状態を確認していない）なら拒否する。
// ロック内の手順:
//   1. 検証 → 2. .md ならインデックス保留を記録 → 3. 親ディレクトリ作成 → 4. 再検証
//   （mkdir の間に状態が変わっていないか。TOCTOU 対策）→ 5. 原子的書き込み（シンボリックリンク非追従）
//   → 6. .md なら MEMORY.md を再構築（失敗しても書き込み自体は成功扱いで警告ログのみ。
//   保留フラグが残るので後で再構築される）。
export async function commitProjectMemoryWrite(
  root: string,
  filePath: string,
  expected: SandboxFileVersion | null | undefined,
  content: string | Buffer,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  if (expected === undefined)
    throw new Error('Missing project memory topic version.');
  await withProjectMemoryCommit(
    root,
    async () => {
      const resolvedRoot = await resolveWriteRoot(root, owner);
      assertTopicVersion(root, resolvedRoot, filePath, expected);
      const isTopic = path.extname(filePath) === '.md';
      if (isTopic) await markProjectMemoryIndexPendingLocked(root, owner);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      assertTopicVersion(root, resolvedRoot, filePath, expected);
      await atomicWriteFile(filePath, content, { noFollow: true });
      if (!isTopic) return;
      try {
        await rebuildProjectMemoryIndexLocked(root, owner);
      } catch (error) {
        debugLogger.warn(
          'Project memory topic saved, but index rebuild failed:',
          error,
        );
      }
    },
    owner,
  );
}

// 【補足】複数トピックファイルの一括書き込みコミット。worktree-migration.ts（worktree 間の
// メモリ移行）から呼ばれる。単一版との違い:
// - 全ファイルを先に検証（.md であること、絶対パス、root からの相対位置が実体でも一致すること、
//   大文字小文字を無視した重複が無いこと）してから書き込みを始める。
// - options.signal（AbortSignal）による中断と、options.assertTarget による呼び出し側の
//   前提条件チェックを、各ステップの前に繰り返し行う。
// - インデックス再構築の失敗は握りつぶさず、そのまま例外として伝播する。
export async function commitProjectMemoryWrites(
  root: string,
  changes: ReadonlyArray<{
    path: string;
    expected: SandboxFileVersion | null;
    content: string;
  }>,
  options: {
    owner?: ProjectMemoryOwner;
    assertTarget?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  if (changes.length === 0) return;
  const assertTarget = () => {
    options.signal?.throwIfAborted();
    options.assertTarget?.();
  };
  assertTarget();
  await withProjectMemoryCommit(
    root,
    async () => {
      assertTarget();
      const resolvedRoot = await resolveWriteRoot(root, options.owner);
      const validate = (change: (typeof changes)[number]) => {
        const resolved = realpathNearestExisting(change.path);
        if (
          path.extname(change.path) !== '.md' ||
          !path.isAbsolute(change.path) ||
          resolved !== path.join(resolvedRoot, path.relative(root, change.path))
        ) {
          throw new Error(`Invalid project memory topic path: ${change.path}`);
        }
        assertTopicVersion(root, resolvedRoot, change.path, change.expected);
        return resolved.toLowerCase();
      };
      const seen = new Set<string>();
      for (const change of changes) {
        const key = validate(change);
        if (seen.has(key)) {
          throw new Error(
            `Duplicate project memory topic path: ${change.path}`,
          );
        }
        seen.add(key);
      }
      assertTarget();
      await markProjectMemoryIndexPendingLocked(root, options.owner);
      for (const change of changes) {
        await fs.mkdir(path.dirname(change.path), { recursive: true });
        assertTarget();
        validate(change);
        await atomicWriteFile(change.path, change.content, { noFollow: true });
      }
      await rebuildProjectMemoryIndexLocked(root, options.owner);
    },
    options.owner,
  );
}
