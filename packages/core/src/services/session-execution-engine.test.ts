/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-execution-engine.ts の SessionExecutionEngineAccumulator の単体テスト。
// セッションが 'legacy'（従来の実行経路）と 'managed'（管理された実行経路）のどちらの実行エンジンに
// 所有されているかを、トランスクリプト（JSONL）の `session_execution_engine` レコードから判定する集計器。
// 判定結果は status: 'verified'（所有者が確定）または 'unavailable'（判定不能、理由 reason 付き）。
// 別エンジンのセッションを誤って再開するとログが混在・破損するため、曖昧なら必ず 'unavailable' に倒す
// 安全側の設計であり、テストはその各理由（空・他セッション混入・行の破損・不正/矛盾する所有者記録）を網羅する。
// 後半では、増分読み込み（snapshot() で途中状態を保存し fromSnapshot() で再開）が
// 一括読み込みと完全に同じ結果になることを検証する（session-transcript-reader.ts のインデックス再利用用）。
import { describe, expect, it } from 'vitest';
import {
  SessionExecutionEngineAccumulator,
  type SessionExecutionSnapshot,
} from './session-execution-engine.js';

// 【補足】finish() に渡すファイル状態のスナップショット（パス・デバイス番号 dev・inode 番号 ino・サイズ）。
// 判定結果にそのまま含まれ、どの時点のファイルを検証したかを呼び出し元が照合できるようにする。
const snapshot: SessionExecutionSnapshot = {
  filePath: '/tmp/session.jsonl',
  dev: 1,
  ino: 1,
  size: 4,
  lastUpdated: '2026-01-01T00:00:00.000Z',
};

// 【補足】トランスクリプトの 1 レコード（1 行の JSON）を作るヘルパー。共通項目を fields で上書きする。
function line(fields: Record<string, unknown>): string {
  return JSON.stringify({
    uuid: 'rec-1',
    parentUuid: null,
    sessionId: 's1',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/workspace',
    version: 'test',
    ...fields,
  });
}

// 【補足】ユーザー発話レコード。sessionId を変えると「別セッションの記録が混入した」状態を作れる。
function userRecord(sessionId = 's1', uuid = 'rec-1'): string {
  return line({
    uuid,
    sessionId,
    type: 'user',
    message: { role: 'user', parts: [{ text: 'hello' }] },
  });
}

// 【補足】所有者レコード（session_execution_engine）を作る。engine はエンジン名、version は記録形式の版。
function ownerRecord(engine: string, version = 1, uuid = 'owner-1'): string {
  return line({
    uuid,
    type: 'system',
    subtype: 'session_execution_engine',
    systemPayload: { version, engine },
  });
}

describe('SessionExecutionEngineAccumulator', () => {
  // 【補足】レコードが 1 件も無いと所有者を判断できないので 'empty transcript' で unavailable。
  it('reports an empty transcript as unavailable', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    expect(accumulator.finish(snapshot)).toEqual({
      status: 'unavailable',
      sessionId: 's1',
      snapshot,
      reason: 'empty transcript',
    });
  });

  // 【補足】sessionId が異なるレコードが混ざったトランスクリプトは信用できないため unavailable にする。
  it('reports a record from another session as an invalid transcript record', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine(userRecord('other-session'), snapshot.filePath);
    expect(accumulator.finish(snapshot)).toEqual({
      status: 'unavailable',
      sessionId: 's1',
      snapshot,
      reason: 'invalid transcript record',
    });
  });

  // 【補足】途中で切れた行（書き込み途中のクラッシュ等で JSON が壊れた "torn" 行）があると
  // sourceComplete が false になり、'incomplete transcript' として扱う。
  it('reports a torn physical line as an incomplete transcript', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine('{"uuid":"rec-1', snapshot.filePath);
    expect(accumulator.sourceComplete).toBe(false);
    expect(accumulator.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'incomplete transcript',
    });
  });

  // 【補足】所有者レコードの version が未知（2）の場合は、解釈できないので 'invalid owner record'。
  it('reports an owner record with an unknown version as invalid owner record', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine(ownerRecord('managed', 2), snapshot.filePath);
    expect(accumulator.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'invalid owner record',
    });
  });

  // 【補足】engine 名が既知の 'legacy' / 'managed' 以外（'hosted'）の場合も 'invalid owner record'。
  it('reports an owner record with an unknown engine as invalid owner record', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine(ownerRecord('hosted'), snapshot.filePath);
    expect(accumulator.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'invalid owner record',
    });
  });

  // 【補足】systemPayload がオブジェクトでない（文字列）場合、parseLine が例外を投げずに
  // 'invalid owner record' として記録すること（読込全体を落とさない）を確認する。
  it('reports an owner record whose payload is not an object as invalid owner record', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    expect(() =>
      accumulator.parseLine(
        line({
          type: 'system',
          subtype: 'session_execution_engine',
          systemPayload: 'managed',
        }),
        snapshot.filePath,
      ),
    ).not.toThrow();
    expect(accumulator.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'invalid owner record',
    });
  });

  // 【補足】異なるエンジンを名乗る所有者レコードが 2 つある場合は 'conflicting owners'（矛盾）とする。
  it('reports two owner records naming different engines as conflicting owners', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine(
      ownerRecord('managed', 1, 'owner-1'),
      snapshot.filePath,
    );
    accumulator.parseLine(
      ownerRecord('legacy', 1, 'owner-2'),
      snapshot.filePath,
    );
    expect(accumulator.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'conflicting owners',
    });
  });

  // 【補足】所有者レコードが無い完全なトランスクリプトは、導入前に作られた旧セッションとみなし
  // engine: 'legacy'、recorded: false（明示的な記録ではなく推定）として verified にする。
  it('verifies a complete legacy transcript with no owner record', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine(userRecord(), snapshot.filePath);
    expect(accumulator.finish(snapshot)).toEqual({
      status: 'verified',
      sessionId: 's1',
      snapshot,
      engine: 'legacy',
      recorded: false,
    });
  });

  // 【補足】所有者レコードが 'managed' を明示していれば engine: 'managed'、recorded: true で verified。
  it('verifies a transcript whose owner record names managed', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    accumulator.parseLine(ownerRecord('managed'), snapshot.filePath);
    accumulator.parseLine(userRecord(), snapshot.filePath);
    expect(accumulator.finish(snapshot)).toEqual({
      status: 'verified',
      sessionId: 's1',
      snapshot,
      engine: 'managed',
      recorded: true,
    });
  });

  // 【補足】parseLine() は [{ value: 生の JSON 値, record: 検証・正規化済みレコード }] の配列を返す。
  // 生の値には未知のプロパティ（'kept-only-in-raw'）が残り、正規化側では落ちることを確認する。
  it('returns the raw value alongside the validated record', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    const raw = line({
      sessionId: 's1',
      type: 'user',
      message: {
        role: 'user',
        parts: [{ text: 'hi' }],
        'kept-only-in-raw': true,
      },
    });
    // validateTranscriptRecord returns a fresh normalized object that
    // rebuilds `message` as {role, parts} only, so the two halves of the
    // pair are independently meaningful and each must be pinned.
    // 日本語
    // validateTranscriptRecord は `message` を {role, parts} だけで作り直した新しい正規化オブジェクトを返す。
    // そのため組の 2 つの値（value と record）はそれぞれ独立した意味を持ち、両方を固定して検証する必要がある。
    expect(accumulator.parseLine(raw, snapshot.filePath)).toEqual([
      {
        value: JSON.parse(raw),
        record: expect.objectContaining({
          uuid: 'rec-1',
          sessionId: 's1',
          message: { role: 'user', parts: [{ text: 'hi' }] },
        }),
      },
    ]);
  });

  // 【補足】検証に失敗したレコードでも、配列内に「record: undefined」の枠を 1 つ残すことを確認する。
  it('keeps a slot for a physical record that fails validation', () => {
    const accumulator = new SessionExecutionEngineAccumulator('s1');
    const raw = JSON.stringify({ not: 'a transcript record' });
    // One entry per physical record, even when the record half is undefined:
    // buildIndex counts fragments over these slots and the snapshot reader
    // pushes every value, so the array must stay 1:1 with the parsed lines.
    // 日本語
    // record 側が undefined でも、物理レコード 1 件につき 1 エントリを返す。buildIndex はこの枠の数で
    // 断片（fragment）を数え、スナップショットリーダーはすべての value を積むため、配列は解析した行と
    // 1 対 1 に対応していなければならない。
    expect(accumulator.parseLine(raw, snapshot.filePath)).toEqual([
      { value: JSON.parse(raw), record: undefined },
    ]);
  });

  // 【補足】増分読み込みの正しさを 6 つのシナリオで検証する。どのシナリオも
  // 「先頭部分（prefix）だけ読んだ集計器の snapshot() → fromSnapshot() で復元 → 残り（tail）を読む」結果が
  // 「最初から全部を一度に読んだ」結果と一致することを確かめる。ここがずれると、
  // ファイル追記のたびに差分だけ読む最適化が、所有者判定を誤らせてしまう。
  it('restores exact execution-engine state from snapshot() across incremental appends, conflicts, and torn tails', () => {
    // 1. Managed owner in prefix + normal user record in tail.
    // 日本語: 1. 先頭部分に managed の所有者レコード、末尾部分に通常のユーザーレコードがある場合。
    const fullManaged = new SessionExecutionEngineAccumulator('s1');
    const prefixManaged = new SessionExecutionEngineAccumulator('s1');
    const managedOwner = ownerRecord('managed', 1, 'owner-m');
    const u1 = userRecord('s1', 'u1');
    fullManaged.parseLine(managedOwner, snapshot.filePath);
    fullManaged.parseLine(u1, snapshot.filePath);
    prefixManaged.parseLine(managedOwner, snapshot.filePath);
    const resumedManaged = SessionExecutionEngineAccumulator.fromSnapshot(
      's1',
      prefixManaged.snapshot(),
    );
    resumedManaged.parseLine(u1, snapshot.filePath);
    expect(resumedManaged.finish(snapshot)).toEqual(
      fullManaged.finish(snapshot),
    );
    expect(resumedManaged.finish(snapshot)).toMatchObject({
      status: 'verified',
      engine: 'managed',
      recorded: true,
    });

    // 2. Conflicting owner appended in tail must match single-pass conflict result.
    // 日本語: 2. 末尾部分に矛盾する所有者レコードが追記された場合、一括読み込み時の矛盾判定と一致すること。
    const fullConflict = new SessionExecutionEngineAccumulator('s1');
    const legacyOwner = ownerRecord('legacy', 1, 'owner-l');
    fullConflict.parseLine(managedOwner, snapshot.filePath);
    fullConflict.parseLine(legacyOwner, snapshot.filePath);
    const resumedConflict = SessionExecutionEngineAccumulator.fromSnapshot(
      's1',
      prefixManaged.snapshot(),
    );
    resumedConflict.parseLine(legacyOwner, snapshot.filePath);
    expect(resumedConflict.finish(snapshot)).toEqual(
      fullConflict.finish(snapshot),
    );
    expect(resumedConflict.finish(snapshot)).toMatchObject({
      status: 'unavailable',
    });

    // 3. Torn line in prefix stays incomplete after fromSnapshot, and torn line in tail flips complete=false.
    // 日本語: 3. 先頭部分の壊れた行は fromSnapshot 後も「不完全」のまま残り、末尾の壊れた行は complete=false に切り替える。
    const tornPrefix = new SessionExecutionEngineAccumulator('s1');
    tornPrefix.parseLine('{"uuid":"torn', snapshot.filePath);
    const resumedTorn = SessionExecutionEngineAccumulator.fromSnapshot(
      's1',
      tornPrefix.snapshot(),
    );
    resumedTorn.parseLine(u1, snapshot.filePath);
    expect(resumedTorn.sourceComplete).toBe(false);
    expect(resumedTorn.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'incomplete transcript',
    });

    // 4. Non-empty legacy prefix snapshot with empty tail preserves hasRecords=true.
    // 日本語: 4. 空でない legacy の先頭スナップショット + 空の末尾では hasRecords=true が保たれること。
    const nonEmptyLegacy = new SessionExecutionEngineAccumulator('s1');
    nonEmptyLegacy.parseLine(u1, snapshot.filePath);
    const resumedNonEmpty = SessionExecutionEngineAccumulator.fromSnapshot(
      's1',
      nonEmptyLegacy.snapshot(),
    );
    expect(resumedNonEmpty.finish(snapshot)).toEqual(
      nonEmptyLegacy.finish(snapshot),
    );
    expect(resumedNonEmpty.finish(snapshot)).toMatchObject({
      status: 'verified',
      engine: 'legacy',
      recorded: false,
    });

    // 5. Clean prefix snapshot followed by a torn line in tail flips sourceComplete=false.
    // 日本語: 5. 問題のない先頭スナップショットの後に、末尾で壊れた行が来ると sourceComplete=false に切り替わること。
    const resumedBeforeTornTail =
      SessionExecutionEngineAccumulator.fromSnapshot(
        's1',
        nonEmptyLegacy.snapshot(),
      );
    expect(resumedBeforeTornTail.sourceComplete).toBe(true);
    resumedBeforeTornTail.parseLine('{"uuid":"torn-tail', snapshot.filePath);
    expect(resumedBeforeTornTail.sourceComplete).toBe(false);
    expect(resumedBeforeTornTail.finish(snapshot)).toMatchObject({
      status: 'unavailable',
      reason: 'incomplete transcript',
    });

    // 6. Empty prefix snapshot + user record in tail flips hasRecords=true.
    // 日本語: 6. 空の先頭スナップショット + 末尾にユーザーレコードがあれば hasRecords=true に切り替わること。
    const emptyPrefix = new SessionExecutionEngineAccumulator('s1');
    const resumedEmpty = SessionExecutionEngineAccumulator.fromSnapshot(
      's1',
      emptyPrefix.snapshot(),
    );
    resumedEmpty.parseLine(u1, snapshot.filePath);
    expect(resumedEmpty.finish(snapshot)).toMatchObject({
      status: 'verified',
      engine: 'legacy',
      recorded: false,
    });
  });
});
