/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import path from 'node:path';
import { isTeamAutoMemPath, TEAM_AUTO_MEMORY_DIRNAME } from './paths.js';
import { isSubpath, QWEN_DIR } from '../utils/paths.js';
import { scanForSecrets } from './secret-scanner.js';

// 【補足】このファイルの役割: write_file / edit / notebook_edit ツールがチームメモリディレクトリへ
// 書き込もうとしたとき、内容にシークレット（API キー等）が含まれていればブロックするガード。
// 呼び出し元: packages/core/src/tools/write-file.ts、packages/core/src/tools/edit.ts、
// packages/core/src/tools/notebook-edit.ts。実際の検出ロジックは ./secret-scanner.ts。

const debugLogger = createDebugLogger('TEAM_MEMORY_SECRET_GUARD');

/**
 * Guards writes to team memory against leaking credentials. Team memory is
 * committed to the repo and shared with every collaborator, so any write that
 * targets the team directory and contains a detected secret is rejected —
 * unconditionally (even if the team tier is otherwise disabled), since the
 * directory is source-controlled regardless.
 *
 * Returns an error message to block the write, or null to allow it. The cheap
 * path check runs first, so non-memory writes pay only a single path compare.
 *
 * 日本語
 * チームメモリへの書き込みによる資格情報の漏洩を防ぐ。チームメモリはリポジトリにコミットされ全共同作業者と
 * 共有されるので、チームディレクトリを対象とし、かつシークレットが検出された書き込みはすべて拒否する。
 * これは無条件に行う（チーム階層が無効でも）。いずれにせよディレクトリはソース管理下にあるため。
 *
 * 書き込みをブロックするならエラーメッセージを、許可するなら null を返す。安価なパス判定を先に行うので、
 * メモリ以外への書き込みのコストはパス比較 1 回だけで済む。
 */
export function checkTeamMemorySecrets(
  filePath: string,
  content: string,
  projectRoot: string,
): string | null {
  if (!isTeamAutoMemPath(filePath, projectRoot)) {
    return null;
  }
  return checkTeamMemoryContent(content);
}

// 【補足】ファイルシステムサービスが textFileIo（ワークスペース限定・シンボリックリンク非追従の
// バックエンド）を持つ場合に、checkTeamMemorySecrets の代わりに使われる（write-file.ts / edit.ts 参照）。
// パス判定を「<workspaceRoot>/.qwen/team-memory 配下か」という単純な包含判定で行う。
/** Only for a no-follow backend that admits paths inside this workspace. （このワークスペース内のパスを受け付ける no-follow バックエンド専用。） */
export function checkWorkspaceTeamMemorySecrets(
  filePath: string,
  content: string,
  workspaceRoot: string,
): string | null {
  if (
    !isSubpath(
      path.join(workspaceRoot, QWEN_DIR, TEAM_AUTO_MEMORY_DIRNAME),
      path.resolve(filePath),
    )
  )
    return null;
  return checkTeamMemoryContent(content);
}

// 【補足】内容を走査し、シークレットがあればツール結果としてモデルに返すエラーメッセージを作る。
function checkTeamMemoryContent(content: string): string | null {
  const matches = scanForSecrets(content);
  if (matches.length === 0) {
    return null;
  }
  // Rule IDs only — never the matched content, which is the secret itself.
  // （ログにはルール ID だけを出す。一致した内容はシークレットそのものなので決して出さない。）
  debugLogger.debug(
    `Blocked team-memory write; matched rules: ${matches
      .map((m) => m.ruleId)
      .join(', ')}`,
  );
  const labels = matches.map((m) => m.label).join(', ');
  return (
    `Content contains potential secrets (${labels}) and cannot be written to ` +
    `team memory. Team memory is shared with all repository collaborators. ` +
    `Remove the sensitive content and try again.`
  );
}
