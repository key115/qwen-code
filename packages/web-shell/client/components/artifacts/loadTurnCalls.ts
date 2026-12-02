// 【補足】このファイルの役割: 「ある 1 ターン（ユーザー発話 1 回とそれに続くエージェントの処理）で
// 実行されたツール呼び出し一覧」を daemon（バックグラウンドで動く qwen-code サーバー）から取得し、
// 表示用の行データ（TrajectoryToolRow）に変換する。TurnCallsPanel.tsx から呼ばれ、
// client.getSessionToolCalls() の結果を渡される。ネスト（サブエージェント内のツール呼び出し等）の
// 深さ計算 toolCallDepths() も TurnCallsPanel.tsx から直接使われる。
import type {
  DaemonSessionToolCalls,
  DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type { TrajectoryToolRow } from '../../trajectory/types';

// 【補足】処理手順:
// 1. readCalls()（daemon API 呼び出しを包んだ関数）を await して保存済みイベント列を得る。
//    応答の turnId が要求した recordId と違えば、別ターンのデータなのでエラーにする。
// 2. projectTrajectoryWindow → buildTrajectory でイベント列を「軌跡（trajectory）」の行に組み立てる。
// 3. sourceRecordIds に recordId を含む user ブロック（そのターンの起点となったユーザー発話）を探す。
// 4. 同じ turnIndex に属する tool 行だけを抽出する。バックグラウンドターン（backgroundTurn）由来の
//    ツール呼び出しは、選択したターンの実行ではないため除外する。
// 5. 親子関係から深さ（depth）を計算して各行に付与する（UI のインデント表示用）。
// readCalls を関数で受け取るのはテストで差し替えやすくするため【推測】。
export async function loadTurnCalls(
  readCalls: () => Promise<DaemonSessionToolCalls>,
  recordId: string,
): Promise<TrajectoryToolRow[]> {
  const result = await readCalls();
  if (result.turnId !== recordId)
    throw new Error('Tool calls belong to another turn');
  const trajectory = buildTrajectory(projectTrajectoryWindow(result.events));
  const user = trajectory.rows.find(
    (row) =>
      'block' in row &&
      row.block.kind === 'user' &&
      row.block.sourceRecordIds?.includes(recordId),
  );
  if (!user) throw new Error('Turn not found in tool calls response');
  // 【補足】`(row): row is TrajectoryToolRow =>` はユーザー定義型ガード。true を返した要素は
  // TrajectoryToolRow 型として扱われるので、filter の結果の型が絞り込まれる（Java のキャスト不要版）。
  const rows = trajectory.rows.filter(
    (row): row is TrajectoryToolRow =>
      row.kind === 'tool' &&
      row.turnIndex === user.turnIndex &&
      !row.block.backgroundTurn,
  );
  const depths = toolCallDepths(rows.map((row) => row.block));
  return rows.map((row) => ({
    ...row,
    depth: depths.get(row.block.toolCallId) ?? 0,
  }));
}

// 【補足】各ツール呼び出しの「入れ子の深さ」を toolCallId → 深さ の Map で返す。
// 親の辿り方は 2 通り: parentToolCallId（親ツール呼び出しの ID）を優先し、無ければ parentBlockId
// （親トランスクリプトブロックの ID）を使う。親が一覧に存在しない場合はそこで止まる（深さ 0 扱い）。
// 循環参照（seen で検出）や異常に深いチェーンで無限ループしないよう、深さは最大 8 で打ち切る。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（Null 合体演算子）。
export function toolCallDepths(
  blocks: readonly DaemonToolTranscriptBlock[],
): Map<string, number> {
  const byCallId = new Map(blocks.map((block) => [block.toolCallId, block]));
  const byBlockId = new Map(blocks.map((block) => [block.id, block]));
  return new Map(
    blocks.map((block) => {
      const seen = new Set([block.toolCallId]);
      let current = block;
      let depth = 0;
      while (depth < 8) {
        const parent =
          (current.parentToolCallId
            ? byCallId.get(current.parentToolCallId)
            : undefined) ??
          (current.parentBlockId
            ? byBlockId.get(current.parentBlockId)
            : undefined);
        if (!parent || seen.has(parent.toolCallId)) break;
        seen.add(parent.toolCallId);
        depth += 1;
        current = parent;
      }
      return [block.toolCallId, depth];
    }),
  );
}
