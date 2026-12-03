import {
  isStandaloneSessionNotFoundError,
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonClient,
  type DaemonCapabilities,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ワークスペースの分割ビュー（split view。複数セッションを並べて表示する機能）に
// 開いてよいセッション ID だけを選別する。スタンドアロン（standalone）セッションは特定ワークスペースに
// 属さないため分割ビューには含めない。
// 呼び出し元: App.tsx の sanitizeSplitSessionIds（分割ビューを開く前に ID を検査する）。

/**
 * Outcome of classifying one session id for the workspace split view.
 *
 * - `standalone`: the id resolves in the standalone registry, so it is
 *   ineligible for a workspace split and is dropped silently.
 * - `workspace`: the id is provably absent from the standalone registry
 *   (404 `standalone_session_not_found`), so it belongs to the workspace and
 *   is kept.
 * - `failed`: classification could not complete (non-404 error). The id is
 *   dropped, but unlike the other two outcomes it is reported separately so
 *   the caller can surface the failure instead of opening a partial split
 *   silently.
 *
 * 日本語
 * ワークスペース分割ビューのために、1 つのセッション ID を分類した結果。
 *
 * - `standalone`: ID がスタンドアロン登録簿で見つかった。ワークスペース分割の対象外なので
 *   黙って除外する。
 * - `workspace`: ID がスタンドアロン登録簿に無いことが確定した（404 `standalone_session_not_found`）。
 *   よってワークスペースに属するので残す。
 * - `failed`: 分類を完了できなかった（404 以外のエラー）。ID は除外するが、他の 2 つと違って別枠で
 *   報告するので、呼び出し側は部分的な分割ビューを黙って開く代わりに失敗を表示できる。
 */
export type SplitSessionOutcome = 'standalone' | 'workspace' | 'failed';

// 【補足】分類結果のまとめ。kept = 分割ビューに残す ID、transientFailures = 一時的な失敗で
// 判定できなかった ID（呼び出し側がエラー表示に使う）。
export interface SplitSessionClassification {
  kept: string[];
  transientFailures: string[];
}

export type SplitSessionClassifier = (
  sessionId: string,
) => Promise<SplitSessionOutcome>;

// 【補足】セッション ID 群を分類し、ワークスペースに属するものだけを残す。
//   1. 空文字を除き、Set で重複を除去
//   2. 対象が無い、またはデーモンの機能情報（capabilities）が未取得なら何も残さない
//   3. デーモンがスタンドアロンセッション機能を持たないなら、スタンドアロンは存在し得ないので全部残す
//   4. それ以外は全 ID を並行に classify し（Promise.all）、結果ごとに振り分ける
// classify の既定実装は getStandaloneSession() を呼び、成功＝standalone、404＝workspace、
// その他のエラー＝failed とする。テストや App.tsx からは別の判定関数を注入できる（依存性注入）。
export async function keepWorkspaceSplitSessionIds(
  client: DaemonClient,
  capabilities: DaemonCapabilities | undefined,
  sessionIds: readonly string[],
  classify: SplitSessionClassifier = (sessionId) =>
    client.getStandaloneSession(sessionId).then(
      () => 'standalone',
      (error) =>
        (isStandaloneSessionNotFoundError(error)
          ? 'workspace'
          : 'failed') as SplitSessionOutcome,
    ),
): Promise<SplitSessionClassification> {
  const requested = Array.from(new Set(sessionIds.filter(Boolean)));
  if (requested.length === 0 || !capabilities) {
    return { kept: [], transientFailures: [] };
  }
  if (!capabilities.features?.includes(STANDALONE_SESSIONS_CAPABILITY)) {
    return { kept: requested, transientFailures: [] };
  }

  const outcomes = await Promise.all(requested.map((id) => classify(id)));
  const kept: string[] = [];
  const transientFailures: string[] = [];
  requested.forEach((id, index) => {
    if (outcomes[index] === 'workspace') kept.push(id);
    else if (outcomes[index] === 'failed') transientFailures.push(id);
  });
  return { kept, transientFailures };
}
