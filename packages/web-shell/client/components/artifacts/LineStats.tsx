import type { TurnOutputFileChange } from './TurnOutputs';

// 【補足】このファイルの役割: 変更行数「+追加 -削除」の小さな表示部品と、その合計計算を提供する。
// 主な呼び出し元: ./ChangeOverviewPanel.tsx、./TurnOutputs.tsx、./ArtifactPanel.tsx。

// 【補足】追加・削除行数のどちらかが不明（undefined、例: バイナリや行数未取得）なら何も表示しない（null を返す）。

export function LineStats({
  additions,
  deletions,
  className,
  additionsClassName,
  deletionsClassName,
}: {
  additions: number | undefined;
  deletions: number | undefined;
  className: string;
  additionsClassName: string;
  deletionsClassName: string;
}) {
  if (additions === undefined || deletions === undefined) return null;
  return (
    <span className={className}>
      <span className={additionsClassName}>+{additions}</span>
      <span className={deletionsClassName}>-{deletions}</span>
    </span>
  );
}

// 【補足】ターン内の複数ファイル変更の行数を合計する。1 件でも行数不明があれば、誤った合計を
// 見せないよう undefined を返す（呼び出し側の LineStats は何も表示しない）。
export function sumLineStats(changes: readonly TurnOutputFileChange[]) {
  if (
    changes.some(
      (change) =>
        change.additions === undefined || change.deletions === undefined,
    )
  ) {
    return undefined;
  }
  return changes.reduce(
    (sum, change) => ({
      additions: sum.additions + (change.additions ?? 0),
      deletions: sum.deletions + (change.deletions ?? 0),
    }),
    { additions: 0, deletions: 0 },
  );
}
