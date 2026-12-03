/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Memory guidance shared by main-agent and subagent system prompts.
 * Main-agent indexes arrive through user context; per-agent memory embeds its
 * index here. Storage procedures belong to background extraction directives.
 *
 * 日本語
 * メインエージェントとサブエージェントのシステムプロンプトで共有する、メモリに関する指示文。
 * メインエージェントのインデックス（MEMORY.md）はユーザーコンテキスト経由で渡され、
 * エージェントごとのメモリはインデックスをここに埋め込む。メモリの保存手順は
 * バックグラウンドの抽出用指示（memory-generation-prompt.ts など）の担当で、ここには書かない。
 *
 * 【補足】このファイルの役割: 「ファイルベースの永続メモリをいつ・どう読むか」をモデルに教える
 * プロンプト文字列を組み立てる。
 * - loadAutoMemoryPrompt(): prompts/render-inputs.ts からシステムプロンプト生成時に呼ばれる
 * - buildMemoryPromptBody(): agents/agentMemory.ts（サブエージェントの永続メモリ）からも使う
 * - loadAutoMemoryPromptForRoots(): SDK 利用者がメモリディレクトリを指定する場合に使う
 * プロンプトは 'full'（詳細）と 'lean'（短縮版、トークン節約用）の 2 種類を出し分ける。
 */

import type { Config } from '../config/config.js';
import { MEMORY_TYPES_SUMMARY } from './memory-types.js';
import {
  ensureAutoMemoryDir,
  getScopedAutoMemoryDirs,
  type MemoryScope,
} from './structured-memory-store.js';

// 【補足】メモリディレクトリの入口となるインデックスファイル名。各メモリファイルへのリンク一覧を持つ。
const ENTRYPOINT_NAME = 'MEMORY.md';
const AUTO_MEMORY_DISPLAY_NAME = 'auto memory';
export const AGENT_MEMORY_DISPLAY_NAME = 'Persistent Agent Memory';

export type MemoryPromptVariant = 'full' | 'lean';

// 【補足】以下の定数はプロンプト本文（英語）の行配列。モデルに渡す文言そのものなので変更しないこと。
// MAIN_SESSION_WRITE_POLICY: 「ユーザーが明示的に頼んだときだけ保存・削除する」という書き込み方針。

const MAIN_SESSION_WRITE_POLICY: readonly string[] = [
  'Only if the user explicitly asks you to remember something, save it immediately as whichever type fits best. If they ask you to forget something, find and remove the relevant entry.',
];

// 【補足】メモリと、プラン（Plan）・タスク（tasks）など他の永続化手段との使い分けを説明する節。
// 「今の会話だけで役立つ情報はメモリに入れない」ことを伝える。
const MEMORY_AND_PERSISTENCE_SECTION: readonly string[] = [
  '## Memory and other forms of persistence',
  'Memory is one of several persistence mechanisms available to you as you assist the user in a given conversation. The distinction is often that memory can be recalled in future conversations and should not be used for persisting information that is only useful within the scope of the current conversation.',
  '- When to use or update a plan instead of memory: If you are about to start a non-trivial implementation task and would like to reach alignment with the user on your approach you should use a Plan rather than saving this information to memory. Similarly, if you already have a plan within the conversation and you have changed your approach persist that change by updating the plan rather than saving a memory.',
  '- When to use or update tasks instead of memory: When you need to break your work in current conversation into discrete steps or keep track of your progress use tasks instead of saving to memory. Tasks are great for persisting information about the work that needs to be done in the current conversation, but memory should be reserved for information that will be useful in future conversations.',
];

// 【補足】いつメモリを参照すべきか。メモリは古くなりうるので、現在のファイル状態で確認し、
// 食い違えば今見えている情報を信じるよう指示する。
const WHEN_TO_ACCESS_LINES: readonly string[] = [
  '## When to access memories',
  '- When memories seem relevant, or the user references prior-conversation work.',
  '- You MUST access memory when the user explicitly asks you to check, recall, or remember.',
  '- If the user says to *ignore* or *not use* memory: Do not apply remembered facts, cite, compare against, or mention memory content.',
  '- Memory records can become stale over time. Use memory as context for what was true at a given point in time. Before answering the user or building assumptions based solely on information in memory records, verify that the memory is still correct and up-to-date by reading the current state of the files or resources. If a recalled memory conflicts with current information, trust what you observe now.',
];

// 【補足】メモリにある関数名・ファイル名を推奨する前に、存在を確認（ファイル確認・grep）させる節。
// 「メモリに X があると書いてある」≠「今 X がある」。'full' 版でのみ出力する。
const BEFORE_RECOMMENDING_SECTION: readonly string[] = [
  '## Before recommending from memory',
  '',
  'A memory that names a specific function, file, or flag is a claim that it existed *when the memory was written*. It may have been renamed, removed, or never merged. Before recommending it:',
  '',
  '- If the memory names a file path: check the file exists.',
  '- If the memory names a function or flag: grep for it.',
  '- If the user is about to act on your recommendation (not just asking about history), verify first.',
  '',
  '"The memory says X exists" is not the same as "X exists now."',
  '',
  'A memory that summarizes repo state (activity logs, architecture snapshots) is frozen in time. If the user asks about *recent* or *current* state, prefer `git log` or reading the code over recalling the snapshot.',
];

/** A single memory root rendered into the prompt. （プロンプトに描画される 1 つのメモリルート＝メモリディレクトリ） */
export interface MemoryPromptRoot {
  scope: MemoryScope;
  /** Stable caller-facing identifier. Defaults to scope for native roots. （呼び出し側に見せる安定した識別子。ネイティブのルートでは scope が既定値） */
  id?: string;
  /** Absolute path to the memory directory. （メモリディレクトリの絶対パス） */
  dir: string;
  /** Explicit SDK access contract. Omitted for native roots. （SDK が明示するアクセス権。ネイティブのルートでは省略） */
  access?: 'read' | 'read-write';
  /** Explicit SDK index filename. Omitted for native roots. （SDK が明示するインデックスファイル名。ネイティブのルートでは省略） */
  indexFile?: string;
  /** Pre-loaded MEMORY.md content or raw index state. Empty string when none. （事前に読み込んだ MEMORY.md の内容、または生のインデックス状態。無ければ空文字列） */
  indexContent: string;
}

// 【補足】buildMemoryPromptBody() の設定。displayName は見出し（例: 'auto memory'）。
// writePolicy: 'explicit-request' = ユーザーが頼んだときだけ保存、'automatic' = エージェントが自発的に保存しうる
// （サブエージェントの永続メモリ等）。
export interface MemoryPromptOptions {
  displayName: string;
  /** Preserve the original opening policy; storage procedures remain omitted. （元の冒頭の書き込み方針を維持する。保存手順自体は引き続き省略） */
  writePolicy?: 'explicit-request' | 'automatic';
  roots: readonly MemoryPromptRoot[];
  /** Additional reading guidance, such as a subagent's memory scope. （追加の読み取りガイダンス。例: サブエージェントのメモリのスコープ） */
  extraGuidelines?: readonly string[];
  /** Main-agent indexes arrive through user context instead. （メインエージェントのインデックスは代わりにユーザーコンテキスト経由で届く。そのため false にする） */
  includeIndexContent?: boolean;
  /** Explain active native USER/PROJECT scopes. Custom roots disable it. （有効なネイティブの USER/PROJECT スコープを説明する。カスタムのルートでは無効） */
  scopeRouting?: boolean;
  /** Whether each root index is injected into context. （各ルートのインデックスがコンテキストに注入されているかどうか） */
  indexesLoadedIntoContext?: boolean;
}

function getRootIndexFile(root: MemoryPromptRoot): string {
  return root.indexFile ?? ENTRYPOINT_NAME;
}

function getRootScopeDescription(
  root: MemoryPromptRoot | undefined,
  enabled: boolean,
): string {
  if (!enabled || !root) return '';
  return root.scope === 'user'
    ? ' (shared across this user’s projects)'
    : ' (specific to this project)';
}

// 【補足】SDK 経由で access や indexFile が明示されたルートが 1 つでもあるか。
// あれば各ルートの権限（read / read-write）とインデックス名をプロンプトに明記する形式に切り替える。
function hasExplicitRootContract(roots: readonly MemoryPromptRoot[]): boolean {
  return roots.some(
    (root) => root.access !== undefined || root.indexFile !== undefined,
  );
}

function buildExplicitRootLocationLines(
  roots: readonly MemoryPromptRoot[],
  scopeRouting: boolean,
): string[] {
  const hasWritableRoot = roots.some((root) => root.access !== 'read');
  return [
    'You have persistent, file-based memory directories:',
    ...roots.map(
      (root) =>
        `- ${root.id ?? root.scope}: \`${root.dir}/\` (${root.access ?? 'read-write'}; index: ${getRootIndexFile(root)})${getRootScopeDescription(root, scopeRouting)}`,
    ),
    'These directories already exist — do not run mkdir or check for their existence.',
    hasWritableRoot
      ? 'Only create, edit, or delete memory files and indexes in directories marked read-write; directories marked read are read-only.'
      : 'All configured memory directories are read-only; do not create, edit, or delete memory files or indexes.',
  ];
}

// 【補足】プロンプト冒頭（見出し・ディレクトリの場所・書き込み方針）を組み立てる。分岐:
//   1. 明示契約のあるルートがある → 各ルートの権限付き一覧
//   2. ルートが複数 → ディレクトリ一覧（user / project など）
//   3. ルートが 1 つ → 1 文で場所を説明
// いずれも「ディレクトリは既に存在するので mkdir しないこと」を伝え、無駄なツール呼び出しを防ぐ。
function buildMemoryPromptIntro(
  options: MemoryPromptOptions,
  variant: MemoryPromptVariant,
): string[] {
  const {
    displayName,
    roots,
    writePolicy = 'explicit-request',
    scopeRouting = roots.length > 1,
  } = options;
  const explicitRootContract = hasExplicitRootContract(roots);
  const lines = [variant === 'lean' ? '# Memory' : `# ${displayName}`, ''];

  if (explicitRootContract) {
    lines.push(...buildExplicitRootLocationLines(roots, scopeRouting));
  } else if (roots.length > 1) {
    lines.push(
      variant === 'full'
        ? 'You have persistent, file-based memory directories (these already exist — do not run mkdir or check for their existence):'
        : 'You have persistent file-based memory directories:',
      ...roots.map(
        (root) =>
          `- ${root.id ?? root.scope}: \`${root.dir}/\`${getRootScopeDescription(root, scopeRouting)}`,
      ),
    );
    if (variant === 'lean') {
      lines.push(
        'These directories already exist — do not run mkdir or check for their existence.',
      );
    }
  } else {
    lines.push(
      variant === 'full'
        ? `You have a persistent, file-based memory system at \`${roots[0]?.dir ?? ''}/\`${getRootScopeDescription(roots[0], scopeRouting)}. This directory already exists — do not run mkdir or check for its existence.`
        : `You have a persistent file-based memory at \`${roots[0]?.dir ?? ''}/\`${getRootScopeDescription(roots[0], scopeRouting)}. This directory already exists — do not run mkdir or check for its existence.`,
    );
  }

  if (writePolicy === 'explicit-request') {
    lines.push('', ...MAIN_SESSION_WRITE_POLICY);
  }

  if (variant === 'full') {
    const hasWritableRoot = roots.some((root) => root.access !== 'read');
    if (
      writePolicy === 'automatic' ||
      (explicitRootContract && !hasWritableRoot)
    ) {
      lines.push(
        '',
        explicitRootContract
          ? hasWritableRoot
            ? 'If the user explicitly asks you to remember something, save it immediately as whichever type fits best in a read-write root. If they ask you to forget something, only remove the relevant entry when it is stored in a read-write root.'
            : 'The configured roots are read-only. You may recall their contents, but you cannot save or forget memories in them.'
          : 'If the user explicitly asks you to remember something, save it immediately as whichever type fits best. If they ask you to forget something, find and remove the relevant entry.',
      );
    }
  }
  return lines;
}

// 【補足】構成: 冒頭 → メモリの種類の要約（memory-types.ts）→ いつ参照するか →
// （full のみ）推奨前の確認・他の永続化手段との違い → 追加ガイド → （指定時）各インデックスの内容。
/** Builds memory guidance without storage procedures or index-maintenance rules. （保存手順やインデックス保守のルールを含まない、メモリの利用ガイダンスを組み立てる） */
export function buildMemoryPromptBody(
  options: MemoryPromptOptions,
  variant: MemoryPromptVariant = 'full',
): string {
  const {
    roots,
    extraGuidelines,
    includeIndexContent = true,
    indexesLoadedIntoContext = true,
  } = options;
  const lines = buildMemoryPromptIntro(options, variant);

  if (!indexesLoadedIntoContext) {
    lines.push(
      '',
      'Read the configured indexes and linked topic files when relevant.',
    );
  }

  lines.push('', ...MEMORY_TYPES_SUMMARY);

  lines.push('', ...WHEN_TO_ACCESS_LINES);
  if (variant === 'full') {
    lines.push(
      '',
      ...BEFORE_RECOMMENDING_SECTION,
      '',
      ...MEMORY_AND_PERSISTENCE_SECTION,
    );
  }

  if (extraGuidelines && extraGuidelines.length > 0) {
    lines.push('', ...extraGuidelines);
  }

  if (includeIndexContent) {
    for (const root of roots) {
      lines.push(
        '',
        roots.length > 1
          ? `## ${getRootIndexFile(root)} (${root.id ?? root.scope})`
          : `## ${getRootIndexFile(root)}`,
        '',
        root.indexContent.trim() ||
          `Your ${root.scope} ${getRootIndexFile(root)} is currently empty.`,
      );
    }
  }

  return lines.join('\n').trimEnd();
}

// 【補足】自動メモリが無効なら null（プロンプトに節を出さない）。有効なら user / project の
// 各メモリディレクトリを作成（存在保証）してから本文を作る。インデックス本文は含めない。
/** Loads main-agent memory-reading guidance; content arrives via user context. （メインエージェント用のメモリ読み取りガイダンスを読み込む。内容はユーザーコンテキスト経由で届く） */
export async function loadAutoMemoryPrompt(
  config: Config,
  variant: MemoryPromptVariant = 'full',
): Promise<string | null> {
  if (!config.isAutoMemoryEnabled()) return null;

  const roots: MemoryPromptRoot[] = [];
  for (const { scope, dir } of getScopedAutoMemoryDirs(config)) {
    await ensureAutoMemoryDir(dir);
    roots.push({ scope, dir, indexContent: '' });
  }
  if (roots.length === 0) return null;

  return buildMemoryPromptBody(
    {
      displayName: AUTO_MEMORY_DISPLAY_NAME,
      roots,
      includeIndexContent: false,
      scopeRouting: true,
    },
    variant,
  );
}

// 【補足】SDK 呼び出し側から渡されるメモリルートの形。scope 省略時は 'project' として扱う。
type CliManagedMemoryPromptRoot = {
  id: string;
  dir: string;
  scope?: MemoryScope;
  access?: 'read' | 'read-write';
  indexFile?: string;
};

/** Loads default system memory-reading guidance for SDK-provided roots. （SDK が指定したルート向けに、既定のシステム用メモリ読み取りガイダンスを読み込む） */
export async function loadAutoMemoryPromptForRoots(
  roots: readonly CliManagedMemoryPromptRoot[],
  variant: MemoryPromptVariant = 'full',
  options: { readonly scopeRouting?: boolean } = {},
): Promise<string> {
  const promptRoots: MemoryPromptRoot[] = [];
  for (const root of roots) {
    await ensureAutoMemoryDir(root.dir);
    promptRoots.push({
      ...root,
      scope: root.scope ?? 'project',
      indexContent: '',
    });
  }

  return buildMemoryPromptBody(
    {
      displayName: AUTO_MEMORY_DISPLAY_NAME,
      roots: promptRoots,
      includeIndexContent: false,
      scopeRouting: options.scopeRouting ?? false,
      // SDK generation and consumption can use different files.
      // SDK では生成側と利用側が別のファイルを使いうるため、インデックスが既に読み込まれている前提にしない。
      indexesLoadedIntoContext: false,
    },
    variant,
  );
}
