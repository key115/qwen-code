import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { isShellResultDisplay } from '../../../utils/shell-result-display';
import type { ACPToolCall } from '../../../adapters/types';
import { isActiveToolStatus } from '../toolFormatting';
import { useI18n } from '../../../i18n';

// 【補足】このファイルの役割: ツール呼び出しの「詳細」（引数 args と生出力 rawOutput）を
// 必要になった時点で遅延取得（lazy load）する仕組み。
// - managed（マネージドエージェント）セッションでは、一覧取得時に args / rawOutput を省いた軽量な
//   ツール呼び出しが届くことがある。ユーザーがツールを展開したときだけサーバーへ詳細を取りに行く。
// - 取得関数は ToolDetailsContext で注入される。Provider を置いているのは
//   managed/ManagedSessionsPage.tsx と managed/ManagedChildSessionView.tsx。
//   Provider が無い通常セッションでは load が undefined になり、何も取得しない。
// - 利用側: messages/ToolGroup.tsx、messages/ToolApproval.tsx など。

// 【補足】詳細取得関数の型。callId のツール呼び出しについて args と rawOutput を返す。
// signal（AbortSignal）は、コンポーネントが閉じられた・対象が変わった場合に通信を中断するためのもの。
// `Pick<T, K>` は型 T からプロパティ K だけを取り出した型を作るユーティリティ型。
export type ToolDetailsLoader = (
  callId: string,
  signal: AbortSignal,
) => Promise<Pick<ACPToolCall, 'args' | 'rawOutput'>>;

// 【補足】既定値 undefined の React コンテキスト。Provider で取得関数を配った範囲でのみ遅延取得が有効になる。
export const ToolDetailsContext = createContext<ToolDetailsLoader | undefined>(
  undefined,
);

// 【補足】ツール呼び出し 1 件について、展開時（expanded=true）に不足している詳細を取得し、
// 元の tool に取得結果をマージしたものと、ロード中フラグを返すフック。
// 取得条件: 取得関数がある && 展開中 && 実行中でない（完了・失敗済み）&& args か rawOutput が欠けている。
export function useToolDetails(tool: ACPToolCall, expanded: boolean) {
  const load = useContext(ToolDetailsContext);
  // 【補足】取得結果を「どの load / callId / status / revision に対する結果か」という識別情報と一緒に
  // 保持する。下の current の判定で識別情報が現在の値と一致しない古い結果は捨てる
  // （別ツールの結果や、ステータス・リビジョンが変わる前の結果を誤って表示しないため）。
  const [loaded, setLoaded] = useState<{
    load: ToolDetailsLoader;
    callId: string;
    status: ACPToolCall['status'];
    revision?: number;
    details?: Pick<ACPToolCall, 'args' | 'rawOutput'>;
  }>();
  const {
    callId,
    status,
    args,
    rawOutput,
    toolDetailsRevision: revision,
  } = tool;
  const needed =
    Boolean(load) &&
    expanded &&
    !isActiveToolStatus(status) &&
    (args === undefined || rawOutput === undefined);
  useEffect(() => {
    if (
      !load ||
      !expanded ||
      isActiveToolStatus(status) ||
      (args !== undefined && rawOutput !== undefined)
    )
      return;
    // 【補足】非同期取得の手順:
    // 1. AbortController を作り、effect の後始末（cleanup、return した関数）で abort() する
    //    → 依存値が変わったりアンマウントされたりしたら、古いリクエスト結果を state に入れない
    // 2. 成功時は details 付き、失敗時は details 無しで識別情報だけ保存する
    //    （失敗時も「取得試行済み」となり loading が解除される。エラー表示はせず元の tool を表示する）
    // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
    const abort = new AbortController();
    const identity = { load, callId, status, revision };
    void load(callId, abort.signal)
      .then((details) => {
        if (!abort.signal.aborted) setLoaded({ ...identity, details });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoaded({ ...identity });
      });
    return () => abort.abort();
  }, [load, expanded, callId, status, args, rawOutput, revision]);
  const current =
    loaded &&
    loaded.load === load &&
    loaded.callId === callId &&
    loaded.status === status &&
    loaded.revision === revision
      ? loaded
      : undefined;
  // 【補足】マージ規則: args は元の値を優先し、無ければ取得結果を使う。rawOutput は取得結果が
  // シェルの最終結果（shell_result 形式）なら必ずそちらを優先する（元の rawOutput が実行中の
  // ライブ出力のまま残っている場合に、確定した結果で置き換えるため）。それ以外は元の値を優先。
  return {
    tool: current?.details
      ? {
          ...tool,
          args: args ?? current.details.args,
          rawOutput: isShellResultDisplay(current.details.rawOutput)
            ? current.details.rawOutput
            : (rawOutput ?? current.details.rawOutput),
        }
      : tool,
    loading: needed && current === undefined,
  };
}

// 【補足】useToolDetails のコンポーネント版。children は「詳細をマージ済みの tool を受け取って
// 描画内容を返す関数」（render props パターン）。ロード中は「読み込み中」表示を出す。
export function ToolDetails({
  tool,
  enabled,
  children,
}: {
  tool: ACPToolCall;
  enabled: boolean;
  children: (tool: ACPToolCall) => ReactNode;
}) {
  const { t } = useI18n();
  const detail = useToolDetails(tool, enabled);
  if (detail.loading) return <p role="status">{t('managed.loading')}</p>;
  return <>{children(detail.tool)}</>;
}
