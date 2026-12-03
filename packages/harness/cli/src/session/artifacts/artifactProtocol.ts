/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKArtifactInfo } from '@qwen-code/core';

// 【補足】このファイルの役割: present_files ツールと成果物レジストリの間で共有する
// 「プロトコル」（ツール名・ツール結果の形・成果物エントリの複製関数）を定義する。
// - presentFilesTool.ts がツール結果（toolUseResult）を作るときに使う。
// - artifactRegistry.ts は同じ形（type: 'present_files'）の結果をイベントから読み戻して登録する。
// - TUI 側（ui/hooks/useLocalTuiSessionOrchestrator.ts）は PRESENT_FILES_TOOL_NAME で
//   このツールをローカル TUI のツール一覧から除外している。

// 【補足】MCP ツール名の慣例「mcp__<サーバー名>__<ツール名>」に合わせた組み込みツール名。
export const PRESENT_FILES_TOOL_NAME = 'mcp__qw-builtin__present_files';

// 【補足】`A & B` は交差型（intersection type）。SDKArtifactInfo の全フィールドに
// file_path を足した型になる（Java でいえば 2 つのインターフェースを同時に満たす型）。
export type PresentFilesToolFile = SDKArtifactInfo & {
  file_path: string;
};

export interface PresentFilesToolUseResult {
  type: 'present_files';
  files: PresentFilesToolFile[];
  isHardFailure: boolean;
}

// 【補足】present_files ツールの構造化結果を作る。isHardFailure=true は「提示に失敗した」
// ことを示し、artifactRegistry.ts の extractRootArtifactChanges() はその結果を登録しない。
export function createPresentFilesToolUseResult(
  artifacts: readonly SDKArtifactInfo[],
  isHardFailure = false,
): PresentFilesToolUseResult {
  return {
    type: 'present_files',
    files: artifacts.map((artifact) => ({
      ...cloneArtifactEntry(artifact),
      file_path: artifact.path,
    })),
    isHardFailure,
  };
}

// 【補足】成果物エントリの防御的コピー。スプレッド構文 `...` はシャローコピーなので、
// ネストした group オブジェクトだけは別途コピーし、呼び出し側が書き換えても
// レジストリ内部の状態が変わらないようにしている。
export function cloneArtifactEntry(entry: SDKArtifactInfo): SDKArtifactInfo {
  return {
    ...entry,
    ...(entry.group ? { group: { ...entry.group } } : {}),
  };
}
