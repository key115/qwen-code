/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentResultDisplay } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolDisplayNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolCallStatus, type IndividualToolCallDisplay } from '../types.js';
import { t } from '../../i18n/index.js';
import { SHELL_COMMAND_NAME } from '../constants.js';

// 【補足】このファイルの役割: 1 ターン内で実行された複数のツール呼び出しを、「Read a.ts, b.ts, ran npm test」の
// ような 1 行の要約にまとめる処理と、読み取り系ツールを折りたたみ対象にするかの判定を提供する。
// 呼び出し元: ui/components/messages/CompactToolGroupDisplay.tsx（buildToolSummary / getActiveToolHint を使い、
// isCollapsibleTool を ToolGroupMessage.tsx へ再エクスポート）、ui/components/messages/ToolMessage.tsx、
// ui/hooks/useReactToolScheduler.ts、ui/utils/resumeHistoryUtils.ts、ui/opentui/transcript-view.tsx・item-projection.ts。

// 【補足】ツールの分類。要約文の動詞（Read / Ran など）と並び順はこの分類単位で決まる。
type ToolCategory =
  | 'read'
  | 'edit'
  | 'write'
  | 'search'
  | 'list'
  | 'command'
  | 'agent'
  | 'other';

// 【補足】ツールの「表示名」→ 分類の対応表（内部名ではなく表示名がキー）。`[式]: 値` は計算されたプロパティ名
// （computed property name）で、定数の値をそのままキーに使う。未登録のツール（MCP ツールなど）は 'other' になる。
const TOOL_NAME_TO_CATEGORY: Record<string, ToolCategory> = {
  [ToolDisplayNames.READ_FILE]: 'read',
  [ToolDisplayNames.EDIT]: 'edit',
  [ToolDisplayNames.WRITE_FILE]: 'write',
  [ToolDisplayNames.NOTEBOOK_EDIT]: 'edit',
  [ToolDisplayNames.GREP]: 'search',
  [ToolDisplayNames.GLOB]: 'search',
  [ToolDisplayNames.LS]: 'list',
  [ToolDisplayNames.SHELL]: 'command',
  [SHELL_COMMAND_NAME]: 'command',
  [ToolDisplayNames.AGENT]: 'agent',
  [ToolDisplayNames.WORKFLOW]: 'agent',
  [ToolDisplayNames.SEND_MESSAGE]: 'agent',
  'Read File': 'read',
  'Read File(s)': 'read',
  'Read Directory': 'list',
  // Legacy display names (keys from ToolDisplayNamesMigration)
  // 旧表示名（ToolDisplayNamesMigration のキー）。過去のセッション履歴を再開したときにも正しく分類するため【推測】。
  SearchFiles: 'search',
  FindFiles: 'search',
  ReadFolder: 'list',
  Task: 'agent',
  TodoWrite: 'other',
};

type SummaryForms = { one: string; many: string };
type CategoryTemplate = {
  // Count-based phrasing (i18n keys; also the English source strings).
  // `{{count}}` is interpolated via t() so every locale supplies a natural
  // phrase — keep these as literals here so they stay greppable and aligned
  // with the locale files. Used for the multi-tool case and the single-tool
  // case that has no usable description.
  //
  // 日本語
  // 件数ベースの言い回し（i18n のキーであり、英語の原文でもある）。`{{count}}` は t() で埋め込むので、
  // 各言語が自然な表現を用意できる — grep で探せてロケールファイルと対応が取れるよう、ここでは文字列リテラルのまま置く。
  // 複数ツールの場合と、使える説明（description）が無い単一ツールの場合に使う。
  past: SummaryForms;
  active: SummaryForms;
  // Bare verb prefixed to a concrete single-tool description ("Read a.ts").
  // Intentionally NOT run through t(): the description it precedes is a raw,
  // language-neutral file path or command, and single-word verb keys would
  // collide with unrelated existing i18n entries. English matches upstream
  // behavior (#6448); the localized count phrases above still cover the
  // multi-tool and no-description paths.
  //
  // 日本語
  // 単一ツールの具体的な説明の前に付ける動詞だけの接頭辞（"Read a.ts"）。
  // 意図的に t() を通さない: 後ろに続く説明は言語に依存しない生のファイルパスやコマンドであり、また 1 単語の動詞キーは
  // 無関係な既存の i18n エントリと衝突してしまう。英語のままなのはアップストリームの挙動（#6448）に合わせたもの。
  // 複数ツールや説明なしの経路は、上の翻訳済みの件数表現が引き続きカバーする。
  pastVerb: string;
  activeVerb: string;
};

const CATEGORY_TEMPLATES: Record<ToolCategory, CategoryTemplate> = {
  read: {
    past: { one: 'Read {{count}} file', many: 'Read {{count}} files' },
    active: { one: 'Reading {{count}} file', many: 'Reading {{count}} files' },
    pastVerb: 'Read',
    activeVerb: 'Reading',
  },
  edit: {
    past: { one: 'Edited {{count}} file', many: 'Edited {{count}} files' },
    active: { one: 'Editing {{count}} file', many: 'Editing {{count}} files' },
    pastVerb: 'Edited',
    activeVerb: 'Editing',
  },
  write: {
    past: { one: 'Wrote {{count}} file', many: 'Wrote {{count}} files' },
    active: { one: 'Writing {{count}} file', many: 'Writing {{count}} files' },
    pastVerb: 'Wrote',
    activeVerb: 'Writing',
  },
  search: {
    past: {
      one: 'Searched {{count}} pattern',
      many: 'Searched {{count}} patterns',
    },
    active: {
      one: 'Searching {{count}} pattern',
      many: 'Searching {{count}} patterns',
    },
    pastVerb: 'Searched',
    activeVerb: 'Searching',
  },
  list: {
    past: {
      one: 'Listed {{count}} directory',
      many: 'Listed {{count}} directories',
    },
    active: {
      one: 'Listing {{count}} directory',
      many: 'Listing {{count}} directories',
    },
    pastVerb: 'Listed',
    activeVerb: 'Listing',
  },
  command: {
    past: { one: 'Ran {{count}} command', many: 'Ran {{count}} commands' },
    active: {
      one: 'Running {{count}} command',
      many: 'Running {{count}} commands',
    },
    pastVerb: 'Ran',
    activeVerb: 'Running',
  },
  agent: {
    past: { one: 'Ran {{count}} agent', many: 'Ran {{count}} agents' },
    active: {
      one: 'Running {{count}} agent',
      many: 'Running {{count}} agents',
    },
    pastVerb: 'Ran',
    activeVerb: 'Running',
  },
  other: {
    past: { one: 'Used {{count}} tool', many: 'Used {{count}} tools' },
    active: { one: 'Using {{count}} tool', many: 'Using {{count}} tools' },
    pastVerb: 'Used',
    activeVerb: 'Using',
  },
};

// 【補足】要約文に並べる分類の順序（ツールの実行順ではなくこの順で出力する）。
const CATEGORY_ORDER: ToolCategory[] = [
  'search',
  'read',
  'list',
  'command',
  'edit',
  'write',
  'agent',
  'other',
];

// 【補足】折りたたみ（1 行要約にまとめ、結果出力を隠す）対象の分類: 読み取り・検索・一覧のみ。
const COLLAPSIBLE_CATEGORIES: ReadonlySet<ToolCategory> = new Set([
  'read',
  'search',
  'list',
]);

function getToolCategory(toolName: string): ToolCategory {
  return TOOL_NAME_TO_CATEGORY[toolName] ?? 'other';
}

/**
 * Whether a tool is information-gathering (read/search/list) vs mutation/action.
 *
 * Used at two decision points:
 * 1. ToolGroupMessage — partitions collapsible tools into a summary line
 * 2. ToolMessage.shouldCollapseResult — hides completed text/ANSI output
 *
 * Adding a category here suppresses individual rendering AND result output
 * for completed tools of that type. Only add categories whose results are
 * disposable (file contents, search hits) — never agent/command results.
 *
 * 日本語
 * ツールが情報収集系（読み取り/検索/一覧）か、変更・操作系かを判定する。
 *
 * 2 か所の判断で使われる:
 * 1. ToolGroupMessage — 折りたたみ可能なツールを要約行に振り分ける
 * 2. ToolMessage.shouldCollapseResult — 完了したツールのテキスト/ANSI 出力を隠す
 *
 * ここに分類を追加すると、その種類の完了済みツールは個別表示も結果出力も抑制される。
 * 結果が使い捨てでよいもの（ファイル内容、検索ヒット）の分類だけを追加すること — エージェントやコマンドの結果は決して入れない。
 */
export function isCollapsibleTool(toolName: string): boolean {
  return COLLAPSIBLE_CATEGORIES.has(getToolCategory(toolName));
}

/**
 * Strip ANSI control sequences and reject JSON-looking error fallbacks.
 *
 * When a tool call errors, `useReactToolScheduler` sets description to
 * `JSON.stringify(request.args)` which produces `{...}` blobs. Return
 * `undefined` for those so the caller falls back to count format.
 *
 * 日本語
 * ANSI 制御シーケンスを取り除き、JSON のように見えるエラー時の代替表示を拒否する。
 *
 * ツール呼び出しがエラーになると、`useReactToolScheduler` は description に `JSON.stringify(request.args)` を設定し、
 * `{...}` のような塊になる。その場合は `undefined` を返し、呼び出し側が件数表記にフォールバックするようにする。
 *
 * 【補足】ツールの説明文はモデルが生成した引数から作られるので、端末を操作する制御文字が混入しうる。表示前に必ず無害化する。
 */
function safeDescription(raw: string | undefined): string | undefined {
  if (!raw) return undefined;

  /* eslint-disable no-control-regex */
  // Strip all common ANSI escape sequences: OSC, charset, CSI, and single-byte ESC
  // 一般的な ANSI エスケープシーケンスをすべて除去する: OSC、文字セット指定、CSI、1 バイトの ESC
  const stripped = raw.replace(
    /\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\x1b\[[0-9;]*[a-zA-Z]|\x1b./g,
    '',
  );
  // Replace all C0 control characters (including \n, \r) with spaces
  // C0 制御文字（\n、\r を含む）をすべて空白に置き換える
  const cleaned = stripped.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  /* eslint-enable no-control-regex */

  // Reject JSON blobs (error fallback from args) without rejecting legitimate
  // paths such as "[id].tsx" or "{draft}.md".
  //
  // 日本語
  // JSON の塊（引数からのエラー時代替表示）は拒否するが、"[id].tsx" や "{draft}.md" のような正当なパスは拒否しない。
  // 【補足】先頭が { か [ でも、実際に JSON.parse でオブジェクト/配列として解釈できた場合だけ拒否する。
  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleaned) as unknown;
      if (typeof parsed === 'object' && parsed !== null) return undefined;
    } catch {
      // The description only resembles JSON, so keep it.
      // 説明は JSON に似ているだけなので、そのまま残す。
    }
  }

  return cleaned || undefined;
}

/**
 * Whether all tools in the given category have usable descriptions and the
 * count is within the inline limit — meaning the summary already shows each
 * description individually, so a separate hint line would be redundant.
 *
 * 日本語
 * 指定分類のツールすべてに使える説明があり、件数がインライン表示の上限以内かを判定する。
 * つまり要約が既に各説明を個別に表示しているので、別のヒント行は冗長になる。
 */
function categoryShowsDescriptionsInline(
  toolCalls: IndividualToolCallDisplay[],
  category: ToolCategory,
): boolean {
  const sameCategory = toolCalls.filter(
    (tc) => getToolCategory(tc.name) === category,
  );
  if (sameCategory.length > DESCRIPTION_INLINE_LIMIT) return false;
  return sameCategory.every(
    (tc) => safeDescription(tc.description) !== undefined,
  );
}

// 【補足】実行中の要約の下に出す「今まさに処理中のツール」のヒント行（そのツールの説明）を返す。
// 状態の優先順（確認待ち → 実行中 → 待機中）に、末尾（最新）から該当ツールを探す。
// ヒントを出さない（undefined）条件: ツールが 1 個以下 / 同じ分類の仲間がいない（要約にそのまま出ている）/
// 要約が既に全説明をインライン表示している。
export function getActiveToolHint(
  toolCalls: IndividualToolCallDisplay[],
): string | undefined {
  if (toolCalls.length < 2) return undefined;

  const statuses = [
    ToolCallStatus.Confirming,
    ToolCallStatus.Executing,
    ToolCallStatus.Pending,
  ];
  for (const status of statuses) {
    for (let index = toolCalls.length - 1; index >= 0; index--) {
      const tool = toolCalls[index];
      if (tool.status === status) {
        const category = getToolCategory(tool.name);
        const hasCategoryPeers = toolCalls.some(
          (candidate, candidateIndex) =>
            candidateIndex !== index &&
            getToolCategory(candidate.name) === category,
        );
        if (!hasCategoryPeers) return undefined;
        // Summary already shows descriptions inline → no hint needed.
        // 要約が既に説明をインライン表示している → ヒントは不要。
        if (categoryShowsDescriptionsInline(toolCalls, category))
          return undefined;
        return safeDescription(tool.description);
      }
    }
  }

  return undefined;
}

/**
 * Maximum number of tools within one category whose individual descriptions
 * are shown inline. Beyond this, the first `DESCRIPTION_PREVIEW_COUNT` are
 * shown followed by "...and N more".
 *
 * 日本語
 * 1 つの分類内で、個々の説明をインライン表示するツールの最大数。これを超えると、先頭の
 * `DESCRIPTION_PREVIEW_COUNT` 件を表示し、その後に "...and N more"（ほか N 件）を続ける。
 */
const DESCRIPTION_INLINE_LIMIT = 3;

/**
 * Number of descriptions shown as a preview when the category exceeds
 * `DESCRIPTION_INLINE_LIMIT`.
 *
 * 日本語
 * 分類のツール数が `DESCRIPTION_INLINE_LIMIT` を超えたときに、プレビューとして表示する説明の件数。
 */
const DESCRIPTION_PREVIEW_COUNT = 2;

/**
 * Build a semantic summary line from a batch of tool calls.
 *
 * Single tool (with description) → "Read a.ts" / "Ran ls -la"
 * Single tool (no description)   → "Read 1 file" / "Ran 1 command"
 * Multi ≤ 3 (with descriptions)  → "Read a.ts, b.ts, c.ts"
 * Multi ≤ 3 (no descriptions)    → "Read 3 files"
 * Multi > 3                      → "Read a.ts, b.ts, ... and 3 more"
 * Multi mixed                    → "Read 2 files, ran npm test"
 *
 * Uses past tense when all tools are done, present progressive when active.
 * Falls back to count format when description is missing, cleans to empty,
 * or parses as a JSON object or array (e.g. error args).
 *
 * 日本語
 * 一連のツール呼び出しから、意味の分かる要約行を組み立てる。
 *
 * 単一ツール（説明あり）  → "Read a.ts" / "Ran ls -la"
 * 単一ツール（説明なし）  → "Read 1 file" / "Ran 1 command"
 * 3 個以下（説明あり）    → "Read a.ts, b.ts, c.ts"
 * 3 個以下（説明なし）    → "Read 3 files"
 * 3 個超                  → "Read a.ts, b.ts, ... and 3 more"
 * 分類が混在              → "Read 2 files, ran npm test"
 *
 * すべてのツールが完了していれば過去形、実行中なら進行形（isActive = true）を使う。
 * 説明が無い、無害化すると空になる、または JSON のオブジェクト/配列として解釈できる（例: エラー時の引数）場合は件数表記にフォールバックする。
 */
export function buildToolSummary(
  toolCalls: IndividualToolCallDisplay[],
  isActive: boolean,
): string {
  if (toolCalls.length === 0) return '';

  // Group by category to preserve tool references for description access
  // 説明を参照できるようツールそのものを保持したまま、分類ごとにグループ化する
  const toolsByCategory = new Map<ToolCategory, IndividualToolCallDisplay[]>();

  for (const tool of toolCalls) {
    const cat = getToolCategory(tool.name);
    const arr = toolsByCategory.get(cat) ?? [];
    arr.push(tool);
    toolsByCategory.set(cat, arr);
  }

  const parts: string[] = [];
  for (const cat of CATEGORY_ORDER) {
    const tools = toolsByCategory.get(cat);
    if (!tools || tools.length === 0) continue;

    const template = CATEGORY_TEMPLATES[cat];
    const verb = isActive ? template.activeVerb : template.pastVerb;
    let part: string;
    if (tools.length === 1) {
      const safeDesc = safeDescription(tools[0].description);
      if (safeDesc !== undefined) {
        // Single tool with a concrete description: show it ("Read a.ts").
        // Verb is English (see CategoryTemplate note) but the description is
        // language-neutral, so the line reads correctly in every locale.
        //
        // 日本語
        // 具体的な説明を持つ単一ツール: それを表示する（"Read a.ts"）。動詞は英語（CategoryTemplate の注記を参照）だが、
        // 説明は言語に依存しないので、どのロケールでも正しく読める行になる。
        part = `${verb} ${safeDesc}`;
      } else {
        // No usable description → localized count phrase ("Read 1 file").
        // 使える説明が無い → 翻訳済みの件数表現（"Read 1 file"）。
        part = t(isActive ? template.active.one : template.past.one, {
          count: '1',
        });
      }
    } else if (tools.length <= DESCRIPTION_INLINE_LIMIT) {
      // ≤ 3 tools: show all descriptions if available.
      // 3 個以下: 説明がそろっていれば全部表示する。
      // 【補足】`.filter((d): d is string => ...)` は型ガード付きの filter で、結果の型を (string | undefined)[] から string[] に絞る。
      const descriptions = tools
        .map((tc) => safeDescription(tc.description))
        .filter((d): d is string => d !== undefined);
      if (descriptions.length === tools.length) {
        part = `${verb} ${descriptions.join(', ')}`;
      } else {
        // Not all tools have usable descriptions → count phrase.
        // 使える説明が無いツールがある → 件数表現。
        const forms = isActive ? template.active : template.past;
        part = t(forms.many, { count: String(tools.length) });
      }
    } else {
      // > 3 tools: show first N descriptions + "...and M more".
      // 3 個超: 先頭 N 件の説明 + "...and M more"（ほか M 件）。
      const previewDescs = tools
        .slice(0, DESCRIPTION_PREVIEW_COUNT)
        .map((tc) => safeDescription(tc.description))
        .filter((d): d is string => d !== undefined);
      if (previewDescs.length === DESCRIPTION_PREVIEW_COUNT) {
        const remaining = tools.length - DESCRIPTION_PREVIEW_COUNT;
        const morePhrase = t('... and {{count}} more', {
          count: String(remaining),
        });
        part = `${verb} ${previewDescs.join(', ')}, ${morePhrase}`;
      } else {
        // Not enough preview descriptions → count phrase.
        // プレビュー用の説明が足りない → 件数表現。
        const forms = isActive ? template.active : template.past;
        part = t(forms.many, { count: String(tools.length) });
      }
    }
    // Lowercase the leading character for every part after the first ("Read 3
    // files, edited 2 files"). Operating on the first char only keeps already-
    // lowercase nouns intact and is a no-op for caseless scripts (e.g. CJK).
    //
    // 日本語
    // 2 つ目以降の部分は先頭の 1 文字を小文字にする（"Read 3 files, edited 2 files"）。先頭 1 文字だけを対象にするので、
    // 既に小文字の名詞はそのまま残り、大文字小文字の区別が無い文字体系（例: CJK）では何も変わらない。
    if (parts.length > 0) {
      part = part.charAt(0).toLowerCase() + part.slice(1);
    }
    parts.push(part);
  }

  return parts.join(', ');
}

/**
 * Predicate: tool entry whose `resultDisplay` is an `AgentResultDisplay`
 * (i.e. a `task_execution` subagent invocation), regardless of status.
 *
 * 日本語
 * 判定関数: `resultDisplay` が `AgentResultDisplay`（つまり `task_execution` のサブエージェント呼び出し）である
 * ツールエントリなら、状態にかかわらず true。
 * 【補足】呼び出し元は ui/components/messages/ToolGroupMessage.tsx（サブエージェントを専用表示に振り分ける）。
 */
export function isSubagentToolEntry(tool: IndividualToolCallDisplay): boolean {
  const rd = tool.resultDisplay;
  return (
    typeof rd === 'object' &&
    rd !== null &&
    'type' in rd &&
    (rd as AgentResultDisplay).type === 'task_execution'
  );
}
