// 【補足】このファイルの役割: デーモンセッション関連のエラーを分類する判定関数をまとめる。
// エラーはメッセージ文字列や name で判定するしかない（サーバー/SDK 側の型を import しないため）。
// 呼び出し元: daemon/session/actions.ts、components/artifacts/ContextUsagePanel.tsx・TokenUsagePanel.tsx など。

// 【補足】「セッションが接続されていない」エラーか。メッセージ末尾一致で判定するのは、
// 先頭に操作名などの接頭辞が付いた形で投げられることがあるため【推測】。
export function isSessionDisconnectedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.endsWith('Daemon session is not connected')
  );
}

// Transient read failures both usage panels must swallow: a disconnected
// session, a closed transport, or a plain network blip.
// （訳）使用量パネル 2 つ（ContextUsagePanel / TokenUsagePanel）が握りつぶすべき一時的な読み取り失敗:
// セッション未接続、トランスポート切断、または単なるネットワークの瞬断。
// 【補足】これらはエラー表示せず次回のポーリングで自然に回復させたい。正規表現の各語は
// ブラウザごとの fetch 失敗メッセージ（Node: "fetch failed"、Chrome: "Failed to fetch"、
// Firefox: "NetworkError…"、Safari: "Load failed"）に対応する。
export function isTransientSessionReadError(error: unknown): boolean {
  return (
    isSessionDisconnectedError(error) ||
    (error instanceof Error &&
      (error.name === 'DaemonTransportClosedError' ||
        /(?:fetch failed|failed to fetch|networkerror|load failed)/i.test(
          error.message,
        )))
  );
}
