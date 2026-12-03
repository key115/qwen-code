/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { buildOrderedUuidChain } from './conversation-chain.js';
import type { ChatRecord } from '../services/chatRecordingService.js';

// 【補足】このファイルの役割: conversation-chain.ts の buildOrderedUuidChain の単体テスト。
// セッション記録（JSONL）の各レコードは uuid と parentUuid（親レコードの uuid）を持ち、
// 末尾（leaf）から parentUuid を辿ることで「現在の会話の流れ」を古い順の uuid 列として復元する。
// 主な呼び出し元: packages/core/src/agents/background-agent-resume.ts（バックグラウンドエージェントの再開）。
// 書き込み失敗で親レコードが欠落した場合に「欠落（gap）を報告するだけで、手前の会話断片を勝手に
// つなぎ直さない（stitch しない）」こと、巻き戻し（rewind）で捨てた枝を復活させないこと、循環で
// 無限ループしないことを検証する。

// 【補足】テスト用の最小 ChatRecord を作るヘルパー。uuid と parentUuid 以外は固定のダミー値。
function rec(uuid: string, parentUuid: string | null): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: 's',
    timestamp: '2026-01-01T00:00:00.000Z',
    type: 'user',
    message: { role: 'user', parts: [{ text: uuid }] },
    cwd: '/tmp',
    version: '0.0.0',
  };
}

describe('buildOrderedUuidChain', () => {
  it('returns [] for empty input', () => {
    expect(buildOrderedUuidChain([])).toEqual({ uuids: [], gaps: [] });
  });

  // 【補足】欠落のない正常な鎖では、detectGaps オプションの ON/OFF で結果が変わらないことを確認する。
  it('walks a clean chain identically regardless of detectGaps', () => {
    const records = [rec('a1', null), rec('a2', 'a1'), rec('a3', 'a2')];
    const off = buildOrderedUuidChain(records, { detectGaps: false });
    const on = buildOrderedUuidChain(records, { detectGaps: true });

    expect(off.uuids).toEqual(['a1', 'a2', 'a3']);
    expect(off.gaps).toEqual([]);
    expect(on.uuids).toEqual(['a1', 'a2', 'a3']);
    expect(on.gaps).toEqual([]);
  });

  it('truncates at a missing parent and does NOT report a gap when detectGaps is off', () => {
    const records = [
      rec('a1', null),
      rec('a2', 'a1'),
      rec('b1', 'MISSING'),
      rec('b2', 'b1'),
    ];
    const res = buildOrderedUuidChain(records, { detectGaps: false });
    // Walk from the last physical record (b2) stops at b1's missing parent.
    // （ファイル上で最後のレコード b2 から辿ると、b1 の親が存在しないところで止まる。）
    expect(res.uuids).toEqual(['b1', 'b2']);
    expect(res.gaps).toEqual([]);
  });

  it('records the gap but does NOT stitch the earlier island (detectGaps on)', () => {
    const records = [
      rec('a1', null),
      rec('a2', 'a1'),
      rec('b1', 'MISSING'),
      rec('b2', 'b1'),
    ];
    const res = buildOrderedUuidChain(records, { detectGaps: true });

    // Only the reachable tail island — the earlier island is NOT reconstructed.
    // （末尾から到達できる「島」だけを返す。手前の島 a1/a2 は再構成しない。
    // 欠落箇所は gaps に childUuid と missingParentUuid の組で報告される。）
    expect(res.uuids).toEqual(['b1', 'b2']);
    expect(res.uuids).not.toContain('a1');
    expect(res.uuids).not.toContain('a2');
    expect(res.gaps).toEqual([
      { childUuid: 'b1', missingParentUuid: 'MISSING' },
    ]);
  });

  it('does NOT restore a rewound-away branch when the rewind marker is missing', () => {
    // wenshao's repro: a completed branch u1->a1->u2->a2, then a `rewind` record
    // (dropped in the same write failure), then the post-rewind turn u3 whose
    // parent is the missing rewind uuid. u3 is an ordinary record, so the old
    // (stitching) behavior would bridge to a2 and resurrect the discarded
    // branch. Detect-only must return just the post-rewind branch.
    //
    // 日本語
    // wenshao 氏の再現手順: 完了済みの枝 u1->a1->u2->a2 があり、次に `rewind`（巻き戻し）レコードが
    // あった（同じ書き込み失敗で欠落）、その後に巻き戻し後のターン u3 が続き、u3 の親は欠落した
    // rewind の uuid になっている。u3 は普通のレコードなので、旧来の（つなぎ直す）挙動では a2 へ
    // 橋渡ししてしまい、捨てたはずの枝が復活していた。検出のみ（detect-only）の挙動では
    // 巻き戻し後の枝だけを返さなければならない。
    // 【補足】つまり「欠落を勝手に推測で埋めると、ユーザーが取り消した会話がモデルに再び送られる」
    // という実害があったため、つなぎ直しをやめた経緯を固定するテスト。
    const records = [
      rec('u1', null),
      rec('a1', 'u1'),
      rec('u2', 'a1'),
      rec('a2', 'u2'),
      rec('u3', 'missing-rewind'), // leaf; parent = dropped rewind marker （末端。親は欠落した rewind マーカー）
    ];
    const res = buildOrderedUuidChain(records, { detectGaps: true });

    expect(res.uuids).toEqual(['u3']);
    for (const discarded of ['u1', 'a1', 'u2', 'a2']) {
      expect(res.uuids).not.toContain(discarded);
    }
    expect(res.gaps).toEqual([
      { childUuid: 'u3', missingParentUuid: 'missing-rewind' },
    ]);
  });

  // 【補足】a1 と a2 が互いを親にする循環（破損データ）でも、訪問済みチェックにより
  // 無限ループせず部分的な結果を返すことを確認する。
  it('returns a partial transcript on a parentUuid cycle without hanging', () => {
    const records = [rec('a1', 'a2'), rec('a2', 'a1')];
    const res = buildOrderedUuidChain(records, { detectGaps: true });
    expect(res.uuids.length).toBeLessThanOrEqual(2);
  });

  // 【補足】leafUuid を指定すると、ファイル末尾ではなくその uuid から遡る（途中の時点まで復元できる）。
  // 存在しない leafUuid なら空結果になることも次のテストで確認する。
  it('honors an explicit leafUuid', () => {
    const records = [rec('a1', null), rec('a2', 'a1'), rec('a3', 'a2')];
    const res = buildOrderedUuidChain(records, { leafUuid: 'a2' });
    expect(res.uuids).toEqual(['a1', 'a2']);
  });

  it('returns empty for a leafUuid not backed by any record', () => {
    const records = [rec('a1', null), rec('a2', 'a1')];
    const res = buildOrderedUuidChain(records, { leafUuid: 'nope' });
    expect(res).toEqual({ uuids: [], gaps: [] });
  });
});
