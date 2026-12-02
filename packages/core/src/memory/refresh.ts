/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getAllMemoryFilenames } from '../utils/memory-constants.js';
import { isAllowedMemoryPath } from './memory-scoped-agent-config.js';
import type { ProjectMemoryOwner } from './paths.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';

// 【補足】このファイルの役割: エージェントが write_file / edit ツールでメモリファイル
// （管理対象の自動メモリ: プロジェクト用・ユーザー用）や QWEN.md 等のコンテキストファイルを
// 書き換えた後に、メモリ索引（MEMORY.md 等のインデックス）の再構築と、システムプロンプトに
// 埋め込まれた階層メモリ（hierarchical memory）の再読み込みを行う「書き込み後リフレッシュ」処理。
// 主な呼び出し元:
//   - packages/cli/src/ui/hooks/use-llm-stream.ts（対話 UI のツール実行完了後）
//   - packages/cli/src/acp-integration/session/Session.ts（ACP セッションのツール実行完了後）
//   - packages/cli/src/services/interactive-mod-tool-observer.ts
// 関連: ./indexer.ts（索引の再構築）、./memory-scoped-agent-config.ts（パスがメモリ領域か判定）。

const debugLogger = createDebugLogger('AUTO_MEMORY_REFRESH');

// 【補足】実行済みツール呼び出し 1 件分の情報。「メモリへの書き込みだったかもしれない候補」として
// 呼び出し元（CLI 側）が組み立てて渡す。status が省略された場合は成功扱いになる（isSuccessfulWrite 参照）。
export interface MemoryWriteCandidate {
  toolName: string;
  args?: Record<string, unknown>;
  status?: string;
}

// 【補足】logContext はデバッグログの接頭辞（例: "ACP"）。どの経路からの呼び出しかを識別するため。
export interface RefreshMemoryAfterWriteOptions {
  logContext?: string;
}

// 【補足】メモリ書き込みとみなすツール名の集合（write_file と edit の 2 つ）。
const WRITE_TOOL_NAMES = new Set<string>([
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
]);

// 【補足】ツール引数から対象ファイルパスを取り出す。ツールやモデルによって引数名が
// file_path / path / target_file と揺れるため、順に `??`（null 合体演算子）で探す。
// 空文字や文字列以外なら undefined を返す。
function candidateFilePath(
  args: Record<string, unknown> | undefined,
): string | undefined {
  const value = args?.['file_path'] ?? args?.['path'] ?? args?.['target_file'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// 【補足】相対パスならプロジェクトルート基準で絶対パスに解決する（絶対パスはそのまま）。
function resolveCandidatePath(filePath: string, projectRoot: string): string {
  return path.resolve(projectRoot, filePath);
}

// 【補足】成功した書き込み系ツール呼び出しかを判定する。status 未指定は成功扱い。
// canonicalToolName でエイリアス（旧名・別名）を正規名に揃えてから比較する。
function isSuccessfulWrite(candidate: MemoryWriteCandidate): boolean {
  if (candidate.status !== undefined && candidate.status !== 'success') {
    return false;
  }
  return WRITE_TOOL_NAMES.has(canonicalToolName(candidate.toolName));
}

function logPrefix(
  options?: Pick<RefreshMemoryAfterWriteOptions, 'logContext'>,
) {
  return options?.logContext ? `${options.logContext}: ` : '';
}

// 【補足】書き込み先がどのメモリスコープかを分類する。戻り値はユニオン型（文字列リテラル型の和）で、
// Java の enum に近いが実体はただの文字列。
//   1. 成功した書き込みでなければ undefined
//   2. 対象パスが（プロジェクト or ユーザー）メモリ領域外なら undefined
//   3. ユーザーメモリを除外した判定でも許可されれば 'project'、そうでなければ 'user'
// owner はプロジェクトメモリの所有者情報（git ルート単位/ワークスペース単位の分割に使う）。
function classifyWrittenMemoryScope(
  candidate: MemoryWriteCandidate,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): 'project' | 'user' | undefined {
  if (!isSuccessfulWrite(candidate)) {
    return undefined;
  }
  const filePath = candidateFilePath(candidate.args);
  if (!filePath) {
    return undefined;
  }
  const resolved = resolveCandidatePath(filePath, projectRoot);
  if (!isAllowedMemoryPath(resolved, projectRoot, {}, owner)) {
    return undefined;
  }
  return isAllowedMemoryPath(
    resolved,
    projectRoot,
    { includeUserMemory: false },
    owner,
  )
    ? 'project'
    : 'user';
}

// 【補足】候補のうち 1 件でも管理対象メモリ（プロジェクト/ユーザー）への書き込みがあれば true。
export function didWriteManagedMemory(
  candidates: readonly MemoryWriteCandidate[],
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): boolean {
  return candidates.some(
    (candidate) =>
      classifyWrittenMemoryScope(candidate, projectRoot, owner) !== undefined,
  );
}

// 【補足】プロジェクトルート直下のコンテキストファイル（QWEN.md など getAllMemoryFilenames() が返す名前）
// への成功した書き込みがあったかを判定する。CLI 側（use-llm-stream.ts）では、コンテキストファイル
// 書き込み時のリフレッシュ設定（refreshContextFilesOnWriteRef）が有効でこれが true のとき、
// refreshMemoryInstruction() でシステム指示（system instruction）を再読込する。
export function didWriteProjectContextFile(
  candidates: readonly MemoryWriteCandidate[],
  projectRoot: string,
): boolean {
  const contextFilePaths = new Set(
    getAllMemoryFilenames()
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .map((name) => path.resolve(projectRoot, name)),
  );

  return candidates.some((candidate) => {
    if (!isSuccessfulWrite(candidate)) {
      return false;
    }

    const filePath = candidateFilePath(candidate.args);
    return (
      filePath !== undefined &&
      contextFilePaths.has(resolveCandidatePath(filePath, projectRoot))
    );
  });
}

// 【補足】書き込まれたスコープ（project / user）ごとに索引を再構築する。
// `||=` は「左辺が falsy のときだけ代入」する論理代入演算子（一度 true になれば維持）。
// 2 つの再構築は Promise.all で並行実行し、各々の失敗は catch で警告ログに留める
// （片方の失敗でもう片方や後続のシステム指示リフレッシュを止めないため）。
async function rebuildWrittenMemoryIndexes(
  candidates: readonly MemoryWriteCandidate[],
  projectRoot: string,
  owner?: ProjectMemoryOwner,
  options?: Pick<RefreshMemoryAfterWriteOptions, 'logContext'>,
): Promise<void> {
  let wroteProjectMemory = false;
  let wroteUserMemory = false;

  for (const candidate of candidates) {
    const scope = classifyWrittenMemoryScope(candidate, projectRoot, owner);
    wroteProjectMemory ||= scope === 'project';
    wroteUserMemory ||= scope === 'user';
  }

  await Promise.all([
    wroteProjectMemory
      ? rebuildManagedAutoMemoryIndex(projectRoot, owner).catch(
          (err: unknown) => {
            debugLogger.warn(
              `${logPrefix(options)}rebuildManagedAutoMemoryIndex failed: ${err}`,
            );
          },
        )
      : Promise.resolve(),
    wroteUserMemory
      ? rebuildUserAutoMemoryIndex().catch((err: unknown) => {
          debugLogger.warn(
            `${logPrefix(options)}rebuildUserAutoMemoryIndex failed: ${err}`,
          );
        })
      : Promise.resolve(),
  ]);
}

// 【補足】メモリ内容をシステムプロンプトへ反映し直す 2 段階処理。
//   1. config.refreshHierarchicalMemory(): QWEN.md や自動メモリ等の階層メモリをディスクから再読込
//   2. LLM クライアントの refreshSystemInstruction(): 再読込結果でシステム指示を作り直す
// どちらも失敗しても例外を投げずに警告ログのみ（ツール実行の流れを止めない「ベストエフォート」）。
// `getLlmClient()?.` のオプショナルチェーンにより、クライアント未初期化時は何もしない。
export async function refreshMemoryInstruction(
  config: Config,
  options?: Pick<RefreshMemoryAfterWriteOptions, 'logContext'>,
): Promise<void> {
  try {
    await config.refreshHierarchicalMemory();
  } catch (err) {
    debugLogger.warn(
      `${logPrefix(options)}refreshHierarchicalMemory failed: ${err}`,
    );
  }

  try {
    await config.getLlmClient()?.refreshSystemInstruction();
  } catch (err) {
    debugLogger.warn(
      `${logPrefix(options)}refreshSystemInstruction failed: ${err}`,
    );
  }
}

// 【補足】本ファイルの主要エントリポイント。ツール実行結果の候補群を受け取り、
// 管理メモリへの書き込みがあれば「索引再構築 → システム指示リフレッシュ」を行う。
// 戻り値 true は「リフレッシュを実施した」ことを表す。use-llm-stream.ts ではこれが true なら
// 旧来の save_memory 用リフレッシュを省略し、二重のリフレッシュを避けている。全体を try/catch で包み、
// どんな失敗でも false を返すだけにして呼び出し元へ例外を伝播させない。
export async function refreshMemoryAfterManagedWrite(
  config: Config,
  candidates: readonly MemoryWriteCandidate[],
  options: RefreshMemoryAfterWriteOptions = {},
): Promise<boolean> {
  try {
    // 【補足】【推測】typeof チェックは、メソッドを持たない Config（テスト用モック等）への防御。
    if (typeof config.isManagedMemoryAvailable !== 'function') {
      return false;
    }
    if (!config.isManagedMemoryAvailable()) {
      return false;
    }

    const projectRoot = config.getProjectRoot();
    const owner = config.getProjectMemoryOwner?.();
    if (!didWriteManagedMemory(candidates, projectRoot, owner)) {
      return false;
    }

    await rebuildWrittenMemoryIndexes(candidates, projectRoot, owner, options);

    await refreshMemoryInstruction(config, options);
    return true;
  } catch (err) {
    debugLogger.warn(
      `${logPrefix(options)}refreshMemoryAfterManagedWrite failed: ${err}`,
    );
    return false;
  }
}
