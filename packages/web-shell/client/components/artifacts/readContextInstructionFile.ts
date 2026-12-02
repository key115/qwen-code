/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキスト指示ファイル（QWEN.md などのメモリ/指示ファイル）を
// 読み取り専用プレビューのために読み込む。App.tsx の openMemoryFilePreview() から呼ばれ、
// 結果がプレビュー表示に使われる（失敗時は例外メッセージがトースト表示される）。
// ワークスペースの解決には artifact-workspace-target.ts の resolveArtifactWorkspaceOwner()
// （useArtifactWorkspaceTarget.js 経由で再 export）を使う。
import type { DaemonCapabilities, DaemonClient } from '@qwen-code/sdk/daemon';
import { resolveArtifactWorkspaceOwner } from './useArtifactWorkspaceTarget.js';

export interface ContextInstructionFileContent {
  content: string;
  /** True when the served text is only the beginning of the file. （返されたテキストがファイルの先頭部分だけの場合 true） */
  truncated: boolean;
}

/**
 * Read a context instruction file for the read-only preview.
 *
 * The read goes through the session's owning workspace, never the primary:
 * a secondary workspace's file is outside the primary sandbox and the
 * primary file route rejects it. The backend only exposes an `absolutePath`
 * for files this preview can open, so a path inside the workspace is read
 * through that workspace's file route, and a path outside it must be a
 * global memory file, served by the (workspace-independent) memory route.
 *
 * 日本語
 * 読み取り専用プレビュー用にコンテキスト指示ファイルを読む。
 *
 * 読み込みは常にセッションを所有するワークスペース経由で行い、主（primary）ワークスペースは使わない。
 * 2 番目以降のワークスペースのファイルは主ワークスペースのサンドボックス外にあり、主ワークスペースの
 * ファイルルートでは拒否されるため。バックエンドはこのプレビューで開けるファイルにしか `absolutePath`
 * を公開しないので、ワークスペース内のパスはそのワークスペースのファイルルートで読み、外側のパスは
 * グローバルなメモリファイルでなければならず、（ワークスペースに依存しない）メモリルートから提供される。
 * 【補足】処理の流れ:
 * 1. resolveArtifactWorkspaceOwner() で対象ワークスペースを特定。特定できなければエラー。
 * 2. パスがワークスペース配下なら readWorkspaceFile()（最大 256 KiB）で読む。主ワークスペースなら
 *    client をそのまま、そうでなければ workspaceByCwd() でスコープ限定のクライアントを使う。
 * 3. 配下でなければ workspaceMemory({ includeContent: true }) の一覧から同じパスを探して内容を返す。
 */
export async function readContextInstructionFile(
  client: DaemonClient,
  capabilities: DaemonCapabilities | undefined,
  workspaceCwd: string,
  absolutePath: string,
): Promise<ContextInstructionFileContent> {
  const owner = resolveArtifactWorkspaceOwner(capabilities, workspaceCwd);
  if (!owner) {
    throw new Error('The workspace for this file is not available.');
  }
  // Agree with the producer's isSubpath containment, including a
  // filesystem-root workspace ('/' or 'C:\'): a naive `${cwd}/` prefix would
  // double the separator there and miss every file.
  // 生成側（producer）の isSubpath による包含判定と一致させる。ファイルシステムのルートが
  // ワークスペースの場合（'/' や 'C:\'）も含む。素朴に `${cwd}/` を接頭辞にすると、そこでは区切り文字が
  // 二重になり、すべてのファイルを取りこぼしてしまう。
  // 【補足】Windows パスにも対応するため、末尾 '/' を '\' に置き換えた接頭辞でも判定している。
  const prefix = /[\\/]$/.test(owner.cwd) ? owner.cwd : `${owner.cwd}/`;
  const insideWorkspace =
    absolutePath === owner.cwd ||
    absolutePath.startsWith(prefix) ||
    absolutePath.startsWith(prefix.replace(/\/$/, '\\'));
  if (insideWorkspace) {
    const scoped = owner.primary ? client : client.workspaceByCwd(owner.cwd);
    const { content, truncated } = await scoped.readWorkspaceFile(
      absolutePath,
      {
        maxBytes: 256 * 1024,
      },
    );
    return { content, truncated: truncated === true };
  }
  const status = await client.workspaceMemory({ includeContent: true });
  const match = status.files.find((item) => item.path === absolutePath);
  if (!match) {
    throw new Error(`No readable memory file at ${absolutePath}`);
  }
  if (typeof match.content !== 'string') {
    // The route keeps the entry but withholds content for bytes that are not
    // BOM-free UTF-8 (or a torn read). The file exists; it just cannot be
    // shown as text — distinct from a path the route does not list at all.
    // ルートは、BOM なしの UTF-8 でないバイト列（または読み込み途中で変化したもの）の場合、エントリは
    // 残しつつ内容を伏せる。ファイルは存在するがテキストとして表示できないだけで、ルートがそもそも
    // 列挙しないパスとは区別する（だから別のエラーメッセージにしている）。
    throw new Error(
      `Memory file ${absolutePath} could not be read as UTF-8 text.`,
    );
  }
  return { content: match.content, truncated: match.truncated === true };
}
