/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（auto memory）のスキャン結果
// （ScannedAutoMemoryDocument の配列）を「カテゴリ → 葉（各メモリファイル）」の
// 木構造に整理し、LLM へ注入するプロンプト文字列として描画する。
// - renderAutoMemoryGlobalRouter: 全メモリの目次（"Complete memory tree"）。文字数予算内に収める。
// - renderAutoMemoryFocusedSubtree: 今回のクエリに関連するメモリだけの部分木（"Memory focus"）。
// - createAutoMemoryTreeSnapshot: 木 + 目次 + 内容ハッシュ（revision）をまとめたスナップショット。
// 主な呼び出し元: packages/core/src/memory/recall.ts（createAutoMemoryTreeSnapshot /
// renderAutoMemoryFocusedSubtree）、packages/core/src/core/client.ts（メモリ想起結果の注入）、
// packages/core/src/memory/search-memory.ts。
// 【補足】プロンプト内の中国語文字列（"摘要：" など）は LLM 向けの固定文言なので変更しない。
import {
  AUTO_MEMORY_SCOPES,
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_UNCATEGORIZED,
  type AutoMemoryScope,
  type AutoMemoryTreeCategoryKey,
  type AutoMemoryType,
} from './types.js';
import {
  MAX_USAGE_SCENARIO_CHARS,
  sanitizeAutoMemoryPromptField,
  type MemorySourceStatus,
  type ScannedAutoMemoryDocument,
} from './structured-scan.js';
import { createHash } from 'node:crypto';

// 【補足】OVERVIEW_CHAR_BUDGET は部分木（focused subtree）の、ROUTER_CHAR_BUDGET は
// 全体目次（global router）の文字数上限。プロンプトがコンテキストウィンドウを圧迫しないための上限。
const OVERVIEW_CHAR_BUDGET = 6_000;
export const ROUTER_CHAR_BUDGET = 6_000;
// Headroom kept for the truncation notice line so the rendered router stays
// within ROUTER_CHAR_BUDGET after the notice is appended.
// 切り詰め通知行（"… N more memories not shown"）を後から追加しても
// 目次全体が ROUTER_CHAR_BUDGET に収まるよう、その分の余白を確保しておく。
const ROUTER_TRUNCATION_RESERVE = 96;
// 【補足】カテゴリごとに集計して表示するキーワードの最大数。
const CATEGORY_KEYWORD_LIMIT = 12;
const SCOPE_ORDER: readonly AutoMemoryScope[] = AUTO_MEMORY_SCOPES;
const CATEGORY_ORDER: readonly AutoMemoryTreeCategoryKey[] = [
  ...AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_UNCATEGORIZED,
];
// 【補足】木の葉 = 1 つのメモリファイル。memoryRef は "scope:相対パス"
// 形式の参照 ID（toAutoMemoryRef で生成）で、LLM が search_memory などで指定する際の識別子になる。
export interface AutoMemoryTreeLeaf {
  memoryRef: string;
  scope: AutoMemoryScope;
  type: AutoMemoryType;
  category: AutoMemoryTreeCategoryKey;
  title: string;
  description: string;
  keywords: string[];
  usageScenarios: string[];
  mtimeMs: number;
}

// 【補足】カテゴリ節点。total は葉の数、keywords は配下の葉から出現頻度順に集計した
// 上位キーワード、hiddenKeywordCount は上限超過で表示しなかったキーワード数。
export interface AutoMemoryTreeCategoryNode {
  category: AutoMemoryTreeCategoryKey;
  total: number;
  leaves: AutoMemoryTreeLeaf[];
  keywords: string[];
  hiddenKeywordCount: number;
}

export interface AutoMemoryTree {
  categories: AutoMemoryTreeCategoryNode[];
}

// 【補足】revision は木の内容（葉のメタデータ + sourceStatus）の SHA-256。
// 内容が変わったかどうかの判定（目次を再注入すべきか等）に使われる【推測】。
export interface AutoMemoryTreeSnapshot {
  revision: string;
  tree: AutoMemoryTree;
  routerPrompt: string;
  sourceStatus: MemorySourceStatus;
}

interface RenderAutoMemoryFocusedSubtreeResult {
  prompt: string;
  displayed: number;
  omitted: number;
}

// 【補足】メモリ文書の参照 ID を作る。Windows のパス区切り "\" を "/" に正規化し、
// 各セグメントを URL エンコードしてから "scope:path" の形にする（例: "project:feedback/a%20b.md"）。
export function toAutoMemoryRef(doc: ScannedAutoMemoryDocument): string {
  const normalizedPath =
    process.platform === 'win32'
      ? doc.relativePath.replaceAll('\\', '/')
      : doc.relativePath;
  const encodedPath = normalizedPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${doc.scope}:${encodedPath}`;
}

function sanitizeList(values: readonly string[], maxChars: number): string[] {
  return values
    .map((value) => sanitizeAutoMemoryPromptField(value, maxChars))
    .filter(Boolean);
}

// 【補足】スキャン済み文書を葉に変換する。title/description/keywords などを
// プロンプト注入用にサニタイズ（長さ制限・不正文字除去）し、description と同一の
// usageScenario は重複表示しないよう除外する。
function toAutoMemoryTreeLeaf(
  doc: ScannedAutoMemoryDocument,
): AutoMemoryTreeLeaf {
  const ref = toAutoMemoryRef(doc);
  const description = sanitizeAutoMemoryPromptField(doc.description, 512);
  // The scenario side is sanitized twice (once by the parser's usage_scenarios
  // fallback, once by sanitizeList below); sanitize the comparison side the
  // same number of times or the dedup misses when the 64-char cut lands on
  // whitespace (the second pass trims what the first left behind).
  //
  // 日本語
  // シナリオ側は 2 回サニタイズされている（パーサーの usage_scenarios フォールバックで 1 回、
  // 下の sanitizeList で 1 回）。比較側も同じ回数サニタイズしないと、64 文字の切り詰め位置が
  // 空白に当たったときに重複除去が漏れる（2 回目の処理が 1 回目で残った空白を trim するため）。
  const descriptionAsScenario = sanitizeAutoMemoryPromptField(
    sanitizeAutoMemoryPromptField(doc.description, MAX_USAGE_SCENARIO_CHARS),
    MAX_USAGE_SCENARIO_CHARS,
  ).toLocaleLowerCase('en-US');
  return {
    memoryRef: ref,
    scope: doc.scope,
    type: doc.type,
    category: doc.category,
    title: sanitizeAutoMemoryPromptField(doc.title, 256),
    description,
    keywords: sanitizeList(doc.keywords, 64),
    usageScenarios: sanitizeList(doc.usageScenarios, 64).filter(
      (scenario) =>
        scenario.toLocaleLowerCase('en-US') !== descriptionAsScenario,
    ),
    mtimeMs: doc.mtimeMs,
  };
}

// 【補足】並び順用のインデックス。未知の値（indexOf が -1）は末尾扱いにする。
function categoryIndex(category: AutoMemoryTreeCategoryKey): number {
  const index = CATEGORY_ORDER.indexOf(category);
  return index === -1 ? CATEGORY_ORDER.length : index;
}

function scopeIndex(scope: AutoMemoryScope): number {
  const index = SCOPE_ORDER.indexOf(scope);
  return index === -1 ? SCOPE_ORDER.length : index;
}

// 【補足】葉のソート: スコープ順 → memoryRef の辞書順。`||` は左辺が 0（同順位）の
// ときだけ右辺を評価するので、Java の Comparator.thenComparing に相当する。
function sortLeaves(a: AutoMemoryTreeLeaf, b: AutoMemoryTreeLeaf): number {
  return (
    scopeIndex(a.scope) - scopeIndex(b.scope) ||
    a.memoryRef.localeCompare(b.memoryRef)
  );
}

// 【補足】複数の葉のキーワードを大文字小文字を無視して集計し、
// 「出現した葉の数が多い順 → 初出順」で上位 limit 件を返す。
// 同じ葉の中での重複は seen で 1 回に数える。表示値は最初に現れた表記を使う。
function aggregateKeywords(
  leaves: readonly AutoMemoryTreeLeaf[],
  limit: number,
): { keywords: string[]; hiddenKeywordCount: number } {
  const stats = new Map<
    string,
    { value: string; count: number; first: number }
  >();
  let first = 0;
  for (const leaf of leaves) {
    const seen = new Set<string>();
    for (const keyword of leaf.keywords) {
      const normalized = keyword.toLocaleLowerCase('en-US');
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      const existing = stats.get(normalized);
      if (existing) {
        existing.count += 1;
      } else {
        stats.set(normalized, { value: keyword, count: 1, first });
        first += 1;
      }
    }
  }
  const sorted = [...stats.values()].sort(
    (a, b) => b.count - a.count || a.first - b.first,
  );
  return {
    keywords: sorted.slice(0, limit).map((item) => item.value),
    hiddenKeywordCount: Math.max(0, sorted.length - limit),
  };
}

// 【補足】文書群をカテゴリごとにグループ化して木を作る。
// 手順: 1) 各文書を葉に変換しカテゴリ別 Map に追加 2) カテゴリ内の葉をソート
// 3) キーワード集計 4) カテゴリを CATEGORY_ORDER の順に並べる。
export function buildAutoMemoryTree(
  docs: readonly ScannedAutoMemoryDocument[],
): AutoMemoryTree {
  const groups = new Map<AutoMemoryTreeCategoryKey, AutoMemoryTreeLeaf[]>();
  for (const doc of docs) {
    const leaf = toAutoMemoryTreeLeaf(doc);
    const leaves = groups.get(leaf.category) ?? [];
    leaves.push(leaf);
    groups.set(leaf.category, leaves);
  }

  return {
    categories: [...groups.entries()]
      .map(([category, leaves]) => {
        const sortedLeaves = [...leaves].sort(sortLeaves);
        const { keywords, hiddenKeywordCount } = aggregateKeywords(
          sortedLeaves,
          CATEGORY_KEYWORD_LIMIT,
        );
        return {
          category,
          total: sortedLeaves.length,
          leaves: sortedLeaves,
          keywords,
          hiddenKeywordCount,
        };
      })
      .sort((a, b) => categoryIndex(a.category) - categoryIndex(b.category)),
  };
}

// 【補足】sourceStatus の配列を決定的な順序にソートしたコピーを返す。
// JSON.stringify → ハッシュで revision を作るため、配列順の揺れでハッシュが変わらないようにする。
function stableSourceStatus(sourceStatus: MemorySourceStatus): object {
  return {
    requestedScopes: [...sourceStatus.requestedScopes].sort(),
    searchedScopes: [...sourceStatus.searchedScopes].sort(),
    unavailableScopes: [...sourceStatus.unavailableScopes].sort((a, b) =>
      `${a.scope}:${a.reason}`.localeCompare(`${b.scope}:${b.reason}`),
    ),
    complete: sourceStatus.complete,
    incompleteScopes: [...sourceStatus.incompleteScopes].sort((a, b) =>
      `${a.scope}:${a.reason}`.localeCompare(`${b.scope}:${b.reason}`),
    ),
  };
}

// 【補足】木・目次プロンプト・revision をまとめて作る。
// revision の計算対象から mtimeMs を外しているので、ファイルの更新時刻だけ変わっても
// メタデータが同じなら revision は変わらない。
// 呼び出し元: packages/core/src/memory/recall.ts。
export function createAutoMemoryTreeSnapshot(
  docs: readonly ScannedAutoMemoryDocument[],
  sourceStatus: MemorySourceStatus,
): AutoMemoryTreeSnapshot {
  const tree = buildAutoMemoryTree(docs);
  const revisionValue = {
    leaves: tree.categories.flatMap((category) =>
      category.leaves.map((leaf) => ({
        memoryRef: leaf.memoryRef,
        scope: leaf.scope,
        type: leaf.type,
        category: leaf.category,
        title: leaf.title,
        description: leaf.description,
        keywords: leaf.keywords,
        usageScenarios: leaf.usageScenarios,
      })),
    ),
    sourceStatus: stableSourceStatus(sourceStatus),
  };
  return {
    revision: createHash('sha256')
      .update(JSON.stringify(revisionValue))
      .digest('hex'),
    tree,
    routerPrompt: renderAutoMemoryGlobalRouter(tree, sourceStatus),
    sourceStatus,
  };
}

// 【補足】スキャンが不完全／一部スコープが利用不可だった場合に、
// 目次の先頭へ入れる警告行（Markdown の引用 "> "）を作る。LLM に「この目次は全量ではない」と伝える。
function sourceWarning(sourceStatus?: MemorySourceStatus): string[] {
  if (!sourceStatus) return [];
  const warnings: string[] = [];
  if (!sourceStatus.complete) {
    if (sourceStatus.incompleteScopes.length > 0) {
      // Name the recorded reason and counts (e.g. "project ref_collision
      // (2 discovered, 1 returned)"): every character here is charged
      // against the router leaf budget, so keep it to one line per scope.
      //
      // 日本語
      // 記録された理由と件数を明示する（例: "project ref_collision (2 discovered, 1 returned)"）。
      // ここの文字はすべて目次の葉に使える予算から差し引かれるため、スコープごとに 1 行に収める。
      warnings.push(
        `> Source incomplete: ${sourceStatus.incompleteScopes
          .map((item) =>
            item.discovered === undefined
              ? `${item.scope} ${item.reason}`
              : `${item.scope} ${item.reason} (${item.discovered} discovered, ${item.returned} returned)`,
          )
          .join('; ')}.`,
      );
    } else {
      warnings.push(
        `> Source incomplete: counts cover ${sourceStatus.searchedScopes.join(', ') || 'no'} successfully searched scope(s) only.`,
      );
    }
  }
  if (sourceStatus.unavailableScopes.length > 0) {
    warnings.push(
      `> Unavailable memory scope(s): ${sourceStatus.unavailableScopes
        .map((item) => `${item.scope}:${item.reason}`)
        .join(', ')}.`,
    );
  }
  return warnings;
}

// 【補足】部分木の 1 つの葉を tree コマンド風の罫線付きで描画する。
// bodyState:
// - 'present': 本文が既に現在のコンテキストにある → タイトル行のみ（"内容已在当前上下文"）
// - 'stale'  : 以前読んだ本文が古い → 再読込を促すマーク付き
// - 'absent' : 未読 → 摘要（description）と適用場面（usageScenarios）も表示
// ユニオン型の文字列リテラル型 'absent' | 'present' | 'stale' は Java の enum に近い役割。
function renderFocusedLeafLines(
  leaf: AutoMemoryTreeLeaf,
  prefix: string,
  isLast: boolean,
  bodyState: 'absent' | 'present' | 'stale' = 'absent',
): string[] {
  const marker = isLast ? '└──' : '├──';
  if (bodyState === 'present') {
    return [
      `${prefix}${marker} [内容已在当前上下文] [${leaf.memoryRef}] ${leaf.title}`,
    ];
  }

  const state = bodyState === 'stale' ? '[内容已更新，需要重新读取] ' : '';
  const lines = [
    `${prefix}${marker} ${state}[${leaf.memoryRef}] ${leaf.title}`,
  ];
  const detailPrefix = `${prefix}${isLast ? '    ' : '│   '}`;
  if (leaf.description) {
    lines.push(`${detailPrefix}摘要：${leaf.description}`);
  }
  if (leaf.usageScenarios.length > 0) {
    lines.push(`${detailPrefix}适用：${leaf.usageScenarios.join('; ')}`);
  }
  return lines;
}

// 【補足】今回のターンで選ばれたメモリ（selectedDocs、関連度順）だけを部分木として描画する。
// - bodyPresentVersions: memoryRef → 既にコンテキストへ入っている本文の mtimeMs。
//   一致すれば 'present'、不一致なら 'stale' と判定する。
// - charBudget を超える場合は、末尾（関連度の低い側）から 1 件ずつ減らして再描画し、
//   収まった時点で返す。1 件も収まらなければ「N 件未表示」だけを返す。
// 戻り値の displayed/omitted は表示件数と省略件数。
// 呼び出し元: packages/core/src/memory/recall.ts、packages/core/src/core/client.ts。
export function renderAutoMemoryFocusedSubtree(
  selectedDocs: readonly ScannedAutoMemoryDocument[],
  options: {
    bodyPresentVersions?: ReadonlyMap<string, number>;
    charBudget?: number;
  } = {},
): RenderAutoMemoryFocusedSubtreeResult {
  if (selectedDocs.length === 0) {
    return { prompt: '', displayed: 0, omitted: 0 };
  }
  const bodyPresentVersions = options.bodyPresentVersions ?? new Map();
  const charBudget = options.charBudget ?? OVERVIEW_CHAR_BUDGET;

  // 【補足】カテゴリの並びは「そのカテゴリで最初に現れた文書の順位（firstRank）」順。
  // つまり関連度の高い文書を含むカテゴリが上に来る。
  const buildPrompt = (docsToRender: readonly ScannedAutoMemoryDocument[]) => {
    const grouped = new Map<
      AutoMemoryTreeCategoryKey,
      { firstRank: number; leaves: AutoMemoryTreeLeaf[] }
    >();
    docsToRender.forEach((doc, index) => {
      const leaf = toAutoMemoryTreeLeaf(doc);
      const group = grouped.get(leaf.category) ?? {
        firstRank: index,
        leaves: [],
      };
      group.leaves.push(leaf);
      grouped.set(leaf.category, group);
    });
    const groups = [...grouped.entries()]
      .map(([category, group]) => ({ category, ...group }))
      .sort((a, b) => a.firstRank - b.firstRank);
    const lines = [
      '## Memory focus for this turn',
      '',
      'The paths below are the query-relevant subtree for this turn. They add focus to the existing memory tree; they do not replace it.',
    ];
    for (const group of groups) {
      const { keywords } = aggregateKeywords(
        group.leaves,
        Number.POSITIVE_INFINITY,
      );
      const groupIsLast = group === groups.at(-1);
      const prefix = groupIsLast ? '    ' : '│   ';
      lines.push(`${groupIsLast ? '└──' : '├──'} ${group.category}`);
      if (keywords.length > 0) {
        lines.push(`${prefix}关键词：${keywords.join(', ')}`);
      }
      group.leaves.forEach((leaf, index) => {
        const presentVersion = bodyPresentVersions.get(leaf.memoryRef);
        const bodyState =
          presentVersion === undefined
            ? 'absent'
            : presentVersion === leaf.mtimeMs
              ? 'present'
              : 'stale';
        lines.push(
          ...renderFocusedLeafLines(
            leaf,
            prefix,
            index === group.leaves.length - 1,
            bodyState,
          ),
        );
      });
    }
    const omitted = selectedDocs.length - docsToRender.length;
    if (omitted > 0) lines.push('', `另 ${omitted} 条已选记忆未展示`);
    return lines.join('\n');
  };

  // 【補足】予算に収まるまで表示件数を 1 件ずつ減らす線形探索（件数は少ない前提）。
  for (let displayed = selectedDocs.length; displayed > 0; displayed -= 1) {
    const prompt = buildPrompt(selectedDocs.slice(0, displayed));
    if (prompt.length <= charBudget) {
      return {
        prompt,
        displayed,
        omitted: selectedDocs.length - displayed,
      };
    }
  }
  return {
    prompt: `## Memory focus for this turn\n\n另 ${selectedDocs.length} 条已选记忆未展示`,
    displayed: 0,
    omitted: selectedDocs.length,
  };
}

// 【補足】全メモリの目次（"Complete memory tree"）を描画する。LLM はこれを見て
// 関連する部分木へ辿るか、search_memory ツールで検索するかを決める（ルーター = 振り分け役）。
// 各葉は "[memoryRef] title" の 1 行のみ。ROUTER_CHAR_BUDGET を超える葉は省略し、
// 最後に省略件数と search_memory の利用を促す行を付ける。
function renderAutoMemoryGlobalRouter(
  tree: AutoMemoryTree,
  sourceStatus?: MemorySourceStatus,
): string {
  const header = [
    '## Complete memory tree',
    '',
    sourceStatus && !sourceStatus.complete
      ? 'This is the latest memory metadata tree (partially scanned). It replaces any older complete memory tree in the conversation. Use it to route into the focused subtree or search_memory when metadata is insufficient.'
      : 'This is the latest complete memory metadata tree. It replaces any older complete memory tree in the conversation. Use it to route into the focused subtree or search_memory when metadata is insufficient.',
    ...sourceWarning(sourceStatus),
    '',
  ];
  const lines = [...header];
  if (tree.categories.length === 0) {
    lines.push('No managed memory entries are currently visible.');
    return lines.join('\n');
  }
  // The scan feeding the router is deliberately uncapped (recall must see
  // every memory), so the size bound lives here in the render: leaves past
  // the budget stay fetchable through search_memory instead of inflating the
  // injected prompt without limit.
  //
  // 日本語
  // 目次の元になるスキャンは意図的に件数無制限にしている（想起処理はすべてのメモリを
  // 見る必要がある）。そのためサイズの上限はこの描画処理で設ける。予算を超えた葉は
  // 注入プロンプトを際限なく膨らませる代わりに、search_memory で取得できる状態のまま残す。
  let remaining =
    ROUTER_CHAR_BUDGET - header.join('\n').length - ROUTER_TRUNCATION_RESERVE;
  let omitted = 0;
  let firstVisibleCategory = true;
  tree.categories.forEach((category) => {
    // The category header line and its blank separator occupy the rendered
    // prompt too, so reserve them before charging leaves — otherwise a tree
    // spanning many categories exceeds ROUTER_CHAR_BUDGET by its header lines.
    //
    // 日本語
    // カテゴリ見出し行とその前の空行も描画結果の文字数に含まれるので、葉の分を差し引く前に
    // 先に確保しておく。そうしないと、多数のカテゴリにまたがる木では見出し行の分だけ
    // ROUTER_CHAR_BUDGET を超過してしまう。
    // 【補足】+1 は改行文字、2 つ目以降のカテゴリはさらに区切りの空行分 +1。
    // 葉が 1 つも入らないカテゴリは見出しごと出さず、予算（remaining）も消費しない。
    const categoryOverhead =
      category.category.length + 1 + (firstVisibleCategory ? 0 : 1);
    let categoryRemaining = remaining - categoryOverhead;
    const visibleLeaves: AutoMemoryTreeLeaf[] = [];
    for (const leaf of category.leaves) {
      const line = `├── [${leaf.memoryRef}] ${leaf.title}`;
      if (line.length + 1 > categoryRemaining) {
        omitted += 1;
        continue;
      }
      categoryRemaining -= line.length + 1;
      visibleLeaves.push(leaf);
    }
    if (visibleLeaves.length === 0) return;
    remaining = categoryRemaining;
    if (!firstVisibleCategory) lines.push('');
    firstVisibleCategory = false;
    lines.push(category.category);
    visibleLeaves.forEach((leaf, leafIndex) => {
      const marker = leafIndex === visibleLeaves.length - 1 ? '└──' : '├──';
      lines.push(`${marker} [${leaf.memoryRef}] ${leaf.title}`);
    });
  });
  if (omitted > 0) {
    lines.push(
      '',
      `… ${omitted} more ${omitted === 1 ? 'memory' : 'memories'} not shown — use search_memory to find them.`,
    );
  }
  return lines.join('\n');
}
