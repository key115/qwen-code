/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
  parseWorktreeRoot,
} from './worktree-root.js';

// 【補足】このファイルの役割: セッションの「成果物（アーティファクト）」としてディレクトリが指定されたときに、
// その配下のファイルを安全かつ上限付きで列挙する（記録対象ファイルの収集）。
// node_modules や .git、隠しファイル、Office の一時ファイル（`~$` で始まる）を除外し、シンボリックリンクは辿らず、
// ワークスペース外へ出るパスも除外する。件数（100）と深さ（4）の上限を設け、超えた場合はフラグで知らせる。
// 主な呼び出し元: packages/acp-bridge/src/sessionArtifacts.ts（collectRecordableWorkspaceFiles、
// pathHasSkippedDirectoryComponent、isOfficeDocumentExtension）。core の index.ts から再エクスポートされる。

// 【補足】収集するファイル数の上限と、再帰で降りるディレクトリ深さの上限。
export const MAX_DIRECTORY_ARTIFACT_FILES = 100;
export const MAX_DIRECTORY_ARTIFACT_DEPTH = 4;

// 【補足】収集時に降りないディレクトリ名（依存物、VCS、ビルド成果物、Qwen Code 自身の作業領域）。
const SKIP_DIRECTORY_ARTIFACT_NAMES = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  'dist',
  '.qwen',
]);

// 【補足】Office 文書（Word / Excel / PowerPoint / OpenDocument）の拡張子。成果物の種別を 'document' と判定するのに使う。
// `ReadonlySet<string>` は add/delete を持たない読み取り専用ビューの型（Java の Collections.unmodifiableSet に近い）。
export const OFFICE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.doc',
  '.docx',
  '.docm',
  '.dotx',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.xlsb',
  '.ppt',
  '.pptx',
  '.pptm',
  '.odt',
  '.ods',
  '.odp',
]);

// 【補足】走査結果: files = 収集した相対パス、truncated = 件数上限で打ち切った、depthLimited = 深さ上限より下に
// 記録可能なファイルがありそう、unreadable = 読めないサブディレクトリがあった、
// skippedUnrecordable = isRecordable で除外したファイル数。
export type RecordableWorkspaceWalkResult = {
  files: string[];
  truncated: boolean;
  depthLimited: boolean;
  unreadable: boolean;
  skippedUnrecordable: number;
};

export function isOfficeDocumentExtension(ext: string): boolean {
  return OFFICE_DOCUMENT_EXTENSIONS.has(ext);
}

// 【補足】ディレクトリ名がスキップ対象か: `.` で始まる隠しディレクトリ、`~$` で始まる Office 一時名、または固定のスキップ名。
export function shouldSkipDirectoryArtifactName(name: string): boolean {
  return (
    name.startsWith('.') ||
    name.startsWith('~$') ||
    SKIP_DIRECTORY_ARTIFACT_NAMES.has(name)
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】ワークツリーのルートのパス要素（例: ['.qwen', 'worktrees']）から、`^.qwen/worktrees/<slug>/` に
// 一致する正規表現を作る。escapeRegex で `.` などの正規表現の特殊文字をエスケープしている。
function buildWorktreeArtifactPrefixRegex(segments: readonly string[]): RegExp {
  const joined = segments.map(escapeRegex).join('/');
  return new RegExp(`^${joined}/[^/]+/`);
}

const WORKTREE_ARTIFACT_PREFIX_RE = buildWorktreeArtifactPrefixRegex(
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
);

/**
 * Bound-root-canonical paths from a worktree session always start with
 * `<worktree.root>/<slug>/` (default `.qwen/worktrees/<slug>/`). That leading
 * managed root must not itself trip the skip-directory gate for ordinary
 * subdirectories inside the worktree.
 *
 * 日本語
 * ワークツリーセッションの、バインドされたルートを基準とする正規パスは、常に `<worktree.root>/<slug>/`
 * （既定では `.qwen/worktrees/<slug>/`）で始まる。この先頭の管理用ルート自体が、ワークツリー内の通常の
 * サブディレクトリに対するスキップ判定（`.qwen` は隠し/スキップ対象）に引っかかってはならない。
 *
 * 【補足】そのため判定前にこの接頭辞を取り除く。既定のルートとカスタムのルート（設定 worktree.root）の両方を試し、
 * より多くのパス要素に一致した（より具体的な）方を採用する。
 */
export function stripWorktreeArtifactPrefix(
  workspacePath: string,
  worktreeRoot?: string,
): string {
  // Rank candidate prefixes by longest matched worktree root (most segments)
  // so custom roots like `sub/.qwen/worktrees` and legacy `.qwen/worktrees`
  // stay aligned with `resolveBoundWorkspaceRoot`.
  //
  // 日本語
  // 候補の接頭辞は、一致したワークツリールートが最も長い（パス要素が最も多い）ものを優先する。
  // こうすることで `sub/.qwen/worktrees` のようなカスタムルートと旧来の `.qwen/worktrees` が、
  // `resolveBoundWorkspaceRoot` と同じ判断になる。
  let best: { stripped: string; segmentCount: number } | null = null;
  if (WORKTREE_ARTIFACT_PREFIX_RE.test(workspacePath)) {
    best = {
      stripped: workspacePath.replace(WORKTREE_ARTIFACT_PREFIX_RE, ''),
      segmentCount: DEFAULT_WORKTREE_ROOT_SEGMENTS.length,
    };
  }
  if (worktreeRoot !== undefined) {
    try {
      const parsed = parseWorktreeRoot(worktreeRoot);
      if (!parsed.isDefault) {
        const customRe = buildWorktreeArtifactPrefixRegex(parsed.segments);
        if (
          customRe.test(workspacePath) &&
          (!best || parsed.segments.length > best.segmentCount)
        ) {
          best = {
            stripped: workspacePath.replace(customRe, ''),
            segmentCount: parsed.segments.length,
          };
        }
      }
    } catch {
      // Invalid worktree.root — do not strip a custom prefix.
      // worktree.root の設定が不正なら、カスタムの接頭辞は取り除かない。
    }
  }
  return best ? best.stripped : workspacePath;
}

// 【補足】ワークスペース相対パス（`/` 区切り）のどこかにスキップ対象のディレクトリ要素が含まれるか。
// ワークツリーの接頭辞を除いてから要素ごとに判定する。
export function pathHasSkippedDirectoryComponent(
  workspacePath: string,
  worktreeRoot?: string,
): boolean {
  return stripWorktreeArtifactPrefix(workspacePath, worktreeRoot)
    .split('/')
    .filter(Boolean)
    .some((segment) => shouldSkipDirectoryArtifactName(segment));
}

// 【補足】公開 API: absoluteDir 配下の記録可能なファイルを再帰的に集める。
// relativeDir は結果のパスの接頭辞、realWorkspace は（シンボリックリンク解決済みの）ワークスペースの実パスで、
// ここから外れるパスを除外するのに使う。isRecordable は呼び出し側独自のフィルタ（任意）。
export async function collectRecordableWorkspaceFiles(
  absoluteDir: string,
  relativeDir: string,
  realWorkspace: string,
  isRecordable?: (relativePath: string) => boolean,
): Promise<RecordableWorkspaceWalkResult> {
  const files: string[] = [];
  const walked = await walkRecordableWorkspaceFiles(
    absoluteDir,
    relativeDir,
    realWorkspace,
    files,
    0,
    isRecordable,
  );
  return { files, ...walked };
}

// 【補足】再帰的な走査の本体。files 配列を共有して追記していく（全体で件数上限を数えるため）。
// 手順:
//   1. 件数上限に達していれば truncated で終了
//   2. 深さ上限を超えたら降りずに、その下に記録可能なファイルがあるかだけを最大 8 階層まで調べて depthLimited に反映
//   3. readdir で読む。最上位（depth 0）の失敗は例外として呼び出し側に投げ、下位の失敗は unreadable として続行
//   4. 名前順に並べ（結果を決定的にするため）、シンボリックリンク・ワークスペース外・スキップ対象を除外
//   5. ディレクトリなら再帰し、子の結果フラグを `||=`（論理和代入）で合成。ファイルなら隠し/一時ファイルを除いて追加
async function walkRecordableWorkspaceFiles(
  absoluteDir: string,
  relativeDir: string,
  realWorkspace: string,
  files: string[],
  depth: number,
  isRecordable?: (relativePath: string) => boolean,
): Promise<{
  truncated: boolean;
  depthLimited: boolean;
  unreadable: boolean;
  skippedUnrecordable: number;
}> {
  if (files.length >= MAX_DIRECTORY_ARTIFACT_FILES) {
    return {
      truncated: true,
      depthLimited: false,
      unreadable: false,
      skippedUnrecordable: 0,
    };
  }
  if (depth > MAX_DIRECTORY_ARTIFACT_DEPTH) {
    return {
      truncated: false,
      depthLimited: await hasRecordableDescendant(
        absoluteDir,
        relativeDir,
        8,
        isRecordable,
      ),
      unreadable: false,
      skippedUnrecordable: 0,
    };
  }
  let entries;
  try {
    entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  } catch (error) {
    if (depth === 0) {
      throw error;
    }
    return {
      truncated: false,
      depthLimited: false,
      unreadable: true,
      skippedUnrecordable: 0,
    };
  }
  entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  let truncated = false;
  let depthLimited = false;
  let unreadable = false;
  let skippedUnrecordable = 0;
  for (const entry of entries) {
    if (files.length >= MAX_DIRECTORY_ARTIFACT_FILES) {
      return { truncated: true, depthLimited, unreadable, skippedUnrecordable };
    }
    if (entry.isSymbolicLink()) {
      continue;
    }
    const relativePath = relativeDir
      ? `${relativeDir}/${entry.name}`
      : entry.name;
    const absolutePath = path.join(absoluteDir, entry.name);
    const relativeToWorkspace = path.relative(realWorkspace, absolutePath);
    if (!relativeToWorkspace || isOutsidePath(relativeToWorkspace)) {
      continue;
    }
    if (entry.isDirectory()) {
      if (shouldSkipDirectoryArtifactName(entry.name)) {
        continue;
      }
      const nested = await walkRecordableWorkspaceFiles(
        absolutePath,
        relativePath,
        realWorkspace,
        files,
        depth + 1,
        isRecordable,
      );
      truncated ||= nested.truncated;
      depthLimited ||= nested.depthLimited;
      unreadable ||= nested.unreadable;
      skippedUnrecordable += nested.skippedUnrecordable;
      if (truncated && files.length >= MAX_DIRECTORY_ARTIFACT_FILES) {
        return {
          truncated: true,
          depthLimited,
          unreadable,
          skippedUnrecordable,
        };
      }
      continue;
    }
    if (entry.isFile()) {
      if (entry.name.startsWith('.') || entry.name.startsWith('~$')) {
        continue;
      }
      if (isRecordable && !isRecordable(relativePath)) {
        skippedUnrecordable++;
        continue;
      }
      files.push(relativePath);
    }
  }
  return { truncated, depthLimited, unreadable, skippedUnrecordable };
}

// 【補足】深さ上限より下に記録可能なファイルが 1 つでもあるかを調べる（見つかった時点で true を返す早期終了）。
// remainingDepth を使い切った、または読めないディレクトリの場合は「不明」として true を返す
// （安全側 = 「深さ上限で省略した可能性あり」と利用者に開示する）。
async function hasRecordableDescendant(
  absoluteDir: string,
  relativeDir: string,
  remainingDepth: number,
  isRecordable?: (relativePath: string) => boolean,
): Promise<boolean> {
  if (remainingDepth < 0) {
    return true;
  }
  let entries;
  try {
    entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  } catch {
    // Unreadable over-depth dirs are inconclusive — disclose via depthLimited.
    // 深さ上限を超えた先の読めないディレクトリは判定不能なので、depthLimited を通じて開示する（true を返す）。
    return true;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const relativePath = relativeDir
      ? `${relativeDir}/${entry.name}`
      : entry.name;
    if (
      entry.isFile() &&
      !entry.name.startsWith('.') &&
      !entry.name.startsWith('~$')
    ) {
      if (!isRecordable || isRecordable(relativePath)) {
        return true;
      }
      continue;
    }
    if (entry.isDirectory() && !shouldSkipDirectoryArtifactName(entry.name)) {
      try {
        if (
          await hasRecordableDescendant(
            path.join(absoluteDir, entry.name),
            relativePath,
            remainingDepth - 1,
            isRecordable,
          )
        ) {
          return true;
        }
      } catch {
        continue;
      }
    }
  }
  return false;
}

// 【補足】path.relative() の結果がワークスペースの外を指すか（`..` で始まる、または絶対パス = Windows で別ドライブ）。
// パストラバーサル（ディレクトリの外への脱出）を防ぐための判定。
function isOutsidePath(relative: string): boolean {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}
