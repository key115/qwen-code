/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live（リアルタイム音声会話）の開始時に、上流 Realtime モデル
// （qwen-realtime-session.ts で接続する DashScope Realtime API）へ渡す「起動時コンテキスト」文字列を組み立てる。
// 内容は次の 4 セクションで、それぞれにトークン予算（上限）があり、超えた分は中央を省略して切り詰める。
//   1. Current Thread: 結び付いたエージェントセッションの直近のユーザー/アシスタントのやり取り
//   2. Recent Work: 全ワークスペースの最近のセッション一覧（Git リポジトリ単位にグループ化）
//   3. Machine / Workspace Map: カレントディレクトリ・Git ルート・ホームのディレクトリツリー（浅く）
//   4. Notes: このコンテキストの作り方の説明
// 主な呼び出し元: packages/cli/src/serve/live/live-session-coordinator.ts（通話開始時に
// buildRealtimeStartupContext() を呼び、結果を buildQwenRealtimeInstructions() でシステム指示に埋め込む）。
// 【補足】トークン数は実際のトークナイザーを使わず「UTF-8 で 4 バイト ≒ 1 トークン」と近似している。
// 音声モデルの指示は短くしておく必要があるため、厳密さより軽さを優先した設計と考えられる（【推測】）。

import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  createDebugLogger,
  findGitRoot,
  partToString,
  type ChatRecord,
  type SessionListItem,
} from '@qwen-code/qwen-code-core';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

// 【補足】コンテキスト冒頭の説明文（モデル向けプロンプト）と、各セクション・件数の上限。
// *_TOKEN_BUDGET はセクションごとのおおよそのトークン上限、MAX_* は列挙件数・文字数の上限、
// TREE_MAX_DEPTH / DIR_ENTRY_LIMIT はディレクトリツリーの深さと 1 ディレクトリあたりの表示件数。
// NOISY_DIR_NAMES はツリーに出しても役に立たないビルド成果物・キャッシュ等のディレクトリ名。
const STARTUP_CONTEXT_HEADER =
  'Startup context from Qwen Code.\nThis is background context about recent work and machine/workspace layout. It may be incomplete or stale. Use it to inform responses, and do not repeat it back unless relevant.';
const CURRENT_THREAD_SECTION_TOKEN_BUDGET = 1_200;
const RECENT_WORK_SECTION_TOKEN_BUDGET = 2_200;
const WORKSPACE_SECTION_TOKEN_BUDGET = 1_600;
const NOTES_SECTION_TOKEN_BUDGET = 300;
const REALTIME_TURN_TOKEN_BUDGET = 300;
const MAX_RECENT_THREADS = 40;
const MAX_RECENT_WORK_GROUPS = 8;
const MAX_CURRENT_CWD_ASKS = 8;
const MAX_OTHER_CWD_ASKS = 5;
const MAX_ASK_CHARS = 240;
const TREE_MAX_DEPTH = 2;
const DIR_ENTRY_LIMIT = 20;
const APPROX_BYTES_PER_TOKEN = 4;
const NOISY_DIR_NAMES = new Set([
  '.git',
  '.next',
  '.pytest_cache',
  '.ruff_cache',
  '__pycache__',
  'build',
  'dist',
  'node_modules',
  'out',
  'target',
]);
const debugLogger = createDebugLogger('LIVE_REALTIME_CONTEXT');

// 【補足】Recent Work セクション用に、セッション一覧の 1 件（SessionListItem）から必要な情報だけを抜き出した形。
interface RecentThread {
  cwd: string;
  updatedAt: number;
  firstUserMessage: string;
  gitBranch?: string;
}

// 【補足】buildRealtimeStartupContext() の引数。runtime + sessionId で現在のスレッド履歴を読み、
// workspaceRegistry で全ワークスペースの最近のセッションを列挙する。userRoot 省略時はホームディレクトリ。
export interface RealtimeStartupContextOptions {
  runtime: WorkspaceRuntime;
  workspaceRegistry: WorkspaceRegistry;
  sessionId: string;
  currentCwd: string;
  userRoot?: string;
}

// 【補足】UTF-8 バイト数 ÷ 4 の切り上げで、おおよそのトークン数を求める。
function approxTokenCount(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / APPROX_BYTES_PER_TOKEN);
}

// 【補足】UTF-8 で byteLimit バイトに収まる先頭部分（takeUtf8Suffix は末尾部分）を、文字の途中で切らずに取り出す。
// `for...of` やスプレッド `[...text]` は文字列をコードポイント単位で走査するので、絵文字などの
// サロゲートペアも 1 文字として扱われる（Java の char 単位の走査とは異なる点に注意）。
function takeUtf8Prefix(text: string, byteLimit: number): string {
  let bytes = 0;
  let result = '';
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > byteLimit) break;
    result += character;
    bytes += size;
  }
  return result;
}

function takeUtf8Suffix(text: string, byteLimit: number): string {
  const characters = [...text];
  let bytes = 0;
  let result = '';
  for (let index = characters.length - 1; index >= 0; index -= 1) {
    const character = characters[index]!;
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > byteLimit) break;
    result = `${character}${result}`;
    bytes += size;
  }
  return result;
}

// 【補足】テキストを指定トークン予算（≒ budgetTokens × 4 バイト）に収める。超える場合は
// 「先頭の半分 + `…N tokens truncated…` + 末尾の半分」の形にして中央を省略する。
// 省略マーカー自体もバイト数を食うため、結果が上限に収まるまで本文の使用バイト数を 1 ずつ減らして再試行する。
// 例: 予算 10 トークン（40 バイト）なら、マーカー（約 20 バイト強）を差し引いた残りを先頭と末尾で半分ずつ使う。
export function truncateRealtimeTextToTokenBudget(
  text: string,
  budgetTokens: number,
): string {
  const maxBytes = budgetTokens * APPROX_BYTES_PER_TOKEN;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;
  if (maxBytes === 0) return '';

  let contentBytes = maxBytes;
  while (contentBytes > 0) {
    const headBytes = Math.ceil(contentBytes / 2);
    const tailBytes = Math.floor(contentBytes / 2);
    const head = takeUtf8Prefix(text, headBytes);
    const tail = takeUtf8Suffix(text, tailBytes);
    const removedBytes = Math.max(
      0,
      totalBytes -
        Buffer.byteLength(head, 'utf8') -
        Buffer.byteLength(tail, 'utf8'),
    );
    const marker = `…${Math.ceil(removedBytes / APPROX_BYTES_PER_TOKEN)} tokens truncated…`;
    const candidate = `${head}${marker}${tail}`;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
    contentBytes -= 1;
  }
  return '';
}

// 【補足】チャット記録 1 件のメッセージ部品（parts）をテキストに連結する。`?.` と `??` で message 欠落時は空配列扱い。
function textOf(record: ChatRecord): string {
  return partToString(record.message?.parts ?? []).trim();
}

// 【補足】Current Thread セクションの本文を作る。
// 1. 記録を「実ユーザーの発言で始まるターン」に区切る（provenance が real_user 以外＝自動生成の
//    ユーザーメッセージは除外。最初のユーザー発言より前のアシスタント発言も捨てる）。
// 2. 新しいターンから順に、1 ターンあたり REALTIME_TURN_TOKEN_BUDGET、全体で
//    CURRENT_THREAD_SECTION_TOKEN_BUDGET の範囲で追加する。
// 3. 1 ターンも入らなければ undefined（セクション自体を省略）。
// 新しい順に並ぶため、見出しは「Latest turn」「Previous turn 1」… となる。
function buildCurrentThreadSection(
  records: readonly ChatRecord[],
): string | undefined {
  const turns: Array<{ user: string[]; assistant: string[] }> = [];
  let currentUser: string[] = [];
  let currentAssistant: string[] = [];

  for (const record of records) {
    if (
      record.type === 'user' &&
      (record.provenance === undefined || record.provenance === 'real_user')
    ) {
      const text = textOf(record);
      if (!text) continue;
      if (currentUser.length > 0 || currentAssistant.length > 0) {
        turns.push({ user: currentUser, assistant: currentAssistant });
        currentUser = [];
        currentAssistant = [];
      }
      currentUser.push(text);
    } else if (record.type === 'assistant') {
      const text = textOf(record);
      if (
        !text ||
        (currentUser.length === 0 && currentAssistant.length === 0)
      ) {
        continue;
      }
      currentAssistant.push(text);
    }
  }
  if (currentUser.length > 0 || currentAssistant.length > 0) {
    turns.push({ user: currentUser, assistant: currentAssistant });
  }
  if (turns.length === 0) return undefined;

  const lines = [
    'Most recent user/assistant turns from this exact thread. Use them for continuity when responding.',
  ];
  let remainingBudget =
    CURRENT_THREAD_SECTION_TOKEN_BUDGET - approxTokenCount(lines.join('\n'));
  let retainedTurns = 0;

  for (const [index, turn] of [...turns].reverse().entries()) {
    if (remainingBudget <= 0) break;
    const turnLines = [
      index === 0 ? '### Latest turn' : `### Previous turn ${index}`,
    ];
    if (turn.user.length > 0) {
      turnLines.push('User:', turn.user.join('\n\n'));
    }
    if (turn.assistant.length > 0) {
      turnLines.push('', 'Assistant:', turn.assistant.join('\n\n'));
    }
    const turnText = truncateRealtimeTextToTokenBudget(
      turnLines.join('\n'),
      Math.min(REALTIME_TURN_TOKEN_BUDGET, remainingBudget),
    );
    const turnTokens = approxTokenCount(turnText);
    if (turnTokens === 0) continue;
    lines.push('', turnText);
    remainingBudget = Math.max(0, remainingBudget - turnTokens);
    retainedTurns += 1;
  }
  return retainedTurns > 0 ? lines.join('\n') : undefined;
}

function recentThread(item: SessionListItem): RecentThread {
  return {
    cwd: item.cwd,
    updatedAt: item.mtime,
    firstUserMessage: item.prompt,
    ...(item.gitBranch ? { gitBranch: item.gitBranch } : {}),
  };
}

// 【補足】登録済みの全ワークスペースから、アクティブ（未アーカイブ）なセッションを並列に取得し、
// 更新時刻の新しい順に最大 MAX_RECENT_THREADS 件を返す。エージェントが内部的に作ったセッション
// （AGENT_*_SESSION_SOURCE_TYPE）は人の作業ではないので除外する。失敗しても起動は止めず空配列を返す。
async function loadRecentThreads(
  workspaceRegistry: WorkspaceRegistry,
): Promise<RecentThread[]> {
  try {
    const pages = await Promise.all(
      workspaceRegistry.listAll().map(async (runtime) => {
        const page = await createWorkspaceRuntimeSessionService(
          runtime,
        ).listSessions({
          size: MAX_RECENT_THREADS,
          archiveState: 'active',
          excludeSourceTypes: [
            AGENT_HOST_SESSION_SOURCE_TYPE,
            AGENT_SESSION_SOURCE_TYPE,
          ],
        });
        return page.items.map(recentThread);
      }),
    );
    return pages
      .flat()
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_RECENT_THREADS);
  } catch (error) {
    debugLogger.warn(
      'Failed to load Live startup tasks from the session catalog:',
      error,
    );
    return [];
  }
}

// 【補足】グループ化のキー。Git リポジトリ内なら Git ルート、そうでなければディレクトリそのもの。
function groupRoot(cwd: string): string {
  return findGitRoot(cwd) ?? cwd;
}

// 【補足】Recent Work セクションの本文を作る。
// 1. 最近のセッションを groupRoot() でグループ化する。
// 2. 現在のディレクトリのグループを先頭に、残りは最新活動の新しい順（同じならパス名順）に並べ、最大 MAX_RECENT_WORK_GROUPS 個。
// 3. 各グループに見出し・件数・最終活動時刻・ブランチと、最初のユーザー発言（重複除去・空白正規化・長さ制限）を列挙する。
// 行数が 5 を超えるグループだけを出力する。ブランチ行が無い場合は発言 0 件のグループ（見出し等の 5 行だけ）が除外される。
// 【注意: 実装との差異】ブランチ行（Latest branch）がある場合は発言 0 件でも 6 行になり、そのまま出力される。
function buildRecentWorkSection(
  currentCwd: string,
  recentThreads: readonly RecentThread[],
): string | undefined {
  const grouped = new Map<string, RecentThread[]>();
  for (const thread of recentThreads) {
    const root = groupRoot(thread.cwd);
    const entries = grouped.get(root);
    if (entries) entries.push(thread);
    else grouped.set(root, [thread]);
  }
  const currentGroup = groupRoot(currentCwd);
  const groups = [...grouped.entries()].sort(
    ([leftRoot, left], [rightRoot, right]) => {
      const byCurrent =
        Number(leftRoot !== currentGroup) - Number(rightRoot !== currentGroup);
      if (byCurrent !== 0) return byCurrent;
      const byLatest = right[0]!.updatedAt - left[0]!.updatedAt;
      return byLatest !== 0 ? byLatest : leftRoot.localeCompare(rightRoot);
    },
  );

  const sections: string[] = [];
  for (const [root, unsorted] of groups.slice(0, MAX_RECENT_WORK_GROUPS)) {
    const entries = [...unsorted].sort(
      (left, right) => right.updatedAt - left.updatedAt,
    );
    const latest = entries[0];
    if (!latest) continue;
    const lines = [
      `${findGitRoot(latest.cwd) ? '### Git repo' : '### Directory'}: ${root}`,
      `Recent sessions: ${entries.length}`,
      `Latest activity: ${new Date(latest.updatedAt).toISOString()}`,
    ];
    if (latest.gitBranch) lines.push(`Latest branch: ${latest.gitBranch}`);
    lines.push('', 'User asks:');

    const seen = new Set<string>();
    const maxAsks =
      root === currentGroup ? MAX_CURRENT_CWD_ASKS : MAX_OTHER_CWD_ASKS;
    for (const entry of entries) {
      const ask = entry.firstUserMessage.trim().split(/\s+/).join(' ');
      const dedupeKey = `${entry.cwd}:${ask}`;
      if (!ask || seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const boundedAsk =
        [...ask].length > MAX_ASK_CHARS
          ? `${[...ask].slice(0, MAX_ASK_CHARS - 3).join('')}...`
          : ask;
      lines.push(`- ${entry.cwd}: ${boundedAsk}`);
      if (seen.size === maxAsks) break;
    }
    if (lines.length > 5) sections.push(lines.join('\n'));
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

// 【補足】隠しファイル（`.` 始まり）と NOISY_DIR_NAMES をツリーから除外する判定。
function isNoisyName(name: string): boolean {
  return name.startsWith('.') || NOISY_DIR_NAMES.has(name);
}

// 【補足】ディレクトリを再帰的に読み、`- name/` 形式のインデント付き行を lines に追加する（深さ TREE_MAX_DEPTH まで）。
// ディレクトリを先、ファイルを後にして名前順に並べ、1 階層あたり DIR_ENTRY_LIMIT 件を超えた分は件数だけ示す。
// 読めないディレクトリ（権限不足など）は黙って飛ばす。起動時に一度だけ動く小さな走査なので同期 API を使っている。
function collectTreeLines(
  directory: string,
  depth: number,
  lines: string[],
): void {
  if (depth >= TREE_MAX_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !isNoisyName(entry.name))
      .sort((left, right) => {
        const byDirectory =
          Number(!left.isDirectory()) - Number(!right.isDirectory());
        return byDirectory !== 0
          ? byDirectory
          : left.name.localeCompare(right.name);
      });
  } catch {
    return;
  }
  for (const entry of entries.slice(0, DIR_ENTRY_LIMIT)) {
    const indent = '  '.repeat(depth);
    lines.push(`${indent}- ${entry.name}${entry.isDirectory() ? '/' : ''}`);
    if (entry.isDirectory()) {
      collectTreeLines(join(directory, entry.name), depth + 1, lines);
    }
  }
  if (entries.length > DIR_ENTRY_LIMIT) {
    lines.push(
      `${'  '.repeat(depth)}- ... ${entries.length - DIR_ENTRY_LIMIT} more entries`,
    );
  }
}

function renderTree(root: string): string[] | undefined {
  const lines: string[] = [];
  collectTreeLines(root, 0, lines);
  return lines.length > 0 ? lines : undefined;
}

// 【補足】Machine / Workspace Map セクションの本文。カレントディレクトリ・Git ルート・ユーザールート
// （既定はホーム）の情報とツリーを出す。同じディレクトリを重複して描画しないよう、パスが一致する場合は省く。
function buildWorkspaceSection(
  currentCwd: string,
  userRoot: string | undefined,
): string | undefined {
  const gitRoot = findGitRoot(currentCwd) ?? undefined;
  const cwdTree = renderTree(currentCwd);
  const gitRootTree =
    gitRoot && gitRoot !== currentCwd ? renderTree(gitRoot) : undefined;
  const userRootTree =
    userRoot && userRoot !== currentCwd && userRoot !== gitRoot
      ? renderTree(userRoot)
      : undefined;
  if (!cwdTree && !gitRoot && !userRootTree) return undefined;

  const lines = [
    `Current working directory: ${currentCwd}`,
    `Working directory name: ${basename(currentCwd) || currentCwd}`,
  ];
  if (gitRoot) {
    lines.push(`Git root: ${gitRoot}`);
    lines.push(`Git project: ${basename(gitRoot) || gitRoot}`);
  }
  if (userRoot) lines.push(`User root: ${userRoot}`);
  if (cwdTree) lines.push('', 'Working directory tree:', ...cwdTree);
  if (gitRootTree) lines.push('', 'Git root tree:', ...gitRootTree);
  if (userRootTree) lines.push('', 'User root tree:', ...userRootTree);
  return lines.join('\n');
}

// 【補足】`## タイトル` 見出しを付け、見出し分を差し引いたトークン予算に本文を切り詰める。本文が空なら undefined。
function formatSection(
  title: string,
  body: string | undefined,
  budgetTokens: number,
): string | undefined {
  const trimmed = body?.trim();
  if (!trimmed) return undefined;
  const heading = `## ${title}\n`;
  const bodyBudget = budgetTokens - approxTokenCount(heading);
  if (bodyBudget <= 0) return undefined;
  const bounded = truncateRealtimeTextToTokenBudget(trimmed, bodyBudget);
  return bounded ? `${heading}${bounded}` : undefined;
}

// 【補足】公開エントリポイント。各セクションを組み立てて `<startup_context>…</startup_context>` で囲んだ文字列を返す。
// 現在のセッションの読み込み失敗は catch で undefined 扱いにし、Live の開始を妨げない。
// どのセクションも空なら undefined を返し、呼び出し側（live-session-coordinator.ts）は起動時コンテキスト無しで指示を作る。
export async function buildRealtimeStartupContext(
  options: RealtimeStartupContextOptions,
): Promise<string | undefined> {
  const current = await createWorkspaceRuntimeSessionService(options.runtime)
    .loadSession(options.sessionId)
    .catch(() => undefined);
  const currentThread = buildCurrentThreadSection(
    current?.conversation.messages ?? [],
  );
  const recentWork = buildRecentWorkSection(
    options.currentCwd,
    await loadRecentThreads(options.workspaceRegistry),
  );
  const workspace = buildWorkspaceSection(
    options.currentCwd,
    options.userRoot ?? homedir(),
  );
  if (!currentThread && !recentWork && !workspace) return undefined;

  const parts = [STARTUP_CONTEXT_HEADER];
  const sections = [
    formatSection(
      'Current Thread',
      currentThread,
      CURRENT_THREAD_SECTION_TOKEN_BUDGET,
    ),
    formatSection('Recent Work', recentWork, RECENT_WORK_SECTION_TOKEN_BUDGET),
    formatSection(
      'Machine / Workspace Map',
      workspace,
      WORKSPACE_SECTION_TOKEN_BUDGET,
    ),
    formatSection(
      'Notes',
      'Built at realtime startup from the current thread history, local thread metadata, and a bounded local workspace scan. This excludes repo memory instructions, AGENTS files, project-doc prompt blends, and memory summaries.',
      NOTES_SECTION_TOKEN_BUDGET,
    ),
  ];
  for (const section of sections) {
    if (section) parts.push(section);
  }
  return `<startup_context>\n${parts.join('\n\n')}\n</startup_context>`;
}
