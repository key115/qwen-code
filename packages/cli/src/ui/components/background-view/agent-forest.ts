/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * agent-forest — pure helpers for rendering nested sub-agents as a tree.
 *
 * Sub-agents may spawn sub-agents (bounded by `maxSubagentDepth`), and every
 * agent in the tree registers in the same flat `BackgroundTaskRegistry`. These
 * helpers turn that flat roster into a parent-grouped display order plus
 * per-row tree metadata, without assuming the full tree is visible: rows
 * appear and evict independently (terminal rows leave the LiveAgentPanel
 * after a few seconds, registries cap retained terminal entries), so every
 * function here treats a missing parent as a normal case, not an error.
 *
 * The reorder is a post-pass over an already-sorted list on purpose. The
 * surfaces sort differently (the dialog sorts active-then-terminal, the
 * panel renders oldest-first) and a tree can span those buckets — a running
 * parent with a just-completed child, or vice versa. Grouping children under
 * whichever position their parent already earned preserves each surface's
 * sort semantics for roots while keeping trees contiguous.
 *
 * 日本語
 * agent-forest — ネストしたサブエージェント（sub-agent）をツリー表示するための純粋ヘルパー群。
 *
 * サブエージェントはさらにサブエージェントを起動できる（深さは `maxSubagentDepth` で制限）。
 * ツリー内のすべてのエージェントは同じフラットな `BackgroundTaskRegistry` に登録される。
 * ここのヘルパーはそのフラットな一覧を「親ごとにまとめた表示順」と「行ごとのツリー情報」に
 * 変換する。ただしツリー全体が見えている前提は置かない。行はそれぞれ独立に現れたり消えたり
 * する（終了した行は数秒で LiveAgentPanel から消え、レジストリも保持する終了済みエントリ数に
 * 上限がある）ため、ここのどの関数も「親が見つからない」ことをエラーではなく通常ケースとして扱う。
 *
 * 並べ替えは、既にソート済みのリストに対する後処理（post-pass）として意図的に行っている。
 * 表示面（surface）ごとにソート方法が異なり（ダイアログは「実行中 → 終了済み」、パネルは
 * 古い順に描画）、1 つのツリーがそれらのグループをまたぐことがある（実行中の親と完了した直後の
 * 子、またはその逆）。子を「親が既に得た位置」の下にまとめることで、ルートについては各表示面の
 * ソート規則を保ちつつ、ツリーを連続した行として表示できる。
 */

// 【補足】このファイルの役割: サブエージェントの親子関係（parentAgentId）を使い、
// フラットなタスク一覧をツリー表示用に並べ替え・深さ計算・プレフィックス生成する純粋関数群。
// 主な利用箇所:
//   - packages/cli/src/ui/hooks/useBackgroundTaskView.ts（reorderChildrenUnderParents でダイアログの一覧を整列）
//   - packages/cli/src/ui/components/background-view/LiveAgentPanel.tsx（パネル行の表示順・グリフ・インデント）
//   - packages/cli/src/ui/components/background-view/BackgroundTasksDialog.tsx（ツリー情報・[blocking] 判定）
//   - packages/cli/src/ui/components/InputPrompt.tsx（panelDisplayOrder でキーボード選択の対象行を解決）
// React に依存しない純粋関数なので、単体テスト（agent-forest.test.ts）で直接検証されている。

import { ICON } from '../../constants.js';

/**
 * Minimal structural view of a task entry — satisfied by both `AgentTask`
 * (registry entries) and the CLI's `DialogEntry` union, so the helpers can
 * be shared without importing either type (and without a type cycle between
 * this module and the view-model hook).
 *
 * 日本語
 * タスクエントリの最小限の構造的な型。`AgentTask`（レジストリのエントリ）と CLI の
 * `DialogEntry` ユニオン型の両方がこれを満たすので、どちらの型も import せずに
 * （かつ、このモジュールとビューモデル用フックの間で型の循環参照を起こさずに）ヘルパーを共有できる。
 *
 * 【補足】TypeScript は構造的型付け（structural typing）なので、Java のように
 * `implements AgentForestNode` と宣言しなくても、同じプロパティを持つオブジェクトなら
 * この型として渡せる。kind が 'agent' 以外（shell, workflow など）のエントリも受け取る。
 */
export interface AgentForestNode {
  kind: string;
  agentId?: string;
  parentAgentId?: string | null;
  isBackgrounded?: boolean;
}

/** Per-agent tree metadata for row rendering. （行の描画に使う、エージェントごとのツリー情報） */
export interface AgentTreeInfo {
  /**
   * Structural depth among the *visible* entries (0 = rendered at root
   * level). An agent whose ancestors were evicted renders closer to the
   * root than its launch depth — the tree indents only what the user can
   * actually see, so connectors never dangle.
   *
   * 日本語
   * *表示中の* エントリ間での構造上の深さ（0 = ルートレベルに描画）。祖先が一覧から
   * 消えた（evict された）エージェントは、起動時の深さよりルート寄りに描画される。
   * ツリーはユーザーに実際に見えている分だけインデントするので、接続線が宙に浮かない。
   */
  visibleDepth: number;
  /**
   * True when the entry claims a parent (`parentAgentId` set) that is not
   * in the visible set — the row is promoted to root level and annotated
   * ("from <parent>") instead of indented under nothing.
   *
   * 日本語
   * エントリが親（`parentAgentId`）を持つと主張しているのに、その親が表示集合に無い場合に true。
   * その行は何も無いところにインデントするのではなく、ルートレベルに昇格させ
   * 「from <親>」という注記を付けて表示する。
   */
  orphaned: boolean;
}

// 【補足】型ガード（type guard）。戻り値の型 `e is T & { agentId: string }` により、
// true を返した後の呼び出し側では e.agentId が string（undefined ではない）として扱える。
// Java の instanceof 後のキャストを、コンパイラが自動で行ってくれるイメージ。
function isAgentNode<T extends AgentForestNode>(
  e: T,
): e is T & { agentId: string } {
  return e.kind === 'agent' && typeof e.agentId === 'string';
}

/**
 * Regroups agent entries so each agent renders directly beneath its parent
 * (depth-first), while every non-agent entry keeps its exact position: the
 * k-th agent slot in the input is filled by the k-th agent of the grouped
 * order. Agents whose parent is absent (top-level, evicted parent, or a
 * parent-cycle) keep their original relative order as roots; siblings keep
 * their original relative order under their parent.
 *
 * 日本語
 * 各エージェントが親の直下に描画されるよう（深さ優先で）エージェントのエントリを並べ直す。
 * エージェント以外のエントリは元の位置を正確に保つ。つまり入力の k 番目の「エージェント枠」に、
 * グループ化後の順序で k 番目のエージェントを入れる。親が存在しないエージェント（トップレベル、
 * 親が evict 済み、または親子関係の循環）はルートとして元の相対順序を保ち、兄弟同士も
 * 親の下で元の相対順序を保つ。
 *
 * 【補足】処理の流れ:
 *   1. agentId → エントリの Map（byId）を作る。
 *   2. 親が表示集合内にいるものは childrenOf[親ID] に、そうでないものは roots に振り分ける。
 *   3. 親子関係が 1 つも無ければ入力のコピーをそのまま返す（早期リターン）。
 *   4. roots から深さ優先探索（DFS）で ordered を作る。visited で二重訪問を防ぐ。
 *   5. 循環のため到達できなかったエージェントを入力順で末尾に追加（行を落とさない）。
 *   6. 入力配列を map し、エージェントの枠だけを ordered から順に埋め直す。
 * 例: [shell, A, B(親なし), C(親=A)] → [shell, A, C, B]
 */
export function reorderChildrenUnderParents<T extends AgentForestNode>(
  entries: readonly T[],
): T[] {
  const agents = entries.filter(isAgentNode);

  const byId = new Map<string, T>();
  for (const agent of agents) byId.set(agent.agentId, agent);

  const childrenOf = new Map<string, Array<T & { agentId: string }>>();
  const roots: Array<T & { agentId: string }> = [];
  for (const agent of agents) {
    const pid = agent.parentAgentId;
    if (pid != null && pid !== agent.agentId && byId.has(pid)) {
      const siblings = childrenOf.get(pid);
      if (siblings) siblings.push(agent);
      else childrenOf.set(pid, [agent]);
    } else {
      roots.push(agent);
    }
  }
  if (childrenOf.size === 0) return [...entries];

  const ordered: T[] = [];
  const visited = new Set<string>();
  const visit = (node: T & { agentId: string }) => {
    if (visited.has(node.agentId)) return;
    visited.add(node.agentId);
    ordered.push(node);
    for (const child of childrenOf.get(node.agentId) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  // Parent-cycles never reach a root; append the members in input order
  // rather than dropping rows.
  // 親子関係が循環しているエージェントはどのルートからも到達しないので、
  // 行を捨てずに入力順で末尾に追加する。
  for (const agent of agents) {
    if (!visited.has(agent.agentId)) {
      visited.add(agent.agentId);
      ordered.push(agent);
    }
  }

  let next = 0;
  return entries.map((e) => (isAgentNode(e) ? ordered[next++] : e));
}

/**
 * The LiveAgentPanel's row order: the snapshot arrives newest-first (the
 * dialog convention), the panel renders oldest-first, then groups each
 * nested agent under its parent. Shared with the composer's panel-focus
 * keyboard handler (InputPrompt), which resolves `livePanelSelectedIndex`
 * against this list — the two MUST use the same transform or Enter opens
 * the wrong agent's detail.
 *
 * 日本語
 * LiveAgentPanel の行順序。スナップショットは新しい順（ダイアログの慣例）で届くが、
 * パネルは古い順に描画し、その後ネストしたエージェントを親の下にまとめる。
 * コンポーザー（入力欄）のパネルフォーカス用キーボードハンドラ（InputPrompt）とも共有しており、
 * そちらは `livePanelSelectedIndex` をこのリストに対して解決する。両者は必ず同じ変換を
 * 使わなければならない。そうでないと Enter で別のエージェントの詳細が開いてしまう。
 */
export function panelDisplayOrder<T extends AgentForestNode>(
  visibleNewestFirst: readonly T[],
): T[] {
  return reorderChildrenUnderParents([...visibleNewestFirst].reverse());
}

/** How an ancestor walk ended — see {@link ancestorChain}. （祖先をたどる処理がどう終わったか。{@link ancestorChain} を参照） */
// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// 'root' | 'missing' | 'cycle' 以外の値はコンパイルエラーになる。
export type AncestorTermination = 'root' | 'missing' | 'cycle';

/**
 * Walks `node`'s parent chain through `lookup`, collecting the ancestors
 * that are actually present (immediate parent first). The walk stops —
 * without error, per the module contract — at a top-level ancestor
 * (`'root'`), at an evicted/unknown parent id (`'missing'`), or on a
 * repeated id (`'cycle'`). Single home of the eviction/cycle policy shared
 * by tree depth, the `[blocking]` verdict, and the detail-view breadcrumb.
 *
 * 日本語
 * `node` の親チェーンを `lookup` 経由でたどり、実際に存在する祖先を（直接の親から順に）集める。
 * モジュールの方針どおりエラーは出さず、次のいずれかで停止する: トップレベルの祖先に到達
 * （`'root'`）、evict 済み/不明な親 ID（`'missing'`）、同じ ID の再出現（`'cycle'`）。
 * ツリーの深さ、`[blocking]` 判定、詳細ビューのパンくずリスト（breadcrumb）で共有される
 * 「evict/循環の扱い」の唯一の実装箇所。
 *
 * 【補足】seen に自分自身の agentId を最初から入れておくことで、自分を親とする
 * 自己参照（A → A）や A → B → A のような循環も 'cycle' として検出できる。
 */
export function ancestorChain<T extends AgentForestNode>(
  node: AgentForestNode,
  lookup: (id: string) => T | undefined,
): { chain: T[]; terminatedBy: AncestorTermination } {
  const chain: T[] = [];
  const seen = new Set<string>(node.agentId != null ? [node.agentId] : []);
  let pid = node.parentAgentId;
  for (;;) {
    if (pid == null) return { chain, terminatedBy: 'root' };
    if (seen.has(pid)) return { chain, terminatedBy: 'cycle' };
    const parent = lookup(pid);
    if (!parent) return { chain, terminatedBy: 'missing' };
    seen.add(pid);
    chain.push(parent);
    pid = parent.parentAgentId;
  }
}

/**
 * Computes {@link AgentTreeInfo} for every agent entry in the visible set.
 * Depth is the length of the parent chain that is actually present.
 *
 * 日本語
 * 表示集合内のすべてのエージェントエントリについて {@link AgentTreeInfo} を計算する。
 * 深さは、実際に存在する親チェーンの長さ。
 *
 * 【補足】戻り値は agentId → AgentTreeInfo の Map。描画側（LiveAgentPanel /
 * BackgroundTasksDialog）が行ごとに引いて treeRowPrefix() に渡す。
 */
export function computeAgentTreeInfo(
  entries: readonly AgentForestNode[],
): Map<string, AgentTreeInfo> {
  const byId = new Map<string, AgentForestNode>();
  for (const e of entries) if (isAgentNode(e)) byId.set(e.agentId, e);

  const info = new Map<string, AgentTreeInfo>();
  for (const e of byId.values()) {
    const { chain, terminatedBy } = ancestorChain(e, (id) => byId.get(id));
    info.set(e.agentId!, {
      // Cycle members are appended flat at root level by
      // reorderChildrenUnderParents — mirror that here, otherwise the row
      // would indent under no rendered parent.
      // 循環のメンバーは reorderChildrenUnderParents でルートレベルにフラットに追加される。
      // ここでも同じ扱いにしないと、描画されていない親の下にインデントされてしまう。
      visibleDepth: terminatedBy === 'cycle' ? 0 : chain.length,
      // Orphaned = claims a parent but its IMMEDIATE parent is gone. A
      // deeper break (grandparent evicted) still renders indented under
      // the present parent, so only a zero-length 'missing' chain counts.
      // 孤児（orphaned）= 親を主張しているが「直接の」親が消えている状態。より深い位置での
      // 欠落（祖父母が evict 済み）は、存在する親の下にインデントして描画されるため、
      // 長さ 0 の 'missing' チェーンだけが孤児に該当する。
      orphaned: chain.length === 0 && terminatedBy === 'missing',
    });
  }
  return info;
}

/**
 * The agent ids whose cancellation would end the USER's current turn — a
 * foreground entry whose entire ancestor chain is foreground up to the
 * top-level session. A foreground child awaited by a *background* parent
 * blocks that parent, not the user, so it is not tagged; the dialog's
 * `[blocking]` warning exists solely to flag "cancelling this ends your
 * turn". When the chain cannot be proven (evicted ancestor, cycle), the
 * entry is not tagged — a missing warning is a milder failure than a wrong
 * one.
 *
 * 日本語
 * キャンセルすると「ユーザーの」現在のターンが終わってしまうエージェント ID の集合。
 * つまり、フォアグラウンドのエントリで、かつトップレベルのセッションまでの祖先チェーンが
 * すべてフォアグラウンドのもの。*バックグラウンド* の親に待たれているフォアグラウンドの子は、
 * ユーザーではなくその親をブロックしているだけなので対象外とする。ダイアログの `[blocking]`
 * 警告は「これをキャンセルするとあなたのターンが終わる」ことを示すためだけに存在する。
 * チェーンを証明できない場合（祖先が evict 済み、循環）は対象にしない。警告が出ないことの方が、
 * 誤った警告が出るよりも害が小さいため。
 *
 * 【補足】`isBackgrounded !== false` で continue しているので、undefined（不明）も
 * バックグラウンド扱いとしてスキップされる。明示的に false のものだけを対象にする安全側の判定。
 */
export function computeUserBlockingIds(
  entries: readonly AgentForestNode[],
): Set<string> {
  const byId = new Map<string, AgentForestNode>();
  for (const e of entries) if (isAgentNode(e)) byId.set(e.agentId, e);

  const blocking = new Set<string>();
  for (const e of byId.values()) {
    if (e.isBackgrounded !== false) continue;
    const { chain, terminatedBy } = ancestorChain(e, (id) => byId.get(id));
    if (
      terminatedBy === 'root' &&
      chain.every((ancestor) => ancestor.isBackgrounded === false)
    ) {
      blocking.add(e.agentId!);
    }
  }
  return blocking;
}

// ─── Row presentation shared by LiveAgentPanel and BackgroundTasksDialog ───
// ─── 以下は LiveAgentPanel と BackgroundTasksDialog が共有する行表示用ヘルパー ───

// Indent per nesting level, clamped so deep trees don't starve the
// description column on narrow terminals; the detail dialog's level badge
// carries the exact depth beyond the clamp.
//
// 日本語
// ネスト 1 段あたりのインデント。深いツリーで狭いターミナルの説明列が潰れないよう上限
// （TREE_INDENT_MAX_LEVELS 段）で打ち止めにする。上限を超えた正確な深さは、
// 詳細ダイアログのレベルバッジで表示される。
export const TREE_INDENT_PER_LEVEL = '    ';
export const TREE_INDENT_MAX_LEVELS = 3;

/**
 * The tree gutter rendered before a row's status glyph: indent by visible
 * depth plus a `↳` marker on any row spawned by another agent. The marker
 * is kept even for orphans (parent already evicted, depth back at 0) so
 * "this was a nested agent" stays legible.
 *
 * 日本語
 * 行のステータスグリフの前に描画するツリー用の余白（gutter）。表示上の深さ分インデントし、
 * 他のエージェントから起動された行には `↳` マーカーを付ける。孤児（親が既に evict され
 * 深さが 0 に戻った行）でもマーカーは残し、「これはネストしたエージェントだった」ことが
 * 読み取れるようにする。
 *
 * 【補足】`tree?.visibleDepth ?? 0` は、tree が undefined なら 0 を使うという意味
 * （`?.` はオプショナルチェーン、`??` は null/undefined のときだけ右辺を使う演算子）。
 */
export function treeRowPrefix(
  entry: AgentForestNode,
  tree: AgentTreeInfo | undefined,
): string {
  const indent = TREE_INDENT_PER_LEVEL.repeat(
    Math.min(tree?.visibleDepth ?? 0, TREE_INDENT_MAX_LEVELS),
  );
  const marker = entry.parentAgentId != null ? '↳ ' : '';
  return `${indent}${marker}`;
}

/**
 * Status → glyph vocabulary shared by the panel rows and the detail view's
 * Sub-agents roster: `○` for active slots (running keeps the list visually
 * uniform), distinct marks for terminal states, `⏸` for paused.
 *
 * 日本語
 * ステータス → グリフ（記号）の対応表。パネルの行と詳細ビューの Sub-agents 一覧で共有する。
 * 実行中の枠には `○`（running でも同じ記号にして一覧の見た目を揃える）、終了状態には
 * それぞれ別の記号、一時停止（paused）には `⏸` を使う。
 */
export function statusGlyph(status: string): string {
  switch (status) {
    case 'running':
      return ICON.CIRCLE_EMPTY;
    case 'paused':
      return '⏸';
    case 'completed':
      return '✔';
    case 'failed':
    case 'cancelled':
      return '✖';
    default:
      return ICON.CIRCLE_EMPTY;
  }
}
