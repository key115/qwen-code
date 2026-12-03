/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 添付ファイルのチャンク分割アップロード（daemon と交渉して行う方式）が
// 失敗したことを表す専用エラー。DaemonClient.ts のアップロード処理が元のエラーを cause に包んで投げる。
// 呼び出し側はこの型を見て「インライン（本文埋め込み）で送り直す」フォールバックをしてはいけないと判断できる。
import { DaemonHttpError } from './DaemonHttpError.js';

/** A negotiated chunk upload failed; callers must not replay it as inline content. （交渉済みのチャンクアップロードが失敗した。呼び出し側はこれをインライン内容として再送してはならない） */
export class DaemonAttachmentUploadError extends Error {
  readonly status: number | undefined;
  readonly httpStatus: number | undefined;
  readonly body: unknown;

  // 【補足】cause が DaemonHttpError なら HTTP ステータスと応答本文を引き継ぐ。
  // super(..., { cause }) は ES2022 の Error cause 機能で、元の例外を保持する（Java の例外チェーンに相当）。
  constructor(cause: unknown) {
    super(
      `Attachment upload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = 'DaemonAttachmentUploadError';
    this.httpStatus =
      cause instanceof DaemonHttpError ? cause.status : undefined;
    // An expired upload ID is not the legacy endpoint's unsupported-route 404.
    // 期限切れのアップロード ID による 404 は、旧エンドポイントの「未対応ルート」の 404 とは別物である。
    // 【補足】そのため status には 404 を入れない（undefined にする）。呼び出し側が status === 404 を
    // 「サーバーが新方式に未対応 → 旧方式へフォールバック」と誤解しないようにするため。生の値は httpStatus に残る。
    this.status = this.httpStatus === 404 ? undefined : this.httpStatus;
    this.body = cause instanceof DaemonHttpError ? cause.body : undefined;
  }
}
