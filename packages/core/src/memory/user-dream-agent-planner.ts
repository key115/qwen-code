/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーメモリ（プロジェクト横断の User Memory）を整理・統合する
// 「dream」処理を、フォークしたサブエージェント（forked agent）に実行させる。
// - USER_DREAM_SYSTEM_PROMPT: サブエージェント向けのシステムプロンプト（ルール集）
// - buildUserConsolidationTaskPrompt: 具体的な作業指示（タスクプロンプト）を組み立てる
// - planUserAutoMemoryDreamByAgent: 権限を絞った設定でサブエージェントを起動する
// 呼び出し元: packages/core/src/memory/user-dream.ts の runManagedUserAutoMemoryDream()。
// 【補足】プロンプト文字列は LLM に渡す固定文言なので変更してはならない。
import type { Config } from '../config/config.js';
import {
  runForkedAgent,
  type ForkedAgentResult,
} from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getUserAutoMemoryRoot,
} from './paths.js';
import { createMemoryScopedAgentConfig } from './memory-scoped-agent-config.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';
import { scanUserAutoMemoryTopicDocuments } from './scan.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';
import {
  MEMORY_CATEGORY_SECTION,
  MEMORY_FRONTMATTER_EXAMPLE,
} from './prompt.js';

// 【補足】サブエージェントの既定の上限（ターン数と実行時間）。設定値があればそちらを優先する。
const MAX_TURNS = 8;
const MAX_TIME_MINUTES = 5;

// 【補足】システムプロンプトの要点: User Memory ディレクトリだけを扱う／pinned/ 配下は読み取り専用／
// 意味的な重複は 1 ファイルに統合／1 ファイル 1 事実／frontmatter に category・usage_scenarios・
// keywords を必ず書く／MEMORY.md（インデックス）は編集しない（ランタイムが再構築する）。
const USER_DREAM_SYSTEM_PROMPT = `You are consolidating durable, cross-project User Memory for an AI coding assistant.

You may use only the supplied User Memory directory. Do not infer project-specific facts, inspect project files, or read session transcripts.

Rules:
- Preserve accurate user preferences, background, responsibilities, and personal references.
- Treat files under the top-level \`${AUTO_MEMORY_PINNED_DIRNAME}/\` directory as protected read-only records. Never modify, overwrite, rename, merge into, or delete them.
- Merge semantic duplicates into one complete canonical file.
- Keep one independently retrievable fact, rule, preference, or reference per file.
- Use description for what the memory says and usage_scenarios for future tasks where it would help.
- Every memory must have one fixed category, 1-3 usage_scenarios, and 2-6 keywords in YAML frontmatter; keep each keyword and usage_scenario at most 64 characters and keywords unique case-insensitively.
- Use discriminative retrieval terms or short phrases; prefer domain-qualified phrases over generic single words and put at most 2 exact identifiers last.
- Compress repetition; split only at semantic retrieval boundaries.
- Preserve the complete rule or fact, including Why and How to apply when present.
- Do not edit MEMORY.md. The runtime rebuilds it after your work.
- If nothing needs consolidation, do nothing.

Memory file format reference:
${MEMORY_FRONTMATTER_EXAMPLE.join('\n')}`;

// 【補足】サブエージェントへのタスク指示を組み立てる。内容は大きく 2 部構成:
// 1. "Inspect and consolidate": ファイルを読み、メタデータの補完・重複除去・長すぎるメモリの圧縮／分割を行う。
//    keywordVocabularySnapshot（既存キーワードの一覧、writer-keyword-vocabulary.ts で生成）を
//    渡すと、既存語彙に揃えたキーワード付けを促せる。
// 2. "Schedule safe deletions": エージェント自身はファイルを削除せず、削除予定を
//    DREAM_OPERATIONS_FILENAME の JSON に書く。実際の削除は dream-operations.ts の
//    applyDreamOperations() がランタイム側で検証してから行う（安全のため）。
export function buildUserConsolidationTaskPrompt(
  memoryRoot: string,
  options: { keywordVocabularySnapshot?: string } = {},
): string {
  return [
    `User Memory directory: \`${memoryRoot}\``,
    'This directory already exists. Only read and write inside it.',
    'Do not read any project memory, repository file, or transcript.',
    '',
    '## Inspect and consolidate',
    '',
    '- List the directory and read relevant topic files.',
    '- Backfill missing `description`, `category`, `usage_scenarios`, and `keywords` from the complete body.',
    '',
    ...MEMORY_CATEGORY_SECTION,
    '',
    '- Keep 2-6 discriminative retrieval terms or short phrases, each at most 64 characters and unique case-insensitively; prefer domain-qualified phrases over generic single words, with at most 2 exact identifiers last.',
    '- Remove duplicate, generic, or corpus-wide hub keywords.',
    '- Refresh `description`, `category`, `usage_scenarios`, and `keywords` whenever body meaning changes.',
    '- Inspect memories over roughly 1,200 characters and remove repetition or incidental detail.',
    '- Strongly compress or split memories over 2,400 characters.',
    '- Split only into semantic retrieval units, never at fixed character positions.',
    '- Write every new, split, or canonical replacement file before scheduling an old file for deletion.',
    '',
    options.keywordVocabularySnapshot?.trim() ?? '',
    '',
    '## Schedule safe deletions',
    '',
    `If files must be removed, write \`${memoryRoot}/${DREAM_OPERATIONS_FILENAME}\` after all replacement files are valid.`,
    'Use this exact JSON shape with paths relative to User Memory:',
    '`{"version":1,"delete":["feedback/old.md","user/long.md"],"operations":[{"type":"dedupe","sources":["feedback/old.md"],"target":"feedback/canonical.md"},{"type":"split","source":"user/long.md","targets":["user/role.md","user/goals.md"]}]}`',
    '- `delete` lists every old file the runtime should remove.',
    '- `dedupe` lists redundant sources merged into a surviving target.',
    '- `split` lists one old source replaced by at least two surviving targets.',
    '- Every `dedupe` source and `split` source must also appear in `delete`; the runtime rejects the whole manifest otherwise.',
    '- Use an empty operations array for a plain stale-file deletion.',
    '- Never schedule or modify files under the top-level `pinned/` directory.',
    `- Never schedule \`${AUTO_MEMORY_INDEX_FILENAME}\`, the operations file, an absolute path, or a path outside User Memory.`,
    `- Do not edit \`${memoryRoot}/${AUTO_MEMORY_INDEX_FILENAME}\`; the runtime validates operations and rebuilds it.`,
    '',
    'Return a brief summary without quoting memory contents.',
  ].join('\n');
}

// 【補足】ユーザーメモリ dream 用のサブエージェントを起動し、結果を返す。
// 手順:
// 1. 既存のユーザーメモリをスキャン（失敗しても空配列で続行）してキーワード語彙を作る。
// 2. createMemoryScopedAgentConfig で「ユーザーメモリのみ読み書き可・プロジェクトメモリ不可・
//    pinned/ 保護」に制限した Config を作る（サンドボックス的な権限制限）。
// 3. runForkedAgent で、ファイル読み書き系ツール（read_file / grep / ls / write_file / edit）だけを
//    渡して実行する。suppressChatRecording でこの会話はセッション記録に残さない。
// 4. 完了（'completed'）以外なら例外を投げる。
// abortSignal（中断シグナル AbortSignal）は呼び出し元（manager.ts）からのキャンセル用。
export async function planUserAutoMemoryDreamByAgent(
  config: Config,
  projectRoot: string,
  abortSignal?: AbortSignal,
): Promise<ForkedAgentResult> {
  const memoryRoot = getUserAutoMemoryRoot();
  const docs = await scanUserAutoMemoryTopicDocuments().catch(() => []);
  const scopedConfig = createMemoryScopedAgentConfig(config, projectRoot, {
    includeUserMemory: true,
    includeProjectMemory: false,
    restrictReadsToMemoryPaths: true,
    protectPinnedMemory: true,
  });
  const result = await runForkedAgent({
    name: 'managed-user-memory-dreamer',
    config: scopedConfig,
    taskPrompt: buildUserConsolidationTaskPrompt(memoryRoot, {
      keywordVocabularySnapshot: renderWriterKeywordVocabularySnapshot(docs, {
        scopes: ['user'],
      }),
    }),
    systemPrompt: USER_DREAM_SYSTEM_PROMPT,
    maxTurns: config.getMemoryAgentMaxTurns() ?? MAX_TURNS,
    maxTimeMinutes: config.getMemoryAgentTimeoutMinutes() ?? MAX_TIME_MINUTES,
    tools: [
      ToolNames.READ_FILE,
      ToolNames.GREP,
      ToolNames.LS,
      ToolNames.WRITE_FILE,
      ToolNames.EDIT,
    ],
    abortSignal,
    suppressChatRecording: true,
  });

  if (result.status !== 'completed') {
    // No cancelled arm: on the only path that produces one, the manager
    // marks the record 'cancelled' before aborting and then skips the
    // error update, so this text would never reach anyone.
    //
    // 日本語
    // キャンセル用の分岐は設けていない。キャンセルが発生する唯一の経路では、マネージャーが
    // 中断（abort）する前にレコードを 'cancelled' にし、その後のエラー更新をスキップするので、
    // ここのメッセージは誰にも届かないため。
    throw new Error(
      terminateReasonMessage(result.terminateReason, 'User Dream agent failed'),
    );
  }
  return result;
}
