/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  MANAGED_SESSION_LIMITS,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import {
  ManagedSessionCommitRejectedError,
  scanManagedSessionJournal,
  type ManagedSessionJournalHandle,
} from './managed-session-storage.js';

// 【補足】このファイルの役割: managed-session-authority.ts の LocalManagedSessionAuthority
// （Managed セッションのイベントログを検証・記録する「権威」）の履歴読み取り API と、
// 結果不明の追記（unsettled append）からの復旧の単体テスト。
// - eventsInSequenceRange / readEvents / lastEventOfKind が、範囲・ページ・種別ごとの最新を
//   全件走査せずに返し、境界値（小数・NaN・Infinity）の意味を保つこと
// - 拒否されたコミットが履歴に現れないこと
// - 追記の結果が不明（ManagedSessionAppendUnsettledError）のとき、journal.settleAppend() で
//   'landed'（実は書けていた）/'absent'（書けていない）を確定し、同じバイト列で再送・適用すること
// ジャーナルはメモリ上のチャンク配列で模擬し、submitInput 1 回ごとに 2 イベント
// （input.accepted と wake.requested）が追記される。

// 【補足】テスト全体で使うセッションキーと、ダミーの永続リソース参照（中身は検証されない固定値）。
const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const reference: ManagedSessionDurableRef = {
  resourceId: 'resource',
  kind: 'test-resource',
  schemaVersion: 1,
  byteLength: 4,
  digest: 'b'.repeat(64),
};

// 【補足】テスト用のハーネスを組み立てる。
// - journal: appendTransaction で JSONL を chunks に追記し、read で scanManagedSessionJournal により再解析する
//   メモリ上のジャーナル。read が返す events 配列は Proxy（代理オブジェクト）で包み、数値添字アクセスの回数を
//   visits.count に数える（= 履歴読み取りで何件の要素に触れたかを計測する）。
// - open: 同じジャーナルから権威を開く（再オープン = コールドスタートを模す）。now で時計を差し替え可能。
// - submit: 指定番号の入力を submitInput で送る（commandId / inputId は番号から決まるので、同じ番号は再送扱い）。
// inputCount 件の入力を事前に送った状態で返す。
async function fixture(inputCount = 0, now?: () => number) {
  const chunks: Buffer[] = [];
  const visits = { count: 0 };
  let sealed = false;
  const journal: ManagedSessionJournalHandle = {
    sessionKey,
    async read(options) {
      const scan = scanManagedSessionJournal(
        Buffer.concat(chunks),
        sessionKey,
        options?.maxBytes,
      );
      return {
        ...scan,
        events: new Proxy(scan.events, {
          get(target, property, receiver) {
            if (typeof property === 'string' && /^\d+$/.test(property)) {
              visits.count++;
            }
            return Reflect.get(target, property, receiver);
          },
        }),
      };
    },
    async appendTransaction(records) {
      chunks.push(
        Buffer.from(
          records.map((record) => `${JSON.stringify(record)}\n`).join(''),
        ),
      );
    },
    async seal() {
      sealed = true;
    },
    get writerSealed() {
      return sealed;
    },
    async abort() {},
  };
  const open = () =>
    LocalManagedSessionAuthority.open({
      journal,
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      ...(now === undefined ? {} : { now }),
      create: {
        definitionRef: reference,
        rootSnapshotRef: reference,
        createdBy: 'daemon',
      },
    });
  const submit = (authority: LocalManagedSessionAuthority, id: number) =>
    authority.submitInput(
      {
        operation: 'submitInput',
        commandId: `command-${id}`,
        sessionKey,
        contentDigest: reference.digest,
      },
      {
        inputId: `input-${id}`,
        turnId: `turn-${id}`,
        source: 'web_shell',
        contentRef: reference,
        admissionRef: reference,
        deadline: null,
        wakeReason: 'input',
      },
    );
  const authority = await open();
  for (let index = 1; index <= inputCount; index++) {
    await submit(authority, index);
  }
  return { authority, journal, visits, open, submit };
}

describe('managed authority history reads', () => {
  // 【補足】4096 イベントのログを再オープンした状態で、末尾 3 件の範囲読み取り・ページ読み取りが
  // 返す 3 件の要素にしか触れないこと（全件走査しない = O(返却件数)）、存在しない種別の最新取得は
  // インデックスで判定して要素に一切触れないことを計測する。
  // expect.soft は失敗してもテストを中断せず続行する（計測値を console.log で出してから判定するため）。
  it('visits only the returned tail range/page and does not scan for an absent kind', async () => {
    const harness = await fixture(2048);
    const authority = await harness.open();
    const through = authority.committedSequence;
    harness.visits.count = 0;
    expect(
      authority
        .eventsInSequenceRange(through - 2, through)
        .map((event) => event.sequence),
    ).toEqual([through - 2, through - 1, through]);
    const rangeVisits = harness.visits.count;
    harness.visits.count = 0;
    expect(
      authority
        .readEvents({ afterSequence: through - 3, limit: 3 })
        .map((event) => event.sequence),
    ).toEqual([through - 2, through - 1, through]);
    const pageVisits = harness.visits.count;
    harness.visits.count = 0;
    expect(authority.lastEventOfKind('tool.intent')).toBeUndefined();
    const latestVisits = harness.visits.count;
    console.log(
      JSON.stringify({
        committed: through,
        rangeVisits,
        pageVisits,
        latestVisits,
      }),
    );
    expect.soft(rangeVisits).toBe(3);
    expect.soft(pageVisits).toBe(3);
    expect.soft(latestVisits).toBe(0);
  });

  // 【補足】eventsInSequenceRange(from, to) の境界の意味を固定する（8 イベントのログで検証）:
  // - 両端を含む（inclusive）、範囲外はクリップ、小数の from は切り上げ・to は切り捨て
  // - from > to、NaN を含む、両端 Infinity などは空配列、-Infinity〜Infinity は全件
  // また返るイベントオブジェクトは同一参照だが、配列は呼び出しごとに新しいコピーであること、
  // 空のログでは空配列であることも確認する。
  it('preserves inclusive, clipped, fractional and non-finite range semantics', async () => {
    const { authority } = await fixture(4);
    const cases = [
      { from: 2, to: 5, expected: [2, 3, 4, 5] },
      { from: 2.2, to: 5.8, expected: [3, 4, 5] },
      { from: -10, to: 2, expected: [1, 2] },
      { from: 7, to: 100, expected: [7, 8] },
      { from: 5, to: 4, expected: [] },
      { from: NaN, to: 8, expected: [] },
      { from: 1, to: NaN, expected: [] },
      { from: Infinity, to: Infinity, expected: [] },
      { from: -Infinity, to: Infinity, expected: [1, 2, 3, 4, 5, 6, 7, 8] },
      { from: 1, to: -Infinity, expected: [] },
    ];
    for (const { from, to, expected } of cases) {
      expect(
        authority
          .eventsInSequenceRange(from, to)
          .map((event) => event.sequence),
      ).toEqual(expected);
    }
    const first = authority.readEvents({ limit: 1 })[0];
    expect(authority.eventsInSequenceRange(1, 1)[0]).toBe(first);
    expect(authority.eventsInSequenceRange(1, 8)).not.toBe(
      authority.eventsInSequenceRange(1, 8),
    );
    expect((await fixture()).authority.eventsInSequenceRange(1, 10)).toEqual(
      [],
    );
  });

  // 【補足】readEvents({ afterSequence, limit }) のカーソルと件数の扱いを固定する:
  // - afterSequence は「その番号より後」から。NaN・負数・-Infinity は先頭から、Infinity や末尾超えは空
  // - limit の小数や NaN は既存の挙動どおり実質的に件数制限として働かない（末尾まで返る）
  // - limit が 0 以下は 'limit must be positive' エラー
  // - limit 省略時は defaultReadEvents（100）件、Infinity でも maxReadEvents（256）件が上限
  it('preserves page cursor and existing numeric limit behavior', async () => {
    const { authority } = await fixture(4);
    const cases = [
      { after: 0, limit: 3, expected: [1, 2, 3] },
      { after: 1.5, limit: 2, expected: [2, 3] },
      { after: NaN, limit: 2, expected: [1, 2] },
      { after: -3, limit: 2, expected: [1, 2] },
      { after: Infinity, limit: 2, expected: [] },
      { after: -Infinity, limit: 2, expected: [1, 2] },
      { after: 100, limit: 2, expected: [] },
      { after: 5, limit: 1.5, expected: [6, 7, 8] },
      { after: 5, limit: NaN, expected: [6, 7, 8] },
    ];
    for (const { after, limit, expected } of cases) {
      expect(
        authority
          .readEvents({ afterSequence: after, limit })
          .map((event) => event.sequence),
      ).toEqual(expected);
    }
    for (const limit of [0, -1, -Infinity]) {
      expect(() => authority.readEvents({ limit })).toThrow(
        'limit must be positive',
      );
    }
    const { authority: large } = await fixture(256);
    expect(large.readEvents()).toHaveLength(
      MANAGED_SESSION_LIMITS.defaultReadEvents,
    );
    expect(large.readEvents({ limit: Infinity })).toHaveLength(
      MANAGED_SESSION_LIMITS.maxReadEvents,
    );
    expect(
      large
        .readEvents({ afterSequence: 510, limit: 3 })
        .map((event) => event.sequence),
    ).toEqual([511, 512]);
  });

  // 【補足】lastEventOfKind（種別ごとの最新イベント）が、新規書き込み・同一コマンドの再送（replayed=true で
  // 新規イベントは増えない）・再オープン後も正しく保たれ、未出現の種別では undefined を返すことを検証する。
  it('keeps latest-kind results current across live writes, retries and cold open', async () => {
    const harness = await fixture(2);
    expect(harness.authority.lastEventOfKind('input.accepted')?.sequence).toBe(
      3,
    );
    expect(harness.authority.lastEventOfKind('wake.requested')?.sequence).toBe(
      4,
    );
    const original = harness.authority.lastEventOfKind('input.accepted');
    await expect(harness.submit(harness.authority, 1)).resolves.toMatchObject({
      replayed: true,
    });
    expect(harness.authority.lastEventOfKind('input.accepted')).toBe(original);
    const reopened = await harness.open();
    expect(reopened.lastEventOfKind('input.accepted')).toEqual(original);
    await harness.submit(reopened, 3);
    expect(reopened.lastEventOfKind('input.accepted')?.sequence).toBe(5);
    expect(reopened.lastEventOfKind('wake.requested')?.sequence).toBe(6);
    expect(reopened.lastEventOfKind('checkpoint.committed')).toBeUndefined();
    expect(
      (await fixture()).authority.lastEventOfKind('input.accepted'),
    ).toBeUndefined();
  });

  // 【補足】ストアがコミットを明確に拒否（ManagedSessionCommitRejectedError）した場合、そのイベントは
  // どの履歴読み取りにも現れず、その後の同じ入力の再送は通常どおりコミットされることを検証する。
  // vi.spyOn(...).mockRejectedValueOnce は 1 回だけ失敗させ、2 回目以降は本物の実装を呼ぶ。
  it('does not publish rejected events into any history read', async () => {
    const harness = await fixture(1);
    const previous = harness.authority.lastEventOfKind('input.accepted');
    vi.spyOn(harness.journal, 'appendTransaction').mockRejectedValueOnce(
      new ManagedSessionCommitRejectedError(new Error('rejected')),
    );
    await expect(harness.submit(harness.authority, 2)).rejects.toThrow(
      'rejected',
    );
    expect(harness.authority.lastEventOfKind('input.accepted')).toBe(previous);
    expect(harness.authority.eventsInSequenceRange(3, 10)).toEqual([]);
    expect(harness.authority.readEvents({ afterSequence: 2 })).toEqual([]);
    await harness.submit(harness.authority, 2);
    expect(harness.authority.lastEventOfKind('input.accepted')?.sequence).toBe(
      3,
    );
  });

  // 【補足】追記の結果が不明になっても、同じ submit 呼び出しの中で settleAppend により確定して完了すること:
  // - 'landed': 実際には書けていたので、そのまま記録を適用する
  // - 'absent': 書けていなかったので、同じバイト列をもう一度追記してから適用する
  // どちらでも呼び出し元から見れば通常の成功（replayed=false）で、以降の同じ入力の再送は replayed=true になる。
  it.each(['landed', 'absent'] as const)(
    'resumes an unknown append on the same call when settlement is %s',
    async (outcome) => {
      const harness = await fixture(1);
      const append = harness.journal.appendTransaction.bind(harness.journal);
      harness.journal.settleAppend = async () => outcome;
      vi.spyOn(harness.journal, 'appendTransaction').mockImplementationOnce(
        async (records) => {
          if (outcome === 'landed') await append(records);
          throw new ManagedSessionAppendUnsettledError(new Error('unknown'));
        },
      );
      const receipt = await harness.submit(harness.authority, 2);
      expect(receipt.replayed).toBe(false);
      expect(
        harness.authority.lastEventOfKind('input.accepted')?.sequence,
      ).toBe(3);
      expect(
        harness.authority.lastEventOfKind('wake.requested')?.sequence,
      ).toBe(4);
      expect(
        harness.authority
          .readEvents({ afterSequence: 2 })
          .map((event) => event.sequence),
      ).toEqual([3, 4]);
      await expect(harness.submit(harness.authority, 2)).resolves.toMatchObject(
        { replayed: true },
      );
    },
  );

  // 【補足】1 回目の追記が不明 → settle が 'absent' → 再送もまた不明、という場合は、
  // 試行内容を保持したまま呼び出しを失敗させる（履歴には何も現れない）。
  // 次の submit の前に保留中の追記を再度確定させ（3 回目の書き込みで成功）、同じコマンドなので replayed=true で返る。
  it('keeps the original events when the same-command resubmit is also unsettled', async () => {
    const harness = await fixture(1);
    const previous = harness.authority.lastEventOfKind('input.accepted');
    const append = harness.journal.appendTransaction.bind(harness.journal);
    let writes = 0;
    harness.journal.settleAppend = async () => 'absent';
    vi.spyOn(harness.journal, 'appendTransaction').mockImplementation(
      async (records) => {
        writes += 1;
        if (writes < 3) {
          throw new ManagedSessionAppendUnsettledError(new Error('unknown'));
        }
        await append(records);
      },
    );
    await expect(harness.submit(harness.authority, 2)).rejects.toThrow(
      'unknown',
    );
    expect(harness.authority.lastEventOfKind('input.accepted')).toBe(previous);
    expect(harness.authority.readEvents({ afterSequence: 2 })).toEqual([]);
    const receipt = await harness.submit(harness.authority, 2);
    expect(receipt.replayed).toBe(true);
    expect(writes).toBe(3);
    expect(harness.authority.lastEventOfKind('input.accepted')?.sequence).toBe(
      3,
    );
    expect(
      harness.authority
        .readEvents({ afterSequence: 2 })
        .map((event) => event.sequence),
    ).toEqual([3, 4]);
  });

  // 【補足】不明 → 'absent' → 再送が明確に拒否された場合は、その試行を破棄して呼び出しを失敗させるが、
  // 書き込み自体は停止しない（後続の input-3 は通常どおりシーケンス 3, 4 でコミットされる）。
  it('discards a rejected same-call resubmit without stopping later input', async () => {
    const harness = await fixture(1);
    harness.journal.settleAppend = async () => 'absent';
    const append = vi
      .spyOn(harness.journal, 'appendTransaction')
      .mockRejectedValueOnce(
        new ManagedSessionAppendUnsettledError(new Error('unknown')),
      )
      .mockRejectedValueOnce(
        new ManagedSessionCommitRejectedError(new Error('rejected')),
      );
    await expect(harness.submit(harness.authority, 2)).rejects.toThrow(
      'rejected',
    );
    expect(harness.authority.readEvents({ afterSequence: 2 })).toEqual([]);
    await expect(harness.submit(harness.authority, 3)).resolves.toMatchObject({
      replayed: false,
    });
    expect(append).toHaveBeenCalledTimes(3);
    expect(
      harness.authority.lastEventOfKind('input.accepted')?.payload['inputId'],
    ).toBe('input-3');
    expect(
      harness.authority
        .readEvents({ afterSequence: 2 })
        .map((event) => event.sequence),
    ).toEqual([3, 4]);
  });

  // 【補足】前の入力の再送が不明のまま残った状態で次の入力を送ると、まず保留中の試行を確定させ、
  // その再送が拒否されたら破棄して（例外は握りつぶす）、現在の入力（input-3）の処理を続行することを検証する。
  // 書き込み回数は 1)初回 2)再送 3)保留分の再送（拒否）4)input-3 の計 4 回。
  it('continues the current input when a previous unsettled resubmit is rejected', async () => {
    const harness = await fixture(1);
    harness.journal.settleAppend = async () => 'absent';
    const append = vi
      .spyOn(harness.journal, 'appendTransaction')
      .mockRejectedValueOnce(
        new ManagedSessionAppendUnsettledError(new Error('unknown')),
      )
      .mockRejectedValueOnce(
        new ManagedSessionAppendUnsettledError(new Error('still unknown')),
      )
      .mockRejectedValueOnce(
        new ManagedSessionCommitRejectedError(new Error('rejected')),
      );
    await expect(harness.submit(harness.authority, 2)).rejects.toThrow(
      'still unknown',
    );
    expect(harness.authority.readEvents({ afterSequence: 2 })).toEqual([]);
    await expect(harness.submit(harness.authority, 3)).resolves.toMatchObject({
      replayed: false,
    });
    expect(append).toHaveBeenCalledTimes(4);
    expect(
      harness.authority.lastEventOfKind('input.accepted')?.payload['inputId'],
    ).toBe('input-3');
    expect(
      harness.authority
        .readEvents({ afterSequence: 2 })
        .map((event) => event.sequence),
    ).toEqual([3, 4]);
  });

  // 【補足】settleAppend が「ジャーナルがフェンスされた（別の書き手が先に進んだ）」と判明させた場合は、
  // ログを信頼できないため書き込みを恒久的に停止し、以降の submit は 'writes stopped' で失敗することを検証する。
  it('stops the writer when settlement finds the journal was fenced', async () => {
    const harness = await fixture(1);
    harness.journal.settleAppend = async () => {
      throw new ManagedSessionJournalFencedError('head moved');
    };
    vi.spyOn(harness.journal, 'appendTransaction').mockRejectedValueOnce(
      new ManagedSessionAppendUnsettledError(new Error('unknown')),
    );
    await expect(harness.submit(harness.authority, 2)).rejects.toThrow(
      'head moved',
    );
    await expect(harness.submit(harness.authority, 3)).rejects.toThrow(
      'writes stopped',
    );
    expect(harness.authority.readEvents({ afterSequence: 2 })).toEqual([]);
  });

  // 【補足】settle の待ち予算（UNSETTLED_RESUME_BUDGET_MS = 30 秒）を超えたら、待機（250ms の setTimeout）せずに
  // 追加の読み取りを 1 回だけ許し、それでも不明なら失敗させることを検証する。
  // 時計（now）を差し替え、settleAppend のたびに 30 秒進めることで、実時間を待たずに予算切れを再現している。
  it('allows one settle read after the resume budget without waiting', async () => {
    let clock = 1_000;
    const harness = await fixture(1, () => clock);
    let reads = 0;
    harness.journal.settleAppend = async () => {
      reads += 1;
      clock += 30_000;
      throw new ManagedSessionAppendUnsettledError(new Error('still unknown'));
    };
    vi.spyOn(harness.journal, 'appendTransaction').mockRejectedValue(
      new ManagedSessionAppendUnsettledError(new Error('still unknown')),
    );
    await expect(harness.submit(harness.authority, 2)).rejects.toThrow(
      'still unknown',
    );
    expect(reads).toBe(2);
    expect(harness.authority.readEvents({ afterSequence: 2 })).toEqual([]);
  });
});
