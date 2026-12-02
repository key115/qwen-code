/**
 * QQ Bot QR-code login flow.
 *
 * Delegates to @tencent-connect/qqbot-connector for the actual QR-code
 * handshake, then returns the obtained credentials.
 *
 * 日本語
 * QQ Bot の QR コードログインの流れ。
 *
 * 実際の QR コードによるハンドシェイクは @tencent-connect/qqbot-connector に委譲し、
 * 得られた資格情報を返す。
 */

// 【補足】このファイルの役割: QQ Bot の appId/appSecret を QR コードスキャンで取得する 2 つの入口を提供する。
// - qrCodeLogin(): CLI（`qwen channel start` 等）用。コンソールに QR を表示し、スキャン完了を await で待つ。
//   packages/channels/qqbot/src/QQChannel.ts の fetchToken() から、資格情報が無いときに呼ばれる。
// - startQrLogin(): Web 管理画面用。コンソールに出さず、コールバックで QR の URL や結果を通知する。
//   index.ts の plugin.management.qrLogin.start として登録され、
//   packages/cli/src/serve/channel-qr-login.ts（ChannelQrLoginRegistry）から呼ばれる。

import { qrConnect, startQrConnect } from '@tencent-connect/qqbot-connector';
import type { ChannelQrLoginHandlers } from '@qwen-code/channel-base';

// 【補足】QR ログインで得られる QQ Bot の資格情報。appId がアプリ ID、appSecret がトークン取得用の秘密鍵。
export interface QQCredentials {
  appId: string;
  appSecret: string;
}

/**
 * Drive the same handshake without touching the console, so a browser can
 * render the QR payload. The connector keeps the bind key in its own closure
 * and decrypts the secret here, so `appSecret` never reaches the client.
 *
 * 日本語
 * コンソールに触れずに同じハンドシェイクを駆動し、ブラウザが QR のペイロードを描画できるようにする。
 * コネクター（connector）は bind key を自身のクロージャ内に保持し、ここで秘密情報を復号するので、
 * `appSecret` がクライアント（ブラウザ）に届くことはない。
 *
 * 【補足】引数 handlers はログインの進捗通知先（QR 表示・期限切れ・成功・失敗）、signal は
 * 中断シグナル（AbortSignal。ユーザーのキャンセルやタイムアウトで abort される）。
 * 戻り値はハンドシェイクを後始末する関数（dispose）。成功時のキー名が connector 側の `appId` から
 * channel-base 側の `appID`（大文字 D）に変換されている点に注意（QQ チャネル設定のキー名に合わせている）。
 */
export function startQrLogin(
  handlers: ChannelQrLoginHandlers,
  signal: AbortSignal,
): () => void {
  return startQrConnect(
    {
      onSuccess: (credentials) => {
        // 【補足】`creds?.appId` はオプショナルチェーン。creds が undefined でも例外にならず undefined を返す
        // （Java の null チェックを短く書いたもの）。どちらかが欠けていれば失敗として通知する。
        const creds = credentials[0];
        if (!creds?.appId || !creds?.appSecret) {
          handlers.onFailure(
            new Error('QR login failed: no credentials returned'),
          );
          return;
        }
        handlers.onSuccess({ appID: creds.appId, appSecret: creds.appSecret });
      },
      onFailure: (error) => handlers.onFailure(error),
      onQrDisplayed: (url) => handlers.onQrCode(url),
      onQrExpired: () => handlers.onExpired(),
    },
    { displayQrCodeToConsole: false, signal, source: 'qwen-code' },
  );
}

/**
 * Launch QR-code login and wait for the user to scan with QQ.
 * Returns the obtained appId and appSecret.
 *
 * 日本語
 * QR コードログインを開始し、ユーザーが QQ でスキャンするのを待つ。
 * 取得した appId と appSecret を返す。
 */
export async function qrCodeLogin(): Promise<QQCredentials> {
  // In practice qrConnect() always returns a non-empty array — verified by
  // removing appID from config and running `qwen channel start`, which
  // correctly triggers QR login and returns valid credentials. The defensive
  // destructuring + null-guard below is a robustness patch against unexpected
  // external-library behaviour, not a response to an observed failure.
  //
  // 日本語
  // 実際には qrConnect() は常に空でない配列を返す — 設定から appID を削除して
  // `qwen channel start` を実行すると、正しく QR ログインが起動し有効な資格情報が返ることで確認済み。
  // 下の防御的な分割代入と null ガードは、外部ライブラリの想定外の挙動に対する堅牢化パッチであり、
  // 実際に観測された失敗への対応ではない。
  const results = await qrConnect();
  const creds = results[0];
  if (!creds?.appId || !creds?.appSecret) {
    throw new Error('QR login failed: no credentials returned');
  }
  return { appId: creds.appId, appSecret: creds.appSecret };
}
