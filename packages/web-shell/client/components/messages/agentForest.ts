/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * agentForest — pure helpers for rendering nested sub-agents as a tree
 * in the tasks panel.
 *
 * Sub-agents may spawn sub-agents (bounded by `maxSubagentDepth`), and every
 * agent in the tree appears in the same flat tasks snapshot
 * (`DaemonSessionTasksStatus`, polled from `GET /session/:id/tasks`). These
 * helpers turn that flat roster into a parent-grouped display order plus
 * per-row tree metadata, without assuming the full tree is visible: entries
 * appear and leave the snapshot independently (foreground agents unregister
 * on completion, registries cap retained terminal entries), so every function
 * here treats a missing parent as a normal case, not an error.
 *
 * The reorder is a post-pass over an already-sorted list on purpose: the
 * panel sorts active-then-terminal, and a tree can span those buckets — a
 * running parent with a just-completed child, or vice versa. Grouping
 * children under whichever position their parent already earned preserves
 * the sort semantics for roots while keeping trees contiguous.
 *
 * Focused port of the TUI's helpers
 * (`packages/cli/src/ui/components/background-view/agent-forest.ts`); no
 * package importable from both surfaces exists, so the two files share
 * semantics via their collocated tests. Keep behavior changes in sync.
 *
 * 日本語
 * agentForest — タスクパネルで入れ子のサブエージェントをツリー表示するための純粋関数群。
 *
 * サブエージェントはさらにサブエージェントを起動できる（深さは `maxSubagentDepth` で制限）。
 * ツリー内のすべてのエージェントは、同じフラットなタスクのスナップショット
 * （`DaemonSessionTasksStatus`。`GET /session/:id/tasks` をポーリングして取得）に現れる。
 * これらの関数はそのフラットな一覧を、親ごとにまとめた表示順と行ごとのツリー情報に変換する。
 * ただしツリー全体が見えているとは仮定しない。エントリはそれぞれ独立にスナップショットへ
 * 出入りする（フォアグラウンドのエージェントは完了時に登録解除され、レジストリは保持する
 * 終了済みエントリ数に上限がある）ので、ここの関数はどれも「親が見当たらない」を
 * エラーではなく通常のケースとして扱う。
 *
 * 並べ替えをソート済みリストへの後処理にしているのは意図的である。パネルは
 * 「実行中 → 終了済み」の順にソートするが、1 つのツリーがその両グループにまたがることがある
 * （実行中の親と完了したばかりの子、またはその逆）。子を「親がすでに得た位置」の下に
 * まとめることで、ルートについてはソートの意味を保ちつつ、ツリーを連続して表示できる。
 *
 * TUI 側の関数（`packages/cli/src/ui/components/background-view/agent-forest.ts`）を
 * 必要な部分だけ移植したもの。両方から import できるパッケージが無いため、2 つのファイルは
 * それぞれのテストで同じ意味を共有している。挙動を変えるときは両方を揃えること。
 *
 * 【補足】主な呼び出し元: ./TasksStatusMessage.tsx（タスク状況カード）。
 * ソート後に reorderChildrenUnderParents()、行描画で computeAgentTreeInfo() / computeUserBlockingIds()、
 * インデント上限に TREE_INDENT_MAX_LEVELS を使う。
 */

/**
 * Minimal structural view of a task entry — satisfied by
 * `DaemonSessionTaskStatus` union members, so the helpers stay decoupled
 * from the SDK types. For agent tasks `id` IS the agent id (the daemon
 * serializer guarantees it), which is what `parentAgentId` references.
 *
 * 日本語
 * タスクエントリの最小限の構造的ビュー。`DaemonSessionTaskStatus` ユニオン型の各メンバーが
 * これを満たすので、関数群を SDK の型から切り離しておける。エージェントタスクでは `id` が
 * そのままエージェント ID であり（デーモンのシリアライザーが保証）、`parentAgentId` が参照するのはこれ。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、Java のように implements を
 * 宣言しなくても、必要なプロパティを持つ型なら代入可能になる。
 */
export interface AgentForestNode {
  kind: string;
  id?: string;
  parentAgentId?: string | null;
  isBackgrounded?: boolean;
}

/** Per-agent tree metadata for row rendering. （行描画用の、エージェントごとのツリー情報） */
export interface AgentTreeInfo {
  /**
   * Structural depth among the *visible* entries (0 = rendered at root
   * level). An agent whose ancestors left the snapshot renders closer to
   * the root than its launch depth — the tree indents only what the user
   * can actually see, so connectors never dangle.
   *
   * 日本語
   * *見えている* エントリの中での構造上の深さ（0 = ルート階層に描画）。祖先がスナップショットから
   * 消えたエージェントは、起動時の深さよりルート寄りに描画される。ツリーはユーザーに実際に
   * 見えるものだけをインデントするので、つなぎ線が宙に浮くことがない。
   */
  visibleDepth: number;
  /**
   * True when the entry claims a parent (`parentAgentId` set) that is not
   * in the visible set — the row is promoted to root level and annotated
   * ("from <parent>") instead of indented under nothing.
   *
   * 日本語
   * エントリが親を持つと主張している（`parentAgentId` がある）のに、その親が見えている集合に
   * 無い場合に true。その行は何も無いところの下にインデントする代わりに、ルート階層へ
   * 昇格させ「from <parent>」と注記する。
   */
  orphaned: boolean;
}

// Indent clamp shared with the row renderer: deep trees stop indenting past
// this level so the label column survives narrow panels; the detail view's
// level line carries the exact depth beyond the clamp.
//
// 日本語
// 行描画側と共有するインデントの上限。深いツリーはこの階層を超えるとそれ以上インデントしないので、
// 狭いパネルでもラベル列がつぶれない。上限を超えた正確な深さは詳細ビューの階層行に表示される。
export const TREE_INDENT_MAX_LEVELS = 3;

// 【補足】型ガード（type guard）関数。戻り値の型 `e is T & { id: string }` により、
// true を返した分岐では e の id が string（undefined でない）と TypeScript に認識される。
// Java の instanceof による自動キャスト（パターンマッチ）に近い。
function isAgentNode<T extends AgentForestNode>(e: T): e is T & { id: string } {
  return e.kind === 'agent' && typeof e.id === 'string';
}

/**
 * Regroups agent entries so each agent renders directly beneath its parent
 * (depth-first), while every non-agent entry keeps its exact position: the
 * k-th agent slot in the input is filled by the k-th agent of the grouped
 * order. Agents whose parent is absent (top-level, departed parent, or a
 * parent-cycle) keep their original relative order as roots; siblings keep
 * their original relative order under their parent.
 *
 * 日本語
 * エージェントのエントリを並べ直し、各エージェントが親の直下に描画されるようにする（深さ優先）。
 * 一方、エージェント以外のエントリは位置をそのまま保つ。入力の k 番目のエージェント枠には、
 * 並べ直した順序の k 番目のエージェントが入る。親がいないエージェント（最上位、親が去った、
 * 親子関係が循環している）は元の相対順のままルートとして並び、兄弟同士も親の下で元の相対順を保つ。
 *
 * 【補足】処理手順:
 * 1. エージェントだけを抽出し、ID → エントリの Map を作る。
 * 2. 親が自分以外で、かつ見えている集合にいれば childrenOf に、そうでなければ roots に入れる。
 *    （`pid != null` は null と undefined の両方を除外する JS の慣用句）
 * 3. 親子関係が 1 つも無ければ元の配列のコピーをそのまま返す（早期終了）。
 * 4. 各ルートから深さ優先で訪問し ordered に積む。visited で同じノードの二重訪問を防ぐ。
 * 5. 循環に含まれ、どのルートからも到達しなかったエージェントを入力順で末尾に追加する。
 * 6. 入力配列のエージェント位置を ordered の順に差し替える（非エージェントは位置不変）。
 * 例: [A, shell, B(parent=C), C] → エージェント順 [A, C, B] → [A, shell, C, B]。
 */
export function reorderChildrenUnderParents<T extends AgentForestNode>(
  entries: readonly T[],
): T[] {
  const agents = entries.filter(isAgentNode);

  const byId = new Map<string, T>();
  for (const agent of agents) byId.set(agent.id, agent);

  const childrenOf = new Map<string, Array<T & { id: string }>>();
  const roots: Array<T & { id: string }> = [];
  for (const agent of agents) {
    const pid = agent.parentAgentId;
    if (pid != null && pid !== agent.id && byId.has(pid)) {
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
  const visit = (node: T & { id: string }) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push(node);
    for (const child of childrenOf.get(node.id) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  // Parent-cycles never reach a root; append the members in input order
  // rather than dropping rows.
  // 親子関係の循環はどのルートにも到達しない。行を落とすのではなく、そのメンバーを入力順で末尾に追加する。
  for (const agent of agents) {
    if (!visited.has(agent.id)) {
      visited.add(agent.id);
      ordered.push(agent);
    }
  }

  let next = 0;
  return entries.map((e) => (isAgentNode(e) ? ordered[next++] : e));
}

/** How an ancestor walk ended — see {@link ancestorChain}. （祖先たどりがどう終わったか。{@link ancestorChain} 参照） */
// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、実行時は単なる文字列。
export type AncestorTermination = 'root' | 'missing' | 'cycle';

/**
 * Walks `node`'s parent chain through `lookup`, collecting the ancestors
 * that are actually present (immediate parent first). The walk stops —
 * without error, per the module contract — at a top-level ancestor
 * (`'root'`), at a departed/unknown parent id (`'missing'`), or on a
 * repeated id (`'cycle'`). Single home of the eviction/cycle policy shared
 * by tree depth and the `[blocking]` verdict.
 *
 * 日本語
 * `lookup` を使って `node` の親チェーンをたどり、実際に存在する祖先を集める（直接の親が先頭）。
 * たどりは（モジュールの約束どおりエラーにせず）次のいずれかで止まる: 最上位の祖先に達した
 * （`'root'`）、去った/不明な親 ID に当たった（`'missing'`）、同じ ID が再び現れた（`'cycle'`）。
 * ツリーの深さ計算と `[blocking]` 判定で共有する「消えた祖先・循環」の扱いを一箇所にまとめたもの。
 *
 * 【補足】`for (;;)` は無限ループで、各 return が終了条件。seen には自分自身の ID も最初から入れるので、
 * 自分を親に指す自己循環も 'cycle' として検出できる。
 */
export function ancestorChain<T extends AgentForestNode>(
  node: AgentForestNode,
  lookup: (id: string) => T | undefined,
): { chain: T[]; terminatedBy: AncestorTermination } {
  const chain: T[] = [];
  const seen = new Set<string>(node.id != null ? [node.id] : []);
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
 * 見えている集合内のすべてのエージェントエントリについて {@link AgentTreeInfo} を計算する。
 * 深さは、実際に存在する親チェーンの長さ。
 * 【補足】戻り値はエージェント ID → ツリー情報の Map。`e.id!` の `!` は非 null アサーション
 * （byId にはエージェントノード＝id ありだけが入っているため安全）。
 */
export function computeAgentTreeInfo(
  entries: readonly AgentForestNode[],
): Map<string, AgentTreeInfo> {
  const byId = new Map<string, AgentForestNode>();
  for (const e of entries) if (isAgentNode(e)) byId.set(e.id, e);

  const info = new Map<string, AgentTreeInfo>();
  for (const e of byId.values()) {
    const { chain, terminatedBy } = ancestorChain(e, (id) => byId.get(id));
    info.set(e.id!, {
      // Cycle members are appended flat at root level by
      // reorderChildrenUnderParents — mirror that here, otherwise the row
      // would indent under no rendered parent.
      // 循環のメンバーは reorderChildrenUnderParents によってルート階層にフラットに追加される。
      // ここでもそれに合わせる。そうしないと、描画されていない親の下にインデントされてしまう。
      visibleDepth: terminatedBy === 'cycle' ? 0 : chain.length,
      // Orphaned = claims a parent but its IMMEDIATE parent is gone. A
      // deeper break (grandparent departed) still renders indented under
      // the present parent, so only a zero-length 'missing' chain counts.
      // 孤児（orphaned）= 親を持つと主張しているのに、その「直接の」親がいない状態。
      // もっと上で途切れている場合（祖父母が去った）は、存在する親の下にインデントして描画されるので、
      // 長さ 0 の 'missing' チェーンだけを孤児とみなす。
      orphaned: chain.length === 0 && terminatedBy === 'missing',
    });
  }
  return info;
}

/**
 * The agent ids whose cancellation would end the USER's current turn — a
 * foreground entry whose entire ancestor chain is foreground up to the
 * top-level session. A foreground child awaited by a *background* parent
 * blocks that parent, not the user, so it is not tagged; the `[blocking]`
 * warning exists solely to flag "cancelling this ends your turn". When the
 * chain cannot be proven (departed ancestor, cycle), the entry is not
 * tagged — a missing warning is a milder failure than a wrong one.
 *
 * 日本語
 * キャンセルするとユーザーの現在のターンが終わってしまうエージェントの ID 集合を返す。
 * 該当するのは、自身がフォアグラウンドで、最上位セッションまでの祖先チェーン全体も
 * フォアグラウンドであるエントリ。*バックグラウンド* の親に待たれているフォアグラウンドの子は、
 * ユーザーではなくその親をブロックしているだけなので印を付けない。`[blocking]` 警告は
 * 「これをキャンセルするとあなたのターンが終わる」ことを知らせるためだけにある。
 * チェーンを証明できない場合（祖先が去った、循環）は印を付けない。警告が出ないほうが、
 * 間違った警告が出るより害が小さいため。
 *
 * 【補足】`isBackgrounded !== false` で判定しているので、値が undefined（不明）のものも
 * フォアグラウンドとはみなさない（保守的な判定）。結果は ./TasksStatusMessage.tsx の行描画で使われる。
 */
export function computeUserBlockingIds(
  entries: readonly AgentForestNode[],
): Set<string> {
  const byId = new Map<string, AgentForestNode>();
  for (const e of entries) if (isAgentNode(e)) byId.set(e.id, e);

  const blocking = new Set<string>();
  for (const e of byId.values()) {
    if (e.isBackgrounded !== false) continue;
    const { chain, terminatedBy } = ancestorChain(e, (id) => byId.get(id));
    if (
      terminatedBy === 'root' &&
      chain.every((ancestor) => ancestor.isBackgrounded === false)
    ) {
      blocking.add(e.id!);
    }
  }
  return blocking;
}
