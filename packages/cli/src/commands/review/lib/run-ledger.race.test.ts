/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The single-read property of the ledger writers, pinned by fault injection.
//
// The clobber guard used to decide from a SECOND read: "did the read fail?"
// asked once to build `entries`, then again to decide whether a present file
// was preserved. A transient fault (EMFILE, an AV scanner's EPERM) that
// cleared between the two reads defeated the guard — the first read failed,
// the guard's read succeeded, and the append rewrote the whole ledger from
// the empty fallback, erasing every recorded session. These probes live in
// their own file because they inject faults; every other run-ledger test
// runs against the real filesystem.
//
// `node:fs` is a sealed ESM namespace under the runner (vi.mock does not
// reach the module under test and vi.spyOn cannot redefine the export), so
// the faults go through the module's own `ledgerIoForTests` seam.
// 障害を注入して、台帳の書き手が一度だけ読むことを検証する。
// 以前はエントリ構築時に読み、存在するファイルを保全するかを決める際にも読み直していた。
// 一時的な EMFILE やウイルス対策スキャナーによる EPERM がその間に解消すると、初回が失敗して確認時には成功し、空の代替値から台帳を書き直して全セッションを消してしまった。
// 障害を注入するテストはこのファイルに分け、他の run-ledger テストは実際のファイルシステムを使う。
// 実行環境では node:fs は封印された ESM 名前空間で、vi.mock が対象モジュールに届かず vi.spyOn でもエクスポートを再定義できないので、モジュール自身の ledgerIoForTests を介して障害を発生させる。
//
// 【補足】このファイルの役割: run-ledger.ts（レビュー実行の台帳 = 計画ファイルの隣に置く run-sessions / resume マーカー）
// の書き込み処理が「一度だけ読む」ことを、障害注入で固定するテスト。
// ledgerIoForTests は run-ledger.ts が内部で使う fs 関数（readFileSync / statSync 等）をまとめたオブジェクトで、
// テストから vi.spyOn で差し替えられる「継ぎ目（seam）」。Java でいえばテスト用に DI した I/O ラッパーに相当する。
// 通常のテストは run-ledger.test.ts にある。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendRunSession,
  ledgerIoForTests,
  readResumeMarker,
  recordResume,
  resumeMarkerPath,
  runSessionsPath,
  sessionEntryCount,
} from './run-ledger.js';

let root: string;
let plan: string;

// 【補足】envOf: 台帳の書き手が読む環境変数（プロジェクトディレクトリとセッション ID）を組み立てる。
// transient: Node.js の fs エラーと同じく code プロパティ（'EMFILE' 等）を持つ Error を作る。
// Object.assign で既存オブジェクトにプロパティを追加しており、戻り値の型は Error & { code: string }。
const envOf = (sessionId: string): NodeJS.ProcessEnv => ({
  QWEN_CODE_PROJECT_DIR: root,
  QWEN_CODE_SESSION_ID: sessionId,
});

const transient = (code: string): Error =>
  Object.assign(new Error(code), { code });

// 【補足】各テストごとに一時ディレクトリを作り、計画ファイル（qwen-review-pr-7-fetch.json）を置く。
// realpathSync は macOS の /var → /private/var のようなシンボリックリンクを解決し、パス比較のずれを防ぐ。
// afterEach の vi.restoreAllMocks() で spyOn による差し替えを元に戻す。
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'run-ledger-race-')));
  plan = join(root, 'qwen-review-pr-7-fetch.json');
  writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('single-read ledger writers', () => {
  it('the append decides from exactly ONE read of the ledger', () => {
    // Structural pin: with one read there is no between-reads window for a
    // transient fault to clear in. A reintroduced guard read turns this red
    // before any race does.
    // 読み取りが一度だけなら、二つの読み取りの間で一時障害が消える余地はない。
    // 確認用の再読が復活すれば、実際の競合が起きる前にこのテストで検出する。
    appendRunSession(plan, envOf('S1'));
    const spy = vi.spyOn(ledgerIoForTests, 'readFileSync');
    appendRunSession(plan, envOf('S2'));
    const ledgerReads = spy.mock.calls.filter(
      (c) => c[0] === runSessionsPath(plan),
    );
    expect(ledgerReads).toHaveLength(1);
    expect(sessionEntryCount(plan)).toBe(2);
  });

  // 【補足】mockImplementationOnce は「次の 1 回だけ」例外を投げる。台帳の読み取りが失敗したら追記をあきらめ、
  // 空の一覧から書き直して既存エントリを消さないことを確認する。
  it('a transient fault on that one read refuses the append, never clobbers', () => {
    appendRunSession(plan, envOf('S1'));
    const before = readFileSync(runSessionsPath(plan), 'utf8');
    vi.spyOn(ledgerIoForTests, 'readFileSync').mockImplementationOnce(() => {
      throw transient('EMFILE');
    });
    appendRunSession(plan, envOf('S2'));
    // S2's append was skipped — one entry lost — but S1 survives: the
    // failure direction is "skip one", never "erase all".
    // S2 の追記は省かれて1件失うが、S1 は残る。
    // 失敗しても失うのは1件で、全件を消すことはない。
    expect(readFileSync(runSessionsPath(plan), 'utf8')).toBe(before);
    expect(sessionEntryCount(plan)).toBe(1);
  });

  // 【補足】再開（resume）マーカーの記録でも同じ方針: 読み取り失敗時は記録を見送り、既存の S1 を保つ。
  it('a transient fault on the marker read refuses the record, never clobbers', () => {
    recordResume(plan, envOf('S1'));
    const before = readFileSync(resumeMarkerPath(plan), 'utf8');
    vi.spyOn(ledgerIoForTests, 'readFileSync').mockImplementationOnce(() => {
      throw transient('EPERM');
    });
    recordResume(plan, envOf('S2'));
    expect(readFileSync(resumeMarkerPath(plan), 'utf8')).toBe(before);
    expect(readResumeMarker(plan).resumes.map((r) => r.sessionId)).toEqual([
      'S1',
    ]);
  });

  it('a transient plan-stat fault refuses the append, never clobbers', () => {
    // The fence used to be computed from a SEPARATE stat inside the read
    // path: a transient failure there dropped every entry while the
    // writer's own stat succeeded, and the append rewrote the intact file
    // from the empty list. One stat now serves the fence and the new entry.
    // 以前は読み取り側が別の stat で時刻の境界を計算していた。
    // その一時的な失敗で全エントリが落ちても、書き手の stat は成功し得るため、空の一覧から正常なファイルを書き直してしまった。
    // 今は同じ1回の stat を境界と新規エントリに使う。
    appendRunSession(plan, envOf('S1'));
    const before = readFileSync(runSessionsPath(plan), 'utf8');
    vi.spyOn(ledgerIoForTests, 'statSync').mockImplementationOnce(() => {
      throw transient('EPERM');
    });
    appendRunSession(plan, envOf('S2'));
    expect(readFileSync(runSessionsPath(plan), 'utf8')).toBe(before);
  });
});
