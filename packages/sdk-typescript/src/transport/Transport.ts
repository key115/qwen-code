/**
 * Transport interface for SDK-CLI communication
 *
 * The Transport abstraction enables communication between SDK and CLI via different mechanisms:
 * - ProcessTransport: Local subprocess via stdin/stdout (initial implementation)
 * - HttpTransport: Remote CLI via HTTP (future)
 * - WebSocketTransport: Remote CLI via WebSocket (future)
 *
 * 日本語
 * SDK と CLI の間の通信を抽象化するトランスポート（Transport）インターフェース。
 *
 * この抽象化により、SDK と CLI はさまざまな仕組みで通信できる:
 * - ProcessTransport: ローカルのサブプロセスと stdin/stdout で通信（最初の実装）
 * - HttpTransport: HTTP 経由でリモート CLI と通信（将来）
 * - WebSocketTransport: WebSocket 経由でリモート CLI と通信（将来）
 *
 * 【補足】このファイルの役割: SDK の query()（packages/sdk-typescript/src/query/）が CLI と
 * JSON 行メッセージをやり取りする際の窓口となるインターフェース。現在の実装は ProcessTransport.ts のみ。
 * 各メンバーの意味:
 *   - close(): 接続（子プロセス）を閉じる
 *   - waitForExit(): CLI の終了を待つ
 *   - write(message): CLI へ 1 メッセージ（JSON 文字列）を送る
 *   - readMessages(): CLI から届くメッセージを順に返す非同期ジェネレーター（for await で読む）
 *   - isReady: 書き込み可能な状態か
 *   - exitError: CLI が異常終了した場合のエラー（なければ null）
 */

export interface Transport {
  close(): Promise<void>;

  waitForExit(): Promise<void>;

  write(message: string): void;

  readMessages(): AsyncGenerator<unknown, void, unknown>;

  readonly isReady: boolean;

  readonly exitError: Error | null;
}
