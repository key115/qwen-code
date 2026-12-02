/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクトの自動メモリを整理する「ドリーム（dream）」用のサブエージェントを起動する。
// システムプロンプト（整理のルール）とタスクプロンプト（Phase 1〜4 の作業手順）を組み立て、
// runForkedAgent()（packages/core/src/agents/forkedAgent.ts）でメインの会話から分岐した（forked）エージェントとして実行する。
// 主な呼び出し元: packages/core/src/memory/dream.ts（planManagedAutoMemoryDreamByAgent）、
// packages/core/src/memory/manager.ts の buildConsolidationPrompt()（/dream スラッシュコマンド用のプロンプト生成）。

import type { Config } from '../config/config.js';
import {
  runForkedAgent,
  type ForkedAgentResult,
} from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { ToolNames } from '../tools/tool-names.js';
import { escapeShellArg, getShellConfiguration } from '../utils/shell-utils.js';
import { createMemoryScopedAgentConfig } from './memory-scoped-agent-config.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';
import { scanAutoMemoryTopicDocuments } from './scan.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';
import {
  MEMORY_CATEGORY_SECTION,
  MEMORY_FRONTMATTER_EXAMPLE,
  TYPES_SECTION_INDIVIDUAL,
  WHAT_NOT_TO_SAVE_SECTION,
} from './prompt.js';

// 【補足】設定で上書きされない場合の既定上限。エージェントの最大ターン数と最大実行時間（分）。
const MAX_TURNS = 8;
const MAX_TIME_MINUTES = 5;

// 【補足】ドリーム用エージェントのシステムプロンプト。pinned/（ユーザーが固定したメモリ）の保護、
// 重複統合、1 ファイル 1 事実、本文 1,200 文字程度、フロントマター（YAML）の必須項目などの規則を定める。
// 末尾にメモリ種別・カテゴリ・保存しないもの・ファイル形式の例を prompt.ts から差し込む。
const DREAM_AGENT_SYSTEM_PROMPT = `You are performing a managed memory dream — a reflective pass over durable memory files.

Synthesize what you've learned recently into durable, well-organized memories so that future sessions can orient quickly.

Rules:
- Treat files under the top-level \`${AUTO_MEMORY_PINNED_DIRNAME}/\` directory as protected read-only records. Never modify, overwrite, rename, merge into, or delete them.
- Leave \`${AUTO_MEMORY_PINNED_DIRNAME}/\` out of consolidation analysis; do not list, read, or compare its files during Dream.
- Merge semantically duplicate entries among writable topic files. Write the surviving topic and schedule the redundant files for runtime deletion.
- Preserve all durable information; do not delete content that is still accurate.
- Fix contradicted or stale facts only when the evidence is clear from the existing memory content or recent transcript signal.
- Keep each file independently retrievable: one coherent fact, rule, preference, or reference per file.
- Keep the body near or below 1,200 characters; preserve the complete fact or rule.
- Use description for what the memory says and usage_scenarios for future tasks where it would help.
- Every memory must have one fixed category, 1-3 usage_scenarios, and 2-6 keywords in YAML frontmatter; keep each keyword and usage_scenario at most 64 characters and keywords unique case-insensitively.
- Use discriminative retrieval terms or short phrases; prefer domain-qualified phrases over generic single words and put at most 2 exact identifiers last.
- Do not edit MEMORY.md. The runtime rebuilds it after your work.
- If nothing needs consolidation, do nothing and say so.

${TYPES_SECTION_INDIVIDUAL.join('\n')}

${MEMORY_CATEGORY_SECTION.join('\n')}

${WHAT_NOT_TO_SAVE_SECTION.join('\n')}

Memory file format reference:
${MEMORY_FRONTMATTER_EXAMPLE.join('\n')}`;

// 【補足】プロジェクトの会話記録（JSONL）が置かれるディレクトリ（プロジェクト用ディレクトリ配下の chats/）を返す。
export function getTranscriptDir(projectRoot: string): string {
  return path.join(new Storage(projectRoot).getProjectDir(), 'chats');
}

// 【補足】プロンプト内で例示する grep コマンド用に、末尾にパス区切りを付けたディレクトリを
// 現在のシェル（bash / PowerShell 等）に合わせてクォートする。
function quoteShellPathWithTrailingSeparator(dirPath: string): string {
  return escapeShellArg(`${dirPath}${path.sep}`, getShellConfiguration().shell);
}

// 【補足】ドリームのタスクプロンプト（Phase 1 把握 → 2 最近の情報収集 → 3 統合 → 4 仕上げ）を組み立てる。
// runtimeManagedOperations=true のとき（planManagedAutoMemoryDreamByAgent から呼ぶ場合）は、
// 削除をエージェント自身に行わせず `.dream-operations.json` に予約させ、ランタイム（dream-operations.ts）が検証して削除する。
// false（既定。manager.ts の /dream コマンド用）は削除の指示を含めない。
// keywordVocabularySnapshot は既存メモリのキーワード一覧で、キーワードの重複・汎用化を避ける参考情報としてプロンプトに入る。
export function buildConsolidationTaskPrompt(
  memoryRoot: string,
  transcriptDir: string,
  options: {
    runtimeManagedOperations?: boolean;
    keywordVocabularySnapshot?: string;
  } = {},
): string {
  const quotedTranscriptDir =
    quoteShellPathWithTrailingSeparator(transcriptDir);
  const runtimeManagedOperations = options.runtimeManagedOperations ?? false;
  const deletionInstructions = runtimeManagedOperations
    ? [
        '## Phase 4 — Schedule safe deletions',
        '',
        `If files must be removed, write \`${memoryRoot}/${DREAM_OPERATIONS_FILENAME}\` only after every replacement file is complete and valid.`,
        'Use paths relative to the memory directory and this exact JSON shape:',
        '`{"version":1,"delete":["project/old.md","feedback/long.md"],"operations":[{"type":"dedupe","sources":["project/old.md"],"target":"project/canonical.md"},{"type":"split","source":"feedback/long.md","targets":["feedback/rule-a.md","feedback/rule-b.md"]}]}`',
        '- `delete` contains every old file the runtime should remove',
        '- `dedupe` records redundant source files merged into a surviving target',
        '- `split` records one old source replaced by at least two surviving targets',
        '- Every `dedupe` source and `split` source must also appear in `delete`; the runtime rejects the whole manifest otherwise',
        '- Omit unrelated operation types; use an empty operations array for plain stale-file deletion',
        '- Never schedule `MEMORY.md`, the operations file, an absolute path, or a path outside the memory directory',
        `- Do not edit \`${memoryRoot}/${AUTO_MEMORY_INDEX_FILENAME}\`; the runtime validates operations, deletes scheduled files, and rebuilds it`,
      ]
    : [
        '## Phase 4 — Finish topic updates',
        '',
        '- Use write_file or edit for topic updates. The runtime generates the project index.',
        '- Leave deletions to the runtime-managed Dream operation.',
      ];

  return [
    `Memory directory: \`${memoryRoot}\``,
    'This directory already exists — write to it directly with the write_file tool (do not run mkdir or check for its existence).',
    `Session transcripts: \`${transcriptDir}\` (large JSONL files — grep narrowly, don't read whole files)`,
    '',
    '## Phase 1 — Orient',
    '',
    '- List the memory directory to see what files exist',
    `- Read \`${memoryRoot}/${AUTO_MEMORY_INDEX_FILENAME}\` to understand the current index`,
    '- Skim topic subdirectories (`user/`, `project/`, `feedback/`, `reference/`)',
    `- Skip \`${AUTO_MEMORY_PINNED_DIRNAME}/\` during Dream; do not list or read files there`,
    '- If `logs/` or `sessions/` subdirectories exist, review recent entries there',
    '',
    '## Phase 2 — Gather recent signal',
    '',
    'Look for new information worth persisting. Sources in rough priority order:',
    '',
    '1. Existing memories that drifted — facts that contradict something you now know from current memory files',
    '2. Transcript search — if you need specific context, grep session transcripts for narrow terms:',
    `   \`grep -rn "<narrow term>" ${quotedTranscriptDir} --include="*.jsonl" | tail -50\``,
    '',
    "Don't exhaustively read transcripts. Look only for things you already suspect matter.",
    '',
    '## Phase 3 — Consolidate',
    '',
    'For each topic directory:',
    '- Identify duplicate or near-duplicate `.md` files (same fact expressed differently)',
    ...(runtimeManagedOperations
      ? [
          '- Merge duplicates: write the canonical version into one file and schedule redundant files in Phase 4',
        ]
      : []),
    `- Exclude \`${AUTO_MEMORY_PINNED_DIRNAME}/\` from duplicate, stale, and contradiction analysis; never use a pinned file as a merge target or deletion candidate`,
    '- Fix stale or contradicted facts when clear from the existing content',
    '- Convert relative dates (for example: "yesterday", "last week") to absolute dates when preserving them',
    '- Backfill missing `description`, `category`, `usage_scenarios`, and `keywords` from the complete body.',
    '',
    ...MEMORY_CATEGORY_SECTION,
    '',
    '- Remove duplicate, generic, or corpus-wide hub keywords.',
    '- Keep 2-6 discriminative retrieval terms or short phrases, each at most 64 characters and unique case-insensitively; prefer domain-qualified phrases over generic single words, with at most 2 exact identifiers last.',
    '- Refresh `description`, `category`, `usage_scenarios`, and `keywords` whenever the body meaning changes',
    '- Inspect memories over roughly 1,200 characters and remove repetition or incidental detail',
    '- Strongly compress or split memories over 2,400 characters',
    '- Split only at semantic retrieval boundaries, never at a fixed character position',
    '- Preserve the complete rule or fact, including `Why:` and `How to apply:` when present',
    '',
    options.keywordVocabularySnapshot?.trim() ?? '',
    '',
    ...deletionInstructions,
    '',
    '---',
    '',
    'Return a brief summary of what you consolidated, updated, or pruned. If nothing needed consolidation, say so briefly.',
  ].join('\n');
}

// 【補足】ドリーム用エージェントを実行する。手順:
// 1. メモリルート・会話記録ディレクトリ・既存トピック文書を求める
// 2. createMemoryScopedAgentConfig() でメモリディレクトリに書き込み範囲を限定した設定を作る
//    （シェル許可、ユーザーメモリは含めない、pinned/ は保護）
// 3. runForkedAgent() で、読み取り・grep・glob・シェル・書き込み・編集ツールだけを持つエージェントとして実行
// 4. 失敗（failed）・キャンセル（cancelled）は例外にして呼び出し元（dream.ts）の catch に処理を任せる
export async function planManagedAutoMemoryDreamByAgent(
  config: Config,
  projectRoot: string,
  abortSignal?: AbortSignal,
  options: {
    suppressChatRecording?: boolean;
    projectMemoryOwner?: ProjectMemoryOwner;
  } = {},
): Promise<ForkedAgentResult> {
  const owner = options.projectMemoryOwner ?? config.getProjectMemoryOwner?.();
  const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
  const transcriptDir = getTranscriptDir(projectRoot);
  const docs = await scanAutoMemoryTopicDocuments(projectRoot, owner);
  const scopedConfig = createMemoryScopedAgentConfig(
    config,
    projectRoot,
    {
      allowShell: true,
      includeUserMemory: false,
      protectPinnedMemory: true,
    },
    owner,
  );
  const result = await runForkedAgent({
    name: 'managed-auto-memory-dreamer',
    config: scopedConfig,
    taskPrompt: buildConsolidationTaskPrompt(memoryRoot, transcriptDir, {
      runtimeManagedOperations: true,
      keywordVocabularySnapshot: renderWriterKeywordVocabularySnapshot(docs, {
        scopes: ['project'],
      }),
    }),
    systemPrompt: DREAM_AGENT_SYSTEM_PROMPT,
    maxTurns: config.getMemoryAgentMaxTurns() ?? MAX_TURNS,
    maxTimeMinutes: config.getMemoryAgentTimeoutMinutes() ?? MAX_TIME_MINUTES,
    tools: [
      ToolNames.READ_FILE,
      ToolNames.GREP,
      ToolNames.GLOB,
      ToolNames.SHELL,
      ToolNames.WRITE_FILE,
      ToolNames.EDIT,
    ],
    abortSignal,
    suppressChatRecording: options.suppressChatRecording,
  });

  if (result.status === 'failed') {
    throw new Error(
      terminateReasonMessage(result.terminateReason, 'Dream agent failed'),
    );
  }

  if (result.status === 'cancelled') {
    // runForkedAgent maps AgentTerminateMode.CANCELLED → status 'cancelled'
    // (resolves rather than rejects). Throw here so callers up the stack
    // unwind via their catch paths instead of silently treating an
    // aborted dream as a normal completion (which would overwrite the
    // user-cancelled record with 'completed' + bump dream metadata).
    //
    // 日本語
    // runForkedAgent は AgentTerminateMode.CANCELLED を status 'cancelled' に変換します
    // （reject ではなく resolve します）。ここで例外を投げることで、上位の呼び出し元は catch 経路で
    // 巻き戻ります。そうしないと、中断されたドリームを通常の完了として黙って扱ってしまいます
    // （ユーザーがキャンセルした記録を 'completed' で上書きし、ドリームのメタデータも更新してしまいます）。
    throw new Error(
      terminateReasonMessage(
        result.terminateReason,
        'Dream agent cancelled before completion',
      ),
    );
  }

  return result;
}
