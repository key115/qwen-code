/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-channel.ts（マネージドチャネル＝Java 製コントロールプレーン
// packages/managed-agent-server を介する経路の共通契約）の共有ヘルパーの単体テスト。
//   - validManagedReceipt: 各プロバイダー（email / DingTalk 等）の managed-state.ts が永続状態を読み込むときの受領（receipt）検証
//   - MANAGED_OUTBOUND_LIMIT: 送信台帳（outbound ledger）の保持上限
//   - fitInboundText: 受信テキストをサーバーの文字数・バイト数上限に収め、切り詰めた旨の通知を付ける
// いずれも複数プロバイダーで共有することで挙動のずれを防ぐ目的があり、テストは各ガードを外すと失敗する
// 「証人（witness）」として書かれている。
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_INBOUND_TRUNCATION_NOTICE,
  fitInboundText,
  MANAGED_OUTBOUND_LIMIT,
  validManagedReceipt,
} from './managed-channel.js';

// #17173 R1-29: the receipt validator lives beside the shared ManagedReceipt
// type so the email and DingTalk state stores cannot drift. Each guard below
// has a witness that reds when the guard is removed.
//
// 日本語
// #17173 R1-29: 受領の検証関数は共有の ManagedReceipt 型の隣に置き、email と DingTalk の状態ストアの
// 挙動がずれないようにしている。以下の各ガードには、そのガードを外すと失敗（red）になる証人テストがある。
// 【補足】受領の outcome は 3 種: accepted（プラットフォームが受理。ordinal / providerMessageId / acceptedAt 必須）、
// unknown（結果不明）、rejected（拒否）。unknown / rejected は outcome 以外のフィールドを持ってはいけない。
describe('validManagedReceipt (shared managed receipt validator)', () => {
  // 【補足】正しい accepted 受領の見本。以降のテストでフィールドを 1 つずつ壊して使う。
  const accepted = {
    outcome: 'accepted',
    ordinal: 0,
    providerMessageId: 'provider-1',
    acceptedAt: 1_700_000_000_000,
  };

  // 【補足】受領が無い（undefined）＝そのセグメントはまだ応答待ち、という正常状態として受け入れることを検証。
  it('accepts an absent receipt (the segment is still unanswered)', () => {
    expect(validManagedReceipt(undefined)).toBe(true);
  });

  // 【補足】正しい形の accepted 受領（ordinal が 0 以上の整数）を受け入れることを検証。
  it('accepts a well-formed accepted receipt', () => {
    expect(validManagedReceipt(accepted)).toBe(true);
    expect(validManagedReceipt({ ...accepted, ordinal: 7 })).toBe(true);
  });

  // 【補足】outcome だけを持つ unknown / rejected を受け入れることを検証。
  it('accepts unknown and rejected carrying only the outcome', () => {
    expect(validManagedReceipt({ outcome: 'unknown' })).toBe(true);
    expect(validManagedReceipt({ outcome: 'rejected' })).toBe(true);
  });

  // 【補足】unknown / rejected が余計なフィールド（ordinal, acceptedAt）を持っていたら不正とすることを検証。
  it('rejects unknown/rejected that carry extra fields', () => {
    expect(validManagedReceipt({ outcome: 'unknown', ordinal: 0 })).toBe(false);
    expect(validManagedReceipt({ outcome: 'rejected', acceptedAt: 1 })).toBe(
      false,
    );
  });

  // 【補足】null・配列・文字列・数値など、オブジェクトでない値を拒否することを検証。
  it('rejects non-object receipts', () => {
    expect(validManagedReceipt(null)).toBe(false);
    expect(validManagedReceipt([])).toBe(false);
    expect(validManagedReceipt('accepted')).toBe(false);
    expect(validManagedReceipt(42)).toBe(false);
  });

  // 【補足】未知の outcome や outcome 欠落を拒否することを検証。
  it('rejects an unrecognized outcome', () => {
    expect(validManagedReceipt({ outcome: 'delivered' })).toBe(false);
    expect(validManagedReceipt({})).toBe(false);
  });

  // 【補足】ordinal（セグメントの通し番号）が負数・小数・文字列・欠落なら拒否することを検証。
  it('rejects an accepted receipt with a bad ordinal', () => {
    expect(validManagedReceipt({ ...accepted, ordinal: -1 })).toBe(false);
    expect(validManagedReceipt({ ...accepted, ordinal: 1.5 })).toBe(false);
    expect(validManagedReceipt({ ...accepted, ordinal: '0' })).toBe(false);
    expect(validManagedReceipt({ ...accepted, ordinal: undefined })).toBe(
      false,
    );
  });

  // 【補足】providerMessageId（プラットフォーム側のメッセージ ID）が空・513 文字以上・非文字列・欠落なら拒否し、
  // ちょうど 512 文字は受け入れる（境界値）ことを検証。
  it('rejects an accepted receipt with a bad providerMessageId', () => {
    expect(validManagedReceipt({ ...accepted, providerMessageId: '' })).toBe(
      false,
    );
    expect(
      validManagedReceipt({ ...accepted, providerMessageId: 'x'.repeat(513) }),
    ).toBe(false);
    expect(validManagedReceipt({ ...accepted, providerMessageId: 7 })).toBe(
      false,
    );
    expect(
      validManagedReceipt({ ...accepted, providerMessageId: undefined }),
    ).toBe(false);
    // The 512 boundary itself is still accepted.
    // 境界値の 512 文字ちょうどは受け入れられる。
    expect(
      validManagedReceipt({ ...accepted, providerMessageId: 'x'.repeat(512) }),
    ).toBe(true);
  });

  // 【補足】acceptedAt（受理時刻、エポックミリ秒）が負数・小数・文字列・欠落なら拒否することを検証。
  it('rejects an accepted receipt with a bad acceptedAt', () => {
    expect(validManagedReceipt({ ...accepted, acceptedAt: -1 })).toBe(false);
    expect(validManagedReceipt({ ...accepted, acceptedAt: 1.5 })).toBe(false);
    expect(validManagedReceipt({ ...accepted, acceptedAt: 'now' })).toBe(false);
    expect(validManagedReceipt({ ...accepted, acceptedAt: undefined })).toBe(
      false,
    );
  });
});

// #17173 R1-12: one shared outbound ledger cap feeds both the state
// validators' bound and the adapters' .slice(-N), so the two cannot drift.
// #17173 R1-12: 共有の送信台帳上限 1 つを、状態検証側の上限とアダプター側の .slice(-N) の両方に使うことで、
// 両者がずれないようにしている。
// 【補足】値（64）を固定し、変更する場合はこのテストの更新を通じて意図的に行わせる。
describe('MANAGED_OUTBOUND_LIMIT (shared outbound ledger cap)', () => {
  it('pins the ledger cap the validators and adapters share', () => {
    expect(MANAGED_OUTBOUND_LIMIT).toBe(64);
  });
});

// R1-20: the inbound clamp marks itself when it shortens a message, reserving
// the notice inside both server bounds. Each witness reds when the notice or
// its reservation is removed; the exact-prefix assertions pin the maximal core.
//
// 日本語
// R1-20: 受信テキストの切り詰め処理は、メッセージを短くしたときにその旨の通知を付け、その通知の分を
// サーバーの両方の上限の内側に確保する。各証人テストは、通知またはその確保分を取り除くと失敗する。
// 先頭部分の完全一致アサーションは、本文（core）が可能な限り最大であることを固定する。
// 【補足】サーバーの上限は 2 つ: 文字数 32,000（UTF-16 コードユニット）と、JSON シリアライズ後のバイト数
// 64 KiB − 4096（エンベロープのメタデータ分の余裕）。下の定数はその値をテスト側で再計算したもの。
// encodedBytes は JSON.stringify で付く前後の引用符 2 バイトを除いた、エスケープ後の UTF-8 バイト数。
describe('fitInboundText (shared inbound clamp with truncation notice)', () => {
  const notice = CHANNEL_INBOUND_TRUNCATION_NOTICE;
  const charLimit = 32_000;
  const byteLimit = 64 * 1024 - 4096;
  const encodedBytes = (s: string): number =>
    Buffer.byteLength(JSON.stringify(s), 'utf8') - 2;
  const coreCharLimit = charLimit - notice.length;
  const coreByteLimit = byteLimit - encodedBytes(notice);

  // 【補足】上限内のテキストは（ちょうど文字数上限でも）変更せず、通知も付けないことを検証。
  it('admits a fitting frame unchanged, with no notice', () => {
    expect(fitInboundText('a short message')).toBe('a short message');
    // Exactly at the char cap still fits: no notice.
    // 文字数上限ちょうどならまだ収まる: 通知なし。
    const exact = 'x'.repeat(charLimit);
    expect(fitInboundText(exact)).toBe(exact);
  });

  // 【補足】文字数上限を 1 文字でも超えたら、通知分を差し引いた長さまで本文を切り、通知を付けた結果が
  // ちょうど上限の長さになることを検証。
  it('marks a char-cap cut and reserves the notice inside the cap', () => {
    const text = fitInboundText('x'.repeat(charLimit + 1));
    expect(text.endsWith(notice)).toBe(true);
    expect(text).toBe('x'.repeat(coreCharLimit) + notice);
    expect(text.length).toBe(charLimit);
  });

  // 【補足】漢字（UTF-8 で 1 文字 3 バイト）は文字数上限より先にバイト上限に達する。その場合もコードポイント単位で
  // 切り、バイト予算に収まる最大の本文を残すことを検証。
  it('marks a CJK byte cut with a maximal whole-code-point core', () => {
    const text = fitInboundText('a' + '中'.repeat(25_000));
    expect(text.endsWith(notice)).toBe(true);
    // 'a' + floor((coreByteLimit-1)/3) CJK chars, then the notice.
    // 'a' に続いて floor((coreByteLimit-1)/3) 個の漢字、その後に通知。
    const n = Math.floor((coreByteLimit - 1) / 3);
    expect(text).toBe('a' + '中'.repeat(n) + notice);
    expect(encodedBytes(text)).toBeLessThanOrEqual(byteLimit);
    // Maximality: one more CJK char in the core would overflow the reduced
    // byte budget, so an over-truncation by one code point reds this.
    // 最大性: 本文にもう 1 文字漢字を足すと、通知分を差し引いたバイト予算を超える。したがって 1 コードポイント
    // 切りすぎた実装はここで失敗する。
    expect(encodedBytes('a' + '中'.repeat(n + 1))).toBeGreaterThan(
      coreByteLimit,
    );
  });

  // 【補足】絵文字（サロゲートペア、UTF-8 で 4 バイト）の途中にバイト予算の境界が来ても、ペアを分断せずに切り、
  // 結果が正しい UTF-16 文字列（isWellFormed: 孤立サロゲートを含まない）であることを検証。
  it('keeps astral pairs whole at a mid-pair byte budget and marks the cut', () => {
    const text = fitInboundText('a' + '😀'.repeat(20_000));
    expect(text.endsWith(notice)).toBe(true);
    const m = Math.floor((coreByteLimit - 1) / 4);
    expect(text).toBe('a' + '😀'.repeat(m) + notice);
    expect(text.isWellFormed()).toBe(true);
    expect(encodedBytes(text)).toBeLessThanOrEqual(byteLimit);
  });

  // 【補足】制御文字（U+0001）は JSON では `\u0001` の 6 バイトになる。バイト上限は生の UTF-8 長ではなく
  // エスケープ後の長さで判定し、ちょうど予算いっぱいまで残すことを検証。
  it('marks an escape-heavy cut by its JSON-serialized length', () => {
    const ctrl = String.fromCharCode(1);
    const text = fitInboundText(ctrl.repeat(20_000));
    expect(text.endsWith(notice)).toBe(true);
    const k = Math.floor(coreByteLimit / 6);
    expect(text).toBe(ctrl.repeat(k) + notice);
    expect(encodedBytes(text)).toBeLessThanOrEqual(byteLimit);
    expect(encodedBytes(text + ctrl)).toBeGreaterThan(byteLimit);
  });

  // 【補足】文字数（UTF-16 単位）で切った位置がサロゲートペアの途中になった場合、1 単位戻して孤立サロゲートを残さないことを検証。
  it('backs off a lone surrogate at the reduced core cap, then marks', () => {
    // Place an astral pair straddling the core char cap so the core slice lands
    // on a high surrogate; the backoff must drop it, not admit a lone surrogate.
    // 本文の文字数上限をまたぐ位置に絵文字のペアを置き、本文のスライスが上位サロゲートで終わるようにする。
    // 後退処理はそれを落とさなければならず、孤立サロゲートを受け入れてはならない。
    const text = fitInboundText(
      'x'.repeat(coreCharLimit - 1) + '😀'.repeat(100),
    );
    expect(text.endsWith(notice)).toBe(true);
    expect(text).toBe('x'.repeat(coreCharLimit - 1) + notice);
    expect(text.isWellFormed()).toBe(true);
  });

  // 【補足】上記の各種入力について、通知付きの結果が文字数・バイト数の両方の上限に収まることをまとめて検証。
  it('the marked result fits both server bounds', () => {
    for (const input of [
      'x'.repeat(charLimit + 500),
      'a' + '中'.repeat(25_000),
      'a' + '😀'.repeat(20_000),
      String.fromCharCode(1).repeat(20_000),
    ]) {
      const text = fitInboundText(input);
      expect(text.length).toBeLessThanOrEqual(charLimit);
      expect(encodedBytes(text)).toBeLessThanOrEqual(byteLimit);
      expect(text.endsWith(notice)).toBe(true);
    }
  });
});
