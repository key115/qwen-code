/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionAttachmentUploads,
  SESSION_ATTACHMENT_CHUNK_BYTES as CHUNK,
} from './session-attachment-uploads.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/session-attachment-uploads.ts の
// SessionAttachmentUploads（添付ファイルのチャンク分割アップロードをメモリ上でステージングするクラス）の単体テスト。
// 検証対象: チャンクの順序・長さの厳密なチェックと再送の冪等性、uploadId とクライアントの紐付け、
// 有効期限（5 分）、プロセス全体／セッション単位の容量上限（429）、complete の冪等性と失敗の保持、
// 受領記録（receipts）の上限 1024 件での古い順の追い出し。
// 本番では packages/acp-bridge/src/sessionAttachments.ts の SessionAttachmentStore が利用し、
// エラーの status は HTTP ステータスとして packages/cli/src/serve/routes/session.ts の応答になる。
// 【補足】容量の会計はモジュールスコープ（プロセス全体）で共有されるため、テスト間で漏れないよう
// 作成したストアを stores に記録し、afterEach で必ず close() する。

// 【補足】CHUNK（= 512 KiB）+ 3 バイトを既定サイズにして、「満杯のチャンク 1 つ + 端数チャンク 1 つ」の
// 2 回の append で完了する状況を作る。
const stores: SessionAttachmentUploads[] = [];
const metadata = (size = CHUNK + 3) => ({
  name: 'test.bin',
  mimeType: 'application/octet-stream',
  size,
});
const reference = {
  type: 'resource' as const,
  attachmentId: 'test.bin',
  mimeType: 'application/octet-stream',
  size: CHUNK + 3,
};
// 【補足】`'resource' as const` はリテラル型 'resource' に固定する指定（付けないと string 型に広がり、
// SessionAttachmentReference の type フィールドと型が合わない）。reference は commit が返す保存結果のダミー。
// 【補足】store() はストアを生成して後片付け対象に登録するヘルパー。
function store() {
  const value = new SessionAttachmentUploads();
  stores.push(value);
  return value;
}
afterEach(() => {
  for (const value of stores.splice(0)) value.close();
  vi.useRealTimers();
});

describe('session attachment uploads', () => {
  // 【補足】正常系と再送・不正操作の組み合わせを 1 本で検証する:
  // 1. 直前と同一のチャンク再送（応答が失われたクライアントのリトライ）は書き込まずに同じ offset を返す。
  // 2. 同じ offset でも中身が違う、offset が飛んでいる、長さが「最大チャンク長か残り全部」でない → 409。
  // 3. 全バイト未受信での complete → 409。最後のチャンクの後に古いチャンクを再送 → 409（直前ではないため）。
  // 4. commit には連結済みの正確なバイト列が渡り、二重 complete は同じ Promise を返して commit は 1 回だけ。
  // 5. 完了後の cancel は 409（完了済みは取り消せない）。
  it('assembles exact bytes and accepts only an identical immediate retry', async () => {
    const uploads = store();
    const { uploadId: id } = uploads.create(metadata());
    const first = Buffer.alloc(CHUNK, 0xa3);
    expect(uploads.append(id, 0, first)).toEqual({ offset: CHUNK });
    expect(uploads.append(id, 0, first)).toEqual({ offset: CHUNK });
    expect(() => uploads.append(id, 0, Buffer.alloc(CHUNK, 0xb1))).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => uploads.append(id, CHUNK + 1, Buffer.from([1, 2]))).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => uploads.append(id, CHUNK, Buffer.from([1]))).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => uploads.complete(id, undefined, vi.fn())).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    uploads.append(id, CHUNK, Buffer.from([1, 2, 3]));
    expect(() => uploads.append(id, 0, first)).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    const commit = vi.fn(async (data: Buffer) => {
      expect(data).toEqual(Buffer.concat([first, Buffer.from([1, 2, 3])]));
      return reference;
    });
    const firstCompletion = uploads.complete(id, undefined, commit);
    expect(uploads.complete(id, undefined, commit)).toBe(firstCompletion);
    await expect(firstCompletion).resolves.toEqual(reference);
    await expect(uploads.complete(id, undefined, commit)).resolves.toEqual(
      reference,
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(() => uploads.cancel(id)).toThrow(
      expect.objectContaining({ status: 409 }),
    );
  });

  // 【補足】uploadId は作成したストアと作成クライアントに紐付くことを検証する。clientId 省略
  // （undefined）も「別のクライアント」として扱われ、他ストアからの操作も含めてすべて 404
  // （存在を漏らさない）。他クライアントの cancel は黙って無視され、cancelClient で
  // そのクライアントのアップロードがまとめて破棄されることも確認する。
  it('binds IDs to store and exact creator including omitted identity', () => {
    const a = store();
    const b = store();
    const { uploadId: id } = a.create(metadata(1), 'client-a');
    for (const action of [
      () => a.append(id, 0, Buffer.from([1])),
      () => a.append(id, 0, Buffer.from([1]), 'client-b'),
      () => b.append(id, 0, Buffer.from([1]), 'client-a'),
    ]) {
      expect(action).toThrow(expect.objectContaining({ status: 404 }));
    }
    a.cancel(id, 'client-b');
    a.append(id, 0, Buffer.from([1]), 'client-a');
    a.cancelClient('client-a');
    expect(() => a.append(id, 0, Buffer.from([1]), 'client-a')).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });

  // 【補足】有効期限は作成時点から 5 分（300_000 ms）固定で、append しても延長されないことを検証する。
  // vi.useFakeTimers() + vi.setSystemTime() で Date.now() を進め、期限ちょうど（<=）で 404 になる境界を確認。
  // 期限切れ後の cancel は対象が無いだけなので例外にならない（冪等）。
  it('expires receiving records without extending their lifetime on append', () => {
    vi.useFakeTimers();
    const uploads = store();
    const { uploadId: id } = uploads.create(metadata());
    vi.setSystemTime(Date.now() + 299_999);
    uploads.append(id, 0, Buffer.alloc(CHUNK));
    vi.setSystemTime(Date.now() + 1);
    expect(() => uploads.append(id, CHUNK, Buffer.alloc(3))).toThrow(
      expect.objectContaining({ status: 404 }),
    );
    expect(() => uploads.cancel(id)).not.toThrow();
  });

  // 【補足】完了済みの受領記録も 5 分で期限切れになり、30 秒ごとの定期 sweep を待たずに
  // DELETE（cancel）の冒頭の sweep で消えることを検証する。期限切れなので cancel は 409 ではなく
  // 無視され、その後の complete（結果の再取得）は 404 になる。
  it('expires receipts on DELETE before the sweep', async () => {
    vi.useFakeTimers();
    const uploads = store();
    const { uploadId: id } = uploads.create(metadata(0));
    await uploads.complete(id, undefined, async () => ({
      ...reference,
      size: 0,
    }));
    vi.setSystemTime(Date.now() + 300_000);
    expect(() => uploads.cancel(id)).not.toThrow();
    expect(() => uploads.complete(id, undefined, vi.fn())).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });

  // 【補足】メモリ予約の上限がプロセス全体（全ストア合計）で効くことを検証する。
  // 2 ストア × 8 件 × 8 MiB = 128 MiB（MAX_STAGED_BYTES）で満杯になり、3 つ目のストアでは 1 バイトでも 429。
  // 1 件 cancel すると 8 MiB が解放され、再び作成できる。
  it('bounds reservations process-wide and releases them on cancel', () => {
    const all = [store(), store(), store()];
    const ids = all.slice(0, 2).flatMap((uploads) =>
      Array.from({ length: 8 }, () => ({
        uploads,
        ...uploads.create(metadata(8 * 1024 * 1024)),
      })),
    );
    expect(() => all[2]!.create(metadata(1))).toThrow(
      expect.objectContaining({ status: 429 }),
    );
    ids[0]!.uploads.cancel(ids[0]!.uploadId);
    expect(all[2]!.create(metadata(8 * 1024 * 1024)).uploadId).toBeTruthy();
  });

  // 【補足】件数上限はバイト数と独立に効くことを 0 バイトのファイルで検証する。
  // セッションごと 8 件（MAX_SESSION_UPLOADS）を超えると 429、4 ストア × 8 = 32 件（MAX_ACTIVE_UPLOADS）で
  // プロセス全体も満杯になり 5 つ目のストアも 429。1 ストアを close() すると枠が戻る。
  it('enforces session and process counts even for empty files', () => {
    const all = Array.from({ length: 5 }, store);
    for (const uploads of all.slice(0, 4)) {
      for (let i = 0; i < 8; i++) uploads.create(metadata(0));
      expect(() => uploads.create(metadata(0))).toThrow(
        expect.objectContaining({ status: 429 }),
      );
    }
    expect(() => all[4]!.create(metadata(0))).toThrow(
      expect.objectContaining({ status: 429 }),
    );
    all[0]!.close();
    expect(all[4]!.create(metadata(0)).uploadId).toBeTruthy();
  });

  // 【補足】保存処理中（completing）のアップロードは、ストアが close() されても commit が決着するまで
  // メモリ予約を手放さないことを検証する。手順:
  // 1. first に 8 件（うち 1 件は全バイト受信済み）、all[1] に 8 件で合計 128 MiB を予約。
  // 2. gate（手動で resolve する Promise）で commit を止めたまま complete を開始。
  //    await Promise.resolve() でマイクロタスクを 1 回進め、状態を completing にする。cancel は 409。
  // 3. first.close() で受信中の 7 件分だけが解放されるので、all[2] は 7 件まで作れて 8 件目は 429。
  // 4. settle() で commit を再開すると assertActive() がクローズ済みを検出して 404 で reject し、
  //    その後 finally で残り 8 MiB が解放されて all[2] が作成できるようになる。
  // 【補足】`let settle!: () => void` の `!` は「代入済みとみなす」明確な代入アサーション
  // （Promise コンストラクタ内のコールバックで代入されるため、コンパイラには分からない）。
  it('holds reservations through invalidated completion and releases once settled', async () => {
    const all = [store(), store(), store()];
    const first = all[0]!;
    const { uploadId: id } = first.create(metadata(8 * 1024 * 1024));
    for (let offset = 0; offset < 8 * 1024 * 1024; offset += CHUNK)
      first.append(id, offset, Buffer.alloc(CHUNK));
    for (let i = 0; i < 7; i++) first.create(metadata(8 * 1024 * 1024));
    for (let i = 0; i < 8; i++) all[1]!.create(metadata(8 * 1024 * 1024));
    let settle!: () => void;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const completing = first.complete(
      id,
      undefined,
      async (_data, _meta, assertActive) => {
        await gate;
        assertActive();
        return reference;
      },
    );
    await Promise.resolve();
    expect(() => first.cancel(id)).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    first.close();
    for (let i = 0; i < 7; i++) all[2]!.create(metadata(8 * 1024 * 1024));
    expect(() => all[2]!.create(metadata(8 * 1024 * 1024))).toThrow(
      expect.objectContaining({ status: 429 }),
    );
    settle();
    await expect(completing).rejects.toMatchObject({ status: 404 });
    expect(all[2]!.create(metadata(8 * 1024 * 1024)).uploadId).toBeTruthy();
  });

  // 【補足】commit が（一時的でない）エラーで失敗した場合、その失敗結果が保持され、再度の complete でも
  // 同じエラーで reject されて commit（書き込み処理）が二度と呼ばれないことを検証する
  // （二重書き込みの防止）。failed 状態は cancel で破棄でき、その後は 404 になる。
  it('retains terminal failure and never invokes a second writer', async () => {
    const uploads = store();
    const { uploadId: id } = uploads.create(metadata(0));
    const error = new Error('disk unavailable');
    const commit = vi.fn(async () => {
      throw error;
    });
    await expect(uploads.complete(id, undefined, commit)).rejects.toBe(error);
    await expect(uploads.complete(id, undefined, commit)).rejects.toBe(error);
    expect(commit).toHaveBeenCalledTimes(1);
    uploads.cancel(id);
    expect(() => uploads.complete(id, undefined, commit)).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });

  // 【補足】不正なチャンクの分類を表形式（[offset, data, 期待 status]）で検証する:
  // ファイルサイズ超過・チャンク上限超過は 413、空データ・負や小数の offset は 400。
  // どれも offset を進めず、その後の正しいチャンクは offset 0 から受け付けられる。
  // 【補足】配列末尾の `as const` で各要素がタプル型になり、分割代入 [offset, data, status] の型が保たれる。
  it('rejects excess, zero and malformed chunks without advancing', () => {
    const uploads = store();
    const { uploadId: id } = uploads.create(metadata(1));
    for (const [offset, data, status] of [
      [0, Buffer.alloc(2), 413],
      [0, Buffer.alloc(CHUNK + 1), 413],
      [0, Buffer.alloc(0), 400],
      [-1, Buffer.alloc(1), 400],
      [0.5, Buffer.alloc(1), 400],
    ] as const) {
      expect(() => uploads.append(id, offset, data)).toThrow(
        expect.objectContaining({ status }),
      );
    }
    expect(uploads.append(id, 0, Buffer.from([1]))).toEqual({ offset: 1 });
  });

  // 【補足】受領記録の上限 1024 件（MAX_RECEIPTS）を 1 件超えると、最も古い（最初の）受領記録が
  // 追い出されて 404 になることを検証する。`first ||= id` は first が空文字（falsy）のときだけ代入する
  // 論理 OR 代入で、最初の uploadId だけを覚えておくため。
  it('evicts the oldest settled receipt at the process bound', async () => {
    const uploads = store();
    let first = '';
    for (let i = 0; i < 1025; i++) {
      const { uploadId: id } = uploads.create(metadata(0));
      first ||= id;
      await uploads.complete(id, undefined, async () => ({
        ...reference,
        size: 0,
      }));
    }
    expect(() => uploads.complete(first, undefined, vi.fn())).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });
});
