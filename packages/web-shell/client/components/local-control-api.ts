/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ローカルコントロール（Local Control）」— 同一 LAN 内のスマートフォン等から
// QR コード経由でデーモン（qwen serve）に接続するためのペアリング機能 — の REST API クライアント。
// 主な呼び出し元:
//   - components/LocalControlQrButton.tsx（ヘッダーの QR ボタン。状態取得・QR 表示）
//   - components/messages/LocalControlSettingsCard.tsx（/workspace/local-control の取得・有効化・無効化）
// 実際の HTTP 送信は ../daemon/rest-request.ts の createDaemonRestRequest() に委ねる。
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../daemon/rest-request.js';

// 【補足】LAN 上で待ち受けに使える候補（ネットワークインターフェース名と IP アドレス）。
export interface LanCandidate {
  interfaceName: string;
  address: string;
}

// 【補足】デーモンが返すローカルコントロールの状態。active が有効/無効、url/qrText がペアリング用の
// URL と QR コード化する文字列、expiresInMs がその有効期限までの残りミリ秒。`?` 付きのフィールドは
// 省略可能（optional）で、未設定なら undefined になる（Java の null 許容フィールドに相当）。
export interface LocalControlStatus {
  active: boolean;
  url?: string;
  /**
   * Set when the daemon withheld the pairing URL from this response because
   * the request carried no credentials (#9106); the URL is printed to the
   * daemon terminal instead.
   *
   * 日本語
   * リクエストに認証情報が無かったため、デーモンがこのレスポンスからペアリング URL を
   * 伏せたときに設定される（#9106）。その場合 URL は代わりにデーモンの端末に表示される。
   */
  urlRedacted?: boolean;
  qrText?: string;
  expiresInMs?: number;
  interfaceName?: string;
  address?: string;
  sleepInhibited?: boolean;
  encrypted?: boolean;
  interfaces?: LanCandidate[];
  /**
   * The address the operator granted with `--local-control-address` when it
   * lies outside the automatic candidate list, present only while the host
   * still holds it. Never folded into `interfaces`: that list is the
   * automatic-candidate set other clients resolve against.
   *
   * 日本語
   * 運用者が `--local-control-address` で許可したアドレスが自動候補リストの外にある場合の、
   * そのアドレス。ホストがまだそのアドレスを保持している間だけ存在する。`interfaces` には
   * 決して混ぜない: あのリストは、他のクライアントが照合に使う「自動候補」の集合だからである。
   */
  explicitCandidate?: LanCandidate;
  /**
   * The address the operator granted with `--local-control-address`, reported
   * from the daemon's recorded grant rather than from live interface state.
   * Unlike `explicitCandidate` it survives the host temporarily losing the
   * address (VPN down, DHCP move) while the listener stays bound to it.
   *
   * 日本語
   * 運用者が `--local-control-address` で許可したアドレス。現在のインターフェース状態ではなく、
   * デーモンが記録した許可設定から報告される。`explicitCandidate` と違い、リスナーがその
   * アドレスにバインドされたままホストが一時的にアドレスを失った場合（VPN 切断、DHCP による
   * 変更）でも残る。
   */
  grantedAddress?: string;
}

// 【補足】HTTP エラー応答時に投げる例外。エラー本文（payload）と HTTP ステータスを保持し、
// 呼び出し側（LocalControlQrButton.tsx など）が 404 なら別の API にフォールバックする、といった
// 分岐に使う。`readonly payload?` はコンストラクタ引数をそのまま読み取り専用プロパティにする
// TypeScript の「パラメータプロパティ」構文（Java ならフィールド宣言＋代入を書く部分）。
export class LocalControlRequestError extends Error {
  constructor(
    message: string,
    readonly payload?: LocalControlStatus,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LocalControlRequestError';
  }
}

// 【補足】ローカルコントロール API を 1 回呼び出し、成功時は状態（LocalControlStatus）を返す。
// 処理の流れ:
//   1. token があれば Authorization: Bearer ヘッダーを付け、body があれば JSON として送る。
//   2. createDaemonRestRequest() で作った送信関数に path を渡して送信（10 秒でタイムアウト）。
//   3. 本文をテキストで読み、空なら {}、それ以外は JSON.parse する。
//      成功応答なのに JSON でなければ例外。エラー応答で JSON でない場合は payload を undefined のまま進む。
//   4. 失敗ステータスなら LocalControlRequestError を投げる（メッセージはサーバーの error → statusText → 既定文言の順）。
export async function requestLocalControl(
  baseUrl: string,
  token: string | undefined,
  method: 'GET' | 'POST',
  path: string,
  body?: object,
  client?: DaemonClient,
): Promise<LocalControlStatus> {
  const headers = new Headers(
    token ? { Authorization: `Bearer ${token}` } : undefined,
  );
  if (body) headers.set('Content-Type', 'application/json');
  const response = await createDaemonRestRequest(
    baseUrl,
    token,
    client,
  )(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    // A silently stalled socket must settle as an error so the caller's retry
    // path engages; 10 s stays under the QR popover's 15 s refresh horizon.
    // 黙って止まったソケットはエラーとして決着させ、呼び出し側のリトライ処理が働くようにする。
    // 10 秒は QR ポップオーバーの 15 秒の更新周期より短い。
    // 【補足】AbortSignal.timeout() は指定ミリ秒後に自動で中断（abort）される中断シグナル（AbortSignal）を作る。
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let payload: (LocalControlStatus & { error?: string }) | undefined;
  try {
    payload = (text ? JSON.parse(text) : {}) as LocalControlStatus & {
      error?: string;
    };
  } catch {
    if (response.ok) throw new Error('Invalid Local Control response');
  }
  if (!response.ok) {
    throw new LocalControlRequestError(
      payload?.error?.trim() ||
        response.statusText ||
        `Local Control request failed (${response.status})`,
      payload,
      response.status,
    );
  }
  // 【補足】`payload!` は非 null アサーション。response.ok の場合は JSON.parse が成功しているので必ず値がある。
  return payload!;
}
