/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Memory attachment generators.
 *
 * Generators covering the memory system:
 *
 *   seedStaticMemoryPaths()              — seed loadedNestedMemoryPaths for JIT dedup (no attachment)
 *   getRelevantMemoriesAttachments()        — newly discovered memory files (JIT / delta by path)
 *
 * Startup memory (global/plugin/project/local tiers + the auto-memory MEMORY.md
 * baseline) is injected ephemerally via prependUserContext() in
 * buildRequestMessages() and frozen for the session (see
 * MemoryContextManager.getUserContext()). seedStaticMemoryPaths() also seeds
 * auto-memory MEMORY.md files into readFileState, so mid-session edits flow
 * through the same edited_text_file path as other tracked text files.
 *
 * 日本語
 * メモリ（AGENTS.md / QWEN.md などの指示ファイル）関連の添付ジェネレーター群。
 *
 * メモリの仕組みを扱うジェネレーター:
 *
 *   seedStaticMemoryPaths()              — JIT 重複排除用に loadedNestedMemoryPaths を初期投入する（添付は出さない）
 *   getRelevantMemoriesAttachments()        — 新たに発見されたメモリファイル（JIT／パスによる差分）
 *
 * 起動時のメモリ（global/plugin/project/local の各階層と、自動メモリの MEMORY.md の基準）は、
 * buildRequestMessages() 内の prependUserContext() で一時的（ephemeral）に注入され、
 * セッション中は固定される（MemoryContextManager.getUserContext() を参照）。
 * seedStaticMemoryPaths() は自動メモリの MEMORY.md も readFileState に投入するので、
 * セッション途中の編集は他の追跡対象テキストファイルと同じ edited_text_file の経路で通知される。
 */

// 【補足】このファイルの役割:
// - 「JIT（Just-In-Time）メモリ」: モデルがサブディレクトリのファイルを読んだり @メンションしたりした
//   ときに、そのディレクトリの AGENTS.md 等を新たに発見してコンテキストに追加する仕組み。
//   ここでは発見済みパスのうち未注入のものを relevant_memories 添付にする。
// - 起動時にすでにプロンプトへ含めたメモリを二重注入しないよう、そのパスを
//   ctx.loadedNestedMemoryPaths（既出集合）に先に入れておく（seed）。
// - どちらも attachments/get-attachments.ts の getAttachments() から毎ターン呼ばれる
//   （seedStaticMemoryPaths → JIT 発見 → Layer 2 の getRelevantMemoriesAttachments の順序が重要）。
// - メモリファイルの内容を readFileState に登録しておき、後の編集を getChangedFiles()
//   （file-generators.ts）の変更検出に乗せる。

import * as fs from 'node:fs/promises';
import { pathInAllowedWorkingPath } from '../../tools/filesystem-permissions/filesystem.js';
import { isFileReadDenied } from '../../tools/filesystem-permissions/filesystem.js';
import { pathPermissionContextOf } from '../path-permission.js';
import {
  isRuleMemoryPath,
  stripFrontmatter,
} from '../../utils/memoryDiscovery.js';
import type { FileState } from '../../utils/fileStateCache.js';
import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  RelevantMemoriesAttachment,
} from '../types.js';

// ── seedStaticMemoryPaths ────────────────────────────────────────────────────
// ── seedStaticMemoryPaths（既出パスの初期投入） ──

/**
 * Seed ctx.loadedNestedMemoryPaths from the static memory tiers so that
 * getRelevantMemoriesAttachments() does not re-emit @import-resolved children
 * that are already inlined into the startup memory content.
 *
 * Must be called once per session (first turn) and again after compaction.
 * Controlled by ctx.isFirstTurnSeedDone.
 *
 * Does NOT emit any attachments — startup memory is injected ephemerally
 * via prependUserContext() in buildRequestMessages().
 *
 * 日本語
 * 静的なメモリ階層から ctx.loadedNestedMemoryPaths を初期投入する。これにより
 * getRelevantMemoriesAttachments() が、起動時のメモリ内容にすでに展開済みの
 * @import で解決された子ファイルを再度出力しないようにする。
 *
 * セッションごとに 1 回（最初のターン）と、圧縮の後に再度呼ぶ必要がある。
 * ctx.isFirstTurnSeedDone で制御される。
 *
 * 添付は一切出力しない — 起動時のメモリは buildRequestMessages() 内の
 * prependUserContext() で一時的に注入される。
 *
 * 【補足】実際には get-attachments.ts の getAttachments() から毎ターン呼ばれる。
 * 初回（isFirstTurnSeedDone=false）は起動時に読み込んだ全パス（JIT 発見分を除く）と
 * 自動メモリ・ルールファイル・SDK 提供メモリの readFileState を投入する。2 回目以降は
 * 階層ごとに分類されたパスだけを再吸収する（圧縮や階層変更に対応するため）。
 */
export function seedStaticMemoryPaths(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  const mgr = externalCtx?.memoryContextManager;
  const sdkMemoryFileStates = externalCtx?.sdkMemoryFileStates ?? [];
  if (!mgr && sdkMemoryFileStates.length === 0) return;

  if (!ctx.isFirstTurnSeedDone) {
    // First call: seed paths loaded at startup (tier roots + @import children)
    // into the dedup set so getRelevantMemoriesAttachments does not re-emit them.
    // Exclude JIT-discovered paths — those must remain detectable as a delta.
    // 初回の呼び出し: 起動時に読み込まれたパス（各階層のルートと @import の子）を重複排除用の
    // 集合に投入し、getRelevantMemoriesAttachments がそれらを再出力しないようにする。
    // JIT で発見されたパスは除外する — それらは差分として検出可能なままにしておく必要がある。
    const jitPaths = mgr?.getJitDiscoveredPaths?.();
    const jitSet = jitPaths
      ? new Set<string>([...jitPaths.project, ...jitPaths.local])
      : null;

    for (const p of mgr?.getLoadedPaths() ?? []) {
      if (!jitSet || !jitSet.has(p)) {
        ctx.loadedNestedMemoryPaths.add(p);
      }
    }
    seedAutoMemoryIndexReadState(ctx, externalCtx);
    seedRuleFileReadState(ctx, externalCtx);
    seedSdkMemoryFileReadState(ctx, externalCtx);
    ctx.isFirstTurnSeedDone = true;
  } else {
    // Post-compact / tier-change path: re-absorb categorized tier paths
    // so their @import children don't leak into relevant_memories. JIT
    // paths added between turns stay out of this set.
    // 圧縮後／階層変更時の経路: 分類済みの階層パスを再吸収し、それらの @import の子が
    // relevant_memories に漏れ出さないようにする。ターンの合間に追加された JIT パスは
    // この集合に入れない。
    const categorized = mgr?.getCategorizedPaths?.();
    if (categorized) {
      for (const p of categorized.global) ctx.loadedNestedMemoryPaths.add(p);
      for (const p of categorized.plugin) ctx.loadedNestedMemoryPaths.add(p);
      for (const p of categorized.project) ctx.loadedNestedMemoryPaths.add(p);
      for (const p of categorized.local) ctx.loadedNestedMemoryPaths.add(p);
    }
  }
}

// 【補足】SDK（外部ホスト）から渡されたメモリファイルの状態を、両方の読み込みキャッシュに登録する。
// retainIfMissing=true のものは、ファイルが存在しなくても監視対象から外さない
// （file-generators.ts の checkFileForChanges 参照）。
function seedSdkMemoryFileReadState(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  for (const state of externalCtx?.sdkMemoryFileStates ?? []) {
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(state.isPartialView ? { isPartialView: true } : {}),
      ...(state.retainIfMissing ? { retainIfMissing: true } : {}),
    };
    ctx.readFileState.set(state.filePath, fileState);
    ctx.fileReadState.set(state.filePath, fileState);
  }
}

function seedAutoMemoryIndexReadState(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  // Auto-memory MEMORY.md reaches the model via prependUserContext, not a Read
  // tool result. Seed the same raw file bytes here so later writes surface as
  // ordinary edited_text_file attachments.
  // 自動メモリの MEMORY.md は Read ツールの結果ではなく prependUserContext 経由でモデルに届く。
  // ここで同じ生のファイル内容を投入しておくことで、後の書き込みが通常の
  // edited_text_file 添付として通知されるようにする。
  const states =
    externalCtx?.memoryContextManager?.getAutoMemoryIndexFileStates?.();
  if (!states || states.length === 0) return;

  for (const state of states) {
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(state.isPartialView ? { isPartialView: true } : {}),
      ...(state.retainIfMissing ? { retainIfMissing: true } : {}),
    };
    ctx.readFileState.set(state.indexPath, fileState);
    ctx.fileReadState.set(state.indexPath, fileState);
  }
}

function seedRuleFileReadState(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  // Project rule files (.qwen/rules/*.md) reach the model via
  // prependUserContext, not a Read tool result, so their content is frozen for
  // the session. Seed the raw disk bytes here so later edits surface as
  // ordinary edited_text_file attachments — the same change-detection path used
  // for auto-memory MEMORY.md.
  // プロジェクトのルールファイル（.qwen/rules/*.md）は Read ツールの結果ではなく
  // prependUserContext 経由でモデルに届くため、その内容はセッション中固定される。
  // ここで生のディスク内容を投入しておき、後の編集が通常の edited_text_file 添付として
  // 通知されるようにする — 自動メモリの MEMORY.md と同じ変更検出の経路である。
  const states = externalCtx?.memoryContextManager?.getRuleFileStates?.();
  if (!states || states.length === 0) return;

  for (const state of states) {
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(state.isPartialView ? { isPartialView: true } : {}),
    };
    ctx.readFileState.set(state.rulePath, fileState);
    ctx.fileReadState.set(state.rulePath, fileState);
  }
}

// ── getRelevantMemoriesAttachments ──────────────────────────────────────────────
// ── getRelevantMemoriesAttachments（新たに発見したメモリの通知） ──

/**
 * Emit a RelevantMemoriesAttachment for newly discovered memory files.
 *
 * Uses ctx.loadedNestedMemoryPaths as the "already seen" set and compares
 * against mgr.getLoadedPaths() to find new files. Reads each new file's
 * content from disk (fallback to '' on error).
 *
 * This covers JIT / subdirectory memory discovery triggered by file access.
 *
 * 日本語
 * 新たに発見されたメモリファイルについて RelevantMemoriesAttachment を出力する。
 *
 * ctx.loadedNestedMemoryPaths を「既出」集合として使い、mgr.getLoadedPaths() と
 * 比較して新しいファイルを見つける。新しいファイルそれぞれの内容をディスクから読む
 * （エラー時は '' にフォールバック）。
 *
 * ファイルアクセスをきっかけとした JIT／サブディレクトリのメモリ発見を扱う。
 *
 * 【補足】処理手順:
 *   1. 未出のパスのうち、作業ディレクトリ外のもの・Read 拒否ルールに該当するものを除外する（セキュリティ）。
 *   2. 残りを並列に読み込み（stat と readFile も並列）、ルールファイルなら frontmatter を除去する。
 *   3. readFileState に生のディスク内容を登録し、後の編集を変更検出に乗せる。
 *   4. 既出集合を更新し、内容が空でないファイルだけをまとめて 1 件の添付にする。
 */
export async function getRelevantMemoriesAttachments(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): Promise<RelevantMemoriesAttachment[]> {
  const mgr = externalCtx?.memoryContextManager;
  if (!mgr) return [];

  const currentPaths = mgr.getLoadedPaths();
  const pathCtx = pathPermissionContextOf(ctx);
  const newPaths: string[] = [];
  for (const p of currentPaths) {
    if (!ctx.loadedNestedMemoryPaths.has(p)) {
      // Guard: only inject memory files that reside within the working
      // directory. Prevents a rogue AGENTS.md outside the workspace from
      // being auto-injected into context without user consent.
      // ガード: 作業ディレクトリ内にあるメモリファイルだけを注入する。ワークスペース外にある
      // 悪意のある AGENTS.md が、ユーザーの同意なしにコンテキストへ自動注入されるのを防ぐ。
      if (
        pathCtx &&
        (!pathInAllowedWorkingPath(p, pathCtx, ctx.cwd) ||
          isFileReadDenied(p, pathCtx, ctx.cwd))
      ) {
        continue;
      }
      newPaths.push(p);
    }
  }

  if (newPaths.length === 0) return [];

  const files = await Promise.all(
    newPaths.map(async (filePath) => {
      // JIT-discovered files are always the 'jit' tier
      // JIT で発見されたファイルは常に 'jit' 階層とする
      const memoryType = 'jit';
      let raw = '';
      let mtimeMs = 0;
      try {
        const [stats, fileContent] = await Promise.all([
          fs.stat(filePath),
          fs.readFile(filePath, 'utf8'),
        ]);
        raw = fileContent;
        mtimeMs = stats.mtimeMs;
      } catch {
        // File may have been deleted or access denied — skip silently
        // ファイルが削除されたかアクセスが拒否された可能性がある — 黙ってスキップする
        return { filePath, content: '', memoryType };
      }

      // Strip the leading frontmatter block from rule files so internal
      // `paths:`/glob routing metadata is not injected (matches the startup
      // path and cc's parseFrontmatter). Non-rule nested memory is injected
      // verbatim.
      // ルールファイルからは先頭の frontmatter ブロックを取り除き、内部用の `paths:`／glob による
      // 振り分けメタデータが注入されないようにする（起動時の経路や cc の parseFrontmatter と同じ）。
      // ルール以外のネストしたメモリはそのまま注入する。
      const injected = isRuleMemoryPath(filePath) ? stripFrontmatter(raw) : raw;

      // Seed readFileState with the RAW disk bytes so mid-session edits to this
      // JIT-loaded file surface as edited_text_file via getChangedFiles —
      // mirroring cc's memoryFilesToAttachments seeding. isPartialView is set
      // when the injected view differs from disk so Edit/Write still require a
      // real Read first.
      // readFileState には生のディスク内容を投入する。これにより、この JIT 読み込みファイルへの
      // セッション途中の編集が getChangedFiles 経由で edited_text_file として通知される
      // — cc の memoryFilesToAttachments の投入処理と同じ。注入した表示がディスク内容と
      // 異なる場合は isPartialView を立て、Edit/Write の前に実際の Read を要求させる。
      if (!ctx.readFileState.has(filePath)) {
        const fileState: FileState = {
          content: raw,
          timestamp: Math.floor(mtimeMs),
          offset: undefined,
          limit: undefined,
          ...(injected !== raw ? { isPartialView: true } : {}),
        };
        ctx.readFileState.set(filePath, fileState);
        ctx.fileReadState.set(filePath, fileState);
      }

      return { filePath, content: injected, memoryType };
    }),
  );

  // Update tracking set AFTER reading so that failures don't block re-discovery
  // 追跡集合の更新は読み込みの「後」に行い、失敗が再発見を妨げないようにする。
  // 【注意: 実装との差異】読み込みに失敗したファイルも catch で空内容の結果を返すため、
  // 下のループで newPaths 全件が既出集合に追加される。つまり読み込み失敗したパスも
  // 以後は再発見されない（Promise.all 自体が reject した場合のみ追加されない）。
  for (const p of newPaths) {
    ctx.loadedNestedMemoryPaths.add(p);
  }

  const nonEmpty = files.filter((f) => f.content.trim().length > 0);
  if (nonEmpty.length === 0) return [];

  return [
    new RelevantMemoriesAttachment({
      type: 'relevant_memories' as const,
      files: nonEmpty,
    }),
  ];
}
