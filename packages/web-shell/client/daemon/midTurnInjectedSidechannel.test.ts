/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSidechannelMidTurnInjected,
  consumeSidechannelMidTurnInjected,
  getSidechannelMidTurnInjected,
  parseSidechannelMidTurnInjected,
  publishSidechannelMidTurnInjected,
  subscribeSidechannelMidTurnInjected,
} from './midTurnInjectedSidechannel.js';

// 【補足】このファイルの役割: ./midTurnInjectedSidechannel.ts を検証する。
// 「ターン途中の注入メッセージ（mid-turn injected message）」とは、エージェントが応答生成中
// （ターン実行中）にユーザーが追加送信し、daemon がそのターンへ差し込んだメッセージのこと。
// daemon は SSE で mid_turn_message_injected フレームを送り、このサイドチャネルがそれを
// バッファして、キュー表示側（送信待ち行の削除・重複送信の防止）に知らせる。
// - parseSidechannelMidTurnInjected: 生フレームを検証・整形する（SDK の正規化処理と判定を揃える）
// - publish / subscribe / get / consume / clear: 複数バッチを蓄積する簡易 pub/sub ストア
// 【補足】ストアはモジュールレベルの状態なので、afterEach で必ず clear してテスト間の漏れを防ぐ。
afterEach(() => {
  clearSidechannelMidTurnInjected();
});

describe('parseSidechannelMidTurnInjected', () => {
  // 【補足】正しいフレームを { sessionId, messages } に変換すること。空文字の messageIds は
  // 不正な id 配列として捨てられる（2 つ目の expect）。
  it('parses a well-formed frame', () => {
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1', messages: ['hi', 'there'] },
      }),
    ).toEqual({ sessionId: 's-1', messages: ['hi', 'there'] });
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: ['hi'],
          messageIds: [''],
        },
      }),
    ).toEqual({ sessionId: 's-1', messages: ['hi'] });
  });

  // 【補足】messageIds は messages と要素数が一致する（インデックスで対応が取れる）ときだけ残す。
  // 数が合わない配列は誤った対応付けを防ぐため丸ごと捨てる。
  it('preserves aligned message ids and drops malformed id arrays', () => {
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: ['hi', 'there'],
          messageIds: ['mid-1', 'mid-2'],
        },
      }),
    ).toEqual({
      sessionId: 's-1',
      messages: ['hi', 'there'],
      messageIds: ['mid-1', 'mid-2'],
    });
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: ['hi', 'there'],
          messageIds: ['mid-1'],
        },
      }),
    ).toEqual({ sessionId: 's-1', messages: ['hi', 'there'] });
  });

  it('lifts originatorClientId off the envelope top-level (not data)', () => {
    // The daemon publishes one frame per originator and carries the id on the
    // SSE envelope, not inside `data`, so consumers dedupe only their own queue.
    // daemon は送信元（originator）ごとに 1 フレームを発行し、その id を `data` の中ではなく SSE の
    // エンベロープ（外側）に載せる。これにより購読側は自分のキューだけを重複排除できる。
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        originatorClientId: 'client-7',
        data: { sessionId: 's-1', messages: ['hi'] },
      }),
    ).toEqual({
      sessionId: 's-1',
      messages: ['hi'],
      originatorClientId: 'client-7',
    });
  });

  // 【補足】送信元 id が文字列でなければ「匿名の送信」とみなしてプロパティ自体を付けない。
  it('omits originatorClientId when absent or non-string (anonymous push)', () => {
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        originatorClientId: 42,
        data: { sessionId: 's-1', messages: ['hi'] },
      }),
    ).toEqual({ sessionId: 's-1', messages: ['hi'] });
  });

  it('preserves empty slots for image-only messages', () => {
    // The renderability gate keeps the frame (image item), but the hydrated
    // items themselves are never carried into the sidechannel payload.
    // 描画可能性のゲートはこのフレームを残す（画像アイテムがあるため）が、展開済み（hydrated）の
    // アイテム自体はサイドチャネルのペイロードに決して載せない。
    // 【補足】画像だけのメッセージは本文が '' になるが、空の枠（スロット）として残してインデックスを保つ。
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: [''],
          messageIds: ['mid-image'],
          items: [
            {
              content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
            },
          ],
        },
      }),
    ).toEqual({
      sessionId: 's-1',
      messages: [''],
      messageIds: ['mid-image'],
    });
  });

  it('survives a degraded image-only echo (placeholder text block)', () => {
    // The degraded-media drain publishes messages:[''] whose item holds only
    // the '[Attachment is no longer available]' text block. The SDK
    // normalizer renders that frame; the sidechannel must keep it too so
    // dedup/callback settlement runs instead of waiting for the idle reconcile.
    // 劣化したメディアの排出処理は messages:[''] を発行し、そのアイテムには
    // '[Attachment is no longer available]' というテキストブロックしか無い。SDK の正規化処理は
    // このフレームを描画するので、サイドチャネルも同様に残さなければならない。そうすることで、
    // アイドル時の整合処理を待たずに重複排除やコールバックの確定が実行される。
    const placeholder = '[Attachment is no longer available]';
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: [''],
          messageIds: ['mid-gone'],
          items: [{ content: [{ type: 'text', text: placeholder }] }],
        },
      }),
    ).toEqual({
      sessionId: 's-1',
      messages: [''],
      messageIds: ['mid-gone'],
    });
  });

  it('survives a misaligned renderable frame exactly like the SDK normalizer', () => {
    // The SDK normalizer's hasRenderableItemContent evaluates the RAW items
    // array with no index-alignment precondition. The parser must agree, or
    // the two consumers of the same frame disagree: the normalizer renders
    // the echo while the queued row's callback waits for the turn-end idle
    // SDK の正規化処理の hasRenderableItemContent は、インデックスの対応を前提とせずに生の
    // items 配列を評価する。パーサーもそれと一致しなければならない。さもないと同じフレームを
    // 受け取る 2 つの購読側の判断が食い違い、正規化処理はエコーを描画する一方で、キュー行の
    // コールバックはターン終了時のアイドル整合処理まで待たされてしまう。
    // reconcile.
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: [''],
          items: [
            {
              content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
            },
            {
              content: [{ type: 'image', data: 'BAUG', mimeType: 'image/png' }],
            },
          ],
        },
      }),
    ).toEqual({ sessionId: 's-1', messages: [''] });
  });

  // 【補足】添付ファイル（resource）だけのフレームも、SDK 正規化処理と同じく描画可能として残す。
  it('survives a resource-only frame exactly like the SDK normalizer', () => {
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: {
          sessionId: 's-1',
          messages: [''],
          items: [
            {
              content: [
                {
                  type: 'resource',
                  resource: { uri: 'attachment:///notes.txt', text: 'notes' },
                },
              ],
            },
          ],
        },
      }),
    ).toEqual({ sessionId: 's-1', messages: [''] });
  });

  it('never carries hydrated items into the payload, even when aligned', () => {
    // No consumer reads `items` from a sidechannel batch (dedup settles by
    // messageIds and removes rows by messages); multi-MB hydrated base64
    // payloads must not ride the buffer unread.
    // サイドチャネルのバッチから `items` を読む購読側は存在しない（重複排除は messageIds で確定し、
    // 行の削除は messages で行う）。数 MB にもなる展開済み base64 のペイロードを、誰も読まないまま
    // バッファに載せ続けてはならない。
    const parsed = parseSidechannelMidTurnInjected({
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 's-1',
        messages: ['first'],
        items: [
          {
            content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
          },
        ],
      },
    });
    expect(parsed).toEqual({ sessionId: 's-1', messages: ['first'] });
    expect(parsed).not.toHaveProperty('items');
  });

  // 【補足】文字列でない要素を除外して詰めると messageIds とのインデックスがずれるため、
  // 要素を捨てるのではなくフレーム全体を不正として undefined を返す。
  it('rejects non-string message entries to preserve index alignment', () => {
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1', messages: ['keep', 42] },
      }),
    ).toBeUndefined();
  });

  // 【補足】別種のイベント、data 無し、描画できる内容が無い（空文字のみでアイテムも無い）、
  // sessionId 無し、null のいずれも undefined（＝このサイドチャネルの対象外）を返す。
  it('returns undefined for wrong type, missing data, or no usable messages', () => {
    expect(
      parseSidechannelMidTurnInjected({ type: 'other', data: {} }),
    ).toBeUndefined();
    expect(
      parseSidechannelMidTurnInjected({ type: 'mid_turn_message_injected' }),
    ).toBeUndefined();
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1', messages: [''] },
      }),
    ).toBeUndefined();
    expect(
      parseSidechannelMidTurnInjected({
        type: 'mid_turn_message_injected',
        data: { messages: ['x'] },
      }),
    ).toBeUndefined();
    expect(parseSidechannelMidTurnInjected(null)).toBeUndefined();
  });
});

describe('mid-turn injected sidechannel pub/sub', () => {
  it('ACCUMULATES batches across publishes (does not coalesce) and clear resets', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSidechannelMidTurnInjected(listener);

    expect(getSidechannelMidTurnInjected()).toEqual([]);

    publishSidechannelMidTurnInjected({ sessionId: 's-1', messages: ['a'] });
    expect(listener).toHaveBeenCalledTimes(1);

    // Critical: a second batch published before the consumer clears must NOT
    // overwrite the first — both are retained so multi-batch turns reconcile in
    // full (a single-slot store would drop 'a' → 'a' resent next turn).
    // 重要: 購読側がクリアする前に 2 つ目のバッチが発行されても、1 つ目を上書きしてはならない —
    // 両方を保持することで、複数バッチにまたがるターンを完全に整合できる（1 枠だけのストアだと
    // 'a' が失われ、次のターンで 'a' が再送されてしまう）。
    const afterFirst = getSidechannelMidTurnInjected();
    publishSidechannelMidTurnInjected({
      sessionId: 's-1',
      messages: ['b', 'c'],
    });
    expect(listener).toHaveBeenCalledTimes(2);
    // 【補足】React の useSyncExternalStore は参照の変化で更新を検知するため、毎回新しい配列を返す必要がある。
    expect(getSidechannelMidTurnInjected()).not.toBe(afterFirst); // fresh ref （新しい配列参照になる）
    expect(getSidechannelMidTurnInjected()).toEqual([
      { sessionId: 's-1', messages: ['a'] },
      { sessionId: 's-1', messages: ['b', 'c'] },
    ]);

    clearSidechannelMidTurnInjected();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(getSidechannelMidTurnInjected()).toEqual([]);

    // Clearing an already-empty buffer is a no-op (no spurious notify).
    // 既に空のバッファをクリアしても何もしない（余計な通知を出さない）。
    clearSidechannelMidTurnInjected();
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    publishSidechannelMidTurnInjected({ sessionId: 's-1', messages: ['d'] });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  // 【補足】送信元 id はバッチ単位で保持され、蓄積しても混ざらないこと。
  it('retains per-batch originatorClientId through publish/accumulate', () => {
    publishSidechannelMidTurnInjected({
      sessionId: 's-1',
      messages: ['a'],
      originatorClientId: 'client-1',
    });
    publishSidechannelMidTurnInjected({ sessionId: 's-1', messages: ['b'] });
    expect(getSidechannelMidTurnInjected()).toEqual([
      { sessionId: 's-1', messages: ['a'], originatorClientId: 'client-1' },
      { sessionId: 's-1', messages: ['b'] },
    ]);
  });

  // 【補足】発行時に配列をコピーするので、呼び出し側が後で元の配列を書き換えてもバッファは影響を受けない
  // （防御的コピー。Java で List を返す前に new ArrayList<>(list) するのと同じ考え方）。
  it('copies message ids when publishing', () => {
    const messageIds = ['mid-1'];
    publishSidechannelMidTurnInjected({
      sessionId: 's-1',
      messages: ['a'],
      messageIds,
    });
    messageIds[0] = 'mutated';
    expect(getSidechannelMidTurnInjected()).toEqual([
      { sessionId: 's-1', messages: ['a'], messageIds: ['mid-1'] },
    ]);
  });

  // 【補足】publish に直接 items を渡しても、バッファには保存しない（メモリ節約）。
  it('does not buffer hydrated items on publish', () => {
    publishSidechannelMidTurnInjected({
      sessionId: 's-1',
      messages: ['a'],
      items: [
        {
          content: [
            { type: 'image' as const, data: 'aW1n', mimeType: 'image/png' },
          ],
        },
      ],
    });
    expect(getSidechannelMidTurnInjected()).toEqual([
      { sessionId: 's-1', messages: ['a'] },
    ]);
    expect(getSidechannelMidTurnInjected()[0]).not.toHaveProperty('items');
  });

  it('consume removes only the handled batches, leaving a later-arrived frame (race)', () => {
    // Models the render→effect race: the consumer reconciles `snapshot`, then a
    // new frame appends before its consume runs. Identity-removal must drop only
    // the snapshot and leave the new batch (else it is resent next turn).
    // 描画 → effect の競合（race）を再現する: 購読側が `snapshot` を整合処理した後、consume が
    // 実行される前に新しいフレームが追加される。同一性（参照）による削除は snapshot だけを取り除き、
    // 新しいバッチは残さなければならない（さもないと次のターンで再送される）。
    publishSidechannelMidTurnInjected({ sessionId: 's-1', messages: ['a'] });
    const snapshot = getSidechannelMidTurnInjected();
    publishSidechannelMidTurnInjected({ sessionId: 's-1', messages: ['b'] }); // races in （割り込んで到着）

    consumeSidechannelMidTurnInjected(snapshot); // drops only ['a'] （['a'] だけ削除）
    expect(getSidechannelMidTurnInjected()).toEqual([
      { sessionId: 's-1', messages: ['b'] },
    ]);

    consumeSidechannelMidTurnInjected(getSidechannelMidTurnInjected());
    expect(getSidechannelMidTurnInjected()).toEqual([]);
  });

  it('consume leaves OTHER-session batches buffered (no cross-session wipe)', () => {
    // A late frame for a previous session must survive an active-session consume,
    // or it is lost on switch-back (resent next turn = double delivery).
    // 以前のセッション宛ての遅れて届いたフレームは、アクティブなセッションの consume の後も
    // 残らなければならない。さもないとセッションを戻したときに失われる（次のターンで再送 = 二重配信）。
    publishSidechannelMidTurnInjected({ sessionId: 's-old', messages: ['x'] });
    publishSidechannelMidTurnInjected({ sessionId: 's-new', messages: ['y'] });
    const all = getSidechannelMidTurnInjected();
    const activeForNew = all.filter((b) => b.sessionId === 's-new');

    consumeSidechannelMidTurnInjected(activeForNew); // only the s-new batch （s-new のバッチだけ）
    expect(getSidechannelMidTurnInjected()).toEqual([
      { sessionId: 's-old', messages: ['x'] },
    ]);
  });

  // 【補足】既に消えたバッチを consume しても何も起きず、通知も出ないこと。
  it('consume is a no-op for batches not in the buffer (already evicted/cleared)', () => {
    publishSidechannelMidTurnInjected({ sessionId: 's-1', messages: ['a'] });
    const snapshot = getSidechannelMidTurnInjected();
    clearSidechannelMidTurnInjected(); // wipe out from under it （手元のスナップショットを残したまま中身を消す）
    const listener = vi.fn();
    subscribeSidechannelMidTurnInjected(listener);
    consumeSidechannelMidTurnInjected(snapshot); // nothing matches ⇒ no notify （一致なし ⇒ 通知なし）
    expect(listener).not.toHaveBeenCalled();
    expect(getSidechannelMidTurnInjected()).toEqual([]);
  });

  // 【補足】70 件発行するとバッファは上限 64 件になり、古いものから捨てられる（メモリ上限の保証）。
  it('caps the buffer, evicting oldest batches past the limit', () => {
    for (let i = 0; i < 70; i++) {
      publishSidechannelMidTurnInjected({
        sessionId: 's-1',
        messages: [`m${i}`],
      });
    }
    const buf = getSidechannelMidTurnInjected();
    expect(buf).toHaveLength(64); // MAX_PENDING_BATCHES （上限値）
    // Oldest (m0..m5) evicted; newest retained.
    // 最も古い m0〜m5 が追い出され、最新のものは保持される。
    expect(buf[0].messages).toEqual(['m6']);
    expect(buf[buf.length - 1].messages).toEqual(['m69']);
  });
});
