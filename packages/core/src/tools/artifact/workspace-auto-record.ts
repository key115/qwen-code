/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みツール（write_file / edit / notebook_edit）がワークスペース内の
// ファイルを書いた直後に、そのファイルを「セッションのアーティファクト（成果物）」として自動記録するための
// 候補（WorkspaceToolArtifact）を作る。拡張子から種類（html / image / pdf / notebook / document / file）を
// 判定し、安全性チェックに通ったものだけを返す。モデルには formatRecordArtifactReminder() の文言で
// 「自動記録済み」と伝える。
// 主な呼び出し元: packages/core/src/tools/write-file.ts・edit.ts・notebook-edit.ts。
// 記録機能自体が無効（Config.isRecordArtifactEnabled() が false）なら常に null。
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import type { ToolArtifact, ToolArtifactKind } from '../tools.js';
import {
  ARTIFACT_TITLE_MAX_LENGTH,
  ARTIFACT_WORKSPACE_PATH_MAX_LENGTH,
  hasControlCharacter,
  hasUnsafeDisplayPayload,
} from '../record-artifact.js';
import {
  OFFICE_DOCUMENT_EXTENSIONS,
  pathHasSkippedDirectoryComponent,
} from '../../utils/workspace-artifact-directory.js';
import { toCanonicalWorkspaceArtifactPath } from '../../utils/workspace-artifact-path.js';
import { getSpecificMimeType } from '../../utils/fileUtils.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKSPACE_AUTO_RECORD');

// 【補足】拡張子 → アーティファクト種別の対応表。ここに無い拡張子は「通常のファイル」扱いで、
// 新規記録はせず既存アーティファクトの更新のみ（updateOnly）となる。Office 文書の拡張子は下のループで追加する。
const ARTIFACT_KIND_BY_EXTENSION = new Map<string, ToolArtifactKind>([
  ['.csv', 'file'],
  ['.htm', 'html'],
  ['.html', 'html'],
  ['.ipynb', 'notebook'],
  ['.jpeg', 'image'],
  ['.jpg', 'image'],
  ['.json', 'file'],
  ['.md', 'file'],
  ['.pdf', 'pdf'],
  ['.png', 'image'],
  ['.py', 'file'],
  ['.sql', 'file'],
  ['.svg', 'image'],
  ['.webp', 'image'],
]);
for (const ext of OFFICE_DOCUMENT_EXTENSIONS) {
  ARTIFACT_KIND_BY_EXTENSION.set(ext, 'document');
}

// 【補足】交差型（intersection type, `A & B`）で ToolArtifact に「storage が必ず 'workspace'」
// 「workspacePath が必須」という制約を加えた型。Java のサブインターフェースで型を狭めるのに近い。
export type WorkspaceToolArtifact = ToolArtifact & {
  storage: 'workspace';
  workspacePath: string;
};

/**
 * Builds the session-artifact candidate for a file a built-in tool just wrote.
 * Artifact-like extensions yield a normal candidate; any other workspace file,
 * or one written with `recordAsArtifact: false`, yields an `updateOnly`
 * candidate that only refreshes an artifact the session already has.
 *
 * 日本語
 * 組み込みツールが書き込んだばかりのファイルについて、セッションアーティファクトの候補を作る。
 * アーティファクトらしい拡張子なら通常の候補を返す。それ以外のワークスペースファイル、または
 * `recordAsArtifact: false` で書かれたファイルは `updateOnly` の候補となり、セッションが既に持っている
 * アーティファクトを更新するだけになる。
 *
 * 【補足】ワークスペース外・除外ディレクトリ配下・記録機能無効・安全性チェック不合格の場合は null。
 */
export function buildWorkspaceArtifactCandidate(
  config: Config,
  filePath: string,
  options: { recordAsArtifact?: boolean; sizeBytes?: number } = {},
): WorkspaceToolArtifact | null {
  const recorded = resolveRecordedWorkspaceFile(config, filePath);
  if (!recorded) {
    return null;
  }
  const title = path.basename(recorded.filePath);
  // The daemon store rejects titles and paths that are too long, carry control
  // characters, or contain markup; skip the artifact rather than tell the model
  // it was recorded when it will be dropped.
  // デーモン（qwen serve）側のストアは、長すぎる・制御文字を含む・マークアップを含むタイトルやパスを拒否する。
  // 後で捨てられるのに「記録した」とモデルに伝えるより、ここでアーティファクトをスキップする。
  // 【補足】判定に使う定数・関数は record-artifact.ts（明示的な record_artifact ツール）と共有し、規則を一致させている。
  if (
    title.length > ARTIFACT_TITLE_MAX_LENGTH ||
    hasControlCharacter(title) ||
    hasUnsafeDisplayPayload(title) ||
    recorded.workspacePath.length > ARTIFACT_WORKSPACE_PATH_MAX_LENGTH ||
    hasControlCharacter(recorded.workspacePath) ||
    hasUnsafeDisplayPayload(recorded.workspacePath)
  ) {
    debugLogger.debug('workspace artifact skipped (safety checks)', {
      path: filePath,
    });
    return null;
  }
  const kind = ARTIFACT_KIND_BY_EXTENSION.get(
    path.extname(recorded.filePath).toLowerCase(),
  );
  return {
    title,
    kind: kind ?? 'file',
    storage: 'workspace',
    workspacePath: recorded.workspacePath,
    mimeType:
      getSpecificMimeType(recorded.filePath) ??
      (recorded.filePath.toLowerCase().endsWith('.ipynb')
        ? 'application/x-ipynb+json'
        : undefined),
    sizeBytes: options.sizeBytes,
    // 【補足】種別不明または記録無効指定なら updateOnly: true を付ける（条件付きスプレッドでキー自体を省略/追加）。
    ...(kind === undefined || options.recordAsArtifact === false
      ? { updateOnly: true }
      : {}),
  };
}

/** The candidate for an artifact-like file, or null for any other file. （アーティファクトらしいファイルなら候補を、それ以外のファイルなら null を返す） */
export function buildWorkspaceArtifactMetadata(
  config: Config,
  filePath: string,
  sizeBytes?: number,
): WorkspaceToolArtifact | null {
  const artifact = buildWorkspaceArtifactCandidate(config, filePath, {
    sizeBytes,
  });
  return artifact && !artifact.updateOnly ? artifact : null;
}

/**
 * Kept for the cross-package contract test in `workspace-file-read.test.ts`:
 * the daemon's `GET /file` route resolves the `workspacePath` this produces.
 * Delegates to `buildWorkspaceArtifactMetadata` so the two agree by construction.
 *
 * 日本語
 * `workspace-file-read.test.ts` にあるパッケージ横断の契約テストのために残している:
 * デーモンの `GET /file` ルートが、この関数の生成する `workspacePath` を解決できることを確認する。
 * `buildWorkspaceArtifactMetadata` に委譲しているので、両者は構造上必ず一致する。
 */
export function buildRecordArtifactReminder(
  config: Config,
  filePath: string,
): string | null {
  const artifact = buildWorkspaceArtifactMetadata(config, filePath);
  return artifact ? formatRecordArtifactReminder(artifact.workspacePath) : null;
}

// 【補足】ツール結果に追記する、モデル向けの「自動記録済み」通知文。
// これが無いとモデルが record_artifact ツールで二重登録しようとする可能性がある【推測】。
export function formatRecordArtifactReminder(workspacePath: string): string {
  return (
    `This file was automatically recorded as a workspace artifact with ` +
    `workspacePath "${workspacePath}". No extra artifact registration step ` +
    `is needed.`
  );
}

// 【補足】書き込まれたファイルのパスを、ワークスペース基準の正規化パス（workspacePath）に変換する。
// FileSystemService に textFileIo（独自のテキストファイル I/O 実装。例: packages/cli/src/serve/managed-csi-file-backend.ts の
// ManagedCsiFileBackend が提供する）が
// 無い場合のみ、ローカル fs の realpath でシンボリックリンクを解決する。worktree 上で動作している場合は worktree ルートも考慮し、
// node_modules のような除外ディレクトリ配下ならスキップする。
function resolveRecordedWorkspaceFile(
  config: Config,
  filePath: string,
): { filePath: string; workspacePath: string } | null {
  if (!config.isRecordArtifactEnabled()) {
    return null;
  }
  let resolvedFile = filePath;
  let resolvedRoot = config.getTargetDir();
  try {
    if (!config.getFileSystemService().textFileIo) {
      resolvedFile = fs.realpathSync(filePath);
      resolvedRoot = fs.realpathSync(resolvedRoot);
    }
  } catch {
    // Keep the lexical path when the file or root cannot be realpath'd yet.
    // ファイルやルートをまだ realpath で解決できない場合は、字面どおりのパスのままにする。
  }
  const worktreeRoot = config.getWorktreeRoot?.();
  const workspacePath = toCanonicalWorkspaceArtifactPath(
    resolvedFile,
    resolvedRoot,
    worktreeRoot,
  );
  if (!workspacePath) {
    return null;
  }
  if (pathHasSkippedDirectoryComponent(workspacePath, worktreeRoot)) {
    return null;
  }
  return { filePath: resolvedFile, workspacePath };
}
