/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lib/deadline.ts（/review の逆監査ループに対する時間予算・締め切りの管理）の単体テスト。
// 主な検証対象:
// - reverseAuditBudgetExhausted(): 残り時間が「予備時間（reserve）+ 推定ラウンドコスト」に足りないとき、
//   次の逆監査ラウンドを受け入れずに停止情報を返す（足りれば null）。
// - expectedRoundSeconds() / stampRound() / readRoundStamps(): ラウンドの受け入れ時刻を記録した
//   スタンプ（budget-rounds.json）から、ラウンドのコストを実測ベースで見積もる。
// - 締め切りの解決（resolveReviewDeadline、captureDeadline、parseDeadlineOption など）と、
//   停止マーカー（writeBudgetStop / readBudgetStop、ラウンド上限の停止）の読み書きと文言。
// 時刻は NOW_MS に固定した値を引数で渡し、実時計に依存しないようにしている。ファイルは一時ディレクトリに書く。
import { describe, it, expect, afterEach, vi } from 'vitest';

// The real fs, wrapped so the claim-write fault below is injectable
// under ANY uid: a permission-based stimulus does not fault for root
// (root ignores 0o555 mode bits), and ESM namespace objects are not
// configurable for vi.spyOn — the wrapper keeps every other export the
// real function (#9272).
//
// 日本語
// 本物の fs をラップし、下の「claim の書き込み失敗」をどの uid でも注入できるようにする:
// 権限ベースの刺激は root では失敗しない（root は 0o555 のモードビットを無視する）。また ESM の
// 名前空間オブジェクトは vi.spyOn で書き換え可能（configurable）ではない — ラッパーは他のすべての
// エクスポートを本物の関数のまま保つ（#9272）。
// 【補足】vi.hoisted() はモックのファクトリーより先に評価される値を作る（vi.mock はファイル先頭へ巻き上げられるため、
// 通常の const は参照できない）。テストから failClaimWrite を true にすると writeFileSync が EACCES を投げる。
const fsFault = vi.hoisted(() => ({ failClaimWrite: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mock = {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsFault.failClaimWrite) {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.writeFileSync(...args);
    },
  };
  return { ...mock, default: mock };
});
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUDGET_STOP_PHRASE,
  DEADLINE_ENV,
  RESERVE_ENV,
  COMPOSE_FLOOR_ENV,
  DEFAULT_RESERVE_SECONDS,
  DEFAULT_ROUND_SECONDS,
  DEFAULT_COMPOSE_FLOOR_SECONDS,
  DEFAULT_DEADLINE_SECONDS,
  budgetStopEntry,
  captureDeadline,
  describeResumedWall,
  hasReviewDeadline,
  effectiveMinimumDeadlineSeconds,
  minimumDeadlineSeconds,
  validateDeadlineFlag,
  parseDeadlineOption,
  planReserveSeconds,
  shortestDeadlineMinutes,
  resolveReviewDeadline,
  budgetStopEntryZh,
  claimRetirementDegradeNote,
  clearBudgetStop,
  clearRoundStamps,
  cheapestRebuildAdmissionSeconds,
  expectedAdmissionSeconds,
  minutesPhrase,
  wallLeftText,
  expectedRoundSeconds,
  readBudgetStop,
  readBudgetStopUnfenced,
  readRoundStamps,
  reverseAuditBudgetExhausted,
  reverseAuditBudgetMessage,
  ROUND_CAP_PHRASE,
  roundCapStopDisclosure,
  roundCapStopEntry,
  roundCapStopEntryZh,
  writeRoundCapStop,
  stampRound,
  verifyBudgetExhausted,
  verifyBudgetMessage,
  writeBudgetStop,
} from './deadline.js';
import { promptRecordDir } from './prompt-record.js';
import { appendRunSession } from './run-ledger.js';

// 【補足】固定の「現在時刻」（ミリ秒と秒）と、ラウンドを受け入れるのに必要な残り時間（予備時間 + 既定のラウンドコスト）。
const NOW_MS = 1_754_000_000_000;
const NOW_S = NOW_MS / 1000;
const REQUIRED = DEFAULT_RESERVE_SECONDS + DEFAULT_ROUND_SECONDS;

/** This test run's plan-capture instant: stamps and markers are fenced by
 * the plan's mtime (a rerun rewrites the plan), and the fixture clock here
 * is `NOW_MS`, not the wall clock — so the plan must be dated before the
 * records the tests write against it.
 *
 * 日本語
 * このテスト実行における計画の取得時刻: スタンプとマーカーは計画の mtime で柵が設けられ（再実行は計画を
 * 書き直す）、ここでのテスト用の時計は実時計ではなく `NOW_MS` である — そのため計画は、テストが
 * それに対して書く記録よりも前の日付にしておかなければならない。
 */
const PLAN_CAPTURED_MS = NOW_MS - 10_000_000;

// 【補足】計画ファイル（plan.json）の更新時刻（mtime）を過去にずらす。スタンプやマーカーは
// 「計画の mtime 以降に書かれたもの」だけが有効（mtime による柵 fence）なので、テストの記録より前にしておく。
function backdatePlan(p: string, atMs: number = PLAN_CAPTURED_MS): void {
  utimesSync(p, atMs / 1000, atMs / 1000);
}

// 【補足】reverseAuditBudgetExhausted(env, 推定ラウンド秒数, 現在時刻) のテスト。環境変数 DEADLINE_ENV
// （締め切りのエポック秒）と RESERVE_ENV（予備時間）を読み、ラウンドを受け入れられるかを判定する。
describe('reverseAuditBudgetExhausted — the round must fit, and its tail', () => {
  it('stays silent when no deadline resolves — no env, and no plan to read a wall from', () => {
    expect(
      reverseAuditBudgetExhausted({}, DEFAULT_ROUND_SECONDS, NOW_MS),
    ).toBeNull();
    expect(
      reverseAuditBudgetExhausted(
        { [DEADLINE_ENV]: '' },
        DEFAULT_ROUND_SECONDS,
        NOW_MS,
      ),
    ).toBeNull();
  });

  it('admits a round while round-plus-reserve still fits', () => {
    const env = { [DEADLINE_ENV]: String(NOW_S + REQUIRED + 60) };
    expect(
      reverseAuditBudgetExhausted(env, DEFAULT_ROUND_SECONDS, NOW_MS),
    ).toBeNull();
  });

  it('admits at EXACT cover — remaining equal to reserve plus round cost', () => {
    // The `>=` is the documented rule: exact cover admits. Pin the boundary
    // so a future "safety margin" edit cannot silently end the loop one
    // round early whenever remaining lands exactly on it.
    //
    // 日本語
    // `>=` は文書化された規則である: ちょうど足りる場合は受け入れる。この境界を固定し、将来「安全のための余裕」を
    // 足す編集が、残り時間がちょうどその値になるたびにループを 1 ラウンド早く黙って終わらせることがないようにする。
    const env = { [DEADLINE_ENV]: String(NOW_S + REQUIRED) };
    expect(
      reverseAuditBudgetExhausted(env, DEFAULT_ROUND_SECONDS, NOW_MS),
    ).toBeNull();
  });

  it('refuses a round the reserve alone would have admitted', () => {
    // The review's table: a round admitted at reserve + ε runs 28-53 minutes
    // and leaves the tail nothing. The gate must count the round itself.
    //
    // 日本語
    // レビューでの表: 予備時間 + ε で受け入れたラウンドは 28〜53 分かかり、末尾（最終的な取りまとめ）に何も残さない。
    // ゲートはラウンド自体のコストも数えなければならない。
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_RESERVE_SECONDS + 300),
    };
    const spent = reverseAuditBudgetExhausted(
      env,
      DEFAULT_ROUND_SECONDS,
      NOW_MS,
    );
    expect(spent).toEqual({
      remainingSeconds: DEFAULT_RESERVE_SECONDS + 300,
      reserveSeconds: DEFAULT_RESERVE_SECONDS,
      expectedRoundSeconds: DEFAULT_ROUND_SECONDS,
    });
  });

  // 【補足】RESERVE_ENV による予備時間の上書きが、緩める方向（600 秒）と厳しくする方向（1200 秒）の両方で効くこと。
  it('honours a reserve override, in both directions', () => {
    const env = {
      [DEADLINE_ENV]: String(NOW_S + 600 + DEFAULT_ROUND_SECONDS + 60),
      [RESERVE_ENV]: '600',
    };
    expect(
      reverseAuditBudgetExhausted(env, DEFAULT_ROUND_SECONDS, NOW_MS),
    ).toBeNull();
    env[RESERVE_ENV] = '1200';
    expect(
      reverseAuditBudgetExhausted(env, DEFAULT_ROUND_SECONDS, NOW_MS),
    ).not.toBeNull();
  });

  it('honours the reserve-0 escape hatch — only the round itself must fit', () => {
    // `r >= 0` (not `> 0`) is the documented escape hatch: reserve 0 keeps
    // only the refusal of a round that cannot finish before the deadline.
    // An edit to `> 0` would silently fall back to the 4800s default and
    // refuse the next round a full hour before the operator's deadline.
    //
    // 日本語
    // `r >= 0`（`> 0` ではない）は文書化された非常口である: 予備時間 0 では、締め切りまでに終わらない
    // ラウンドの拒否だけが残る。`> 0` に変えると黙って既定の 4800 秒に戻り、運用者の締め切りの丸 1 時間前に
    // 次のラウンドを拒否してしまう。
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_ROUND_SECONDS + 60),
      [RESERVE_ENV]: '0',
    };
    expect(
      reverseAuditBudgetExhausted(env, DEFAULT_ROUND_SECONDS, NOW_MS),
    ).toBeNull();
    env[DEADLINE_ENV] = String(NOW_S + DEFAULT_ROUND_SECONDS - 60);
    const spent = reverseAuditBudgetExhausted(
      env,
      DEFAULT_ROUND_SECONDS,
      NOW_MS,
    );
    expect(spent?.reserveSeconds).toBe(0);
  });

  // 【補足】締め切りの値が不正なら開いた側（停止しない）に倒れる。外側の強制終了が実行時間の上限を保証するため。
  it('fails OPEN on a malformed deadline — the outer kill still bounds the run', () => {
    for (const bad of ['soon', 'NaN', '-5', '0']) {
      expect(
        reverseAuditBudgetExhausted(
          { [DEADLINE_ENV]: bad },
          DEFAULT_ROUND_SECONDS,
          NOW_MS,
        ),
      ).toBeNull();
    }
  });

  // 【補足】予備時間の値が不正なら無視して既定値を使う。
  it('ignores a malformed reserve and keeps the default', () => {
    const env = {
      [DEADLINE_ENV]: String(NOW_S + REQUIRED - 1),
      [RESERVE_ENV]: 'an hour',
    };
    const spent = reverseAuditBudgetExhausted(
      env,
      DEFAULT_ROUND_SECONDS,
      NOW_MS,
    );
    expect(spent?.reserveSeconds).toBe(DEFAULT_RESERVE_SECONDS);
  });

  // 【補足】締め切りを過ぎている場合は、例外ではなく負の残り時間として報告する。
  it('reports a past deadline as negative remaining, not a crash', () => {
    const env = { [DEADLINE_ENV]: String(NOW_S - 120) };
    const spent = reverseAuditBudgetExhausted(
      env,
      DEFAULT_ROUND_SECONDS,
      NOW_MS,
    );
    expect(spent?.remainingSeconds).toBe(-120);
  });
});

// 【補足】ラウンドコストの見積もり（expectedRoundSeconds）のテスト。可能なら実測値を使い、
// 測れないときだけ定数 DEFAULT_ROUND_SECONDS を使う。plan() は一時ディレクトリに空の plan.json を作る。
describe('the round-cost estimate — measured when it can be', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function plan(): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(p, '{}');
    backdatePlan(p);
    return p;
  }

  it('falls back to the constant when nothing has been measured', () => {
    expect(expectedRoundSeconds(plan(), 1, NOW_MS)).toBe(DEFAULT_ROUND_SECONDS);
  });

  it('uses the previous round, admission to admission', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 2_400_000); // round 1 admitted 40 min ago （ラウンド 1 は 40 分前に受け入れられた）
    expect(expectedRoundSeconds(p, 2, NOW_MS)).toBe(2400);
  });

  it('prices from the COSTLIEST measured round, not the newest', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 3_000_000); // round 1 admitted 50 min ago （ラウンド 1 は 50 分前に受け入れられた）
    stampRound(p, 2, NOW_MS - 1_200_000); // round 2 admitted 20 min ago （ラウンド 2 は 20 分前に受け入れられた）
    // Round 1's span (admission to admission) is 30 minutes; round 2's
    // still-open span is 20. The reserve is the terminal round's only
    // cover, so the gate holds the worst case the run has proved — a
    // repair relaunch makes one round the expensive one, and a newest-only
    // estimate nets it away the round after it lands.
    //
    // 日本語
    // ラウンド 1 の区間（受け入れから次の受け入れまで）は 30 分、ラウンド 2 のまだ開いている区間は 20 分。
    // 予備時間は最終ラウンドの唯一の備えなので、ゲートは実行が実証した最悪の場合を保持する — 修復のための
    // 再起動で 1 つのラウンドが高くつくことがあり、最新だけの見積もりでは、それが着地した次のラウンドで相殺されて消えてしまう。
    expect(expectedRoundSeconds(p, 3, NOW_MS)).toBe(1800);
  });

  it('the costliest span can be a MIDDLE round', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 4_000_000);
    stampRound(p, 2, NOW_MS - 2_000_000); // round 1's span: 33 min （ラウンド 1 の区間: 33 分）
    stampRound(p, 3, NOW_MS - 1_500_000); // round 2's span: 8 min （ラウンド 2 の区間: 8 分）
    // Round 3's open span is 25 min; the max is round 1's 33-minute span —
    // neither the first nor the newest span measured from `now` alone.
    //
    // 日本語
    // ラウンド 3 の開いている区間は 25 分。最大はラウンド 1 の 33 分の区間である —
    // 最初の区間でも、`now` だけから測った最新の区間でもない。
    expect(expectedRoundSeconds(p, 4, NOW_MS)).toBe(2000);
  });

  it('ignores a stamp of the SAME round — a rebuild is not a round', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 2_400_000);
    stampRound(p, 2, NOW_MS - 60_000); // round 2 admitted a minute ago （ラウンド 2 は 1 分前に受け入れられた）
    // Rebuilding round 2 must not read its own stamp as "rounds cost 60s";
    // it reaches past it to round 1's.
    //
    // 日本語
    // ラウンド 2 を組み立て直すときに自分のスタンプを「ラウンドは 60 秒かかる」と読んではならない。それを越えてラウンド 1 のスタンプを使う。
    expect(expectedRoundSeconds(p, 2, NOW_MS)).toBe(2400);
  });

  // 【補足】不自然に短い観測値（30 秒）は下限の 600 秒に切り上げる。
  it('floors a suspiciously quick observation', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 30_000);
    expect(expectedRoundSeconds(p, 2, NOW_MS)).toBe(600);
  });

  it('stamps once per round, and the FIRST admission is the one that survives', () => {
    // First-wins is the load-bearing half: "refresh the stamp on rebuild"
    // (last-wins) also leaves one stamp, but a chunk rebuild late in a round
    // would then collapse the next round's estimate to the 600s floor and
    // the gate would admit a terminal round on headroom it does not have.
    //
    // 日本語
    // 重要なのは「最初が勝つ」の側である: 「組み立て直しでスタンプを更新する」（最後が勝つ）でもスタンプは
    // 1 つになるが、ラウンドの終盤のチャンクの組み立て直しで次のラウンドの見積もりが下限の 600 秒に潰れ、
    // ゲートは実際にはない余裕で最終ラウンドを受け入れてしまう。
    const p = plan();
    stampRound(p, 1, NOW_MS - 100);
    stampRound(p, 1, NOW_MS);
    expect(readRoundStamps(p)).toEqual([{ round: 1, atMs: NOW_MS - 100 }]);
  });

  it('claimRetirementDegradeNote claims once per round, per run (#9272)', () => {
    // The per-chunk builds of a round are separate CLI processes, so the
    // claim lives on disk beside the stamps: first claim prints, later
    // builds of the same round stay silent, a different round speaks, and
    // a NEW run (the plan re-captured at the same path) re-arms the note —
    // the retry's channel must not be silenced by the killed run's claim.
    //
    // 日本語
    // ラウンドのチャンクごとの組み立ては別々の CLI プロセスなので、claim（申告）はスタンプの横にディスク上で保持する:
    // 最初の claim は表示し、同じラウンドの後の組み立ては黙り、別のラウンドは表示し、「新しい」実行（同じパスで
    // 計画を取り直したもの）は注記を再び有効にする — 再試行の伝達経路が、強制終了された実行の claim で黙らされてはならない。
    const p = plan();
    expect(claimRetirementDegradeNote(p, 3)).toBe(true);
    expect(claimRetirementDegradeNote(p, 3)).toBe(false);
    expect(claimRetirementDegradeNote(p, 4)).toBe(true);
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(p, later, later);
    expect(claimRetirementDegradeNote(p, 3)).toBe(true);
  });

  it('claimRetirementDegradeNote fences on the STRICT plan mtime — a claim seconds before a re-capture is stale (#9272)', () => {
    // The slack-adjusted epoch would re-admit the dead run's claim here:
    // the claim lands, the retry re-captures the plan one second later,
    // and the retried run's NOTE must still print.
    //
    // 日本語
    // 余裕（slack）を加味したエポックだと、ここで死んだ実行の claim を再び受け入れてしまう:
    // claim が書かれ、再試行が 1 秒後に計画を取り直し、再試行した実行の注記はそれでも表示されなければならない。
    const p = plan();
    expect(claimRetirementDegradeNote(p, 3)).toBe(true);
    const oneSecondLater = new Date(Date.now() + 1_000);
    utimesSync(p, oneSecondLater, oneSecondLater);
    expect(claimRetirementDegradeNote(p, 3)).toBe(true);
  });

  it('claimRetirementDegradeNote fails OPEN when the record dir is uncreatable — silence is the only wrong answer (#9272)', () => {
    // The record path exists as a REGULAR FILE: the recursive mkdir
    // throws EEXIST — which is not a claim — and the note must still
    // print, or a dead record path swallows the degrade NOTE on every
    // round. Filesystem shape faults for every uid; a permission-based
    // stimulus (chmod 0o555) does not fault at all for a uid-0 run,
    // where root ignores the mode bits and the test passes through the
    // success path (#9272).
    //
    // 日本語
    // 記録先のパスが「通常のファイル」として存在する: 再帰的な mkdir は EEXIST を投げるが、それは claim ではなく、
    // 注記はそれでも表示されなければならない。さもないと壊れた記録パスが毎ラウンド劣化の注記を飲み込む。
    // ファイルシステムの形による失敗はどの uid でも起きるが、権限ベースの刺激（chmod 0o555）は uid 0 の実行では
    // まったく失敗しない — root はモードビットを無視し、テストは成功経路を素通りしてしまう（#9272）。
    const p = plan();
    writeFileSync(promptRecordDir(p), 'a file where the record dir goes');
    expect(claimRetirementDegradeNote(p, 3)).toBe(true);
  });

  it('claimRetirementDegradeNote fails OPEN when the claim write faults — for any uid (#9272)', () => {
    // The `wx` create's catch must read ONLY EEXIST as "claimed": an
    // EACCES fault on the write reports printable, or the degrade NOTE
    // is swallowed exactly when the filesystem is the thing that's
    // broken. The stimulus is an injected throw, not permission bits —
    // under uid 0 root ignores a 0o555 dir and the write succeeds,
    // leaving the catch branch this test exists to pin unexercised. The
    // claim file's ABSENCE proves the fault actually ran, so this
    // cannot pass vacuously through the success path.
    //
    // 日本語
    // `wx`（排他的作成）の catch は EEXIST「だけ」を「claim 済み」と読まなければならない: 書き込みの EACCES 失敗は
    // 「表示してよい」と報告する。さもないと、ファイルシステム自体が壊れているときにまさに劣化の注記が飲み込まれる。
    // 刺激は権限ビットではなく注入した例外である — uid 0 では root が 0o555 のディレクトリを無視して書き込みが成功し、
    // このテストが固定したい catch の分岐を通らないため。claim ファイルが「存在しない」ことで失敗が実際に
    // 起きたことを証明するので、成功経路を素通りして空虚に通ることはない。
    const p = plan();
    const claim = join(
      promptRecordDir(p),
      'retirement-degrade-note-round-3.json',
    );
    // 【補足】hoisted したフラグを立て、モック化した writeFileSync に EACCES を投げさせる。finally で必ず元に戻し、他のテストに影響させない。
    fsFault.failClaimWrite = true;
    try {
      expect(claimRetirementDegradeNote(p, 3)).toBe(true);
      expect(existsSync(claim)).toBe(false);
    } finally {
      fsFault.failClaimWrite = false;
    }
  });

  it('claimRetirementDegradeNote reclaims a non-file occupant and a stale claim (#9272)', () => {
    // The fence keys on SHAPE and the claim's own `atMs` vs the plan
    // epoch, not the occupant's mtime — filesystem mtimes are not
    // reliable across runners (#9272 CI). A directory at the claim path
    // is never a claim and is removed so the claim lands; a readable
    // claim older than the epoch belongs to the killed run and is
    // reclaimed. Both land a real claim, so the dedup then holds.
    //
    // 日本語
    // 柵（fence）は占有物の mtime ではなく、形と claim 自身の `atMs` を計画のエポックと比べて判定する —
    // ファイルシステムの mtime はランナー間で信頼できない（#9272 の CI）。claim のパスにあるディレクトリは
    // 決して claim ではないので削除して claim を書き、エポックより古い読める claim は強制終了された実行のものなので
    // 取り戻す。どちらも本物の claim を書くので、その後の重複排除は保たれる。
    const p = plan();
    const dir = promptRecordDir(p);
    mkdirSync(dir, { recursive: true });
    // A directory occupant is removed and the claim lands.
    // ディレクトリが占有していれば削除され、claim が書かれる。
    mkdirSync(join(dir, 'retirement-degrade-note-round-3.json'));
    expect(claimRetirementDegradeNote(p, 3)).toBe(true);
    expect(claimRetirementDegradeNote(p, 3)).toBe(false);
    // A stale claim FILE (atMs older than the plan epoch) is reclaimed.
    // 古い claim「ファイル」（atMs が計画のエポックより古い）は取り戻される。
    writeFileSync(
      join(dir, 'retirement-degrade-note-round-4.json'),
      JSON.stringify({ round: 4, atMs: 1 }),
    );
    expect(claimRetirementDegradeNote(p, 4)).toBe(true);
    expect(claimRetirementDegradeNote(p, 4)).toBe(false);
    // A corrupt claim FILE is not a claim either — reclaimed, not
    // EEXIST-silenced (#9272 torn-write).
    //
    // 日本語
    // 壊れた claim「ファイル」も claim ではない — EEXIST として黙らせるのではなく取り戻す（#9272 の書き込み途中の破損）。
    writeFileSync(join(dir, 'retirement-degrade-note-round-5.json'), '{');
    expect(claimRetirementDegradeNote(p, 5)).toBe(true);
    expect(claimRetirementDegradeNote(p, 5)).toBe(false);
  });

  it('ignores stamps older than the plan — a previous run of the same PR', () => {
    // The stamps key on the per-PR-stable plan path, and a run killed by the
    // outer deadline never reaches cleanup — but every run rewrites the plan
    // at its Step 1 capture, so the plan's mtime fences the runs apart.
    // Without the fence, an hours-old stamp reads as an hours-long round and
    // refuses round 1 of a fresh budget.
    //
    // 日本語
    // スタンプは PR ごとに不変の計画パスをキーにし、外側の締め切りで強制終了された実行は後片付けに到達しない
    // — しかしどの実行も Step 1 の取得で計画を書き直すので、計画の mtime が実行同士を隔てる柵になる。
    // 柵がないと、数時間前のスタンプが数時間かかったラウンドとして読まれ、新しい予算のラウンド 1 を拒否してしまう。
    const p = plan();
    stampRound(p, 1, PLAN_CAPTURED_MS - 28_800_000); // 8h before this capture （今回の取得の 8 時間前）
    stampRound(p, 2, PLAN_CAPTURED_MS - 27_000_000);
    expect(readRoundStamps(p)).toEqual([]);
    expect(expectedRoundSeconds(p, 1, NOW_MS)).toBe(DEFAULT_ROUND_SECONDS);
    // A stamp from THIS run still measures, with the stale ones alongside.
    // 「今回の」実行のスタンプは、古いものと並んでいても測定に使われる。
    stampRound(p, 1, NOW_MS - 2_400_000);
    expect(readRoundStamps(p)).toEqual([
      { round: 1, atMs: NOW_MS - 2_400_000 },
    ]);
    expect(expectedRoundSeconds(p, 2, NOW_MS)).toBe(2400);
  });

  it('persists a round-less stamp as null, outside the one-per-round guard', () => {
    // The guard dedups by round LABEL; an unlabeled stamp has none to dedup
    // by, so it persists — pinned here because `agent-prompt` rejects a
    // round-less reverse-audit call and nothing else exercises the shape.
    //
    // 日本語
    // ガードはラウンドの「番号」で重複を除く。番号のないスタンプには除く手がかりがないので保存される
    // — `agent-prompt` はラウンドなしの逆監査呼び出しを拒否し、他にこの形を通すものがないため、ここで固定する。
    const p = plan();
    stampRound(p, undefined, NOW_MS - 100);
    stampRound(p, undefined, NOW_MS);
    expect(readRoundStamps(p)).toEqual([
      { round: null, atMs: NOW_MS - 100 },
      { round: null, atMs: NOW_MS },
    ]);
  });
});

describe('the pair admission price — a round launched beside an in-flight round pays for both', () => {
  // The convergence pair's second member is built seconds after the first's
  // stamp, so nothing has measured a round yet. Pricing it off that
  // seconds-old span committed the pair at one round's price for up to two
  // rounds' wall — these pin the wave-priced pair instead.
  //
  // 日本語
  // 収束ペアの 2 番目のメンバーは最初のメンバーのスタンプの数秒後に組み立てられるので、まだどのラウンドも
  // 測定されていない。その数秒の区間で値付けすると、最大 2 ラウンド分の実時間がかかるペアを 1 ラウンド分の
  // 値段で引き受けていた — ここでは代わりに、波（wave）単位で値付けしたペアを固定する。
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  // 【補足】expectedAdmissionSeconds(plan, round, チャンク数, env, now) は、実行中のラウンドの横で次のラウンドを
  // 起動する場合の「受け入れ価格」（必要な秒数）を返す。チャンク数とツール並列度（プールの枠数）から、
  // 何回の波で実行されるかを計算する。
  function plan(): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-pair-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(p, '{}');
    backdatePlan(p);
    return p;
  }

  // 【補足】実行中の前ラウンドがなければ、expectedRoundSeconds() と同じ値になる。
  it('prices a round with no in-flight predecessor like expectedRoundSeconds', () => {
    const p = plan();
    expect(expectedAdmissionSeconds(p, 1, 6, {}, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
    stampRound(p, 1, NOW_MS - 2_400_000); // round 1 returned 40 min ago （ラウンド 1 は 40 分前に戻った）
    expect(expectedAdmissionSeconds(p, 2, 6, {}, NOW_MS)).toBe(
      expectedRoundSeconds(p, 2, NOW_MS),
    );
    expect(expectedAdmissionSeconds(p, 2, 6, {}, NOW_MS)).toBe(2400);
  });

  it('prices the pair at both members when the pool serializes them', () => {
    // Six chunks on the default 10-slot pool: one wave per round, two
    // waves for the pair — the seconds-old round-1 stamp has measured
    // nothing, so the price is 2x the round estimate, not the floor.
    //
    // 日本語
    // 既定の 10 枠のプールで 6 チャンク: 1 ラウンドは 1 波、ペアは 2 波 — 数秒前のラウンド 1 のスタンプは
    // 何も測っていないので、価格は下限ではなくラウンド見積もりの 2 倍になる。
    const p = plan();
    stampRound(p, 1, NOW_MS - 30_000);
    expect(expectedAdmissionSeconds(p, 2, 6, {}, NOW_MS)).toBe(
      2 * DEFAULT_ROUND_SECONDS,
    );
  });

  it('prices the pair at one round when the pool holds both members at once', () => {
    // Three chunks on ten slots: both members fit in a single wave, and
    // the pair's wall is one round's — the 3A shape reads the same (width
    // 1 on any pool of two or more).
    //
    // 日本語
    // 10 枠で 3 チャンク: 両メンバーが 1 回の波に収まり、ペアの実時間は 1 ラウンド分 — 3A の形（幅 1）も
    // 2 枠以上のどのプールでも同じに読める。
    const p = plan();
    stampRound(p, 1, NOW_MS - 30_000);
    expect(expectedAdmissionSeconds(p, 2, 3, {}, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
    expect(expectedAdmissionSeconds(p, 2, 1, {}, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
  });

  it('reads the pool from the tool-concurrency env, like the scheduler', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 30_000);
    // A 12-slot pool holds all twelve auditors of a 6-chunk pair in one
    // wave.
    //
    // 日本語
    // 12 枠のプールなら、6 チャンクのペアの監査役 12 体すべてが 1 回の波に収まる。
    expect(
      expectedAdmissionSeconds(
        p,
        2,
        6,
        { QWEN_CODE_MAX_TOOL_CONCURRENCY: '12' },
        NOW_MS,
      ),
    ).toBe(DEFAULT_ROUND_SECONDS);
    // A 3-slot pool runs a 6-chunk round in two waves and the pair in
    // four — two rounds' price again.
    //
    // 日本語
    // 3 枠のプールでは 6 チャンクのラウンドが 2 波、ペアは 4 波 — やはり 2 ラウンド分の価格になる。
    expect(
      expectedAdmissionSeconds(
        p,
        2,
        6,
        { QWEN_CODE_MAX_TOOL_CONCURRENCY: '3' },
        NOW_MS,
      ),
    ).toBe(2 * DEFAULT_ROUND_SECONDS);
    // Malformed falls back to the default pool, never to a wedge.
    // 不正な値は既定のプールに戻り、決して停止（wedge）にはならない。
    expect(
      expectedAdmissionSeconds(
        p,
        2,
        6,
        { QWEN_CODE_MAX_TOOL_CONCURRENCY: 'soon' },
        NOW_MS,
      ),
    ).toBe(2 * DEFAULT_ROUND_SECONDS);
  });

  // 【補足】QWEN_CODE_MAX_WORKFLOW_CONCURRENCY（ワークフロー用の上書き）が、ツールのプール設定より優先される。1 枠でも機能する。
  it('prices the workflow override before the tool pool, including one slot', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 30_000);
    for (const [pool, expected] of [
      ['1', 2],
      ['12', 1],
    ] as const) {
      expect(
        expectedAdmissionSeconds(
          p,
          2,
          6,
          {
            QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: pool,
            QWEN_CODE_MAX_TOOL_CONCURRENCY: '10',
          },
          NOW_MS,
        ),
      ).toBe(expected * DEFAULT_ROUND_SECONDS);
    }
  });

  // 【補足】cheapestRebuildAdmissionSeconds(): どのラウンドの組み立て直しか未確定のとき、あり得るどのラウンドよりも
  // 安い（最小の）価格を返す。待機の免除（waiver）が仮定してよいのはその最小値だけである。
  it('prices a build whose round is not yet named at the least any round could cost', () => {
    const p = plan();
    // Nothing measured: the constant, whichever round it turns out to be.
    // 何も測定されていない: どのラウンドであっても定数。
    expect(cheapestRebuildAdmissionSeconds(p, 1, {}, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
    stampRound(p, 1, NOW_MS - 4_000_000);
    stampRound(p, 2, NOW_MS - 1_000_000);
    // `--round 1` excludes round 1's 3000-second span and prices round 2's
    // open 1000; `--round 2` reaches past its own stamp to round 1's span
    // extended to now (4000); a round after the last excludes nothing
    // (3000). The least is what the waiver may assume.
    //
    // 日本語
    // `--round 1` はラウンド 1 の 3000 秒の区間を除き、ラウンド 2 の開いた 1000 秒で値付けする。`--round 2` は
    // 自分のスタンプを越えて、現在まで延長したラウンド 1 の区間（4000）を使う。最後より後のラウンドは何も除かない
    // （3000）。免除が仮定してよいのはその最小値である。
    expect(expectedAdmissionSeconds(p, 1, 1, {}, NOW_MS)).toBe(1000);
    expect(expectedAdmissionSeconds(p, 2, 1, {}, NOW_MS)).toBe(4000);
    expect(expectedAdmissionSeconds(p, 3, 1, {}, NOW_MS)).toBe(3000);
    expect(cheapestRebuildAdmissionSeconds(p, 1, {}, NOW_MS)).toBe(1000);
    // Round-less stamps name no round to exclude: round 1 alone is priced.
    // ラウンド番号のないスタンプは除くべきラウンドを名指ししないので、ラウンド 1 だけで値付けされる。
    const q = plan();
    stampRound(q, undefined, NOW_MS - 2_000_000);
    expect(cheapestRebuildAdmissionSeconds(q, 1, {}, NOW_MS)).toBe(2000);
    // Round 1 unstamped: pricing it excludes nothing (6450), and it is the
    // FIRST stamped round whose exclusion drops the first span (1000).
    //
    // 日本語
    // ラウンド 1 にスタンプがない: それを値付けしても何も除かない（6450）。最初の区間を落とすのは、
    // スタンプのある「最初の」ラウンドを除いたとき（1000）である。
    const r = plan();
    stampRound(r, 2, NOW_MS - 7_450_000);
    stampRound(r, 3, NOW_MS - 1_000_000);
    expect(expectedAdmissionSeconds(r, 1, 1, {}, NOW_MS)).toBe(6450);
    expect(expectedAdmissionSeconds(r, 2, 1, {}, NOW_MS)).toBe(1000);
    expect(expectedAdmissionSeconds(r, 3, 1, {}, NOW_MS)).toBe(7450);
    expect(cheapestRebuildAdmissionSeconds(r, 1, {}, NOW_MS)).toBe(1000);
  });

  it('prices every round the stamps could make it — no shortcut orders them', () => {
    // Excluding the only stamp falls back to the constant, above the
    // measured open span: "no exclusion" (any unstamped k) is the least.
    //
    // 日本語
    // 唯一のスタンプを除くと定数に戻り、それは測定済みの開いた区間より大きい: 「除外なし」
    // （スタンプのない任意の k）が最小になる。
    const lone = plan();
    stampRound(lone, 2, NOW_MS - 1_267_000);
    expect(expectedAdmissionSeconds(lone, 2, 1, {}, NOW_MS)).toBe(1800);
    expect(cheapestRebuildAdmissionSeconds(lone, 1, {}, NOW_MS)).toBe(1267);
    // In flight under the default pool: `--round 1` empties the predecessor
    // set (constant), `--round 2` ends the window (2000), no exclusion
    // prices round 1's closed span to round 2's admission (1700).
    //
    // 日本語
    // 既定のプールで実行中: `--round 1` は先行ラウンドの集合を空にし（定数）、`--round 2` は窓を閉じ（2000）、
    // 除外なしならラウンド 1 の閉じた区間をラウンド 2 の受け入れまでで値付けする（1700）。
    const flight = plan();
    stampRound(flight, 1, NOW_MS - 2_000_000);
    stampRound(flight, 2, NOW_MS - 300_000);
    expect(expectedAdmissionSeconds(flight, 1, 1, {}, NOW_MS)).toBe(1800);
    expect(expectedAdmissionSeconds(flight, 2, 1, {}, NOW_MS)).toBe(2000);
    expect(expectedAdmissionSeconds(flight, 3, 1, {}, NOW_MS)).toBe(1700);
    expect(cheapestRebuildAdmissionSeconds(flight, 1, {}, NOW_MS)).toBe(1700);
    // Write order is not round order: a repair round appends round 1 after
    // rounds 2 and 3. Excluding round 2 (a middle round by number, the
    // first by time) merges nothing and drops the costliest span.
    //
    // 日本語
    // 書き込み順はラウンド順ではない: 修復ラウンドはラウンド 2 と 3 の後にラウンド 1 を追記する。ラウンド 2
    // （番号では中間、時刻では最初）を除くと何も統合されず、最も高い区間が落ちる。
    const repair = plan();
    stampRound(repair, 2, NOW_MS - 7_450_000);
    stampRound(repair, 3, NOW_MS - 3_000_000);
    stampRound(repair, 1, NOW_MS - 500_000);
    expect(expectedAdmissionSeconds(repair, 1, 1, {}, NOW_MS)).toBe(4450);
    expect(expectedAdmissionSeconds(repair, 2, 1, {}, NOW_MS)).toBe(2500);
    expect(expectedAdmissionSeconds(repair, 3, 1, {}, NOW_MS)).toBe(6950);
    expect(cheapestRebuildAdmissionSeconds(repair, 1, {}, NOW_MS)).toBe(2500);
    // A round-less stamp is priced but names no round: it stays in every
    // candidate's set, and excluding round 1 leaves its span open to now.
    //
    // 日本語
    // 番号のないスタンプも値付けされるがラウンドは名指ししない: どの候補の集合にも残り、
    // ラウンド 1 を除くとその区間は現在まで開いたままになる。
    const mixed = plan();
    stampRound(mixed, undefined, NOW_MS - 3_863_000);
    stampRound(mixed, 1, NOW_MS - 981_000);
    expect(expectedAdmissionSeconds(mixed, 1, 1, {}, NOW_MS)).toBe(3863);
    expect(expectedAdmissionSeconds(mixed, 2, 1, {}, NOW_MS)).toBe(2882);
    expect(cheapestRebuildAdmissionSeconds(mixed, 1, {}, NOW_MS)).toBe(2882);
  });

  it('the round-1 price is not always the least: a one-slot pool doubles an in-flight estimate that excluding the in-flight round avoids', () => {
    const p = plan();
    const env = { QWEN_CODE_MAX_WORKFLOW_CONCURRENCY: '1' };
    stampRound(p, 1, NOW_MS - 2_000_000);
    stampRound(p, 2, NOW_MS - 1_500_000);
    stampRound(p, 3, NOW_MS - 300_000); // still inside the in-flight window （まだ実行中の窓の内側）
    // Priced for round 1: round 3 is in flight, so the pair price applies
    // — round 2's 1200-second span, doubled by the one-slot pool. Priced
    // for round 3 (the rebuild of the in-flight round): its own stamp is
    // excluded, nothing is in flight, and round 2's span runs to now.
    //
    // 日本語
    // ラウンド 1 として値付けすると: ラウンド 3 が実行中なのでペアの価格が適用される — ラウンド 2 の 1200 秒の区間を、
    // 1 枠のプールが 2 倍にする。ラウンド 3（実行中ラウンドの組み立て直し）として値付けすると: 自分のスタンプは除かれ、
    // 何も実行中でなく、ラウンド 2 の区間が現在まで続く。
    expect(expectedAdmissionSeconds(p, 1, 1, env, NOW_MS)).toBe(2400);
    expect(expectedAdmissionSeconds(p, 3, 1, env, NOW_MS)).toBe(1500);
    expect(cheapestRebuildAdmissionSeconds(p, 1, env, NOW_MS)).toBe(1500);
  });

  // 【補足】拒否の境界では、ペアの価格の上に予備時間が加わる（ちょうどなら受け入れ、1 秒足りなければ拒否）。
  it('keeps the reserve on top of the pair price at the refusal boundary', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 30_000);
    const price = expectedAdmissionSeconds(p, 2, 6, {}, NOW_MS);
    expect(price).toBe(2 * DEFAULT_ROUND_SECONDS);
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_RESERVE_SECONDS + price),
    };
    expect(reverseAuditBudgetExhausted(env, price, NOW_MS)).toBeNull();
    env[DEADLINE_ENV] = String(NOW_S + DEFAULT_RESERVE_SECONDS + price - 1);
    expect(reverseAuditBudgetExhausted(env, price, NOW_MS)).not.toBeNull();
  });
});

// 【補足】予算停止マーカー（budget-stop.json）のテスト。ラウンドを拒否したとき writeBudgetStop() が書き、
// compose-review.ts が readBudgetStop() で読んで、レビュー本文に「時間予算で停止した」ことを決定的に開示する。
describe('the budget-stop marker — the deterministic half of the disclosure', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function stopPlan(): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-stop-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(p, '{}');
    backdatePlan(p);
    return p;
  }

  // 【補足】書き込んだマーカーを読み戻すと、英語・中国語の項目文とラウンド番号が復元される。別の計画パスでは読めない。
  it('round-trips, entry text and all', () => {
    const p = stopPlan();
    writeBudgetStop(
      p,
      {
        remainingSeconds: 900,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      4,
      NOW_MS,
    );
    const stop = readBudgetStop(p);
    expect(stop?.entry).toBe(
      'reverse audit — stopped before round 4 by the review time budget',
    );
    expect(stop?.entryZh).toBe('反向审计——评审时间预算不足，未能开始第 4 轮');
    expect(stop?.round).toBe(4);
    expect(readBudgetStop(join(dirname(p), 'other.json'))).toBeNull();
  });

  it('a marker from before the plan capture is a previous run — read as none', () => {
    // Run 1 refuses a round, writes the marker, and is killed before Step 9
    // cleanup; run 2 rewrites the plan, admits every round, and never trips
    // the gate. Its verdict must not be capped by a stop that did not happen
    // in it.
    //
    // 日本語
    // 実行 1 がラウンドを拒否してマーカーを書き、Step 9 の後片付けの前に強制終了される。実行 2 は計画を書き直し、
    // すべてのラウンドを受け入れてゲートに一度も引っかからない。その判定が、実行 2 の中で起きていない停止で
    // 制限されてはならない。
    const p = stopPlan();
    writeBudgetStop(
      p,
      {
        remainingSeconds: 900,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      3,
      PLAN_CAPTURED_MS - 28_800_000, // 8h before this run's capture （この実行の取得の 8 時間前）
    );
    expect(readBudgetStop(p)).toBeNull();
    // A marker written by THIS run replaces it and reads back.
    // 「この」実行が書いたマーカーはそれを置き換え、読み戻せる。
    writeBudgetStop(
      p,
      {
        remainingSeconds: 900,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      3,
      NOW_MS,
    );
    expect(readBudgetStop(p)?.round).toBe(3);
  });

  it('first refusal wins — a later cap write does not flip a same-run budget marker', () => {
    // The retry-after-refusal misbehavior class: the time gate refuses round
    // 3, the orchestrator asks for round 4 anyway, the cap gate fires first
    // (4 > 3) and — without the guard — overwrites the marker. compose-review
    // would then splice out the wrong relayed entry and post two contradictory
    // stop disclosures. First-write-wins keeps the marker the audit actually
    // stopped on.
    //
    // 日本語
    // 拒否後の再試行という誤動作の類型: 時間ゲートがラウンド 3 を拒否し、オーケストレーターがそれでもラウンド 4 を
    // 要求すると、上限ゲートが先に発火し（4 > 3）、ガードがなければマーカーを上書きする。すると compose-review は
    // 誤った中継項目を差し替え、矛盾する 2 つの停止の開示を投稿してしまう。最初の書き込みが勝つことで、監査が
    // 実際に止まったマーカーが保たれる。
    const p = stopPlan();
    writeBudgetStop(
      p,
      {
        remainingSeconds: 900,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      3,
      NOW_MS,
    );
    writeRoundCapStop(p, 3, 4, NOW_MS);
    const stop = readBudgetStop(p);
    expect(stop?.cause).toBeUndefined(); // still the time-budget marker （時間予算のマーカーのまま）
    expect(stop?.entry).toBe(
      'reverse audit — stopped before round 3 by the review time budget',
    );
  });

  // 【補足】逆方向でも最初の拒否が勝つ: 先に書かれたラウンド上限のマーカーを、後の時間予算の書き込みは上書きしない。
  it('first refusal wins the other way — a later budget write does not flip a cap marker', () => {
    const p = stopPlan();
    writeRoundCapStop(p, 3, 4, NOW_MS);
    writeBudgetStop(
      p,
      {
        remainingSeconds: 900,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      5,
      NOW_MS,
    );
    const stop = readBudgetStop(p);
    expect(stop?.cause).toBe('round-cap');
    expect(stop?.cap).toBe(3);
  });

  it('clearBudgetStop removes a same-run marker — and never throws', () => {
    // The CONVERGED-exit tests in agent-prompt.test.ts pin the call SITE;
    // this pins the function itself, so a refactor that moves the clear out
    // of refuseConverged (or unlinks a different file) fails here directly,
    // not only through the loop-level tests.
    //
    // 日本語
    // agent-prompt.test.ts の CONVERGED（収束）終了のテストは呼び出し「箇所」を固定する。こちらは関数自体を
    // 固定するので、クリア処理を refuseConverged の外に移す（または別のファイルを削除する）リファクタリングは、
    // ループ水準のテストを通してだけでなく、ここで直接失敗する。
    const p = stopPlan();
    writeRoundCapStop(p, 3, 4, NOW_MS);
    expect(readBudgetStop(p)?.cause).toBe('round-cap');
    clearBudgetStop(p);
    expect(readBudgetStop(p)).toBeNull();
    // A repeat clear (file already gone), a run with no record dir at all,
    // and an unlink that fails (record dir blocked by a regular file) are
    // all no-ops, not throws: the file is the thing to be rid of, and a
    // clear that cannot run still only leaves a cap on, never corrupts a
    // verdict.
    //
    // 日本語
    // 2 回目のクリア（ファイルはもうない）、記録ディレクトリがまったくない実行、削除の失敗（記録ディレクトリが
    // 通常のファイルで塞がれている）は、いずれも例外ではなく何もしない: 消すべきものはファイルであり、
    // 実行できないクリアは上限を残すだけで、判定を壊すことはない。
    expect(() => clearBudgetStop(p)).not.toThrow();
    const fresh = stopPlan();
    expect(() => clearBudgetStop(fresh)).not.toThrow();
    writeFileSync(promptRecordDir(fresh), 'a file where the record dir goes');
    expect(() => clearBudgetStop(fresh)).not.toThrow();
  });

  it('clearBudgetStop keeps a previous run\u2019s marker — convergence clears only its own (#9206)', () => {
    // Run 1 stops at the cap and is killed before Step 9; its marker is
    // what the NEXT cleanup keys retention on. Run 2 re-captures the plan
    // and CONVERGES: refuseConverged's clear must unlink only run 2's own
    // marker — an unconditional rmSync removed run 1's, and the next
    // sweep took the certification history with it.
    //
    // 日本語
    // 実行 1 は上限で止まり、Step 9 の前に強制終了される。そのマーカーは「次の」後片付けが保持の判断に使う。
    // 実行 2 は計画を取り直して「収束」する: refuseConverged のクリアは実行 2 自身のマーカーだけを削除しなければ
    // ならない — 無条件の rmSync は実行 1 のものを削除し、次の掃除で認証の履歴まで一緒に消えていた。
    const p = stopPlan();
    writeRoundCapStop(p, 5, 6, PLAN_CAPTURED_MS - 28_800_000); // run 1's stop （実行 1 の停止）
    clearBudgetStop(p);
    // Still on disk — retention's unfenced read still sees it, while the
    // fenced reader this run's verdict reads through still does not.
    //
    // 日本語
    // まだディスク上にある — 保持処理の柵なしの読み取りには見え、この実行の判定が使う柵付きの読み取りには見えない。
    expect(readBudgetStopUnfenced(p)?.cause).toBe('round-cap');
    expect(readBudgetStop(p)).toBeNull();
    // And this run's own marker still clears.
    // そして、この実行自身のマーカーは引き続きクリアされる。
    writeRoundCapStop(p, 5, 6, NOW_MS);
    clearBudgetStop(p);
    expect(readBudgetStopUnfenced(p)).toBeNull();
  });

  // 【補足】readBudgetStopUnfenced() は実行の柵（計画の mtime）を無視して、形の正しいマーカーだけを読む。
  it('readBudgetStopUnfenced reads a valid marker from ANY run — and nothing else', () => {
    const p = stopPlan();
    expect(readBudgetStopUnfenced(p)).toBeNull();
    writeRoundCapStop(p, 5, 6, PLAN_CAPTURED_MS - 28_800_000);
    // The fenced reader drops it as a previous run; the unfenced one —
    // retention's eye — still sees it, shape and all.
    //
    // 日本語
    // 柵付きの読み取りは前の実行のものとして落とすが、柵なしの読み取り（保持処理の目）には、形も含めて見える。
    expect(readBudgetStop(p)).toBeNull();
    expect(readBudgetStopUnfenced(p)?.cause).toBe('round-cap');
    // "Nothing else" includes the shape gate (#9259 — it was pinned only
    // by absence): an object without a string `entry` or a numeric
    // `atMs` cannot prove it is a stop marker and reads as none.
    //
    // 日本語
    // 「それ以外は何も読まない」には形のゲートも含む（#9259 — これまでは不在によってしか固定されていなかった）:
    // 文字列の `entry` か数値の `atMs` のないオブジェクトは停止マーカーであることを証明できず、「なし」として読む。
    const stopFile = join(promptRecordDir(p), 'budget-stop.json');
    writeFileSync(stopFile, JSON.stringify({ cause: 'round-cap', entry: 'x' }));
    expect(readBudgetStopUnfenced(p)).toBeNull();
    writeFileSync(stopFile, JSON.stringify({ cause: 'round-cap', atMs: 42 }));
    expect(readBudgetStopUnfenced(p)).toBeNull();
    writeFileSync(stopFile, 'not json');
    expect(readBudgetStopUnfenced(p)).toBeNull();
  });

  it('the dedup phrase travels with the entry it identifies', () => {
    // compose-review dedups the orchestrator's relayed copy by this phrase;
    // a reword of the entry that left the phrase behind would post the
    // disclosure twice.
    //
    // 日本語
    // compose-review はオーケストレーターが中継したコピーをこの語句で重複排除する。語句を残さずに項目を
    // 言い換えると、開示が 2 回投稿されてしまう。
    expect(budgetStopEntry(2)).toContain(BUDGET_STOP_PHRASE);
    expect(budgetStopEntry(undefined)).toContain(BUDGET_STOP_PHRASE);
  });

  // 【補足】中国語の項目は英語と対になり、ラウンド番号がある場合とない場合（「下一轮」）の両方を持つ。
  it('the zh entry pairs the en one, for a numbered round and without', () => {
    expect(budgetStopEntryZh(4)).toBe(
      '反向审计——评审时间预算不足，未能开始第 4 轮',
    );
    expect(budgetStopEntryZh(undefined)).toBe(
      '反向审计——评审时间预算不足，未能开始下一轮',
    );
  });
});

// 【補足】CI ワークフロー（.github/workflows/qwen-code-pr-review.yml）との結線の契約テスト。
// ワークフローが export する環境変数名・単位・計算式が、このモジュールが読むものと一致しているかを
// YAML のテキストを読んで確認する。
describe('the CI wiring contract', () => {
  it('the workflow exports the exact env names the gate reads', () => {
    // Renaming either side compiles, lints, and leaves every test green —
    // the CLI just never sees a deadline, every round is admitted, and the
    // outer kill returns. Pin the two halves of the contract together.
    //
    // 日本語
    // どちらか片方の名前を変えてもコンパイル・lint は通り、他のテストもすべて通る — CLI は締め切りを
    // 受け取らず、全ラウンドが受け入れられ、外側の強制終了が戻ってくるだけになる。契約の両半分を一緒に固定する。
    const workflow = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        '.github',
        'workflows',
        'qwen-code-pr-review.yml',
      ),
      'utf8',
    );
    // Whole line, not substring: `toContain('export QWEN_REVIEW_DEADLINE_EPOCH')`
    // stayed green when the variable was renamed to any superstring
    // (`..._EPOCH_SECONDS` is the natural drift beside `..._RESERVE_SECONDS`)
    // and when the export was commented out — both leave the CLI deadline-less
    // and the gate failing open on every round.
    //
    // 日本語
    // 部分文字列ではなく行全体で照合する: `toContain('export QWEN_REVIEW_DEADLINE_EPOCH')` は、変数名が
    // それを含む長い名前に変えられたとき（`..._RESERVE_SECONDS` の横で `..._EPOCH_SECONDS` は自然なずれ方）や
    // export がコメントアウトされたときにも通ってしまった — どちらも CLI を締め切りなしにし、ゲートを全ラウンドで開いた側に倒す。
    expect(workflow).toMatch(new RegExp(`^\\s*export ${DEADLINE_ENV}$`, 'm'));
    expect(workflow).toMatch(new RegExp(`^\\s*export ${RESERVE_ENV}$`, 'm'));
    // The units are part of the contract: a milliseconds deadline admits every
    // round forever (remaining ≈ 1.7e12); minutes instead of seconds refuses
    // round 1 on every budgeted run. Pin the arithmetic that fixes both to
    // whole seconds of epoch / of reserve.
    //
    // 日本語
    // 単位も契約の一部である: ミリ秒の締め切りは全ラウンドを永遠に受け入れ（残り ≈ 1.7e12）、秒の代わりに分だと
    // 予算付きのすべての実行でラウンド 1 を拒否する。両方を、エポック・予備時間ともに秒単位に固定する計算式を確かめる。
    expect(workflow).toContain(
      `${DEADLINE_ENV}="$(( $(date +%s) + attempt_timeout ))"`,
    );
    expect(workflow).toContain(`${RESERVE_ENV}="$(( attempt_timeout / 3 ))"`);
    // The workflow's reserve cap documents itself as mirroring
    // DEFAULT_RESERVE_SECONDS ("keep the two in sync") — enforce the mirror,
    // so a one-sided bump diverges a test instead of the CI tail.
    //
    // 日本語
    // ワークフローの予備時間の上限は「DEFAULT_RESERVE_SECONDS を写したもの（2 つを同期させること）」と
    // 自ら書いている — その写しを強制し、片側だけの変更が CI の末尾ではなくテストで食い違うようにする。
    expect(workflow).toContain(`-gt ${DEFAULT_RESERVE_SECONDS}`);
  });
});

// 【補足】reverseAuditBudgetMessage() のテスト。ラウンドを拒否したときにオーケストレーター（モデル）へ返す指示文で、
// 停止後に何をすべきか（Step 6 へ進む、監査役を再起動しない、検証は agent-prompt --role verify 経由など）を含む。
describe('reverseAuditBudgetMessage', () => {
  it('names the round, both costs, and the exact disclosure entry', () => {
    const msg = reverseAuditBudgetMessage(
      {
        remainingSeconds: 1500,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      3,
    );
    expect(msg).toContain('BUDGET:');
    expect(msg).toContain('25 minute(s) remain');
    expect(msg).toContain('~30-minute round');
    expect(msg).toContain('60-minute reserve');
    expect(msg).toContain(`\`${budgetStopEntry(3)}\``);
    expect(msg).toContain('budget-stop marker');
    expect(msg).toContain('proceed to Step 6');
    expect(msg).toContain('do not relaunch auditors');
    // The load-bearing tail rules — a reword that drops any of these
    // silently loosens the termination contract, so pin each.
    //
    // 日本語
    // 停止後の手順を支える末尾の規則 — 言い換えでどれかが落ちると終了の契約が黙って緩むので、1 つずつ固定する。
    expect(msg).toContain('agent-prompt --role verify');
    expect(msg).toContain('never a hand-rolled agent');
    expect(msg).toContain('compose floor');
    expect(msg).toContain('Do NOT re-verify findings already');
    // The wait-bound and no-fresh-pass clauses the round-cap refusal's
    // tail carries (and SKILL.md's budget-stop bullet documents) — the
    // two refusals share one bounded-tail protocol, so both pin both.
    //
    // 日本語
    // ラウンド上限による拒否の末尾が持つ（そして SKILL.md の予算停止の項目が文書化している）待機の上限と
    // 「新たな検証パスを作らない」節 — 2 つの拒否は 1 つの有界な末尾手順を共有するので、両方が両方を固定する。
    expect(msg).toContain('stop waiting on any verifier batch still out');
    expect(msg).toContain('invent a fresh re-verification pass');
  });

  // 【補足】ラウンド番号がなければ「次のラウンド」と言う。残り時間が負なら 0 分と表示する。
  it('says "the next round" when no round number was passed', () => {
    const msg = reverseAuditBudgetMessage(
      {
        remainingSeconds: -30,
        reserveSeconds: 3600,
        expectedRoundSeconds: 1800,
      },
      undefined,
    );
    expect(msg).toContain('0 minute(s) remain');
    expect(msg).toContain('stopped before the next round');
  });
});

// 【補足】ラウンド上限の停止マーカー（writeRoundCapStop）のテスト。時間予算ではなく、逆監査のラウンド数の上限で
// 止まったことを cause: 'round-cap' として記録する。
describe('writeRoundCapStop — the round-cap marker', () => {
  it('round-trips through readBudgetStop with cause and cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-stop-'));
    try {
      const plan = join(dir, 'plan.json');
      writeFileSync(plan, '{}');
      backdatePlan(plan);
      writeRoundCapStop(plan, 3, 4, NOW_MS);
      const stop = readBudgetStop(plan);
      expect(stop?.cause).toBe('round-cap');
      expect(stop?.cap).toBe(3);
      expect(stop?.entry).toBe(roundCapStopEntry(3));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a cap marker from before the plan capture is a previous run — the guard still writes', () => {
    // Mirror of the budget-stop fence test for the round-cap writer: run 1
    // stops at the cap and is killed before cleanup; run 2 re-captures the
    // plan and runs past the cap again. The first-refusal-wins guard must
    // read through the stale file via the run-epoch fence — a raw
    // existsSync check would make run 2's writeRoundCapStop a no-op, and
    // compose-review would neither cap the verdict nor print the stop
    // disclosure for an audit that stopped at the cap.
    //
    // 日本語
    // ラウンド上限の書き込みに対する、予算停止の柵テストの鏡像: 実行 1 が上限で止まり後片付けの前に強制終了され、
    // 実行 2 が計画を取り直して再び上限を超える。最初の拒否が勝つガードは、実行エポックの柵を通して古いファイルを
    // 読み飛ばさなければならない — 生の existsSync による確認だと実行 2 の writeRoundCapStop が何もしなくなり、
    // compose-review は上限で止まった監査に対して判定の制限も停止の開示もしなくなる。
    const dir = mkdtempSync(join(tmpdir(), 'rc-stop-'));
    try {
      const plan = join(dir, 'plan.json');
      writeFileSync(plan, '{}');
      backdatePlan(plan);
      writeRoundCapStop(plan, 3, 4, PLAN_CAPTURED_MS - 28_800_000); // 8h before capture （取得の 8 時間前）
      expect(readBudgetStop(plan)).toBeNull(); // fenced out as a previous run （前の実行として柵で除外される）
      writeRoundCapStop(plan, 3, 4, NOW_MS);
      const stop = readBudgetStop(plan);
      expect(stop?.cause).toBe('round-cap');
      expect(stop?.cap).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】開示文が上限の値を英語・中国語の両方で挙げる。
  it('disclosure names the cap in both languages', () => {
    expect(roundCapStopDisclosure(3).reason).toContain(ROUND_CAP_PHRASE);
    expect(roundCapStopDisclosure(3).reason).toContain('of 3');
    expect(roundCapStopEntryZh(3)).toContain('3');
  });

  it('writes round as an explicit null when the caller passes undefined', () => {
    // The chunkless call site (agent-prompt.ts) passes `round: undefined`; the
    // `?? null` fallback must keep the key PRESENT with a null value, not let
    // JSON.stringify drop it — a consumer that distinguishes null from an
    // absent key would otherwise misread the marker.
    //
    // 日本語
    // チャンクのない呼び出し箇所（agent-prompt.ts）は `round: undefined` を渡す。`?? null` の代替値により、
    // キーは null の値で「存在し続け」なければならず、JSON.stringify に落とさせてはならない — null とキーの
    // 不在を区別する利用側が、そうでないとマーカーを読み違える。
    const dir = mkdtempSync(join(tmpdir(), 'rc-stop-'));
    try {
      const plan = join(dir, 'plan.json');
      writeFileSync(plan, '{}');
      backdatePlan(plan);
      writeRoundCapStop(plan, 3, undefined, NOW_MS);
      const stop = readBudgetStop(plan);
      expect(stop).not.toBeNull();
      expect(stop && 'round' in stop).toBe(true);
      expect(stop?.round).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 【補足】verifyBudgetExhausted() のテスト。検証役（verifier）の起動前に、締め切りまでの残り時間が
// 取りまとめ（compose）に必要な最低時間（compose floor、COMPOSE_FLOOR_ENV で上書き可、0 で無効）を
// 下回っていないかを判定する。
describe('verifyBudgetExhausted — the compose floor the verifier answers to', () => {
  it('fails OPEN on a missing or malformed deadline — nothing resolves without a plan', () => {
    expect(verifyBudgetExhausted({}, NOW_MS)).toBeNull();
    expect(verifyBudgetExhausted({ [DEADLINE_ENV]: '' }, NOW_MS)).toBeNull();
    // A malformed/non-positive deadline must leave the gate inert, not
    // refuse every verify build — the sibling RA gate pins the same branch.
    //
    // 日本語
    // 不正・非正の締め切りはゲートを無効のままにしなければならず、すべての検証の組み立てを拒否してはならない
    // — 兄弟の逆監査ゲートも同じ分岐を固定している。
    for (const bad of ['soon', 'NaN', '-5', '0']) {
      expect(verifyBudgetExhausted({ [DEADLINE_ENV]: bad }, NOW_MS)).toBeNull();
    }
  });

  // 【補足】締め切りを過ぎていれば、既定の下限のもとで負の残り時間として報告する。
  it('reports a past deadline as negative remaining under the default floor', () => {
    const spent = verifyBudgetExhausted(
      { [DEADLINE_ENV]: String(NOW_S - 120) },
      NOW_MS,
    );
    expect(spent).not.toBeNull();
    expect(spent?.remainingSeconds).toBe(-120);
  });

  // 【補足】負の下限の上書きは既定値に戻り、黙って 0（無効）になることはない。
  it('a negative floor override falls back to the default, never a silent zero', () => {
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_COMPOSE_FLOOR_SECONDS - 60),
      [COMPOSE_FLOOR_ENV]: '-100',
    };
    const spent = verifyBudgetExhausted(env, NOW_MS);
    expect(spent?.composeFloorSeconds).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS);
  });

  it('a blank or whitespace floor override falls back — only explicit 0 disables', () => {
    // If the missing/blank guard weakens, Number('') === 0 silently trips the
    // documented disable hatch instead of using the fallback. Pin that a
    // blank/whitespace value falls back to the default (gate active), while
    // an explicit '0' still disables.
    //
    // 日本語
    // 欠落・空白のガードが弱まると、Number('') === 0 によって代替値ではなく文書化された無効化の非常口が
    // 黙って作動してしまう。空白や空白文字だけの値は既定値に戻り（ゲートは有効）、明示的な '0' だけが無効にすることを固定する。
    const under = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_COMPOSE_FLOOR_SECONDS - 60),
    };
    for (const blank of ['', '   ']) {
      const spent = verifyBudgetExhausted(
        { ...under, [COMPOSE_FLOOR_ENV]: blank },
        NOW_MS,
      );
      expect(spent?.composeFloorSeconds).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS);
    }
    expect(
      verifyBudgetExhausted({ ...under, [COMPOSE_FLOOR_ENV]: '0' }, NOW_MS),
    ).toBeNull();
  });

  // 【補足】取りまとめの下限がまだ足りるうちは、検証の組み立てを受け入れる。
  it('admits a verify build while the compose floor still fits', () => {
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_COMPOSE_FLOOR_SECONDS + 60),
    };
    expect(verifyBudgetExhausted(env, NOW_MS)).toBeNull();
  });

  it('REFUSES at exact cover — the floor is compose-only, with nothing to spare', () => {
    // Unlike the reverse-audit reserve (which admits at exact cover, carrying
    // its own margin), the compose floor is the bare time compose+submit
    // need: at exactly the floor, admitting a verifier and letting it do any
    // work crosses below it. Equality must refuse.
    //
    // 日本語
    // 逆監査の予備時間（自身の余裕を持つので、ちょうどなら受け入れる）と違い、取りまとめの下限は
    // compose と submit に必要な最低限の時間そのものである: ちょうど下限のときに検証役を受け入れて何か作業を
    // させると、下限を割り込む。等しい場合は拒否しなければならない。
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_COMPOSE_FLOOR_SECONDS),
    };
    const spent = verifyBudgetExhausted(env, NOW_MS);
    expect(spent).not.toBeNull();
    expect(spent?.remainingSeconds).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS);
  });

  // 【補足】下限より 1 秒でも多ければ受け入れる。
  it('admits one second above the floor', () => {
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_COMPOSE_FLOOR_SECONDS + 1),
    };
    expect(verifyBudgetExhausted(env, NOW_MS)).toBeNull();
  });

  // 【補足】残り時間が下限を下回ったら拒否し、下限と残り時間を報告する。
  it('refuses once remaining drops below the compose floor', () => {
    const env = {
      [DEADLINE_ENV]: String(NOW_S + DEFAULT_COMPOSE_FLOOR_SECONDS - 60),
    };
    const spent = verifyBudgetExhausted(env, NOW_MS);
    expect(spent).not.toBeNull();
    expect(spent?.composeFloorSeconds).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS);
    expect(spent?.remainingSeconds).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS - 60);
  });

  it('honors the env override, including 0 as the disable hatch', () => {
    const near = { [DEADLINE_ENV]: String(NOW_S + 300) };
    // Floor lowered to 60s: 300s remaining now clears it.
    // 下限を 60 秒に下げる: 残り 300 秒なら通る。
    expect(
      verifyBudgetExhausted({ ...near, [COMPOSE_FLOOR_ENV]: '60' }, NOW_MS),
    ).toBeNull();
    // Floor 0 disables the gate entirely — the escape hatch.
    // 下限 0 はゲートを完全に無効にする — 非常口。
    expect(
      verifyBudgetExhausted({ ...near, [COMPOSE_FLOOR_ENV]: '0' }, NOW_MS),
    ).toBeNull();
    // And it disables it PAST the deadline too: remainingSeconds is negative
    // there, and a comparison-only check (negative >= 0 is false) would fire
    // the supposedly-disabled gate. Zero must mean off unconditionally.
    //
    // 日本語
    // 締め切りを「過ぎて」いても無効にする: そこでは remainingSeconds が負なので、比較だけの確認
    // （負の値 >= 0 は偽）だと、無効のはずのゲートが発火してしまう。0 は無条件に「オフ」を意味しなければならない。
    const pastDeadline = { [DEADLINE_ENV]: String(NOW_S - 300) };
    expect(
      verifyBudgetExhausted(
        { ...pastDeadline, [COMPOSE_FLOOR_ENV]: '0' },
        NOW_MS,
      ),
    ).toBeNull();
    // A garbled override falls back to the default, which 300s fails.
    // 壊れた上書き値は既定値に戻り、300 秒ではそれを満たせない。
    expect(
      verifyBudgetExhausted(
        { ...near, [COMPOSE_FLOOR_ENV]: 'nonsense' },
        NOW_MS,
      ),
    ).not.toBeNull();
  });

  it('the floor is strictly below the reserve — the verifier stops after the RA gate', () => {
    // The reserve covers verification PLUS compose; the floor is compose
    // alone. If the floor ever met or exceeded the reserve, the verify gate
    // would fire before the reverse-audit gate and starve the very
    // verification the reserve exists to protect.
    //
    // 日本語
    // 予備時間は「検証 + 取りまとめ」を、下限は取りまとめだけを賄う。下限が予備時間以上になると、検証ゲートが
    // 逆監査ゲートより先に発火し、予備時間が守るためにある検証そのものを飢えさせてしまう。
    expect(DEFAULT_COMPOSE_FLOOR_SECONDS).toBeLessThan(DEFAULT_RESERVE_SECONDS);
  });

  // 【補足】verifyBudgetMessage() が返す拒否メッセージ: 今すぐ取りまとめに進み、未検証の指摘は [unverified] として残すよう指示する。
  it('the refusal message says compose now and keeps unverified findings', () => {
    const spent = verifyBudgetExhausted(
      { [DEADLINE_ENV]: String(NOW_S + 300) },
      NOW_MS,
    );
    const msg = verifyBudgetMessage(spent!);
    expect(msg).toContain('VERIFY BUDGET:');
    expect(msg).toContain('compose');
    expect(msg).toContain('[unverified]');
    expect(msg).toContain('5 minute(s) remain');
    // Pin the FLOOR rendering, not just the remaining time: a field swap of
    // composeFloorSeconds→remainingSeconds would misstate the protected
    // floor to the orchestrator that decides whether to stop.
    //
    // 日本語
    // 残り時間だけでなく「下限」の描画も固定する: composeFloorSeconds と remainingSeconds の取り違えは、
    // 止めるかどうかを決めるオーケストレーターに、守るべき下限を誤って伝えてしまう。
    expect(msg).toContain('20-minute floor');
    // The publication contract, stated as the invariant both readings agree
    // on (not the pre-existing posted-vs-terminal question this PR does not
    // relitigate): an unverified finding is never a confirmed blocker.
    //
    // 日本語
    // 公表の契約を、両方の読み方が合意する不変条件として述べる（この PR が蒸し返さない、既存の
    // 「投稿済みか最終か」の問題ではない）: 未検証の指摘は決して確定したブロッカーにならない。
    expect(msg).toContain('never treats an unverified finding as a confirmed');
  });

  it('clamps a negative remaining to zero — a post-deadline verify call', () => {
    // Reachable: verifyBudgetExhausted returns non-null with negative
    // remaining past the deadline. Without the Math.max(0, …) clamp the line
    // would read "-2 minute(s) remain"; the sibling RA message pins the same.
    //
    // 日本語
    // 到達しうる: 締め切りを過ぎると verifyBudgetExhausted は負の残り時間で非 null を返す。Math.max(0, …) の
    // 切り詰めがないと「-2 minute(s) remain」と表示される。兄弟の逆監査のメッセージも同じことを固定している。
    const msg = verifyBudgetMessage({
      remainingSeconds: -120,
      composeFloorSeconds: DEFAULT_COMPOSE_FLOOR_SECONDS,
    });
    expect(msg).toContain('0 minute(s) remain');
  });
});

// 【補足】clearRoundStamps() のテスト。再開（resume）時にラウンドのスタンプを消し、見積もりを定数に戻す後始末。
describe('clearRoundStamps — the resume hygiene', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function plan(): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-clear-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(p, '{}');
    backdatePlan(p);
    return p;
  }

  it('removes the stamps so the gate falls back to its constant', () => {
    const p = plan();
    stampRound(p, 1, NOW_MS - 2_400_000);
    expect(expectedRoundSeconds(p, 2, NOW_MS)).toBe(2400);
    clearRoundStamps(p);
    expect(expectedRoundSeconds(p, 2, NOW_MS)).toBe(DEFAULT_ROUND_SECONDS);
  });

  it('is silent when there is nothing to remove', () => {
    expect(() => clearRoundStamps(plan())).not.toThrow();
  });
});

// 【補足】parseDeadlineOption() のテスト。CLI の `--deadline <分|none>` フラグの文法を検証する。
// 戻り値は 'default'（未指定）、'none'（壁時計なし）、{ seconds }（分を秒に換算）のいずれかで、
// 不正な値は TypeError（利用法のエラー）として投げる。
describe('parseDeadlineOption — the flag grammar', () => {
  it('reads an absent flag as the default — and a BLANK one as a usage error', () => {
    // `--deadline "$UNSET"` in a script must not quietly take the default it
    // was trying to override.
    //
    // 日本語
    // スクリプト中の `--deadline "$UNSET"` が、上書きしようとしていた既定値を黙って採用してはならない。
    expect(parseDeadlineOption(undefined)).toBe('default');
    expect(() => parseDeadlineOption('')).toThrow(TypeError);
    expect(() => parseDeadlineOption('   ')).toThrow(TypeError);
  });

  it('reads `none` in any case as no wall', () => {
    expect(parseDeadlineOption('none')).toBe('none');
    expect(parseDeadlineOption(' NONE ')).toBe('none');
  });

  it('reads whole positive minutes as seconds', () => {
    expect(parseDeadlineOption('91')).toEqual({ seconds: 5460 });
    expect(parseDeadlineOption(' 120 ')).toEqual({ seconds: 7200 });
  });

  it('refuses anything else as a USAGE error — a TypeError, the class the handlers give their argument errors', () => {
    // `0` and negatives would resolve to a wall already in the past and
    // refuse round 1 of every run; fractions and units would silently read
    // as something the caller did not type. All four are the caller's typo.
    // plan-diff maps a TypeError to exit 2; fetch-pr and capture-local
    // surface it the way they surface their other argument errors.
    //
    // 日本語
    // `0` と負の値は既に過去の壁時計になり、すべての実行のラウンド 1 を拒否してしまう。小数や単位付きの値は、
    // 呼び出し側が入力したつもりのないものとして黙って読まれてしまう。4 つとも呼び出し側の入力ミスである。
    // plan-diff は TypeError を終了コード 2 に対応付け、fetch-pr と capture-local は他の引数エラーと同じ方法で表示する。
    for (const bad of ['0', '-5', '1.5', '90m', 'soon', '1e3', 'none ish']) {
      expect(() => parseDeadlineOption(bad)).toThrow(TypeError);
      expect(() => parseDeadlineOption(bad)).toThrow(
        /--deadline must be a whole number of minutes or `none`/,
      );
    }
  });

  it('refuses a non-string (`--no-deadline` arrives as false) and an unsafe integer', () => {
    // A 310-digit run of nines parses to Infinity, which JSON writes as
    // `null` — no wall — after the capture already priced the tier as
    // explicitly clocked. Safe integers only, and the usage message, not a
    // `.trim is not a function` crash, for the boolean yargs hands over.
    //
    // 日本語
    // 9 が 310 桁続く文字列は Infinity と解析され、JSON はそれを `null`（壁時計なし）と書く — しかも取得時には
    // 段階を明示的に時間指定されたものとして値付けした後に。安全な整数（safe integer）だけを許し、yargs が
    // 渡す真偽値に対しては `.trim is not a function` によるクラッシュではなく利用法のメッセージを出す。
    for (const bad of [false, true, 90, null, {}, '9'.repeat(310)]) {
      expect(() => parseDeadlineOption(bad)).toThrow(
        /--deadline must be a whole number of minutes or `none`/,
      );
    }
    // The value is echoed back bounded — forty characters and a count —
    // not reproduced in full.
    //
    // 日本語
    // 値は全体を再現するのではなく、有界に — 40 文字と文字数で — 繰り返し表示される。
    expect(() => parseDeadlineOption('9'.repeat(310))).toThrow(
      /got "9{40}"… \(310 characters\)$/,
    );
    expect(() => parseDeadlineOption('9'.repeat(310))).not.toThrow(/9{41}/);
    expect(() => parseDeadlineOption('9'.repeat(40) + 'x')).toThrow(
      /got "9{40}"… \(41 characters\)$/,
    );
    expect(() => parseDeadlineOption('9'.repeat(39) + 'x')).toThrow(
      /got "9{39}x"$/,
    );
    // Counted in code points, so the count is what the operator typed.
    // 文字数はコードポイント単位で数えるので、運用者が入力したとおりの数になる。
    expect(() => parseDeadlineOption('😀'.repeat(41))).toThrow(
      /got "(?:😀){40}"… \(41 characters\)$/u,
    );
    expect(() => parseDeadlineOption('😀'.repeat(40))).toThrow(
      /got "(?:😀){40}"$/u,
    );
    // A repeated flag arrives as an array: bounded too.
    // フラグを繰り返すと配列で届く: これも有界にする。
    let message = '';
    try {
      parseDeadlineOption(['9'.repeat(310), '9'.repeat(310)]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/got \["9{38}…$/);
    expect(message.length).toBeLessThan(120);
    // …and cut in code points there too: no lone surrogate at the cut.
    // …そこでもコードポイント単位で切る: 切れ目に孤立したサロゲートを残さない。
    let cut = '';
    try {
      parseDeadlineOption([`a${'😀'.repeat(45)}`, '5']);
    } catch (err) {
      cut = (err as Error).message;
    }
    expect(cut).toMatch(/got \["a(?:😀){37}…$/u);
    expect(cut).not.toContain('\uFFFD');
    // A value JSON cannot serialize (unreachable from yargs, which hands
    // over strings, arrays and `false`) is still the usage error, never a
    // serialization error.
    //
    // 日本語
    // JSON が直列化できない値（文字列、配列、`false` を渡す yargs からは到達不能）でも利用法のエラーであり、
    // 決して直列化のエラーにはならない。
    expect(() => parseDeadlineOption(1n as unknown)).toThrow(
      /must be a whole number of minutes or `none`, got 1$/,
    );
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => parseDeadlineOption(circular)).toThrow(
      /must be a whole number of minutes or `none`, got \[object Object\]$/,
    );
    // …even one with no prototype to convert it with.
    // …プロトタイプを持たず文字列に変換できないオブジェクトでも同じ。
    const bare = Object.create(null) as Record<string, unknown>;
    bare['self'] = bare;
    expect(() => parseDeadlineOption(bare)).toThrow(
      /must be a whole number of minutes or `none`, got \[object Object\]$/,
    );
    expect(() => parseDeadlineOption('9007199254740992')).toThrow(TypeError);
    expect(parseDeadlineOption('9007199254740991')).toEqual({
      seconds: 9007199254740991 * 60,
    });
  });

  it('refuses a wall that cannot hold a convergence — up front, strictly, and the same in every shell', () => {
    // Two rounds at the estimate plus the reserve the wall implies: at the
    // 1200s floor that is 6000s, so a 90-minute wall (reserve 1800 → 5400)
    // is exactly the floor and is refused — the wall is spent from capture,
    // so equality never admits — while 91 minutes clears it. Priced from the
    // default reserve rule: the shell's overrides do not move the ruling.
    //
    // 日本語
    // 2 ラウンド分の見積もりに、壁時計が意味する予備時間を足したもの: 1200 秒の下限なら 6000 秒なので、
    // 90 分の壁時計（予備時間 1800 → 5400）はちょうど下限で拒否される — 壁時計は取得時から消費されるので
    // 等しい場合は決して受け入れない — 一方で 91 分なら通る。値付けは既定の予備時間の規則で行う:
    // シェルの上書きは判定を動かさない。
    expect(minimumDeadlineSeconds(5400)).toBe(5400);
    expect(shortestDeadlineMinutes()).toBe(91);
    // The message carries two true numbers: what THIS wall would need (its
    // own reserve, which grows with it — so not an instruction) and the
    // shortest wall the rule admits, which is the number to reach for.
    //
    // 日本語
    // メッセージは 2 つの正しい数値を持つ: 「この」壁時計に必要な量（壁時計とともに増える自身の予備時間なので、
    // 指示ではない）と、規則が受け入れる最短の壁時計（目指すべき数値）。
    expect(() => parseDeadlineOption('90')).toThrow(
      /--deadline 90 cannot hold a convergence: two rounds at the 30-minute estimate plus the 30-minute reserve this wall would keep under the default rule need more than 90 minutes \(a longer wall keeps a larger reserve\); the shortest wall that can hold one here is 91 minutes/,
    );
    expect(() => parseDeadlineOption('60')).toThrow(
      /plus the 20-minute reserve this wall would keep under the default rule need more than 80 minutes \(a longer wall keeps a larger reserve\); the shortest wall that can hold one here is 91 minutes/,
    );
    expect(parseDeadlineOption('91')).toEqual({ seconds: 5460 });
    expect(() => parseDeadlineOption('50')).toThrow(TypeError);
    expect(() => parseDeadlineOption('1')).toThrow(TypeError);
    // `none` and the default are never too short: there is nothing to check.
    // `none` と既定値は決して短すぎない: 確かめるものがない。
    expect(parseDeadlineOption('none')).toBe('none');
    expect(parseDeadlineOption(undefined)).toBe('default');
    // The env reaches only the message's "shortest wall" figure — the one
    // THIS shell will accept under BOTH bars — never the ruling: 90 is
    // refused everywhere.
    //
    // 日本語
    // 環境変数が影響するのはメッセージの「最短の壁時計」の数値（このシェルが両方の基準で受け入れるもの）だけで、
    // 判定には影響しない: 90 はどこでも拒否される。
    expect(() => parseDeadlineOption('90', { [RESERVE_ENV]: '3000' })).toThrow(
      /under the default rule need more than 90 minutes \(a longer wall keeps a larger reserve\); the shortest wall that can hold one here is 111 minutes/,
    );
    // The parenthetical appears only where the reserve really moves with
    // the wall: not inside the floor band (a 30-minute wall keeps 1200, and
    // so does 31) and not under a flat reserve override. At 60 minutes the
    // next minute already lifts the reserve above the floor, so it shows.
    //
    // 日本語
    // 括弧書きは、予備時間が本当に壁時計とともに動く場合にだけ現れる: 下限の帯の中（30 分の壁時計は 1200 を保ち、
    // 31 分も同じ）や、固定の予備時間の上書きのもとでは現れない。60 分では次の 1 分で既に予備時間が下限を超えるので表示される。
    expect(() => parseDeadlineOption('30')).toThrow(
      /need more than 80 minutes; the shortest/,
    );
    expect(() =>
      validateDeadlineFlag({ [RESERVE_ENV]: '4800' }, '120'),
    ).toThrow(
      /need more than 140 minutes; the shortest wall that can hold one here is 141 minutes/,
    );
    // A LOWERED reserve does not lower the figure below the default rule's
    // 91: the first bar still refuses 61..90, so 91 is what this shell
    // accepts, and the message must not send the caller to 61.
    //
    // 日本語
    // 予備時間を「下げても」、数値は既定の規則の 91 より下がらない: 最初の基準が 61〜90 を拒否し続けるので、
    // このシェルが受け入れるのは 91 であり、メッセージは呼び出し側を 61 に誘導してはならない。
    expect(() => parseDeadlineOption('90', { [RESERVE_ENV]: '0' })).toThrow(
      /shortest wall that can hold one here is 91 minutes/,
    );
    expect(shortestDeadlineMinutes({ [RESERVE_ENV]: '0' })).toBe(91);
    expect(shortestDeadlineMinutes({ [RESERVE_ENV]: '1200' })).toBe(91);
    // Under an env epoch the shell bar is skipped, and the figure says so
    // by being the default rule's: 91, not the override's 141.
    //
    // 日本語
    // 環境変数のエポックのもとではシェルの基準は飛ばされ、数値も既定の規則のもの（上書きの 141 ではなく 91）になることでそれを示す。
    expect(
      shortestDeadlineMinutes({
        [RESERVE_ENV]: '4800',
        [DEADLINE_ENV]: String(NOW_S + 7200),
      }),
    ).toBe(91);
    expect(() =>
      parseDeadlineOption('90', {
        [RESERVE_ENV]: '4800',
        [DEADLINE_ENV]: String(NOW_S + 7200),
      }),
    ).toThrow(/shortest wall that can hold one here is 91 minutes/);
    expect(parseDeadlineOption('100', { [RESERVE_ENV]: '3000' })).toEqual({
      seconds: 6000,
    });
    // The message's arithmetic adds up in minutes even off the whole-minute
    // grid: a 1861s reserve is 31.0 minutes, and 30 + 30 + 31.0 → "more
    // than 91".
    //
    // 日本語
    // メッセージの計算は分の整数の格子から外れても合う: 1861 秒の予備時間は 31.0 分で、30 + 30 + 31.0 → 「91 より多い」。
    expect(() =>
      parseDeadlineOption('91', { [RESERVE_ENV]: '1861' }),
    ).not.toThrow();
    expect(() => validateDeadlineFlag({ [RESERVE_ENV]: '1861' }, '91')).toThrow(
      /plus the 31-minute reserve this wall would keep under this shell's reserve \/ compose-floor overrides need more than 91 minutes; the shortest wall that can hold one here is 92 minutes/,
    );
    // Floored to a tenth, the sum never overshoots the "more than" figure:
    // an 82,799s reserve is 1379.9 minutes, and 30 + 30 + 1379.9 → 1439.
    //
    // 日本語
    // 小数第 1 位に切り捨てるので、合計が「より多い」の数値を超えることはない: 82,799 秒の予備時間は 1379.9 分で、
    // 30 + 30 + 1379.9 → 1439。
    expect(() =>
      validateDeadlineFlag({ [RESERVE_ENV]: '82799' }, '1439'),
    ).toThrow(/plus the 1379\.9-minute reserve .* need more than 1439 minutes/);
  });

  // 【補足】上書きで予備時間（または取りまとめの下限）が大きすぎ、どの壁時計も届かないときは、番兵値ではなく null を返す。
  it('shortestDeadlineMinutes is null, not a sentinel, when an override puts every wall out of reach', () => {
    expect(shortestDeadlineMinutes()).toBe(91);
    expect(shortestDeadlineMinutes({ [RESERVE_ENV]: '82800' })).toBeNull();
    expect(
      shortestDeadlineMinutes({ [COMPOSE_FLOOR_ENV]: '82800' }),
    ).toBeNull();
    // The 24-hour scan end itself is a valid answer when it just fits.
    // 24 時間の探索の終端そのものも、ぎりぎり収まるなら有効な答えになる。
    expect(shortestDeadlineMinutes({ [RESERVE_ENV]: '82799' })).toBe(1440);
    expect(() =>
      validateDeadlineFlag({ [RESERVE_ENV]: '82800' }, '1440'),
    ).toThrow(/no wall under 24 hours can hold one under this shell/);
  });
});

// 【補足】captureDeadline(env, フラグ値, 差分の規模) のテスト。差分取得時に計画（plan）へ記録する締め切り
// （deadlineSeconds と deadlineSource）と、時計が明示的か（explicit）を返す。呼び出し元は fetch-pr.ts /
// capture-local.ts / plan-diff.ts。explicit は規模の段階やラウンド上限の決定に影響する。
describe('captureDeadline — what a capture records, and whether the clock is explicit', () => {
  it('prices the default wall by size — a fix-audit posture does not move it (#10136)', () => {
    // The posture flips the topology and the round cap (lib/budget.ts), not
    // the size the wall is keyed on: `sizeTier` never reads it.
    //
    // 日本語
    // 姿勢（posture）が変えるのはトポロジーとラウンド上限（lib/budget.ts）であり、壁時計のキーである規模ではない:
    // `sizeTier` は姿勢を読まない。
    const posture = {
      since: 'a'.repeat(40),
      effective: true,
      posture: 'critical',
      scope: { anchor: 'a'.repeat(40), deltaFiles: ['x.ts'], interaction: [] },
    };
    expect(
      captureDeadline({}, undefined, {
        srcDiffLines: 120,
        diffLines: 400,
        incremental: posture,
      }).fields,
    ).toEqual({
      deadlineSeconds: DEFAULT_DEADLINE_SECONDS.small,
      deadlineSource: 'default',
    });
  });

  // 【補足】差分の規模の例。ソース行数と全体行数から small/large/huge の段階が決まる。
  const SMALL = { srcDiffLines: 100, diffLines: 100 };
  const LARGE = { srcDiffLines: 900, diffLines: 900 };
  const HUGE = { srcDiffLines: 5000, diffLines: 5000 };

  it('records the tier default, and the default is never explicit', () => {
    expect(captureDeadline({}, undefined, SMALL)).toEqual({
      fields: {
        deadlineSeconds: DEFAULT_DEADLINE_SECONDS.small,
        deadlineSource: 'default',
      },
      explicit: false,
    });
    expect(captureDeadline({}, undefined, LARGE).fields).toEqual({
      deadlineSeconds: DEFAULT_DEADLINE_SECONDS.large,
      deadlineSource: 'default',
    });
    expect(captureDeadline({}, undefined, HUGE).fields).toEqual({
      deadlineSeconds: DEFAULT_DEADLINE_SECONDS.huge,
      deadlineSource: 'default',
    });
    // The unsized fallback reads the large tier, like the round cap does.
    // 規模が不明な場合の代替は、ラウンド上限と同じく large の段階を読む。
    expect(captureDeadline({}, undefined, {}).fields).toEqual({
      deadlineSeconds: DEFAULT_DEADLINE_SECONDS.large,
      deadlineSource: 'default',
    });
  });

  it('the defaults are whole hours, ordered by tier, and above the CI budgets they were measured against', () => {
    // 8h / 12h / 16h: liveness bounds sized above a healthy run at the
    // cap (see the constant's comment for the measurements). Pin the shape
    // so a "tighten to save cost" edit has to argue with this test.
    //
    // 日本語
    // 8 時間 / 12 時間 / 16 時間: 上限まで動く健全な実行よりも大きく取った生存性（liveness）の上限
    // （測定結果は定数のコメントを参照）。形を固定し、「コスト削減のために締める」編集がこのテストと議論しなければならないようにする。
    expect(DEFAULT_DEADLINE_SECONDS).toEqual({
      small: 8 * 3600,
      large: 12 * 3600,
      huge: 16 * 3600,
    });
  });

  // 【補足】フラグで指定した値を記録し、明示的（explicit: true）として扱う。環境変数の時計の有無にかかわらない。
  it('records the flag, and the flag IS explicit — with or without an env clock', () => {
    expect(captureDeadline({}, '120', HUGE)).toEqual({
      fields: { deadlineSeconds: 7200, deadlineSource: 'flag' },
      explicit: true,
    });
    expect(captureDeadline({ [DEADLINE_ENV]: 'soon' }, '120', HUGE)).toEqual({
      fields: { deadlineSeconds: 7200, deadlineSource: 'flag' },
      explicit: true,
    });
  });

  // 【補足】`none` なら何も記録しない。その場合の explicit は環境変数の時計があるかどうかだけで決まる。
  it('`none` records nothing; explicit then answers for the environment alone', () => {
    expect(captureDeadline({}, 'none', HUGE)).toEqual({
      fields: {},
      explicit: false,
    });
    expect(
      captureDeadline({ [DEADLINE_ENV]: String(NOW_S + 7200) }, 'none', HUGE),
    ).toEqual({ fields: {}, explicit: true });
  });

  it('an environment clock makes the default capture explicit; a malformed one does not', () => {
    expect(
      captureDeadline(
        { [DEADLINE_ENV]: String(NOW_S + 7200) },
        undefined,
        HUGE,
      ),
    ).toEqual({
      // The default wall is STILL written under an env clock: the env wins
      // at read time, but a plan that outlives its environment (a resume in
      // a shell that no longer exports it) needs a bound to fall back on.
      // The ENV clock is what flips the huge tier here (`explicit: true`),
      // and the capture stamps that 3 into the plan, where it survives the
      // environment's disappearance; the recorded wall is the default, so a
      // later env-less reader sees a default wall beside a recorded cap.
      //
      // 日本語
      // 環境変数の時計のもとでも既定の壁時計は「書く」: 読み取り時には環境変数が勝つが、環境より長生きする計画
      // （もう export しないシェルでの再開）には戻れる上限が必要である。ここで huge 段階を切り替えるのは環境変数の
      // 時計（`explicit: true`）であり、取得はその 3 を計画に刻み、環境が消えても残る。記録される壁時計は既定値なので、
      // 後で環境変数なしに読む者は、記録された上限の横に既定の壁時計を見る。
      fields: {
        deadlineSeconds: DEFAULT_DEADLINE_SECONDS.huge,
        deadlineSource: 'default',
      },
      explicit: true,
    });
    for (const bad of ['', '  ', 'soon', '0', '-5', 'NaN']) {
      expect(
        captureDeadline({ [DEADLINE_ENV]: bad }, undefined, HUGE).explicit,
      ).toBe(false);
    }
    // …and a blank FLAG is the caller's error, never a silent default.
    // …そして空のフラグは呼び出し側の誤りであり、決して黙って既定値にはならない。
    expect(() => captureDeadline({}, '', HUGE)).toThrow(TypeError);
  });

  // 【補足】不正な値や短すぎる値のフラグは例外を投げる — 守れない壁時計を取得時に記録してはならない。
  it('a malformed or too-short flag throws — the capture must not record a wall it cannot honour', () => {
    expect(() => captureDeadline({}, 'soon', HUGE)).toThrow(TypeError);
    expect(() => captureDeadline({}, '10', HUGE)).toThrow(
      /cannot hold a convergence/,
    );
  });

  it("prices the flag a second time with THIS shell's overrides — what the gate will read — unless an env epoch makes it inert", () => {
    // `validateDeadlineFlag` is the one function both the writers' early
    // check and the capture run: whatever it refuses, the capture refuses.
    //
    // 日本語
    // `validateDeadlineFlag` は、書き込み側の早期確認と取得の両方が実行する 1 つの関数である: それが拒否するものは取得も拒否する。
    expect(() =>
      validateDeadlineFlag({ [RESERVE_ENV]: '4800' }, '100'),
    ).toThrow(/shortest wall that can hold one here is 141 minutes/);
    expect(validateDeadlineFlag({ [RESERVE_ENV]: '4800' }, '141')).toEqual({
      seconds: 8460,
    });
    // `parseDeadlineOption` rules under the default pricing (the same in
    // every shell); the capture then asks whether the wall can still hold a
    // convergence under the shell's reserve or compose-floor override — the
    // gate's own expression — and refuses it now instead.
    //
    // 日本語
    // `parseDeadlineOption` は既定の値付け（どのシェルでも同じ）で判定する。その後、取得は壁時計がシェルの
    // 予備時間または取りまとめ下限の上書きのもとでも収束を収められるか（ゲート自身の式）を問い、収められなければ今の時点で拒否する。
    const reserve = { [RESERVE_ENV]: '4800' };
    expect(effectiveMinimumDeadlineSeconds(reserve, 6000)).toBe(8400);
    expect(shortestDeadlineMinutes(reserve)).toBe(141);
    for (const minutes of ['91', '100', '109', '140']) {
      expect(() => captureDeadline(reserve, minutes, HUGE)).toThrow(
        /cannot hold a convergence.*shortest wall that can hold one here is 141 minutes/,
      );
    }
    expect(captureDeadline(reserve, '141', HUGE).fields).toEqual({
      deadlineSeconds: 141 * 60,
      deadlineSource: 'flag',
    });
    // The compose-floor twin: a raised floor lifts the reserve the same way.
    // 取りまとめ下限の双子: 下限を上げると、同じように予備時間も持ち上がる。
    const floor = { [COMPOSE_FLOOR_ENV]: '3600' };
    expect(effectiveMinimumDeadlineSeconds(floor, 6000)).toBe(7200);
    expect(() => captureDeadline(floor, '120', HUGE)).toThrow(
      /cannot hold a convergence/,
    );
    expect(captureDeadline(floor, '121', HUGE).fields.deadlineSeconds).toBe(
      7260,
    );
    // A lowered reserve does NOT admit below the env-free floor: the
    // default ruling stands first, so 90 is refused in every shell.
    //
    // 日本語
    // 予備時間を下げても、環境変数なしの下限より下では受け入れない: 既定の判定が先に立つので、90 はどのシェルでも拒否される。
    expect(() => captureDeadline({ [RESERVE_ENV]: '0' }, '90', HUGE)).toThrow(
      /cannot hold a convergence/,
    );
    // Under an env epoch the flag is inert at every gate, so the shell's
    // overrides are not consulted — the env-free ruling alone applies.
    //
    // 日本語
    // 環境変数のエポックのもとでは、フラグはどのゲートでも効かないので、シェルの上書きは参照されない — 環境変数なしの判定だけが適用される。
    const clocked = { ...reserve, [DEADLINE_ENV]: String(NOW_S + 7200) };
    expect(captureDeadline(clocked, '100', HUGE).fields.deadlineSeconds).toBe(
      6000,
    );
    expect(() => captureDeadline(clocked, '90', HUGE)).toThrow(
      // …and the message's figure is the default rule's, since the shell
      // bar is not applied under the epoch.
      //
      // 日本語
      // …そしてメッセージの数値は既定の規則のもの。エポックのもとではシェルの基準を適用しないため。
      /shortest wall that can hold one here is 91 minutes/,
    );
    // `validateDeadlineFlag` can be told to skip the shell bar (a resume,
    // where the flag is ignored on the resumed plan): the default rule
    // still rules, the override does not.
    //
    // 日本語
    // `validateDeadlineFlag` にシェルの基準を飛ばすよう指示できる（再開時。再開した計画ではフラグは無視される）:
    // 既定の規則は引き続き判定し、上書きは判定しない。
    expect(
      validateDeadlineFlag(reserve, '100', { shellPriced: false }),
    ).toEqual({ seconds: 6000 });
    expect(() =>
      validateDeadlineFlag(reserve, '90', { shellPriced: false }),
    ).toThrow(TypeError);
  });
});

// 【補足】planReserveSeconds(壁時計秒) のテスト。計画に記録された壁時計から、最後の取りまとめのために残す予備時間を求める。
describe('planReserveSeconds — the tail a plan-recorded wall keeps', () => {
  it('is a third of the wall, floored at the compose floor and capped like the workflow', () => {
    // The workflow floors at 600; a plan wall floors AT the compose floor so
    // the verifier's floor never exceeds the reserve (equal at the floor —
    // the ordering test below pins that the round gate still fires first).
    //
    // 日本語
    // ワークフローは 600 秒を下限にするが、計画の壁時計は取りまとめの下限「ちょうど」を下限にし、検証役の下限が
    // 予備時間を決して超えないようにする（下限では等しい — ラウンドのゲートが先に発火することは下の順序のテストが固定する）。
    expect(planReserveSeconds(30 * 60)).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS); // 600 of 1800 → floored （1800 秒の 3 分の 1 は 600 なので下限に切り上げ）
    expect(planReserveSeconds(60 * 60)).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS); // exactly the floor （ちょうど下限）
    expect(planReserveSeconds(90 * 60)).toBe(1800);
    expect(planReserveSeconds(4 * 3600)).toBe(4800); // exactly the cap （ちょうど上限）
    expect(planReserveSeconds(16 * 3600)).toBe(DEFAULT_RESERVE_SECONDS);
    expect(planReserveSeconds(1)).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS);
  });
});

// 【補足】resolveReviewDeadline(env, planPath?, parsedPlan?) のテスト。締め切り（エポック秒）を
// 環境変数 → 計画の壁時計（試行の開始時刻から数える）→ なし、の順で解決する。hasReviewDeadline() は
// 時計が「明示的」かを返す（既定の壁時計は明示的ではない）。
describe('resolveReviewDeadline — env, else the plan’s wall from the attempt start, else nothing', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A plan file dated `atMs`, carrying `fields` beside a small size. （`atMs` の日付を持ち、小さな規模とともに `fields` を含む計画ファイル） */
  function planAt(
    fields: Record<string, unknown>,
    atMs: number = PLAN_CAPTURED_MS,
  ): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-plan-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(
      p,
      JSON.stringify({ srcDiffLines: 100, diffLines: 100, ...fields }),
    );
    backdatePlan(p, atMs);
    return p;
  }

  // 【補足】環境変数が計画の内容にかかわらず優先され、明示的な締め切りとして扱われる。
  it('the environment wins, explicit, whatever the plan says', () => {
    const p = planAt({ deadlineSeconds: 3600, deadlineSource: 'flag' });
    expect(
      resolveReviewDeadline({ [DEADLINE_ENV]: String(NOW_S + 99) }, p),
    ).toEqual({ epochSeconds: NOW_S + 99 });
    // …and "has a deadline" is answered by the reader that owns it.
    // …そして「締め切りがあるか」は、それを所有する読み取り側が答える。
    expect(hasReviewDeadline({ [DEADLINE_ENV]: String(NOW_S + 99) }, p)).toBe(
      true,
    );
  });

  // 【補足】既定の壁時計は計画の mtime を開始時刻として解決し、明示的ではない。
  it('a default wall resolves from the plan’s mtime and is NOT explicit', () => {
    const p = planAt({ deadlineSeconds: 28_800, deadlineSource: 'default' });
    expect(resolveReviewDeadline({}, p)).toEqual({
      epochSeconds: PLAN_CAPTURED_MS / 1000 + 28_800,
      deadlineSeconds: 28_800,
    });
    expect(hasReviewDeadline({}, p)).toBe(false);
  });

  // 【補足】フラグ由来の壁時計も同じ方法で解決し、こちらは明示的になる。
  it('a flag wall resolves the same way and IS explicit', () => {
    const p = planAt({ deadlineSeconds: 5400, deadlineSource: 'flag' });
    expect(resolveReviewDeadline({}, p)).toEqual({
      epochSeconds: PLAN_CAPTURED_MS / 1000 + 5400,
      deadlineSeconds: 5400,
    });
    expect(hasReviewDeadline({}, p)).toBe(true);
    // A malformed env clock does not mask the plan's flag.
    // 不正な環境変数の時計は、計画のフラグを覆い隠さない。
    expect(hasReviewDeadline({ [DEADLINE_ENV]: 'soon' }, p)).toBe(true);
  });

  it('a plan with no wall (`--deadline none`, or a plan older than the field) resolves to nothing', () => {
    const p = planAt({});
    expect(resolveReviewDeadline({}, p)).toBeNull();
    expect(hasReviewDeadline({}, p)).toBe(false);
    // …and with no plan at all, only the env can answer.
    // …そして計画がまったくなければ、答えられるのは環境変数だけ。
    expect(resolveReviewDeadline({})).toBeNull();
    expect(hasReviewDeadline({})).toBe(false);
  });

  it('fails OPEN on a malformed plan field, and reads an unknown source as the default', () => {
    for (const bad of ['3600', 0, -5, null, true]) {
      const p = planAt({ deadlineSeconds: bad, deadlineSource: 'flag' });
      expect(resolveReviewDeadline({}, p)).toBeNull();
      expect(hasReviewDeadline({}, p)).toBe(false);
    }
    // A non-finite value can only arrive through a parsed object (JSON has
    // no spelling for it); it fails open the same way.
    //
    // 日本語
    // 非有限の値は解析済みオブジェクトを通してしか届かない（JSON にはその綴りがない）。同じように開いた側に倒れる。
    const anyPlan = planAt({});
    for (const bad of [Number.POSITIVE_INFINITY, Number.NaN]) {
      const parsed = { deadlineSeconds: bad, deadlineSource: 'flag' };
      expect(resolveReviewDeadline({}, anyPlan, parsed)).toBeNull();
      expect(hasReviewDeadline({}, anyPlan, parsed)).toBe(false);
    }
    // A source the reader does not know is the SAFE reading: a wall that
    // does not flip the huge tier.
    //
    // 日本語
    // 読み取り側が知らない出所は「安全な」読み方をする: huge 段階を切り替えない壁時計として扱う。
    const odd = planAt({ deadlineSeconds: 3600, deadlineSource: 'operator' });
    expect(resolveReviewDeadline({}, odd)?.deadlineSeconds).toBe(3600);
    expect(hasReviewDeadline({}, odd)).toBe(false);
  });

  // 【補足】計画が読めない・オブジェクトでない（配列、文字列、壊れた JSON）ときも開いた側（締め切りなし）に倒れる。
  it('fails OPEN when the plan is unreadable or not an object', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-plan-'));
    dirs.push(dir);
    expect(resolveReviewDeadline({}, join(dir, 'missing.json'))).toBeNull();
    const list = join(dir, 'list.json');
    writeFileSync(list, '[3600]');
    expect(resolveReviewDeadline({}, list)).toBeNull();
    const text = join(dir, 'text.json');
    writeFileSync(text, '"3600"');
    expect(resolveReviewDeadline({}, text)).toBeNull();
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{"deadlineSeconds": 36');
    expect(resolveReviewDeadline({}, broken)).toBeNull();
  });

  it('reads a parsed plan object when given one, but still needs the path for the start', () => {
    const p = planAt({});
    const parsed = { deadlineSeconds: 3600, deadlineSource: 'default' };
    // The path's mtime is the start; the object is the wall.
    // パスの mtime が開始時刻で、オブジェクトが壁時計。
    expect(resolveReviewDeadline({}, p, parsed)?.epochSeconds).toBe(
      PLAN_CAPTURED_MS / 1000 + 3600,
    );
    // Whether the clock is explicit needs no start at all.
    // 時計が明示的かどうかには、開始時刻はまったく要らない。
    expect(
      hasReviewDeadline({}, undefined, { ...parsed, deadlineSource: 'flag' }),
    ).toBe(true);
    expect(hasReviewDeadline({}, undefined, parsed)).toBe(false);
    // But an epoch cannot be derived from an object alone.
    // しかしオブジェクトだけからエポックは導けない。
    expect(resolveReviewDeadline({}, undefined, parsed)).toBeNull();
  });

  it('a `--resume` from a NEW session renews the wall from that session’s ledger entry', () => {
    // The plan is never rewritten on resume, so its mtime is attempt 1's
    // start forever. The run-session ledger records each session's start;
    // the resolver reads the CURRENT session's entry first.
    //
    // 日本語
    // 再開時に計画は書き直されないので、その mtime は永遠に試行 1 の開始時刻のままである。実行セッションの台帳
    // （run-ledger）が各セッションの開始を記録し、解決処理は「現在の」セッションのエントリーを先に読む。
    const p = planAt({ deadlineSeconds: 3600, deadlineSource: 'default' });
    const first = { QWEN_CODE_SESSION_ID: 'sess-one' };
    const second = { QWEN_CODE_SESSION_ID: 'sess-two' };
    // Attempt 1's ledger entry lands a few seconds after the plan's mtime,
    // so an answer equal to the mtime would prove the fallback, not the read.
    //
    // 日本語
    // 試行 1 の台帳エントリーは計画の mtime の数秒後に書かれる。そのため mtime と等しい答えは、読み取りではなく
    // 代替経路が使われたことを示すことになる。
    const firstAtMs = PLAN_CAPTURED_MS + 5000;
    appendRunSession(p, first, firstAtMs);
    const resumedAtMs = PLAN_CAPTURED_MS + 5 * 3600 * 1000;
    appendRunSession(p, second, resumedAtMs);
    expect(resolveReviewDeadline(first, p)?.epochSeconds).toBe(
      firstAtMs / 1000 + 3600,
    );
    expect(resolveReviewDeadline(second, p)?.epochSeconds).toBe(
      resumedAtMs / 1000 + 3600,
    );
    // A session the ledger never saw falls back to the plan's mtime.
    // 台帳が一度も見ていないセッションは、計画の mtime に戻る。
    expect(
      resolveReviewDeadline({ QWEN_CODE_SESSION_ID: 'sess-3' }, p)
        ?.epochSeconds,
    ).toBe(PLAN_CAPTURED_MS / 1000 + 3600);
    // …and so does a run with no session id at all.
    // …セッション ID がまったくない実行も同様。
    expect(resolveReviewDeadline({}, p)?.epochSeconds).toBe(
      PLAN_CAPTURED_MS / 1000 + 3600,
    );
  });
});

// 【補足】describeResumedWall(env, planPath, now) のテスト。`--resume` で継続する実行（オーケストレーター）に、
// 引き継ぐ壁時計の状態（長さ、出所、残り時間、ゲートがどう振る舞うか）を説明する 1 文を作る。
describe('describeResumedWall — what a continuation is told about the wall it inherits', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function planWith(fields: Record<string, unknown>, atMs: number): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-resume-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(p, JSON.stringify({ srcDiffLines: 100, ...fields }));
    backdatePlan(p, atMs);
    return p;
  }

  it('names the wall, its source and what is left of it', () => {
    // 100 minutes left on a 120-minute flag wall: above the reserve (2400)
    // plus the round estimate (1800), so round 1 would be admitted.
    //
    // 日本語
    // 120 分のフラグの壁時計で残り 100 分: 予備時間（2400）+ ラウンド見積もり（1800）を上回るので、ラウンド 1 は受け入れられる。
    const p = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 1200 * 1000,
    );
    expect(describeResumedWall({}, p, NOW_MS)).toBe(
      "the plan's 120-minute wall (its --deadline) has 100 minutes left, dated from the plan's capture.",
    );
    const d = planWith(
      { deadlineSeconds: 28_800, deadlineSource: 'default' },
      NOW_MS - 600 * 1000,
    );
    expect(describeResumedWall({}, d, NOW_MS)).toContain(
      "the plan's 480-minute wall (the tier default) has 470 minutes left",
    );
  });

  it('says when what is left cannot admit round 1 — the round builder’s own question, asked before the fan-out', () => {
    // 40 minutes left on a 120-minute flag wall: the reserve (2400) plus
    // the round estimate (1800) is 4200 > 2400, so round 1 would be refused.
    //
    // 日本語
    // 120 分のフラグの壁時計で残り 40 分: 予備時間（2400）+ ラウンド見積もり（1800）= 4200 > 2400 なので、ラウンド 1 は拒否される。
    const p = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 4800 * 1000,
    );
    expect(describeResumedWall({}, p, NOW_MS)).toBe(
      "the plan's 120-minute wall (its --deadline) has 40 minutes left, dated from the plan's capture, which is under the reserve plus the round estimate: the round builder will refuse the next reverse-audit round.",
    );
    // Seconds from running out read as "0 minutes left" only with the same
    // warning attached; at the very second, and past it, "just ran out".
    //
    // 日本語
    // 期限まで数秒の場合は、同じ警告付きのときだけ「残り 0 分」と読む。ちょうどその秒と、それを過ぎたら「ちょうど切れた」。
    const edge = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7197 * 1000,
    );
    expect(describeResumedWall({}, edge, NOW_MS)).toContain(
      "has 0 minutes left, dated from the plan's capture, which is under",
    );
    const now = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7200 * 1000,
    );
    expect(describeResumedWall({}, now, NOW_MS)).toContain(
      'just ran out, dated',
    );
    const past = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7203 * 1000,
    );
    expect(describeResumedWall({}, past, NOW_MS)).toContain(
      'just ran out, dated',
    );
  });

  // 【補足】壁時計が切れていれば、何分前に切れたかと、ゲートが以降のラウンドと検証をすべて拒否することを述べる。
  it('says when the wall has run out and what the gates will do — before the fan-out is spent', () => {
    const p = planWith(
      { deadlineSeconds: 3600, deadlineSource: 'default' },
      NOW_MS - 5400 * 1000,
    );
    expect(describeResumedWall({}, p, NOW_MS)).toBe(
      "the plan's 60-minute wall (the tier default) ran out 30 minutes ago, dated from the plan's capture: the round builder will refuse every further reverse-audit round and the verify builder every shard.",
    );
  });

  it('describes, never prescribes: the reader may be the orchestrator, which must neither drop --resume nor add --deadline', () => {
    // SKILL.md forbids both remedies to the model (a fresh review destroys
    // the worktree the resume just saved); they live in the user docs.
    //
    // 日本語
    // SKILL.md はモデルにどちらの対処も禁じている（新しいレビューは、再開で残したワークツリーを破壊する）。
    // それらはユーザー向けの文書にある。
    for (const at of [NOW_MS - 4800 * 1000, NOW_MS - 5400 * 1000]) {
      const p = planWith({ deadlineSeconds: 3600, deadlineSource: 'flag' }, at);
      const note = describeResumedWall({}, p, NOW_MS);
      expect(note).not.toBeNull();
      expect(note).not.toMatch(/--resume|--deadline none|fresh review/);
    }
  });

  // 【補足】引き継ぐものがない（壁時計なし、環境変数のエポックが有効、計画が読めない）ときは何も言わない（null）。
  it('is silent when there is nothing to inherit: no wall, an epoch in force, or no attempt start', () => {
    expect(describeResumedWall({}, planWith({}, NOW_MS), NOW_MS)).toBeNull();
    const p = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 60 * 1000,
    );
    expect(
      describeResumedWall({ [DEADLINE_ENV]: String(NOW_S + 99) }, p, NOW_MS),
    ).toBeNull();
    // …but a malformed epoch is no clock, so the plan's wall is described.
    // …しかし不正なエポックは時計ではないので、計画の壁時計を説明する。
    expect(
      describeResumedWall({ [DEADLINE_ENV]: 'soon' }, p, NOW_MS),
    ).toContain('119 minutes left');
    const dir = mkdtempSync(join(tmpdir(), 'deadline-resume-'));
    dirs.push(dir);
    expect(
      describeResumedWall({}, join(dir, 'missing.json'), NOW_MS),
    ).toBeNull();
  });

  it('dates the wall from this session’s ledger entry, like the gates do', () => {
    const p = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7800 * 1000,
    );
    // Attempt 1's wall has run out; this session's entry renews it.
    // 試行 1 の壁時計は切れているが、このセッションのエントリーがそれを更新する。
    const session = { QWEN_CODE_SESSION_ID: 'sess-r' };
    appendRunSession(p, session, NOW_MS - 600 * 1000);
    expect(describeResumedWall(session, p, NOW_MS)).toContain(
      "110 minutes left, dated from this session's first attempt",
    );
    // …and says which start it used: without an entry for this session the
    // wall dates from the plan's capture, and the note says that instead.
    //
    // 日本語
    // …そしてどの開始時刻を使ったかも言う: このセッションのエントリーがなければ壁時計は計画の取得時から数え、注記もそう言う。
    expect(describeResumedWall({}, p, NOW_MS)).toContain(
      "ran out 10 minutes ago, dated from the plan's capture",
    );
  });

  it('prices this attempt’s rounds from this attempt’s stamps — a renewed wall is not refused on the dead attempt’s span', () => {
    // A round-cap resume keeps the stamps. Captured 12h ago on an 8h
    // default wall, rounds 1–3 admitted hourly and the attempt dead since;
    // a new session's ledger entry renews the wall 50 minutes ago. Priced
    // from the plan's capture the open span runs 9h and no wall admits it;
    // priced from this attempt there is nothing measured yet.
    //
    // 日本語
    // ラウンド上限での再開はスタンプを保持する。12 時間前に 8 時間の既定の壁時計で取得され、ラウンド 1〜3 が 1 時間ごとに
    // 受け入れられ、その後試行は止まっている。新しいセッションの台帳エントリーが 50 分前に壁時計を更新した。
    // 計画の取得時から値付けすると開いた区間は 9 時間になりどの壁時計も受け入れないが、この試行から値付けすれば
    // まだ何も測定されていない。
    const p = planWith(
      { deadlineSeconds: 28_800, deadlineSource: 'default' },
      NOW_MS - 12 * 3_600_000,
    );
    stampRound(p, 1, NOW_MS - 11 * 3_600_000);
    stampRound(p, 2, NOW_MS - 10 * 3_600_000);
    stampRound(p, 3, NOW_MS - 9 * 3_600_000);
    const session = { QWEN_CODE_SESSION_ID: 'sess-cap' };
    appendRunSession(p, session, NOW_MS - 3_000_000);
    expect(expectedAdmissionSeconds(p, 1, 1, {}, NOW_MS)).toBe(9 * 3600);
    expect(expectedAdmissionSeconds(p, 1, 1, session, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
    expect(cheapestRebuildAdmissionSeconds(p, 1, session, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
    expect(describeResumedWall(session, p, NOW_MS)).toBe(
      "the plan's 480-minute wall (the tier default) has 430 minutes left, dated from this session's first attempt.",
    );
    expect(describeResumedWall({}, p, NOW_MS)).toContain(
      "ran out 240 minutes ago, dated from the plan's capture",
    );
    // A stamp this attempt writes (after the entry) counts from then on.
    // この試行が（エントリーの後に）書いたスタンプは、それ以降の計算に数えられる。
    stampRound(p, 4, NOW_MS - 700_000);
    expect(expectedRoundSeconds(p, 5, NOW_MS, session)).toBe(700);
    expect(expectedAdmissionSeconds(p, 5, 1, session, NOW_MS)).toBe(700);
    // The in-flight window is read from this attempt's stamps too: a stamp
    // from before the entry that happens to be recent is no predecessor
    // in flight, so the pair price never rides on the dead attempt.
    //
    // 日本語
    // 実行中の窓もこの試行のスタンプから読む: エントリーより前のスタンプがたまたま新しくても実行中の先行ラウンドではないので、
    // ペアの価格が死んだ試行に乗ることはない。
    stampRound(p, 9, NOW_MS - 500_000);
    const fresh = { QWEN_CODE_SESSION_ID: 'sess-fresh' };
    appendRunSession(p, fresh, NOW_MS - 400_000);
    expect(expectedAdmissionSeconds(p, 1, 1, fresh, NOW_MS)).toBe(
      DEFAULT_ROUND_SECONDS,
    );
    // One stamp per round PER ATTEMPT: this attempt's rebuild of a round
    // the dead attempt stamped is measured too — without the attempt in
    // hand the guard would see the old stamp and leave the round unpriced.
    //
    // 日本語
    // ラウンドごと・「試行ごとに」スタンプは 1 つ: 死んだ試行がスタンプしたラウンドを、この試行が組み立て直した場合も
    // 測定される — 試行が分からないと、ガードは古いスタンプを見てそのラウンドを値付けしないままにしてしまう。
    stampRound(p, 1, NOW_MS - 300_000, fresh);
    expect(expectedRoundSeconds(p, 2, NOW_MS, fresh)).toBe(600);
    // …once per attempt: a second same-attempt admission of round 1 (a
    // `--chunk` rebuild) writes nothing and moves no price.
    //
    // 日本語
    // …試行ごとに 1 回: 同じ試行でのラウンド 1 の 2 回目の受け入れ（`--chunk` による組み立て直し）は何も書かず、価格も動かさない。
    stampRound(p, 1, NOW_MS - 250_000, fresh);
    expect(readRoundStamps(p).filter((s) => s.round === 1)).toHaveLength(2);
    expect(expectedRoundSeconds(p, 2, NOW_MS, fresh)).toBe(600);
    stampRound(p, 2, NOW_MS - 60_000);
    // …and without one it still dedupes on the whole file, as before.
    // …そして試行が分からなければ、以前どおりファイル全体で重複を除く。
    expect(readRoundStamps(p).filter((s) => s.round === 2)).toHaveLength(1);
  });

  // 【補足】wallLeftText()/minutesPhrase() の文言。残り時間をどの行でも同じ言い回しで表す（単数・複数、1 分未満、切れた後）。
  it('phrases what is left of the wall the same way on every line', () => {
    expect(wallLeftText(4800)).toBe('80 minutes of the wall left');
    expect(wallLeftText(60)).toBe('1 minute of the wall left');
    expect(wallLeftText(66)).toBe('1.1 minutes of the wall left');
    expect(wallLeftText(59)).toBe('under a minute of the wall left');
    expect(wallLeftText(1)).toBe('under a minute of the wall left');
    expect(wallLeftText(0)).toBe('the wall just ran out');
    expect(wallLeftText(-59)).toBe('the wall just ran out');
    expect(wallLeftText(-60)).toBe('the wall ran out 1 minute ago');
    expect(wallLeftText(-7200)).toBe('the wall ran out 120 minutes ago');
    expect(minutesPhrase(60)).toBe('1 minute');
    expect(minutesPhrase(90)).toBe('1.5 minutes');
  });

  // 【補足】再開時の説明でも、検証ゲートは自分自身の条件で判定する — 取りまとめ下限 0 なら、壁時計を過ぎていても検証の拒否は述べない。
  it('asks the verify gate its own question — a zero compose floor disables it, past the wall included', () => {
    const spent = planWith(
      { deadlineSeconds: 3600, deadlineSource: 'default' },
      NOW_MS - 5400 * 1000,
    );
    expect(describeResumedWall({}, spent, NOW_MS)).toMatch(
      /refuse every further reverse-audit round and the verify builder every shard\.$/,
    );
    expect(
      describeResumedWall({ [COMPOSE_FLOOR_ENV]: '0' }, spent, NOW_MS),
    ).toMatch(/refuse every further reverse-audit round\.$/);
    // Left but under the reserve plus the round: the verify clause rides
    // only when the floor would refuse a shard too (10 minutes left is
    // under the 1200-second floor; 40 minutes is not).
    //
    // 日本語
    // 残っているが「予備時間 + ラウンド」を下回る場合: 検証の節が付くのは、下限がシャード（検証の分担単位）も
    // 拒否するときだけ（残り 10 分は 1200 秒の下限を下回るが、40 分は下回らない）。
    const ten = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 6600 * 1000,
    );
    expect(describeResumedWall({}, ten, NOW_MS)).toMatch(
      /refuse the next reverse-audit round and the verify builder every shard\.$/,
    );
    const forty = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 4800 * 1000,
    );
    expect(describeResumedWall({}, forty, NOW_MS)).toMatch(
      /refuse the next reverse-audit round\.$/,
    );
  });

  it('names the verify refusal even where the round builder admits — a reserve override below the compose floor', () => {
    // RESERVE 0 with a 5000s floor: 61 minutes left clears the round gate
    // (3673 ≥ 0 + 1800) and fails the verify gate (3673 ≤ 5000).
    //
    // 日本語
    // 予備時間 0 で下限 5000 秒: 残り 61 分はラウンドのゲートを通り（3673 ≥ 0 + 1800）、
    // 検証のゲートで失敗する（3673 ≤ 5000）。
    const env = { [RESERVE_ENV]: '0', [COMPOSE_FLOOR_ENV]: '5000' };
    const p = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'default' },
      NOW_MS - 3527 * 1000,
    );
    expect(describeResumedWall(env, p, NOW_MS)).toBe(
      "the plan's 120-minute wall (the tier default) has 61.2 minutes left, dated from the plan's capture; the verify builder will refuse every shard.",
    );
    // Under the default reserve (2400) the round gate refuses the same
    // state (3673 < 4200) and the verify gate admits (3673 > 1200).
    //
    // 日本語
    // 既定の予備時間（2400）のもとでは、同じ状態でラウンドのゲートが拒否し（3673 < 4200）、検証のゲートは受け入れる（3673 > 1200）。
    expect(describeResumedWall({}, p, NOW_MS)).toMatch(
      /under the reserve plus the round estimate: the round builder will refuse the next reverse-audit round\.$/,
    );
  });

  // 【補足】単数・複数の言い分け: 1 分は「1 minute」、1.5 分は「minutes」。
  it('counts one minute as one minute — and a minute and a half as minutes', () => {
    const left = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7140 * 1000,
    );
    expect(describeResumedWall({}, left, NOW_MS)).toContain(
      'has 1 minute left,',
    );
    const ago = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7260 * 1000,
    );
    expect(describeResumedWall({}, ago, NOW_MS)).toContain(
      'ran out 1 minute ago,',
    );
    const half = planWith(
      { deadlineSeconds: 7200, deadlineSource: 'flag' },
      NOW_MS - 7110 * 1000,
    );
    expect(describeResumedWall({}, half, NOW_MS)).toContain(
      'has 1.5 minutes left,',
    );
  });
});

// 【補足】環境変数ではなく計画に記録された壁時計をゲートが読むときのテスト。予備時間は planReserveSeconds() で
// 壁時計から導く（短い壁時計ほど予備時間も小さくなる）。
describe('the gates read a plan-recorded wall, with the reserve the wall implies', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  /** A plan captured `PLAN_CAPTURED_MS` ago whose wall ends `remaining`
   * seconds after `NOW_MS`.
   *
   * 日本語
   * `PLAN_CAPTURED_MS` の時点で取得され、壁時計が `NOW_MS` の `remaining` 秒後に終わる計画。
   */
  function planWithRemaining(
    remaining: number,
    source: 'flag' | 'default' = 'default',
  ): { path: string; wallSeconds: number } {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gate-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    const wallSeconds = (NOW_MS - PLAN_CAPTURED_MS) / 1000 + remaining;
    writeFileSync(
      p,
      JSON.stringify({ deadlineSeconds: wallSeconds, deadlineSource: source }),
    );
    backdatePlan(p);
    return { path: p, wallSeconds };
  }

  it('reverse-audit: admits while round-plus-reserve fits the plan’s wall, refuses below it', () => {
    // A long wall keeps the capped 4800 reserve, so the boundary is the same
    // one the env path pins — reached through the plan instead.
    //
    // 日本語
    // 長い壁時計は上限の 4800 秒の予備時間を保つので、境界は環境変数の経路が固定するものと同じ — ただし計画を通して到達する。
    const fits = planWithRemaining(REQUIRED);
    expect(planReserveSeconds(fits.wallSeconds)).toBe(DEFAULT_RESERVE_SECONDS);
    expect(
      reverseAuditBudgetExhausted({}, DEFAULT_ROUND_SECONDS, NOW_MS, fits.path),
    ).toBeNull();
    const short = planWithRemaining(REQUIRED - 1);
    expect(
      reverseAuditBudgetExhausted(
        {},
        DEFAULT_ROUND_SECONDS,
        NOW_MS,
        short.path,
      ),
    ).toEqual({
      remainingSeconds: REQUIRED - 1,
      reserveSeconds: DEFAULT_RESERVE_SECONDS,
      expectedRoundSeconds: DEFAULT_ROUND_SECONDS,
    });
  });

  it('reverse-audit: a short `--deadline` scales its reserve down instead of spending the wall on it', () => {
    // A real `--deadline 120` (7200s, comfortably above the 91-minute parse
    // floor) captured an hour ago: its reserve is a third of the wall, 2400
    // — not the flat 4800 the CI path assumes for a six-hour attempt.
    //
    // 日本語
    // 実際の `--deadline 120`（7200 秒。91 分という解析時の下限を十分に上回る）を 1 時間前に取得した場合: 予備時間は
    // 壁時計の 3 分の 1 の 2400 であり、CI の経路が 6 時間の試行に想定する固定の 4800 ではない。
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gate-'));
    dirs.push(dir);
    const path = join(dir, 'plan.json');
    const wallSeconds = 7200;
    writeFileSync(
      path,
      JSON.stringify({ deadlineSeconds: wallSeconds, deadlineSource: 'flag' }),
    );
    backdatePlan(path, NOW_MS - 3600 * 1000);
    const reserve = planReserveSeconds(wallSeconds);
    expect(reserve).toBe(2400);
    expect(reserve).toBeLessThan(DEFAULT_RESERVE_SECONDS);
    const spent = reverseAuditBudgetExhausted(
      {},
      DEFAULT_ROUND_SECONDS,
      NOW_MS,
      path,
    );
    expect(spent).toEqual({
      remainingSeconds: 3600,
      reserveSeconds: reserve,
      expectedRoundSeconds: DEFAULT_ROUND_SECONDS,
    });
    // The env reserve override still wins over the plan-implied one.
    // 環境変数の予備時間の上書きは、計画から導いたものより引き続き優先される。
    expect(
      reverseAuditBudgetExhausted(
        { [RESERVE_ENV]: '0' },
        DEFAULT_ROUND_SECONDS,
        NOW_MS,
        path,
      ),
    ).toBeNull();
    expect(
      reverseAuditBudgetExhausted(
        { [RESERVE_ENV]: '3000' },
        DEFAULT_ROUND_SECONDS,
        NOW_MS,
        path,
      )?.reserveSeconds,
    ).toBe(3000);
  });

  it('reverse-audit: the reserve floors at the EFFECTIVE compose floor, so the round gate refuses whenever the verify gate would', () => {
    // An operator raising the compose floor to an hour for a security
    // review: a wall whose third is below it must still keep the floor
    // inside its reserve, or round 2 would be admitted while every verify
    // build was refused. A disabled or lowered floor never shrinks it.
    //
    // 日本語
    // セキュリティレビューのために運用者が取りまとめの下限を 1 時間に上げた場合: 3 分の 1 がそれを下回る壁時計でも、
    // 予備時間の中に下限を保たなければならない。さもないと、すべての検証の組み立てが拒否されているのに
    // ラウンド 2 が受け入れられてしまう。無効化や引き下げた下限が予備時間を縮めることはない。
    const raised = { [COMPOSE_FLOOR_ENV]: '3600' };
    expect(planReserveSeconds(5400, raised)).toBe(3600);
    expect(planReserveSeconds(5400, { [COMPOSE_FLOOR_ENV]: '0' })).toBe(1800);
    expect(planReserveSeconds(5400, { [COMPOSE_FLOOR_ENV]: '300' })).toBe(1800);
    expect(planReserveSeconds(5400)).toBe(1800);
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gate-'));
    dirs.push(dir);
    const path = join(dir, 'plan.json');
    writeFileSync(
      path,
      JSON.stringify({ deadlineSeconds: 5400, deadlineSource: 'flag' }),
    );
    // 3,601s remain: the verify gate admits (above its 3,600 floor) and
    // the round gate must refuse (3,601 < 3,600 + 1,800).
    //
    // 日本語
    // 残り 3,601 秒: 検証のゲートは受け入れ（3,600 の下限を上回る）、ラウンドのゲートは拒否しなければならない（3,601 < 3,600 + 1,800）。
    backdatePlan(path, NOW_MS - (5400 - 3601) * 1000);
    expect(verifyBudgetExhausted(raised, NOW_MS, path)).toBeNull();
    expect(
      reverseAuditBudgetExhausted(raised, DEFAULT_ROUND_SECONDS, NOW_MS, path),
    ).toEqual({
      remainingSeconds: 3601,
      reserveSeconds: 3600,
      expectedRoundSeconds: DEFAULT_ROUND_SECONDS,
    });
    // At 3,600s the verify gate refuses too — never the other way round.
    // 3,600 秒では検証のゲートも拒否する — 逆の順序には決してならない。
    backdatePlan(path, NOW_MS - (5400 - 3600) * 1000);
    expect(verifyBudgetExhausted(raised, NOW_MS, path)).not.toBeNull();
    expect(
      reverseAuditBudgetExhausted(raised, DEFAULT_ROUND_SECONDS, NOW_MS, path),
    ).not.toBeNull();
  });

  it('reverse-audit: the env clock, when present, is the one enforced — with the env reserve', () => {
    const { path } = planWithRemaining(10 * 3600);
    const spent = reverseAuditBudgetExhausted(
      { [DEADLINE_ENV]: String(NOW_S + 60) },
      DEFAULT_ROUND_SECONDS,
      NOW_MS,
      path,
    );
    expect(spent).toEqual({
      remainingSeconds: 60,
      reserveSeconds: DEFAULT_RESERVE_SECONDS,
      expectedRoundSeconds: DEFAULT_ROUND_SECONDS,
    });
  });

  it('a floored plan wall still trips the round gate before the verify gate', () => {
    // At the floor the reserve EQUALS the compose floor. The ordering the
    // verifier's gate rests on survives because the round gate prices the
    // round on top: with remaining just above the floor, round admission is
    // refused while a verify build is still admitted.
    // A 50-minute wall — below what `--deadline` will record (its floor is
    // just over 90 minutes, and even the shortest admissible flag wall
    // implies a reserve above the compose floor), so the floor regime is
    // reachable only via a hand-written or pre-rule plan — captured so that
    // floor + 1 seconds remain.
    //
    // 日本語
    // 下限では予備時間が取りまとめの下限と「等しい」。検証役のゲートが依存する順序は、ラウンドのゲートがラウンドの分を
    // 上乗せして値付けするので保たれる: 残りが下限をわずかに上回るとき、ラウンドの受け入れは拒否され、検証の組み立ては
    // まだ受け入れられる。
    // 50 分の壁時計 — `--deadline` が記録するものより短い（その下限は 90 分を少し超え、受け入れ可能な最短のフラグの
    // 壁時計でも取りまとめの下限より大きい予備時間を意味する）ので、下限の領域には手書きの計画か規則以前の計画からしか
    // 到達できない — を、下限 + 1 秒が残るように取得する。
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gate-'));
    dirs.push(dir);
    const path = join(dir, 'plan.json');
    const wallSeconds = 3000;
    expect(planReserveSeconds(wallSeconds)).toBe(DEFAULT_COMPOSE_FLOOR_SECONDS);
    writeFileSync(
      path,
      JSON.stringify({ deadlineSeconds: wallSeconds, deadlineSource: 'flag' }),
    );
    backdatePlan(
      path,
      NOW_MS - (wallSeconds - (DEFAULT_COMPOSE_FLOOR_SECONDS + 1)) * 1000,
    );
    expect(
      reverseAuditBudgetExhausted({}, DEFAULT_ROUND_SECONDS, NOW_MS, path),
    ).toEqual({
      remainingSeconds: DEFAULT_COMPOSE_FLOOR_SECONDS + 1,
      reserveSeconds: DEFAULT_COMPOSE_FLOOR_SECONDS,
      expectedRoundSeconds: DEFAULT_ROUND_SECONDS,
    });
    expect(verifyBudgetExhausted({}, NOW_MS, path)).toBeNull();
  });

  it('reverse-audit: a sub-millisecond mtime does not shave a second off the wall', () => {
    // `mtimeMs` is a float rendering of a nanosecond stamp: a plan written
    // a few hundred microseconds before the intended instant would, unrounded,
    // floor the remaining time one second short exactly at cover. The start
    // is read in whole milliseconds.
    //
    // 日本語
    // `mtimeMs` はナノ秒のスタンプを浮動小数で表したもの: 意図した時刻の数百マイクロ秒前に書かれた計画は、丸めないと
    // ちょうど足りる境界で残り時間を 1 秒短く切り捨ててしまう。開始時刻はミリ秒の整数で読む。
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gate-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    const wallSeconds = (NOW_MS - PLAN_CAPTURED_MS) / 1000 + REQUIRED;
    writeFileSync(
      p,
      JSON.stringify({
        deadlineSeconds: wallSeconds,
        deadlineSource: 'default',
      }),
    );
    backdatePlan(p, PLAN_CAPTURED_MS - 0.4);
    expect(
      reverseAuditBudgetExhausted({}, DEFAULT_ROUND_SECONDS, NOW_MS, p),
    ).toBeNull();
  });

  // 【補足】壁時計のない計画では、ラウンドのゲートも検証のゲートも働かない。
  it('reverse-audit: a plan with no wall leaves the gate inert', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gate-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    writeFileSync(p, JSON.stringify({ srcDiffLines: 9000 }));
    expect(
      reverseAuditBudgetExhausted({}, DEFAULT_ROUND_SECONDS, NOW_MS, p),
    ).toBeNull();
    expect(verifyBudgetExhausted({}, NOW_MS, p)).toBeNull();
  });

  // 【補足】取りまとめの下限も計画の壁時計に対して判定する（下限 + 1 は受け入れ、ちょうど下限は拒否）。
  it('verify: the compose floor is read against the plan’s wall too', () => {
    const above = planWithRemaining(DEFAULT_COMPOSE_FLOOR_SECONDS + 1);
    expect(verifyBudgetExhausted({}, NOW_MS, above.path)).toBeNull();
    const at = planWithRemaining(DEFAULT_COMPOSE_FLOOR_SECONDS);
    expect(verifyBudgetExhausted({}, NOW_MS, at.path)).toEqual({
      remainingSeconds: DEFAULT_COMPOSE_FLOOR_SECONDS,
      composeFloorSeconds: DEFAULT_COMPOSE_FLOOR_SECONDS,
    });
    // Past the wall the remaining reads negative, as it does on the env path.
    // 壁時計を過ぎると、環境変数の経路と同じく残り時間は負になる。
    const past = planWithRemaining(-30);
    expect(verifyBudgetExhausted({}, NOW_MS, past.path)?.remainingSeconds).toBe(
      -30,
    );
  });
});

// 【補足】2 回の受け入れの間の空白（一時停止）は二重に課金される — 利用者向け文書が示す許容時間の根拠を固定するテスト群。
describe('a gap between two admissions is charged twice — the tolerance the docs quote', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A default plan for `tier` captured `elapsedSeconds` before now, with
   * round stamps at the given offsets (seconds after capture).
   *
   * 日本語
   * `tier` 段階の既定の計画を、現在より `elapsedSeconds` 前に取得したものとして作り、
   * 指定のオフセット（取得からの秒数）にラウンドのスタンプを置く。
   */
  function planAt(
    tier: 'small' | 'large' | 'huge',
    elapsedSeconds: number,
    stamps: Array<[number, number]>,
  ): string {
    const dir = mkdtempSync(join(tmpdir(), 'deadline-gap-'));
    dirs.push(dir);
    const p = join(dir, 'plan.json');
    const capturedMs = NOW_MS - elapsedSeconds * 1000;
    writeFileSync(
      p,
      JSON.stringify({
        deadlineSeconds: DEFAULT_DEADLINE_SECONDS[tier],
        deadlineSource: 'default',
      }),
    );
    backdatePlan(p, capturedMs);
    for (const [round, offset] of stamps) {
      stampRound(p, round, capturedMs + offset * 1000);
    }
    return p;
  }

  // The wall is elapsed time, pauses included, and the next round is priced
  // at the costliest admission-to-admission span — so a gap spends the wall
  // AND, while it is the costliest span, becomes the next round's price.
  // Rounds 1 and 2 launch together (the convergence pair), so the pause an
  // operator takes falls between the pair and round 3. With the pair
  // admitted at capture, a gap g leaves W − g and the gate needs
  // reserve + g: round 3 is refused once g passes (W − reserve) / 2. The
  // user docs' Review Deadline table, DESIGN.md and the flag's help quote
  // these figures as CEILINGS; the two cases after this pin why.
  //
  // 日本語
  // 壁時計は一時停止を含む経過時間であり、次のラウンドは受け入れ間の最も高い区間で値付けされる — そのため空白は
  // 壁時計を消費し、「さらに」それが最も高い区間である間は次のラウンドの価格になる。ラウンド 1 と 2 は一緒に起動する
  // （収束ペア）ので、運用者がとる一時停止はペアとラウンド 3 の間に入る。ペアを取得時に受け入れた場合、空白 g は
  // W − g を残し、ゲートは予備時間 + g を必要とする: g が (W − 予備時間) / 2 を超えるとラウンド 3 は拒否される。
  // ユーザー文書の Review Deadline の表、DESIGN.md、フラグのヘルプはこれらの数値を「上限」として示しており、
  // この後の 2 つのケースがその理由を固定する。
  it.each([
    ['small', 200],
    ['large', 320],
    ['huge', 440],
  ] as const)(
    'the %s default wall allows at most %i minutes of pause after a first audit pair launched at capture, and not a second more',
    (tier, minutes) => {
      const wall = DEFAULT_DEADLINE_SECONDS[tier];
      const reserve = planReserveSeconds(wall);
      // A third of every default wall exceeds the cap: 80 minutes on all three.
      // どの既定の壁時計でも 3 分の 1 は上限を超える: 3 つとも 80 分。
      expect(reserve).toBe(DEFAULT_RESERVE_SECONDS);
      const tolerated = (wall - reserve) / 2;
      expect(tolerated).toBe(minutes * 60);

      const ruling = (gap: number) => {
        // The builder stamps the pair's two members seconds apart; the same
        // instant here, so the figure is exact.
        //
        // 日本語
        // 組み立て側はペアの 2 つのメンバーを数秒差でスタンプするが、ここでは同じ瞬間にして数値を厳密にする。
        const p = planAt(tier, gap, [
          [1, 0],
          [2, 0],
        ]);
        const price = expectedAdmissionSeconds(p, 3, 1, {}, NOW_MS);
        expect(price).toBe(gap);
        return reverseAuditBudgetExhausted({}, price, NOW_MS, p);
      };
      expect(ruling(tolerated)).toBeNull();
      expect(ruling(tolerated + 1)).toEqual({
        remainingSeconds: wall - tolerated - 1,
        reserveSeconds: reserve,
        expectedRoundSeconds: tolerated + 1,
      });
    },
  );

  it('every minute before the pair launches takes half a minute off the ceiling', () => {
    // The pair admitted 30 minutes after capture (Step 3's fan-out and its
    // verification come first): a gap g from it leaves W − 1800 − g, so
    // round 3 is refused once g passes (W − reserve − 1800) / 2 = 11 100 s,
    // fifteen minutes under the quoted 3 h 20 min.
    //
    // 日本語
    // ペアを取得の 30 分後に受け入れる（Step 3 の展開とその検証が先に来る）: そこからの空白 g は W − 1800 − g を残すので、
    // g が (W − 予備時間 − 1800) / 2 = 11,100 秒を超えるとラウンド 3 は拒否される。示されている 3 時間 20 分より 15 分短い。
    const ruling = (gap: number) => {
      const p = planAt('small', 1800 + gap, [
        [1, 1800],
        [2, 1800],
      ]);
      const price = expectedAdmissionSeconds(p, 3, 1, {}, NOW_MS);
      expect(price).toBe(gap);
      return reverseAuditBudgetExhausted({}, price, NOW_MS, p);
    };
    expect(ruling(11_100)).toBeNull();
    expect(ruling(11_101)).not.toBeNull();
    expect(ruling(12_000)).not.toBeNull();
  });

  it('an earlier round that ran longer lowers a later gap’s tolerance below half — the gate prices the costliest span, not the newest', () => {
    // The pair at capture, round 3 admitted 9 000 s later: 19 800 s were
    // left at round 3's admission, 15 000 s of them above the reserve, so
    // half is 7 500 s. Round 4 is priced at the 9 000 s span, not at the
    // gap, so it is refused once W − 9 000 − g < reserve + 9 000, i.e. past
    // g = 6 000 s — while a newest-span pricing would have admitted 7 500 s.
    //
    // 日本語
    // ペアを取得時に、ラウンド 3 を 9,000 秒後に受け入れる: ラウンド 3 の受け入れ時には 19,800 秒が残り、そのうち
    // 15,000 秒が予備時間を超えるので、半分は 7,500 秒。ラウンド 4 は空白ではなく 9,000 秒の区間で値付けされるので、
    // W − 9,000 − g < 予備時間 + 9,000、つまり g = 6,000 秒を超えると拒否される — 最新の区間で値付けしていれば 7,500 秒まで受け入れていた。
    const ruling = (gap: number) => {
      const p = planAt('small', 9000 + gap, [
        [1, 0],
        [2, 0],
        [3, 9000],
      ]);
      const price = expectedAdmissionSeconds(p, 4, 1, {}, NOW_MS);
      expect(price).toBe(9000);
      return reverseAuditBudgetExhausted({}, price, NOW_MS, p);
    };
    expect(ruling(6000)).toBeNull();
    expect(ruling(6001)).toEqual({
      remainingSeconds: DEFAULT_DEADLINE_SECONDS.small - 9000 - 6001,
      reserveSeconds: DEFAULT_RESERVE_SECONDS,
      expectedRoundSeconds: 9000,
    });
    expect(ruling(7500)).not.toBeNull();
  });
});
