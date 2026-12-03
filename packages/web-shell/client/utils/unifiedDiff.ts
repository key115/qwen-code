// Cap the LCS table's memory: `dp` allocates (n+1) * (m+1) numbers, so an
// asymmetric edit (small n+m but large n*m) can still balloon into an
// enormous 2D array here. Callers that need a size gate on the raw payload
// (chars / total lines) apply their own before calling in — this only guards
// the LCS itself from allocating unbounded memory.
//
// 日本語
// LCS（最長共通部分列）表のメモリ使用量に上限を設ける。`dp` は (n+1) * (m+1) 個の
// 数値を確保するため、n+m が小さくても n*m が大きい偏った編集（例: 1 行 → 5 万行）では
// 巨大な 2 次元配列になりうる。生データ（文字数・総行数）でのサイズ制限が必要な呼び出し側は
// 呼ぶ前に自前で判定すること。ここで守るのは LCS 計算自体の無制限なメモリ確保だけ。
//
// 【補足】このファイルの役割: Web Shell（ブラウザ UI）で「ファイル変更の差分表示」を作るユーティリティ。
// - buildUnifiedDiff(): 旧テキストと新テキストから行単位の簡易 unified diff 文字列を生成する
//   （components/messages/ToolApproval.tsx・ToolGroup.tsx がツール承認/結果表示で使う）。
// - parseUnifiedDiff(): unified diff 文字列を行ごとの型付きデータ（追加/削除/文脈/ヘッダー）と
//   +/- 件数に変換する（components/messages/tools/DiffView.tsx や
//   components/artifacts/turnOutputSelectors.ts が使う）。
// git diff のような `@@ -a,b +c,d @@` ハンクヘッダー付き形式と、ヘッダー無しの簡易形式の両方を扱う。
const MAX_DIFF_PRODUCT = 250_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  // A trailing newline terminates the last line rather than starting an empty
  // one. Counting the segment after it inflates the +/- badge — a one-line new
  // file rendered as `+2/-0` with a phantom blank row — and the file bodies
  // `permissionUtils` sends always end with '\n'.
  // 末尾の改行は「最後の行の終端」であって、空の新しい行の始まりではない。
  // その後ろの空セグメントを数えると +/- バッジが水増しされる（1 行だけの新規ファイルが
  // 幽霊の空行付きで `+2/-0` と表示される）。`permissionUtils` が送るファイル本文は常に '\n' で終わる。
  return lines.length > 1 && lines[lines.length - 1] === ''
    ? lines.slice(0, -1)
    : lines;
}

// 【補足】旧テキスト → 新テキストの行単位差分を、各行に接頭辞
// ' '（変更なし）/ '+'（追加）/ '-'（削除）を付けた文字列で返す。ハンクヘッダー（@@）は付けない。
// アルゴリズム: 古典的な LCS 動的計画法（O(n*m) 時間・メモリ）。
//   1. dp[i][j] = 旧の先頭 i 行と新の先頭 j 行の LCS 長、を表で埋める。
//   2. 表の右下 (n, m) から左上へ逆にたどり、一致行は ' '、それ以外は '+' か '-' を積む。
//   3. 逆順に積んだので最後に reverse() する。
export function buildUnifiedDiff(oldText: string, newText: string): string {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  const n = oldLines.length;
  const m = newLines.length;

  // 【補足】表が大きすぎる場合は LCS を諦め、「旧を全削除 + 新を全追加」という粗い差分で代用する。
  // 空行は `-`/`+` だけにして末尾空白を作らない。
  if (n * m > MAX_DIFF_PRODUCT) {
    const removed = oldLines.map((l) => (l ? `-${l}` : '-'));
    const added = newLines.map((l) => (l ? `+${l}` : '+'));
    return [...removed, ...added].join('\n');
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    Array(m + 1).fill(0),
  );
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] =
        oldLines[i - 1] === newLines[j - 1]
          ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }

  // 【補足】バックトラック。同じ長さなら '+' を先に積む（逆順なので結果では '-' が '+' より前に並ぶ）。
  const result: string[] = [];
  let i = n,
    j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push(` ${oldLines[i - 1]}`);
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push(`+${newLines[j - 1]}`);
      j--;
    } else {
      result.push(`-${oldLines[i - 1]}`);
      i--;
    }
  }

  return result.reverse().join('\n');
}

// 【補足】表示用に分解した diff の 1 行。type は TypeScript の文字列リテラルのユニオン型で、
// Java の enum に近い役割（ただし実体はただの文字列）。oldLine/newLine は旧/新ファイル上の行番号
// （追加行は newLine のみ、削除行は oldLine のみ、ヘッダーはどちらも無し）。
interface UnifiedDiffLine {
  type: 'add' | 'del' | 'context' | 'header';
  content: string;
  oldLine?: number;
  newLine?: number;
}

// 【補足】unified diff 文字列を UnifiedDiffLine[] と追加/削除件数に変換する。
// - ハンクヘッダー `@@ -旧開始,旧行数 +新開始,新行数 @@` があれば行番号を追跡し、各ハンクの
//   残り行数（oldRemaining/newRemaining）を消費しながら分類する。残数が尽きた後に来た
//   `+`/`-` 始まりの行（例: 次ファイルの `--- a/x` `+++ b/x` ヘッダー）は 'header' 扱いになり、
//   件数に数えられない。
// - ハンクヘッダーが 1 つも無い場合（buildUnifiedDiff の出力など）は接頭辞だけで分類し、
//   行番号は 0 起点の連番になる。
// - `\ No newline at end of file` のような `\` 始まりの行はヘッダー扱い。
export function parseUnifiedDiff(diff: string): {
  lines: UnifiedDiffLine[];
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  const lines: UnifiedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  const diffLines = diff.split('\n');
  const hasHunks = diffLines.some((line) => hunkHeader.test(line));

  for (const line of diffLines) {
    const match = line.match(hunkHeader);
    if (match) {
      // 【補足】行数（,b / ,d）が省略された場合は unified diff の仕様どおり 1 行とみなす。
      oldLine = parseInt(match[1], 10);
      oldRemaining = match[2] === undefined ? 1 : parseInt(match[2], 10);
      newLine = parseInt(match[3], 10);
      newRemaining = match[4] === undefined ? 1 : parseInt(match[4], 10);
      lines.push({ type: 'header', content: line });
    } else if (line.startsWith('\\')) {
      lines.push({ type: 'header', content: line });
    } else if ((!hasHunks || newRemaining > 0) && line.startsWith('+')) {
      additions++;
      lines.push({ type: 'add', content: line.slice(1), newLine });
      newLine++;
      if (hasHunks) newRemaining--;
    } else if ((!hasHunks || oldRemaining > 0) && line.startsWith('-')) {
      deletions++;
      lines.push({ type: 'del', content: line.slice(1), oldLine });
      oldLine++;
      if (hasHunks) oldRemaining--;
    } else if (
      (!hasHunks || (oldRemaining > 0 && newRemaining > 0)) &&
      line.startsWith(' ')
    ) {
      lines.push({
        type: 'context',
        content: line.slice(1),
        oldLine,
        newLine,
      });
      oldLine++;
      newLine++;
      if (hasHunks) {
        oldRemaining--;
        newRemaining--;
      }
    } else {
      lines.push({ type: 'header', content: line });
    }
  }

  return { lines, additions, deletions };
}
