// 【補足】このファイルの役割: デーモン（qwen serve）への WebSocket 再接続の待ち時間を決める、
// 回数上限付きのバックオフ（backoff）ポリシー。
// packages/live-host/src/main/daemon-connection.ts の LiveDaemonConnection が保持し、
// scheduleReconnect() で nextDelayMs() を呼んで次の再接続までの遅延を得る。接続確立（welcome 受信）
// などで reset() される。nextDelayMs() が undefined（上限到達）を返すと、daemon-connection.ts 側は
// 'daemon_reconnect_exhausted' エラーを公開し、30 秒後にポリシーをリセットして再試行する。
//
// 既定の遅延列は 250ms → 500ms → 1s → 2s → 4s → 8s → 10s → 10s の 8 回（指数バックオフ＋上限）。
// 各遅延には ±20% のジッター（jitter: ランダムなゆらぎ）を加え、複数クライアントの同時再接続を分散させる。
export class BoundedReconnectPolicy {
  private attempt = 0;

  constructor(
    private readonly delaysMs: readonly number[] = [
      250, 500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000,
    ],
    private readonly jitterFraction = 0.2,
    private readonly random: () => number = Math.random,
  ) {}

  // 【補足】次の待ち時間（ミリ秒）を返し、試行回数を 1 進める。遅延列を使い切ったら undefined。
  // ジッター計算: random() は [0,1) なので (random*2-1) は [-1,1)、それに base*0.2 を掛けて ±20% の幅にする。
  // random は引数で注入できるので、テストでは固定値を渡して決定的に検証できる。
  nextDelayMs(): number | undefined {
    const base = this.delaysMs[this.attempt];
    if (base === undefined) return undefined;
    this.attempt += 1;
    const jitter = base * this.jitterFraction * (this.random() * 2 - 1);
    return Math.max(0, Math.round(base + jitter));
  }

  reset(): void {
    this.attempt = 0;
  }

  // 【補足】`get` アクセサ。呼び出し側は policy.attemptsUsed とプロパティのように読める（Java の getter 相当）。
  get attemptsUsed(): number {
    return this.attempt;
  }
}
