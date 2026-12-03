/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時に読み込んだ AGENTS.md 系の静的メモリファイルを、
// 「既に読んだファイル」として AttachmentToolUseContext の readFileState / fileReadState に登録する。
// これにより、後でファイルが外部編集されたときに changed_files 添付で差分を通知できる。
// 主な呼び出し元: compression-v2/post-compact-finalize.ts（圧縮後の再シード）,
// packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts,
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts。
import type { AttachmentToolUseContext } from './types.js';
import type { FileState } from '../utils/fileStateCache.js';
import type { StaticMemoryFileState } from '../utils/memoryDiscovery.js';

// 【補足】静的メモリファイルの状態を提供できるオブジェクトの形（メモリコンテキストマネージャー等）。
// メソッド名の後の `?` はオプショナルメソッド（実装していなくてもよい）を表す。
export interface StartupStaticMemoryFileStateSource {
  getStaticMemoryFileStates?(): readonly StaticMemoryFileState[];
}

/**
 * Seed startup-loaded AGENTS-style memory files into readFileState once the
 * session attachment context is created. The rendered user context stays frozen;
 * later external edits are picked up by the normal changed_files attachment path.
 *
 * 日本語
 * セッションの添付コンテキストが作られた時点で、起動時に読み込んだ AGENTS 系メモリファイルを
 * readFileState に投入（seed）する。描画済みのユーザーコンテキストは固定されたままで、
 * その後の外部編集は通常の changed_files 添付の経路で拾われる。
 *
 * 【補足】戻り値は登録したファイル数。source は型が不明（unknown）なので、
 * getStaticMemoryFileStates() でダックタイピング的に安全に取り出す。
 */
export function seedStartupStaticMemoryFileReadState(
  ctx: AttachmentToolUseContext,
  source: unknown,
): number {
  const states = getStaticMemoryFileStates(source);
  if (!states || states.length === 0) return 0;

  let seeded = 0;
  for (const state of states) {
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(state.isPartialView ? { isPartialView: true } : {}),
    };
    ctx.readFileState.set(state.filePath, fileState);
    ctx.fileReadState.set(state.filePath, fileState);
    seeded += 1;
  }

  return seeded;
}

// 【補足】source がオブジェクトで、getStaticMemoryFileStates メソッドを持つ場合だけ呼び出す。
// `.call(source)` で this を source に束縛して呼ぶ（メソッドを変数に取り出すと this が失われるため）。
function getStaticMemoryFileStates(
  source: unknown,
): readonly StaticMemoryFileState[] | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const getStates = (source as StartupStaticMemoryFileStateSource)
    .getStaticMemoryFileStates;
  if (typeof getStates !== 'function') return undefined;
  return getStates.call(source);
}
