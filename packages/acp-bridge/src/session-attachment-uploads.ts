/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション添付ファイル（画像など）を HTTP 経由で「チャンク分割アップロード」
// するときの、メモリ上のステージング（受信途中のバッファ管理）を担う。
// 流れ: create（バッファ確保・uploadId 発行）→ append（512 KiB 単位で順番に書き込み）→
// complete（commit コールバックで実際の保存処理へ渡す）/ cancel（破棄）。
// 主な利用者: packages/acp-bridge/src/sessionAttachments.ts の SessionAttachmentStore が
// `this.uploads` として 1 インスタンスを保持し、HTTP ルートは packages/cli/src/serve/routes/session.ts。
// 投げる SessionAttachmentUploadError の status は HTTP ステータスコードとして
// packages/cli/src/serve/server/error-response.ts で応答に変換される。

import { randomUUID } from 'node:crypto';
import type { SessionAttachmentReference } from './sessionAttachments.js';

// 【補足】各種上限値:
// - SESSION_ATTACHMENT_CHUNK_BYTES: 1 チャンクの最大サイズ（512 KiB。HTTP ルートのボディ上限にも使われる）
// - UPLOAD_LIFETIME_MS: アップロード（および完了後の受領記録）の有効期限 5 分
// - MAX_STAGED_BYTES: プロセス全体でメモリに確保できる受信バッファ合計 128 MiB
// - MAX_ACTIVE_UPLOADS / MAX_SESSION_UPLOADS: プロセス全体 / セッションごとの同時アップロード数
// - MAX_RECEIPTS: 完了済みアップロードの受領記録（同じ complete の再送を冪等にするため）の保持上限
export const SESSION_ATTACHMENT_CHUNK_BYTES = 512 * 1024;
const UPLOAD_LIFETIME_MS = 5 * 60 * 1000;
const MAX_STAGED_BYTES = 128 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS = 32;
const MAX_SESSION_UPLOADS = 8;
const MAX_RECEIPTS = 1024;

// 【補足】アップロード開始時にクライアントが申告するファイル情報。size は事前確保するバッファ長になる。
export interface SessionAttachmentUploadMetadata {
  name: string;
  mimeType: string;
  size: number;
}

// 【補足】HTTP ステータス（status）と機械可読なエラーコード（code）を持つ例外。
// コンストラクタ引数の `readonly status` はパラメータプロパティ（引数宣言だけでフィールド定義と代入を
// 同時に行う TypeScript 構文）。`{ cause }` は ES2022 の Error の原因チェーン（Java の initCause 相当）。
export class SessionAttachmentUploadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'SessionAttachmentUploadError';
  }
}

// 【補足】1 件のアップロードの内部状態。
// - owner: このアップロードを所有する SessionAttachmentUploads（モジュール共通の sweep から破棄を依頼するため）
// - clientId: 作成したクライアント。別クライアントからの操作は「見つからない」扱いにする
// - data: 事前確保した受信バッファ（完了・破棄時に undefined にして解放）
// - offset: 次に受け付けるバイト位置 / previousOffset: 直前に受け付けたチャンクの開始位置（再送判定用）
// - state: receiving（受信中）→ completing（保存処理中）→ completed / failed
// - completion: complete() の結果 Promise。二重 complete 時に同じ Promise を返して冪等にする
interface Upload {
  id: string;
  owner: SessionAttachmentUploads;
  clientId: string | undefined;
  metadata: SessionAttachmentUploadMetadata;
  data?: Buffer;
  offset: number;
  previousOffset: number;
  expiresAt: number;
  state: 'receiving' | 'completing' | 'completed' | 'failed';
  completion?: Promise<SessionAttachmentReference>;
}

// 【補足】以下はモジュールスコープ（プロセス全体で共有）の状態。セッションをまたいだ
// 全体上限（MAX_STAGED_BYTES / MAX_ACTIVE_UPLOADS）の会計と、期限切れ掃除に使う。
// receipts は完了済みアップロードを挿入順に保持し、MAX_RECEIPTS を超えたら古いものから捨てる。
const uploads = new Set<Upload>();
const receipts = new Set<Upload>();
let stagedBytes = 0;
let activeUploads = 0;
let sweepTimer: ReturnType<typeof setInterval> | undefined;

// 【補足】期限切れアップロードの掃除。保存処理中（completing）のものは期限切れでも消さない。
// 30 秒ごとのタイマーに加え、create/cancel/hasActiveUploads の冒頭でも呼ばれる。
function sweep(): void {
  const now = Date.now();
  for (const upload of uploads) {
    if (upload.state !== 'completing' && upload.expiresAt <= now) {
      upload.owner.discard(upload);
    }
  }
}

// 【補足】存在しない・期限切れ・他クライアント・クローズ済みをすべて同じ 404 で返す
// （存在の有無を他クライアントに漏らさないため、と推測【推測】）。
function notFound(): SessionAttachmentUploadError {
  return new SessionAttachmentUploadError(
    404,
    'attachment_upload_not_found',
    'Attachment upload is unavailable',
  );
}

// 【補足】1 セッション分のアップロード群を管理するクラス。records は uploadId → Upload、
// active はこのセッションで受信バッファを保持中の件数、closed はセッション終了後かどうか。
export class SessionAttachmentUploads {
  private readonly records = new Map<string, Upload>();
  private active = 0;
  private closed = false;

  // 【補足】受信中のアップロードがあるか。SessionAttachmentStore.hasRetirementHold() から呼ばれ、
  // true の間はセッション（ワークスペース）の退役を保留させる。
  hasActiveUploads(): boolean {
    sweep();
    return this.active > 0;
  }

  create(
    metadata: SessionAttachmentUploadMetadata,
    clientId?: string,
  ): { uploadId: string } {
    if (this.closed) throw notFound();
    sweep();
    // 【補足】セッション単位・プロセス全体の同時数、およびメモリ予約合計のいずれかが上限なら 429
    // （Too Many Requests）で「後で再試行」を促す。
    if (
      this.active >= MAX_SESSION_UPLOADS ||
      activeUploads >= MAX_ACTIVE_UPLOADS ||
      stagedBytes + metadata.size > MAX_STAGED_BYTES
    ) {
      throw new SessionAttachmentUploadError(
        429,
        'attachment_upload_capacity_exceeded',
        'Attachment upload capacity is exhausted; try again later',
      );
    }
    // 【補足】先に会計（予約）を加算してからバッファを確保する。巨大サイズ等で Buffer.alloc が
    // 失敗したら、加算した分を巻き戻してから例外を再送出する。
    stagedBytes += metadata.size;
    activeUploads++;
    this.active++;
    let data: Buffer;
    try {
      data = Buffer.alloc(metadata.size);
    } catch (error) {
      stagedBytes -= metadata.size;
      activeUploads--;
      this.active--;
      throw error;
    }
    const upload: Upload = {
      id: randomUUID(),
      owner: this,
      clientId,
      metadata: { ...metadata },
      data,
      offset: 0,
      previousOffset: -1,
      expiresAt: Date.now() + UPLOAD_LIFETIME_MS,
      state: 'receiving',
    };
    this.records.set(upload.id, upload);
    uploads.add(upload);
    // 【補足】掃除タイマーは最初のアップロードで起動する。unref() により、このタイマーだけが残っていても
    // Node.js プロセスの終了を妨げない。全アップロードが消えたら discard() でタイマーを止める。
    if (!sweepTimer) {
      sweepTimer = setInterval(sweep, 30_000);
      sweepTimer.unref();
    }
    return { uploadId: upload.id };
  }

  // 【補足】チャンクを 1 つ書き込み、次に期待するオフセットを返す。検証の順序:
  // 1. 受信中でなければ 409、2. オフセット/空データの形式が不正なら 400、
  // 3. チャンクが大きすぎる・ファイル末尾を超えるなら 413、
  // 4. 直前と同じチャンクの再送（応答が失われたクライアントのリトライ）なら書き込まずに成功を返す（冪等）、
  // 5. オフセットが現在位置と違う、または長さが「最大チャンク長か残り全部」でなければ 409。
  // つまりチャンクは先頭から順に、最後以外は必ずちょうど 512 KiB で送る必要がある。
  append(
    id: string,
    offset: number,
    data: Buffer,
    clientId?: string,
  ): { offset: number } {
    const upload = this.get(id, clientId);
    if (upload.state !== 'receiving' || !upload.data) {
      throw new SessionAttachmentUploadError(
        409,
        'attachment_upload_finalizing',
        'Attachment upload no longer accepts chunks',
      );
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || data.length === 0) {
      throw new SessionAttachmentUploadError(
        400,
        'invalid_attachment_upload_chunk',
        'A nonempty chunk and a non-negative integer offset are required',
      );
    }
    if (
      data.length > SESSION_ATTACHMENT_CHUNK_BYTES ||
      offset + data.length > upload.metadata.size
    ) {
      throw new SessionAttachmentUploadError(
        413,
        'attachment_upload_too_large',
        'Chunk exceeds the attachment upload size limit',
      );
    }
    if (
      offset === upload.previousOffset &&
      offset + data.length === upload.offset &&
      upload.data.subarray(offset, upload.offset).equals(data)
    ) {
      return { offset: upload.offset };
    }
    if (
      offset !== upload.offset ||
      data.length !==
        Math.min(SESSION_ATTACHMENT_CHUNK_BYTES, upload.metadata.size - offset)
    ) {
      throw new SessionAttachmentUploadError(
        409,
        'attachment_upload_offset_conflict',
        'Chunk does not match the expected attachment offset or length',
      );
    }
    data.copy(upload.data, offset);
    upload.previousOffset = offset;
    upload.offset += data.length;
    return { offset: upload.offset };
  }

  // 【補足】全バイト受信後に保存処理を開始する。commit は呼び出し元（SessionAttachmentStore.completeUpload）
  // が渡す実際の保存処理で、assertActive を途中で呼べばアップロードがまだ有効か確認できる。
  // ポイント:
  // - 既に completion があれば同じ Promise を返す（二重 complete の冪等化）。
  // - commit が 'attachment_upload_store_busy'（添付ストアのコピー中、503）で失敗した場合だけは
  //   一時的失敗として receiving に戻し、バッファを保持したまま complete の再試行を許す。
  // - それ以外の成功/失敗ではバッファを解放し、受領記録（receipts）に入れて期限まで結果を再取得可能にする。
  // - 処理中にセッションが閉じられた/レコードが消えた場合は finally で破棄する。
  complete(
    id: string,
    clientId: string | undefined,
    commit: (
      data: Buffer,
      metadata: SessionAttachmentUploadMetadata,
      assertActive: () => void,
    ) => Promise<SessionAttachmentReference>,
  ): Promise<SessionAttachmentReference> {
    const upload = this.get(id, clientId);
    if (upload.completion) return upload.completion;
    if (upload.offset !== upload.metadata.size) {
      throw new SessionAttachmentUploadError(
        409,
        'attachment_upload_incomplete',
        'Attachment upload has not received all bytes',
      );
    }
    upload.state = 'completing';
    let retryableFailure = false;
    const assertActive = () => {
      if (this.closed || this.records.get(id) !== upload) throw notFound();
    };
    // 【補足】Promise.resolve().then(...) で commit の開始を次のマイクロタスクに遅らせ、同期的な例外も
    // reject として同じ Promise チェーンで扱えるようにしている。
    upload.completion = Promise.resolve()
      .then(() => {
        assertActive();
        return commit(upload.data!, upload.metadata, assertActive);
      })
      .then(
        (reference) => {
          upload.state = 'completed';
          return reference;
        },
        (error: unknown) => {
          if (
            error instanceof SessionAttachmentUploadError &&
            error.code === 'attachment_upload_store_busy'
          ) {
            upload.state = 'receiving';
            upload.completion = undefined;
            retryableFailure = true;
          } else {
            upload.state = 'failed';
          }
          throw error;
        },
      )
      .finally(() => {
        if (retryableFailure) {
          if (this.closed || this.records.get(id) !== upload) {
            this.discard(upload);
          }
          return;
        }
        this.releaseBuffer(upload);
        if (this.closed || this.records.get(id) !== upload) {
          this.discard(upload);
          return;
        }
        upload.expiresAt = Date.now() + UPLOAD_LIFETIME_MS;
        receipts.add(upload);
        // 【補足】Set は挿入順を保つので、values().next() が最も古い受領記録になる。
        while (receipts.size > MAX_RECEIPTS) {
          const oldest = receipts.values().next().value!;
          oldest.owner.discard(oldest);
        }
      });
    return upload.completion;
  }

  // 【補足】アップロードの取り消し。存在しない/他クライアントのものは黙って無視（冪等）。
  // 保存処理中または完了済みは取り消せないので 409。
  cancel(id: string, clientId?: string): void {
    sweep();
    const upload = this.records.get(id);
    if (!upload || upload.clientId !== clientId) return;
    if (upload.state === 'completing' || upload.state === 'completed') {
      throw new SessionAttachmentUploadError(
        409,
        upload.state === 'completing'
          ? 'attachment_upload_finalizing'
          : 'attachment_upload_completed',
        'Attachment completion cannot be cancelled',
      );
    }
    this.discard(upload);
  }

  // 【補足】あるクライアントのアップロードをすべて破棄する。session-control-plane.ts の unregisterClient で
  // クライアントの最後の登録が外れたとき（SessionAttachmentStore.cancelClientUploads 経由）に呼ばれる。
  cancelClient(clientId: string): void {
    for (const upload of this.records.values()) {
      if (upload.clientId === clientId) this.discard(upload);
    }
  }

  // 【補足】セッション（添付ストア）終了時に全アップロードを破棄し、以後の create を拒否する。
  close(): void {
    this.closed = true;
    for (const upload of this.records.values()) this.discard(upload);
  }

  // 【補足】アップロードを破棄する。sweep からも呼ばれるため public。保存処理中（completing）の場合は
  // records から外すだけで、バッファ解放などの後始末は complete() の finally に任せる。
  discard(upload: Upload): void {
    this.records.delete(upload.id);
    if (upload.state === 'completing') return;
    this.releaseBuffer(upload);
    uploads.delete(upload);
    receipts.delete(upload);
    if (uploads.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
  }

  // 【補足】ID とクライアントで検索し、期限切れなら破棄して 404。append/complete の共通入口。
  private get(id: string, clientId?: string): Upload {
    const upload = this.records.get(id);
    if (!upload || upload.clientId !== clientId) throw notFound();
    if (upload.state !== 'completing' && upload.expiresAt <= Date.now()) {
      this.discard(upload);
      throw notFound();
    }
    return upload;
  }

  // 【補足】受信バッファを手放し、create で予約した会計（stagedBytes / activeUploads / active）を戻す。
  // data が既に無ければ何もしない（二重解放の防止）。
  private releaseBuffer(upload: Upload): void {
    if (!upload.data) return;
    upload.data = undefined;
    stagedBytes -= upload.metadata.size;
    activeUploads--;
    this.active--;
  }
}
