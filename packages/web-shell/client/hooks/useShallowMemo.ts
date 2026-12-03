// 【補足】このファイルの役割: 「中身が同じなら前回と同じ参照（オブジェクト/配列の同一性）を返す」React フック群。
// React の memo / useMemo / useEffect の依存配列は参照比較（===）なので、毎回新しいオブジェクトや配列を
// 作り直すと中身が同じでも再描画・再実行が起きる。それを避けるために参照を安定化させる。
// 主な呼び出し元: client/App.tsx（useShallowMemo(allowedApprovalModesProp)、useShallowMemo(rawPendingApproval)、
// useStableArray(floatingTodosState.todos, ...) など）。
import { useRef } from 'react';

// 【補足】浅い比較（shallow equal）。a と b が同一参照、または
// - 配列なら長さと各要素が === で等しい
// - オブジェクトならキー数が同じで、各値が === で等しい（値が配列の場合のみ 1 段だけ要素比較する）
// ときに true。ネストしたオブジェクトの中身までは比較しない。

function shallowEqual<T>(a: T, b: T): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => v === (b as unknown[])[i]);
  }

  const keysA = Object.keys(a);
  const objB = b as Record<string, unknown>;
  const objA = a as Record<string, unknown>;
  if (keysA.length !== Object.keys(objB).length) return false;
  return keysA.every((k) => {
    const va = objA[k];
    const vb = objB[k];
    if (va === vb) return true;
    if (Array.isArray(va) && Array.isArray(vb)) {
      return va.length === vb.length && va.every((v, i) => v === vb[i]);
    }
    return false;
  });
}

// 【補足】前回の値と浅い比較で等しければ前回の参照を返し、違えば新しい値に置き換えて返す。
// useRef は再描画をまたいで値を保持する入れ物（Java のフィールドに近い）で、書き換えても再描画は起きない。
// レンダー中に ref を更新しているが、同じ入力なら同じ結果になる冪等な処理なので問題にならない。
export function useShallowMemo<T>(value: T): T {
  const ref = useRef(value);
  if (!shallowEqual(ref.current, value)) {
    ref.current = value;
  }
  return ref.current;
}

// 【補足】配列の要素を keyFn で得たキー（ID など）で比較し、長さと全キーが前回と同じなら前回の配列参照を返す。
// 注意: キーが同じなら要素の中身（例: todo の状態）が変わっていても古い配列が返る。
// 呼び出し側はその前提（キーが変わらない限り同一視してよい）を満たす値に対して使う
// （client/components/messages/PlanExecutionView.tsx のコメントも参照）。
export function useStableArray<T>(items: T[], keyFn: (item: T) => string): T[] {
  const ref = useRef(items);
  if (items.length !== ref.current.length) {
    ref.current = items;
    return items;
  }
  const changed = items.some(
    (item, i) => keyFn(item) !== keyFn(ref.current[i]),
  );
  if (changed) {
    ref.current = items;
  }
  return ref.current;
}
