/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

// 【補足】このファイルの役割: プラグインが設定ファイル内で指定したパス（マニフェスト、skills、
// MCP サーバーのコマンド/cwd など）が、プラグインのルートディレクトリの外へ逃げていないかを
// 検査するパス封じ込め（path containment）ユーティリティ。`../` やシンボリックリンクを使った
// ディレクトリトラバーサル（directory traversal）を防ぐセキュリティ上の要。
// 呼び出し元: 同ディレクトリの manifest.ts / skills.ts / mcp.ts、
// packages/core/src/extension/extensionManager.ts、packages/core/src/agents/runtime/workflow-extension.ts。

// 【補足】candidate が root と同じ、または root 配下にあるかを文字列上で判定する（ファイルシステムには触れない）。
// path.relative の結果が '' なら同一パス、'..' や '../' で始まれば外側、
// 絶対パスが返る（Windows で別ドライブ等）場合も外側とみなす。
// シンボリックリンクは解決しないので、実在パスを扱う場合は下の resolveContained* を使う。
export function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

// 【補足】実在するパス用。root と candidate の両方を realpath（シンボリックリンク解決済みの実パス）に
// してから包含チェックし、OK なら解決済みの candidate を返す。root 外を指していれば例外を投げる。
// candidate が存在しなければ realpathSync が ENOENT で例外を投げる点にも注意（呼び出し側で扱う）。
export function resolveContainedExistingPath(
  root: string,
  candidate: string,
): string {
  const resolvedRoot = fs.realpathSync.native(root);
  const resolvedCandidate = fs.realpathSync.native(candidate);
  if (!isPathWithin(resolvedRoot, resolvedCandidate)) {
    throw new Error(
      `Path "${candidate}" resolves outside plugin root "${root}".`,
    );
  }
  return resolvedCandidate;
}

// 【補足】まだ存在しないかもしれないパス用（例: これから作られるディレクトリ）。
// 存在する最も深い祖先までを realpath で解決し、残りの未作成部分を連結したうえで包含チェックする。
// 呼び出し元: mcp.ts（MCP サーバー設定内のパス展開）。
export function resolveContainedPotentialPath(
  root: string,
  candidate: string,
): string {
  const resolvedRoot = fs.realpathSync.native(root);
  const resolvedCandidate = resolveExistingPathPrefix(path.resolve(candidate));
  if (!isPathWithin(resolvedRoot, resolvedCandidate)) {
    throw new Error(
      `Path "${candidate}" resolves outside plugin root "${root}".`,
    );
  }
  return resolvedCandidate;
}

// 【補足】candidate のうち実在する部分（最長の祖先）だけを realpath で解決し、
// 存在しない末尾セグメントはそのまま後ろに連結して返す。
// 例: /a/link/new/file で /a/link が /real/dir へのリンク、new 以下が未作成なら /real/dir/new/file。
// ENOENT 以外のエラー（権限不足など）や、ルートまで遡っても見つからない場合は例外をそのまま投げる。
export function resolveExistingPathPrefix(candidate: string): string {
  let current = path.resolve(candidate);
  const missingSegments: string[] = [];

  while (true) {
    try {
      const resolved = fs.realpathSync.native(current);
      return path.join(resolved, ...missingSegments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}
