// 【補足】このファイルの役割: サイドバーのワークスペース表示順を扱う純粋関数群。
// - readWorkspaceOrder / writeWorkspaceOrder: localStorage への順序（cwd 配列）の読み書き
//   （デーモンがサーバー保存に対応していない場合のフォールバック）
// - orderWorkspaces: 保存済み順序をワークスペース一覧に適用する
// - moveWorkspace / reorderWorkspace: 上下移動・ドラッグ＆ドロップ後の新しい順序を計算する
// 主な呼び出し元: sidebar/useWorkspaceOrder.ts、sidebar/WebShellSidebar.tsx。
const STORAGE_PREFIX = 'qwen.web-shell.sidebar.workspace-order:';

// 【補足】JSON.parse の結果など信頼できない値（unknown 型）を検証し、空でない文字列だけを
// 重複なく元の順で残す。unknown は Java の Object に近いが、使う前に型の絞り込みが必須。
function normalizeOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const order: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    order.push(entry);
  }
  return order;
}

export function readWorkspaceOrder(scope: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const stored = window.localStorage.getItem(`${STORAGE_PREFIX}${scope}`);
    if (stored === null) return [];
    return normalizeOrder(JSON.parse(stored));
  } catch {
    return [];
  }
}

export function writeWorkspaceOrder(
  scope: string,
  cwds: readonly string[],
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${scope}`,
      JSON.stringify(normalizeOrder(cwds)),
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // プライベートブラウズや埋め込み（iframe 等）の環境では localStorage が使えないことがある。
  }
}

/**
 * Applies a stored cwd order. Known entries sort by their stored rank; entries
 * the order does not mention (a workspace added since it was written) keep
 * their incoming relative order after them, so a new workspace appends.
 *
 * 日本語
 * 保存済みの cwd 順序を適用する。順序に含まれるワークスペースは保存された順位で並べ、
 * 順序に含まれないもの（順序の保存後に追加されたワークスペース）は元の相対順を保ったまま
 * その後ろに置く。つまり新しいワークスペースは末尾に追加される。
 * 【補足】`T extends { cwd: string }` はジェネリクスの上限境界（Java の `<T extends X>` 相当）。
 * TypeScript は構造的型付けなので、cwd プロパティを持つ任意のオブジェクトを受け取れる。
 * 末尾の `!` は非 null アサーション（ranked の要素は必ず rank に存在するため）。
 */
export function orderWorkspaces<T extends { cwd: string }>(
  workspaces: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0) return [...workspaces];
  const rank = new Map(order.map((cwd, index) => [cwd, index]));
  const ranked: T[] = [];
  const unranked: T[] = [];
  for (const workspace of workspaces) {
    if (rank.has(workspace.cwd)) ranked.push(workspace);
    else unranked.push(workspace);
  }
  ranked.sort((left, right) => rank.get(left.cwd)! - rank.get(right.cwd)!);
  return [...ranked, ...unranked];
}

/** Swaps `cwd` with its neighbour; `undefined` when the move is out of range. （`cwd` を隣の要素と入れ替える。範囲外への移動なら `undefined` を返す。direction は -1=上、1=下） */
export function moveWorkspace(
  orderedCwds: readonly string[],
  cwd: string,
  direction: -1 | 1,
): string[] | undefined {
  const index = orderedCwds.indexOf(cwd);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= orderedCwds.length) return undefined;
  const next = [...orderedCwds];
  next[index] = orderedCwds[target]!;
  next[target] = orderedCwds[index]!;
  return next;
}

// 【補足】ドラッグ＆ドロップ用。cwd を一旦取り除き、targetCwd の前（after=false）または
// 後ろ（after=true）へ挿入した新しい配列を返す。同一要素や未知の cwd なら undefined（変更なし）。
export function reorderWorkspace(
  orderedCwds: readonly string[],
  cwd: string,
  targetCwd: string,
  after: boolean,
): string[] | undefined {
  if (
    cwd === targetCwd ||
    !orderedCwds.includes(cwd) ||
    !orderedCwds.includes(targetCwd)
  ) {
    return undefined;
  }
  const next = orderedCwds.filter((entry) => entry !== cwd);
  next.splice(next.indexOf(targetCwd) + (after ? 1 : 0), 0, cwd);
  return next;
}
