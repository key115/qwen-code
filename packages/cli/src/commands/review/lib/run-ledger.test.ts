/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The session ledger and resume marker, in isolation. The properties under
// test are the failure directions: an entry the ledger cannot vouch for
// (malformed, stale, traversal-shaped) must read as ABSENT — invisible
// evidence re-runs work, fabricated evidence must never mint credit — and a
// fresh run of the same PR (plan rewritten, epoch advanced) must start with
// an empty history.
// セッション台帳と再開マーカーを単独で検査する。
// 台帳が裏付けられない不正形式・期限切れ・パス階層を移動し得る項目は不在として読む。
// 以前の証拠が見えなければ作業をやり直せるが、偽の証拠を実績と認めてはならない。
// また同じPRでも計画を新しく書き実行の基準時刻を進めたら、空の履歴から始める。
//
// 【補足】このファイルの役割: run-ledger.ts のユニットテスト（障害注入を使うものは run-ledger.race.test.ts に分離）。
// 検証対象: セッション台帳（run-sessions.json）への追記 appendRunSession、過去セッションの読み取り
// priorSessionIds / priorSessionEntries / currentSessionEntry、件数 sessionEntryCount / ledgerResumeCount、
// 再開マーカー（resume.json）の recordResume / recordRestart / readResumeMarker。
// 本体の利用元: review/fetch-pr.ts（記録と再開回数の上限判定）、review/cost-ledger.ts・lib/transcripts.ts（過去試行の参照）、
// lib/deadline.ts（currentSessionEntry）、review/recover-findings.ts（priorSessionIds）。
// テストはすべて一時ディレクトリ上の実ファイルで行い、手書きの JSON を置いて「改ざん・破損・古い記録」を再現する。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  utimesSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendRunSession,
  priorSessionEntries,
  priorSessionIds,
  sessionEntryCount,
  ledgerResumeCount,
  runSessionsPath,
  readResumeMarker,
  recordResume,
  recordRestart,
  resumeMarkerPath,
  RESUME_MAX,
  currentSessionEntry,
} from './run-ledger.js';
import { arePermissionBitsEnforced } from '../../../test-utils/permission-bits.js';

let root: string;
let plan: string;

const envOf = (sessionId: string): NodeJS.ProcessEnv => ({
  QWEN_CODE_PROJECT_DIR: root,
  QWEN_CODE_SESSION_ID: sessionId,
});

/**
 * Authorize `sessionId` to read prior evidence — what `fetch-pr --resume`
 * records once every probe has passed. Reading the ledger's prior entries at
 * all requires it, so a test about ledger CONTENT states that precondition
 * explicitly rather than relying on its absence.
 */
// sessionId が以前の証拠を読むことを許可する。
// fetch-pr --resume が全検査に通った後で記録する条件である。
// 以前の台帳項目を読むのに必要なので、内容を検証するテストではその前提を明示する。
// 【補足】`atMs: number = Date.now()` は既定値付き引数。Java と違い、既定値の式は呼び出しごとに評価される。
function authorize(sessionId: string, atMs: number = Date.now()): void {
  recordResume(plan, envOf(sessionId), atMs);
}

// 【補足】各テストで新しい一時ディレクトリと計画ファイルを用意する。台帳と再開マーカーは計画ファイル名から導く
// 記録ディレクトリ（qwen-review-pr-7-fetch-prompts/）の中に作られる。計画ファイルの mtime が「この実行」の境界になる。
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'run-ledger-')));
  plan = join(root, 'qwen-review-pr-7-fetch.json');
  writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// 【補足】sessionEntryCount は再開回数の上限（RESUME_MAX）の裏付けに使う件数。再開の許可（authorize）がなくても
// 数えられること、不正な項目で上限枠を消費させられないこと、他の読み取りと同じ検査を通すことを検証する。
describe('sessionEntryCount — the cap term the gate must not swallow', () => {
  it('counts every ledgered session without any authorization', () => {
    // The gate on `priorSessionEntries` protects evidence, and a session is
    // recorded as an authorized resume only after its ruling passes — so a
    // cap that read its ledger term through the gate always saw zero, and
    // deleting `resume.json` reset the very cap the ledger backstops.
    // priorSessionEntries の検査は証拠を守るためのもので、セッションが許可済みの再開として記録されるのは判定に通った後。
    // そのため上限の計算で台帳の件数をこの検査越しに読むと常に 0 になり、resume.json を消すだけで台帳が裏付けるはずの上限がリセットされていた。
    appendRunSession(plan, envOf('S1'));
    appendRunSession(plan, envOf('S2'));
    // No `authorize()` call anywhere: that is the point.
    // authorize() は一度も呼ばない。
    // その条件での動作を確認する。
    expect(sessionEntryCount(plan)).toBe(2);
  });

  it('is zero when there is no ledger at all', () => {
    expect(sessionEntryCount(plan)).toBe(0);
  });

  it('validates entries BEFORE the cap, so junk cannot consume it', () => {
    // Sliced raw, 64 malformed entries at the front hide every real one:
    // `sessionEntryCount` reads 0 and the resume cap resets — the attack the
    // count exists to survive. The witness is the reviewer's own: junk
    // first, one valid entry last.
    // 生データのまま上限で切ると、先頭に置いた 64 件の不正項目が本物をすべて隠し、sessionEntryCount が 0 になって再開の上限がリセットされる。
    // それこそこの件数が耐えるべき攻撃である。再現方法はレビュー担当者が示したもので、不正項目を先に、有効な項目を 1 件だけ最後に置く。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(runSessionsPath(plan), 'utf8'),
    ) as Array<Record<string, unknown>>;
    const junk = Array.from({ length: 70 }, (_, i) => ({ garbage: i }));
    writeFileSync(runSessionsPath(plan), JSON.stringify([...junk, ...raw]));

    expect(sessionEntryCount(plan)).toBe(1);
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('still caps the VALIDATED entries at the bound', () => {
    // The cap's job — bounding the directory reads consumers pay per entry —
    // survives the reorder: valid entries past the bound are dropped.
    // 並べ替えても、各項目について利用側が読むディレクトリ数に上限を設ける目的は維持する。
    // 有効な項目でも上限を超えた分は除く。
    const mtime = statSync(plan).mtimeMs;
    const now = Date.now();
    const entries = Array.from({ length: 70 }, (_, i) => ({
      sessionId: `S${i}`,
      atMs: now,
      planMtimeMs: mtime,
    }));
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(runSessionsPath(plan), JSON.stringify(entries));

    expect(sessionEntryCount(plan)).toBe(64);
  });

  it('applies the same fences as every other read', () => {
    // A count that admitted a foreign or stale entry would cap the wrong
    // number: it runs through `readSessions`, so the epoch, plan-mtime and
    // charset fences all still hold.
    // 他の実行の項目や古い項目を含めると、誤った件数に上限を適用してしまう。
    // 集計は readSessions を通すので、実行時刻、計画の更新時刻、使用可能な文字の検査がすべて効く。
    appendRunSession(plan, envOf('S1'));
    appendRunSession(plan, envOf('../evil'));
    expect(sessionEntryCount(plan)).toBe(1);
  });
});

// 【補足】ledgerResumeCount は台帳から「元の実行より後のセッション数 = 再開回数」を数える。fetch-pr.ts の --resume 時に、
// 再開マーカーが消されていても台帳側で上限を守るための補完（backstop）として使われる。
describe('ledgerResumeCount — entries past the original, no double subtraction', () => {
  // The ledger's first entry is the original run's own session, which is
  // not a resume. The resuming session is excluded from the REMAINDER — and
  // when it IS the original, the exclusion has already removed the first
  // entry, so subtracting the original again counts one resume short: the
  // exact backstop shape (a deleted marker, the original session resuming)
  // passed a cap it had already exhausted.
  // Stamped at call time, not when this block is COLLECTED. Entries are
  // fenced against the plan file's mtime with RUN_EPOCH_SLACK_MS (2s) of
  // slack, and `beforeEach` writes that file — so a stamp taken at collection
  // is stale by however long collection took, and the fence drops the entries
  // as a previous run's. Release run 33713579913 collected for 2260s on a
  // contended host; this block then read 1, then 0, then 0 across its three
  // attempts, against an expected 2.
  // 台帳の最初の項目は元の実行で再開ではない。
  // そこを除いた集合から再開中のセッション自身を除くが、元のセッション自身が再開した場合はすでに先頭項目を除いたため、もう一度引くと1回少なく数えてしまう。
  // 以前は、マーカーが消えて元セッションが再開するという補完処理の想定条件で、消費済みの上限を通していた。
  // 時刻はテストの収集時でなく呼び出し時に付ける。
  // beforeEach で計画ファイルを書き、更新時刻と RUN_EPOCH_SLACK_MS（2秒）で比較するため、収集時の時刻だと収集にかかった時間だけ古く、以前の実行として除外される。
  // リリース実行 33713579913 では混雑したホストで収集に2,260秒かかり、期待値2に対し3回の試行で順に1、0、0となった。
  function threeSessions(): void {
    const now = Date.now();
    appendRunSession(plan, envOf('S0'), now);
    appendRunSession(plan, envOf('S1'), now + 1000);
    appendRunSession(plan, envOf('S2'), now + 2000);
  }

  it('counts the resumes past the original session', () => {
    threeSessions();
    expect(ledgerResumeCount(plan)).toBe(2);
  });

  it('excludes the original resuming without subtracting it twice', () => {
    threeSessions();
    // S0 resumes again: the exclusion removes the first entry, leaving S1
    // and S2 — two resumes, the cap already out. The double subtraction
    // read 1 here and admitted a third resume.
    // S0 が再び再開すると最初の項目が除かれ、S1 と S2 が残る。
    // すでに2回で上限だが、二重に差し引いていたときは1回と読んで3回目を許していた。
    expect(ledgerResumeCount(plan, { excludeSessionId: 'S0' })).toBe(2);
  });

  it('excludes a resuming session that is not the original', () => {
    threeSessions();
    // S1 retries its own resume: S2 is the only OTHER resume.
    // S1 が自身の再開をやり直す場合、他の再開に数えるのは S2 だけ。
    expect(ledgerResumeCount(plan, { excludeSessionId: 'S1' })).toBe(1);
  });

  it('is zero on a fresh ledger, whatever excludes', () => {
    appendRunSession(plan, envOf('S0'), Date.now());
    expect(ledgerResumeCount(plan)).toBe(0);
    expect(ledgerResumeCount(plan, { excludeSessionId: 'S0' })).toBe(0);
    expect(ledgerResumeCount(plan, { excludeSessionId: 'S9' })).toBe(0);
  });

  it('is zero when there is no ledger at all', () => {
    expect(ledgerResumeCount(plan, { excludeSessionId: 'S0' })).toBe(0);
  });
});

// 【補足】基本の追記と読み取り。セッション ID の文字種検査（`../` などで subagents/ の外へ出るパスを拒否）、
// 計画ファイルの mtime による「前回の実行」の除外、再開許可前は過去セッションを読ませないこと、
// 破損・欠損した台帳を空として読むことを検証する。
describe('appendRunSession / priorSessionIds', () => {
  it('records a session and surfaces it to a LATER session as prior', () => {
    appendRunSession(plan, envOf('S1'));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('excludes the current session from its own priors', () => {
    appendRunSession(plan, envOf('S1'));
    authorize('S1');
    expect(priorSessionIds(plan, envOf('S1'))).toEqual([]);
  });

  it('appends each session once, preserving order', () => {
    appendRunSession(plan, envOf('S1'));
    appendRunSession(plan, envOf('S1'));
    appendRunSession(plan, envOf('S2'));
    authorize('S3');
    expect(priorSessionIds(plan, envOf('S3'))).toEqual(['S1', 'S2']);
  });

  it('refuses a session id that could traverse out of subagents/', () => {
    appendRunSession(plan, envOf('../evil'));
    appendRunSession(plan, envOf('a/b'));
    appendRunSession(plan, envOf(''));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('drops a traversal id from the MARKER even with a valid fence', () => {
    // The planted entry must fail ONLY the charset gate: with planMtimeMs
    // valid, removing SESSION_ID_RE from readResumeMarker is what this pins.
    // 用意した項目は文字種の検査だけに失敗するようにする。
    // planMtimeMs を有効にして、readResumeMarker から SESSION_ID_RE を取り除いた場合に検出できるようにする。
    recordResume(plan, envOf('S1'));
    const raw = JSON.parse(readFileSync(resumeMarkerPath(plan), 'utf8')) as {
      resumes: Array<Record<string, unknown>>;
    };
    raw.resumes.push({
      sessionId: '../../etc',
      atMs: Date.now(),
      planMtimeMs: statSync(plan).mtimeMs,
    });
    writeFileSync(resumeMarkerPath(plan), JSON.stringify(raw));
    expect(readResumeMarker(plan).resumes.map((r) => r.sessionId)).toEqual([
      'S1',
    ]);
  });

  it('does not write the marker at all for a charset-refused id', () => {
    // The write-side gate, observed through the FILE: the read gate would
    // mask its removal.
    // ファイルを直接見て書き込み側の検査を確かめる。
    // 読み取り側を通すと、書き込み側を除いても隠れてしまう。
    recordResume(plan, envOf('../evil'));
    expect(existsSync(resumeMarkerPath(plan))).toBe(false);
  });

  it('authorizes a case-variant of the recorded resume session', () => {
    // resumeAuthorized folds on the path key like every other comparison; a
    // raw-string compare ships green on byte-identical fixtures and refuses
    // the continuation on the first case-folding filesystem.
    // resumeAuthorized でも他の比較と同様に、パス用に正規化したキーを使う。
    // 元の文字列だけを比べても完全一致の入力しかないテストは通るが、大小文字を区別しない環境で再開が拒否される。
    recordResume(plan, envOf('S2'));
    appendRunSession(plan, envOf('S1'));
    expect(priorSessionIds(plan, envOf('s2'))).toEqual(['S1']);
  });

  it('drops a traversal-shaped id on READ even when the file carries it', () => {
    // The ledger file itself is inside the record dir the orchestrator can
    // reach; a hand-written entry must still fail the character-set gate.
    // 台帳ファイル自体がオーケストレーターから触れられる記録ディレクトリにあるため、直接書かれた項目にも文字種の検査を適用する。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(runSessionsPath(plan), 'utf8'),
    ) as Array<Record<string, unknown>>;
    raw.push({ sessionId: '../../etc', atMs: Date.now() });
    writeFileSync(runSessionsPath(plan), JSON.stringify(raw));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('drops entries older than the plan — a previous review of the same PR', () => {
    appendRunSession(plan, envOf('S0'), Date.now() - 60_000);
    // Rewriting the plan advances the run epoch past the stale entry.
    // 計画を書き直すと、今回の実行の基準時刻が古い項目より後になる。
    writeFileSync(plan, JSON.stringify({ diffLines: 2, chunks: [] }));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('keeps entries when the plan is untouched — the resume case', () => {
    // A resume does not rewrite the plan, so the entry's recorded plan mtime
    // still matches. (Backdating the plan here would be a DIFFERENT plan
    // state, which the exact fresh-run boundary is right to reject — the
    // rewrite case has its own test below.)
    // 再開は計画を書き直さず、記録した計画の更新時刻は現在と一致する。
    // ここで時刻を過去に動かすと別の計画状態となり、新規実行との境界として拒否するのが正しい。
    // 書き換えの場合は下の別テストで扱う。
    appendRunSession(plan, envOf('S1'));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('drops an entry written against a DIFFERENT plan state', () => {
    // The window's slack is inexact by construction: a previous run that
    // appended within it survives the fence. The recorded plan mtime is the
    // exact boundary — a fresh run rewrites the plan, a resume does not.
    // 時間窓には許容幅があるため、その間に記録された前回の項目は残り得る。
    // 正確な境界には、更新された計画の時刻を使う。
    // 新規実行は計画を書き直し、再開は書き直さない。
    appendRunSession(plan, envOf('S0'));
    const later = new Date(Date.now() + 1000);
    utimesSync(plan, later, later);
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('reads NO prior sessions until this session was authorized to resume', () => {
    // The ledger is an address book, not permission. Without the marker any
    // session pointing at an old plan would inherit the ledgered attempts'
    // evidence — after head drift, stale work could certify unreviewed code.
    // 台帳は場所を記すだけで許可を与えない。
    // マーカーがなければ、古い計画を指定したセッションが以前の証拠を引き継げてしまう。
    // head が変わった後には、以前の作業で未確認のコードまで確認済みと扱いかねない。
    appendRunSession(plan, envOf('S1'));
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('reads a case-variant of the current session as the SAME session', () => {
    // These ids become path segments; on APFS/Windows `s1` and `S1` are one
    // directory, so treating a variant as a prior session double-reads every
    // record this run wrote and mints a resume that never happened.
    // ID はパス要素になる。
    // APFS や Windows では s1 と S1 が同一ディレクトリなので、異なる綴りを過去のセッションに数えると今回の記録を二度読み、実際にはなかった再開を計上してしまう。
    appendRunSession(plan, envOf('s1'));
    authorize('S1');
    expect(priorSessionIds(plan, envOf('S1'))).toEqual([]);
  });

  it('reads a corrupt ledger as empty', () => {
    appendRunSession(plan, envOf('S1'));
    writeFileSync(runSessionsPath(plan), '{not json');
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('reads a non-array ledger as empty', () => {
    appendRunSession(plan, envOf('S1'));
    writeFileSync(runSessionsPath(plan), JSON.stringify({ sessionId: 'S1' }));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('reads a missing ledger as empty', () => {
    authorize('S1');
    expect(priorSessionIds(plan, envOf('S1'))).toEqual([]);
  });

  it('swallows an unwritable record dir', () => {
    // The record dir path collides with an existing FILE: mkdir fails. The
    // append must not throw — bookkeeping never takes the review down.
    // 記録ディレクトリの位置に通常ファイルがあり mkdir は失敗する。
    // 記帳でレビューを停止させないので、追記から例外が外に出ないことを確かめる。
    writeFileSync(join(root, 'qwen-review-pr-7-fetch-prompts'), 'a file');
    expect(() => appendRunSession(plan, envOf('S1'))).not.toThrow();
  });
});

// 【補足】再開マーカー resume.json（再開の回数と、head 移動による再始動の記録）の読み書き。
// 不在・破損・未知の schemaVersion・前回の実行の項目は、すべて「空の履歴」として読むことを検証する。
describe('resume marker', () => {
  it('reads an absent marker as the empty history', () => {
    expect(readResumeMarker(plan)).toEqual({
      schemaVersion: 1,
      resumes: [],
      restarts: [],
    });
  });

  it('round-trips resumes and restarts', () => {
    recordResume(plan, envOf('S2'));
    recordRestart(plan, 'head-moved abc1234->def5678');
    const marker = readResumeMarker(plan);
    expect(marker.resumes.map((r) => r.sessionId)).toEqual(['S2']);
    expect(marker.restarts.map((r) => r.reason)).toEqual([
      'head-moved abc1234->def5678',
    ]);
  });

  it('counts multiple resumes in order', () => {
    recordResume(plan, envOf('S2'));
    recordResume(plan, envOf('S3'));
    expect(readResumeMarker(plan).resumes.map((r) => r.sessionId)).toEqual([
      'S2',
      'S3',
    ]);
  });

  it('refuses a resume under an invalid session id', () => {
    recordResume(plan, envOf('a/b'));
    expect(readResumeMarker(plan).resumes).toEqual([]);
  });

  it('reads a corrupt marker as the empty history', () => {
    recordResume(plan, envOf('S2'));
    writeFileSync(resumeMarkerPath(plan), '][');
    expect(readResumeMarker(plan)).toEqual({
      schemaVersion: 1,
      resumes: [],
      restarts: [],
    });
  });

  it('reads an unknown schemaVersion as the empty history', () => {
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(
      resumeMarkerPath(plan),
      JSON.stringify({ schemaVersion: 2, resumes: [], restarts: [] }),
    );
    expect(readResumeMarker(plan)).toEqual({
      schemaVersion: 1,
      resumes: [],
      restarts: [],
    });
  });

  it('drops marker entries older than the plan — a fresh run starts at zero', () => {
    recordResume(plan, envOf('S2'), Date.now() - 60_000);
    recordRestart(plan, 'head-moved', Date.now() - 60_000);
    writeFileSync(plan, JSON.stringify({ diffLines: 2, chunks: [] }));
    const marker = readResumeMarker(plan);
    expect(marker.resumes).toEqual([]);
    expect(marker.restarts).toEqual([]);
  });

  it('exports the resume cap', () => {
    expect(RESUME_MAX).toBe(2);
  });
});

// 【補足】呼び出し側が同じ記録をリトライしても二重に数えないこと（同一セッションの再開は 1 回、同じ理由の再始動は 1 回）。
describe('marker dedup — a caller retry must not double-count', () => {
  it('records one resume per session', () => {
    recordResume(plan, envOf('S2'));
    recordResume(plan, envOf('S2'));
    expect(readResumeMarker(plan).resumes).toHaveLength(1);
  });

  it('records one restart per reason', () => {
    recordRestart(plan, 'head-moved abc1234->def5678');
    recordRestart(plan, 'head-moved abc1234->def5678');
    expect(readResumeMarker(plan).restarts).toHaveLength(1);
  });

  it('still records distinct restarts', () => {
    recordRestart(plan, 'head-moved abc1234->def5678');
    recordRestart(plan, 'head-moved def5678->0123abc');
    expect(readResumeMarker(plan).restarts).toHaveLength(2);
  });
});

// 【補足】脅威モデル（改ざん・偽造・I/O 障害・時刻の誤差）の前提となる性質をまとめて固定するテスト群。
// 例: `..` / `.` の拒否、読み取り時の重複排除、未来日時の項目の除外、通常ファイル以外の台帳パスの拒否、
// 大きすぎる台帳を解析前に空とみなすこと、大小文字違いの ID を同一セッションとして畳むこと、シンボリックリンクを辿らない書き込み など。
describe('the properties the threat model rests on', () => {
  it('refuses the bare traversal ids `..` and `.`', () => {
    // Today only the leading-alphanumeric rule stops these; pinning them
    // means a regex refactor cannot quietly hand them to the path assembler.
    // 現在これらの値を拒否しているのは先頭を英数字に限る規則だけ。
    // 正規表現を整理した際に、誤ってパスの組み立てに渡すようになったら検出する。
    for (const id of ['..', '.', './x', '..\\evil']) {
      appendRunSession(plan, envOf(id));
    }
    authorize('S9');
    expect(priorSessionIds(plan, envOf('S9'))).toEqual([]);
  });

  it('applies the same charset gate to the resume marker on read', () => {
    recordResume(plan, envOf('S2'));
    const marker = JSON.parse(readFileSync(resumeMarkerPath(plan), 'utf8'));
    marker.resumes.push({ sessionId: '../../etc', atMs: Date.now() });
    writeFileSync(resumeMarkerPath(plan), JSON.stringify(marker));
    expect(readResumeMarker(plan).resumes.map((r) => r.sessionId)).toEqual([
      'S2',
    ]);
  });

  it('deduplicates on READ, not only on append', () => {
    // The file sits in a directory the orchestrator can reach; a duplicated
    // entry would make the cost ledger bill one session twice.
    // オーケストレーターが触れる場所にあるファイルなので、重複項目をそのまま使うと費用台帳が一つのセッションを二重計上する。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(readFileSync(runSessionsPath(plan), 'utf8'));
    writeFileSync(runSessionsPath(plan), JSON.stringify([...raw, ...raw]));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('keeps a same-millisecond append inside the epoch fence', () => {
    // fetch-pr writes the plan and appends two statements later: Date.now()
    // floors to integer ms while mtimeMs is fractional, so without the slack
    // a same-millisecond entry would read as older than its own run.
    // fetch-pr は計画を書いて2文後に台帳へ追記する。
    // Date.now() はミリ秒の整数、mtimeMs は小数部を含むため、許容差がなければ同じミリ秒に書いた項目を自身の実行より古いものとしてしまう。
    const mtimeMs = statSync(plan).mtimeMs;
    appendRunSession(plan, envOf('S1'), Math.floor(mtimeMs));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('drops a FUTURE-dated entry', () => {
    // Not for cross-run survival — the exact plan fence already drops every
    // entry on a rewrite — but because nothing legitimate writes the future:
    // a forged future atMs shifts its session's billing window and its place
    // in the attempt ordering.
    // 別実行を区別するのは計画の更新時刻の照合で、書き直せば以前の全項目が外れる。
    // ここで未来の時刻を拒むのは、正規の書き手は未来を書かず、未来の atMs で利用量の集計範囲と試行の順番が変わるからである。
    appendRunSession(plan, envOf('S1'), Date.now() + 3_600_000);
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('orders the cost clamp by time, not by file order', () => {
    const past = new Date(Date.now() - 300_000);
    utimesSync(plan, past, past);
    const base = Math.floor(statSync(plan).mtimeMs);
    // Written out of order, as a hand-edited ledger or a backwards clock
    // step between attempts would leave it.
    // 手で台帳を編集した場合や、試行の間で実時間が戻った場合のように、時刻順とは異なる並びで書く。
    appendRunSession(plan, envOf('S1'), base + 60_000);
    appendRunSession(plan, envOf('S0'), base);
    authorize('S2');
    expect(priorSessionEntries(plan, envOf('S2'))).toEqual([
      { sessionId: 'S0', atMs: base, endsAtMs: base + 60_000 },
      { sessionId: 'S1', atMs: base + 60_000, endsAtMs: null },
    ]);
  });

  it('refuses a ledger path that is not a regular file', () => {
    // A planted FIFO blocks readFileSync forever — a hang, not an error.
    // FIFO を readFileSync で開くと例外を返さずに待ち続ける。
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    const target = join(root, 'elsewhere.json');
    // A fully VALID entry behind the link: without the fence fields, the
    // mandatory planMtimeMs clause dropped it even through a FOLLOWING read,
    // and the node-type refusal was deletable with the test green.
    // リンクの先にはすべての条件を満たす項目を置く。
    // 時刻の検査項目が欠けていると、リンクをたどる実装でも必須の planMtimeMs の判定で除外するため、ファイルの種類の検査を削ってもテストが通ってしまった。
    writeFileSync(
      target,
      JSON.stringify([
        {
          sessionId: 'X',
          atMs: Date.now(),
          planMtimeMs: statSync(plan).mtimeMs,
        },
      ]),
    );
    symlinkSync(target, runSessionsPath(plan));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('keeps an entry whose plan mtime drifted by a last-place unit', () => {
    // What `repo-context`'s restore actually leaves behind: `mtimeMs` is a
    // double over a nanosecond clock, and putting it back through
    // `utimesSync` (seconds, also a double) returns it a fraction of a
    // microsecond off. Compared exactly, the run's OWN plan reads as a
    // different one and every entry is dropped — the resume ledger empties
    // itself on ext4 and APFS.
    // repo-context が時刻を実際に復元した後の状態。
    // mtimeMs はナノ秒単位の時計を倍精度で表し、utimesSync に秒の倍精度で渡して書き戻すと1マイクロ秒未満のずれが出る。
    // 厳密に比較すると同じ実行の計画を別計画と扱い、ext4 と APFS で再開台帳からすべての項目が消える。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(runSessionsPath(plan), 'utf8'),
    ) as Array<Record<string, unknown>>;
    raw[0]['planMtimeMs'] = (raw[0]['planMtimeMs'] as number) - 0.001;
    writeFileSync(runSessionsPath(plan), JSON.stringify(raw));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('still drops an entry written against a genuinely different plan', () => {
    // The tolerance is representation noise, not a window. A fresh capture of
    // the same PR rewrites the plan seconds or minutes later, never inside
    // the same millisecond, so it stays outside.
    // 許容差は時刻の表現誤差に限る。
    // 同じPRでも新たに取得すれば数秒か数分後に計画を書き直し、同じミリ秒内には収まらないため、別の実行として除ける。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(runSessionsPath(plan), 'utf8'),
    ) as Array<Record<string, unknown>>;
    raw[0]['planMtimeMs'] = (raw[0]['planMtimeMs'] as number) - 50;
    writeFileSync(runSessionsPath(plan), JSON.stringify(raw));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('reads an over-budget ledger as empty, before parsing it', () => {
    // The byte bound: a planted multi-gigabyte file would otherwise be read
    // fully into memory by every consumer. 256 KiB + 1 of valid JSON reads
    // as no ledger at all.
    // 読み取るバイト数の上限。
    // これがなければ数GBのファイルでも各利用側がメモリにすべて読み込んでしまう。
    // 有効な JSON でも256 KiBを1バイト超えれば台帳なしとして扱う。
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    const pad = 'x'.repeat(256 * 1024 + 1);
    // A VALID entry rides inside: with the byte guard deleted the parse
    // succeeds and this entry survives — so only the guard can produce the
    // empty read, and deleting it goes red instead of green.
    // 中身に有効な項目を入れる。
    // バイト数の検査を外せば解析が成功して項目が残るため、読み取り結果が空になるのはサイズ制限が働いた場合に限られる。
    writeFileSync(
      runSessionsPath(plan),
      JSON.stringify([
        {
          sessionId: 'S1',
          atMs: Date.now(),
          planMtimeMs: statSync(plan).mtimeMs,
        },
        { pad },
      ]),
    );
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
    expect(sessionEntryCount(plan)).toBe(0);
  });

  it('denies a session the marker names to every OTHER session', () => {
    // The gate's per-session property: authorization granted to S3 must not
    // open the ledger to S2. Degraded to "any resume exists", every test
    // that reads as the session it authorized stays green.
    // 許可がセッション単位であることを確認する。
    // S3 への許可が S2 にも及ぶことはない。
    // 単に再開がどれか一つあればよいと緩めても、許可したセッション自身から読むテストだけでは違いが分からない。
    appendRunSession(plan, envOf('S1'));
    authorize('S3');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('currentSessionEntry finds its own entry without any authorization', () => {
    // The third read export, previously untested anywhere: the cost floor
    // depends on it, and on a FRESH run there is never a resume marker — a
    // gated variant returns null exactly where the floor exists to act, and
    // pre-review turns of a long-lived session bill as review cost.
    // これまで直接検証されていなかった三つ目の公開読み取り関数。
    // 費用集計の開始点に使い、新規レビューには再開マーカーがない。
    // この読み取りまで許可制にすると、必要な場面で null が返り、長く使っているセッションでレビュー前のターンまで費用に入ってしまう。
    appendRunSession(plan, envOf('S1'), Date.now());
    const own = currentSessionEntry(plan, envOf('S1'));
    expect(own?.sessionId).toBe('S1');
    expect(typeof own?.atMs).toBe('number');
    expect(currentSessionEntry(plan, envOf('S-absent'))).toBeNull();
    expect(currentSessionEntry(plan, {})).toBeNull();
  });

  it('drops a traversal id at READ even when the fence would pass it', () => {
    // The hand-planted entry must fail ONLY the charset gate: with
    // planMtimeMs valid, deleting SESSION_ID_RE from readSessions is what
    // this pins — traversal ids would otherwise flow into subagents/<id>
    // path assembly.
    // 手書きの項目は文字種だけが無効な状態にする。
    // planMtimeMs が有効でも readSessions の SESSION_ID_RE が働くことを確認し、階層を移動し得るIDが subagents/<id> の組み立てに届くのを防ぐ。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(runSessionsPath(plan), 'utf8'),
    ) as Array<Record<string, unknown>>;
    raw.push({
      sessionId: '../../etc',
      atMs: Date.now(),
      planMtimeMs: statSync(plan).mtimeMs,
    });
    writeFileSync(runSessionsPath(plan), JSON.stringify(raw));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('keeps the EARLIEST duplicate, not the first in file order', () => {
    // An out-of-order hand-written duplicate must not pick its survivor by
    // file position: the later atMs would erase the window between the real
    // start and itself from every consumer's billing.
    // Backdate the plan so both timestamps sit inside the epoch window AND
    // below the future ceiling — otherwise the ceiling drops the later
    // duplicate and the ordering never gets to decide.
    // 手書きで順序が前後した重複は、ファイル内の位置で採用分を決めない。
    // 遅い atMs を取ると本当の開始からその時刻までの利用がすべての集計から消える。
    // 両方を実行の時間窓内かつ未来時刻の上限内に収めるため計画時刻を過去にする。
    // そうしないと遅い重複が上限で除かれ、並べ替えの検査にならない。
    const past = new Date(Date.now() - 300_000);
    utimesSync(plan, past, past);
    const mtime = statSync(plan).mtimeMs;
    const base = Math.floor(mtime);
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(
      runSessionsPath(plan),
      JSON.stringify([
        { sessionId: 'S1', atMs: base + 120_000, planMtimeMs: mtime },
        { sessionId: 'S1', atMs: base, planMtimeMs: mtime },
      ]),
    );
    authorize('S2');
    expect(priorSessionEntries(plan, envOf('S2'))[0]?.atMs).toBe(base);
  });

  it('folds path-equivalent id variants into one session', () => {
    // `s1`, `S1` and `S1.` all reach the same directory (case folding,
    // Win32 trailing-dot stripping, the harness sanitizer's '.' → '_'), so
    // they are one session everywhere or an alias reads as a second session
    // wearing the first one's evidence.
    // Backdate the plan so every offset sits inside BOTH halves of the
    // window — at now-based stamps, base+3000 exceeded the now+2000 future
    // ceiling and the S2_ entry was dropped by the fence before the dedup
    // this test pins ever saw it.
    // s1、S1、S1. のような綴りは、大小文字、Win32 の末尾ピリオド、ハーネスがピリオドを下線へ変える規則で同じディレクトリに解決し得る。
    // 同じ場所の別名を別セッションと扱うと既存の証拠を二重に使ってしまう。
    // すべての時刻差が時間窓の両端内に収まるよう計画時刻を過去にする。
    // 現在時刻を基にした base+3000 は未来側上限の now+2000 を超え、S2_ が重複検査より前に除かれていた。
    const past = new Date(Date.now() - 300_000);
    utimesSync(plan, past, past);
    const mtime = statSync(plan).mtimeMs;
    const base = Math.floor(mtime);
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(
      runSessionsPath(plan),
      JSON.stringify([
        { sessionId: 'S1', atMs: base, planMtimeMs: mtime },
        { sessionId: 's1', atMs: base + 1000, planMtimeMs: mtime },
        // The sanitizer maps '.' to '_', so `S2.` and `S2_` are ONE
        // directory — and note this also moots the Win32 trailing-dot alias:
        // `S2.` never reaches `S2`, because the lookup never uses the raw
        // name.
        // ハーネスはピリオドを下線に変換するので S2. と S2_ は同じディレクトリ。
        // この場合、元の名前で参照しないので、Win32 が末尾ピリオドを取り除いて S2 にする規則は結果に影響しない。
        { sessionId: 'S2.', atMs: base + 2000, planMtimeMs: mtime },
        { sessionId: 'S2_', atMs: base + 3000, planMtimeMs: mtime },
      ]),
    );
    authorize('S9');
    authorize('s1');
    authorize('s2_');
    // S9 is not in the ledger, so everything reads as prior.
    // S9 は台帳にないため、すべてが過去の項目として読まれる。
    expect(priorSessionIds(plan, envOf('S9'))).toEqual(['S1', 'S2.']);
    // Reading as s1 (folds with S1, the EARLIEST entry): S2. started after
    // it, so it is a successor, not a prior — priors are the prefix.
    // 最も早い項目の S1 と同じとみなす s1 として読む。
    // S2. は開始がその後なので後続であり、過去に数えるのは現在の項目より前の部分だけ。
    expect(priorSessionIds(plan, envOf('s1'))).toEqual([]);
    expect(priorSessionIds(plan, envOf('s2_'))).toEqual(['S1']);
  });

  it('drops an entry whose plan mtime is NEWER than the plan, too', () => {
    // The fence is symmetric by |diff|: pinned only from the older side, a
    // signed comparison ships green while a forged future-plan entry reads
    // as this run's.
    // 時刻差の絶対値で比較するので両方向が対称。
    // 古い側だけ検証すると、符号付き比較に変わって未来の計画の項目が今回分として通っても検出できない。
    appendRunSession(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(runSessionsPath(plan), 'utf8'),
    ) as Array<Record<string, unknown>>;
    (raw[0] as { planMtimeMs: number }).planMtimeMs += 50;
    writeFileSync(runSessionsPath(plan), JSON.stringify(raw));
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'refuses to append over a ledger it could not read',
    () => {
      // A present-but-unreadable REGULAR file holds every recorded entry, and
      // this append rewrites the whole file from what it read — proceeding on
      // a transient fault would clobber attempt 1's address exactly when a
      // resume needs it. chmod 0o000 is a POSIX-only fault: on Windows it
      // toggles the read-only attribute and the file stays readable, and root
      // with its DAC capabilities bypasses the mode entirely.
      // 存在するが読めない通常ファイルには全履歴が残っている可能性がある。
      // 追記は読んだ内容から全体を書き直すため、一時障害を無視すると再開に必要な最初の試行の場所まで消す。
      // chmod 0o000 による障害は POSIX の通常ユーザーでのみ再現できる。
      // Windows では読み取り専用属性が変わるだけで読め、DAC の権限を持つ root はモードによる制限を受けない。
      appendRunSession(plan, envOf('S1'));
      const before = readFileSync(runSessionsPath(plan), 'utf8');
      chmodSync(runSessionsPath(plan), 0o000);
      try {
        appendRunSession(plan, envOf('S2'));
      } finally {
        chmodSync(runSessionsPath(plan), 0o644);
      }
      expect(readFileSync(runSessionsPath(plan), 'utf8')).toBe(before);
      authorize('S3');
      expect(priorSessionIds(plan, envOf('S3'))).toEqual(['S1']);
    },
  );

  it('does not write at all when the id fails the charset gate', () => {
    // The write-side guard, discriminated from the read-side one by looking
    // at the FILE: with only the read gate, the bad id would be on disk.
    // 書き込み側の検査だけを確かめるため、ファイルを直接見る。
    // 読み取り側だけで拒む実装なら、不正なIDはディスクには残る。
    appendRunSession(plan, envOf('../evil'));
    expect(existsSync(runSessionsPath(plan))).toBe(false);
  });

  it('writes one marker entry for a same-session retry', () => {
    // recordResume's write-side dedup, discriminated by reading the raw
    // file: the read-side dedup would hide a double write.
    // recordResume が書き込み時点で重複を除くことを、生ファイルで確かめる。
    // 読み取り側を通すと二重書き込みが隠れる。
    recordResume(plan, envOf('S1'));
    recordResume(plan, envOf('S1'));
    const raw = JSON.parse(readFileSync(resumeMarkerPath(plan), 'utf8')) as {
      resumes: unknown[];
    };
    expect(raw.resumes).toHaveLength(1);
  });

  it('drops marker entries from a previous run of the same PR', () => {
    // The marker takes the same exact plan fence as the ledger, for the
    // same reason: surviving a plan rewrite means arriving with the cap
    // already spent, against this reader's own "a fresh run always starts
    // at zero".
    // マーカーも台帳と同じ理由で計画の更新時刻に結び付ける。
    // 前回のものが計画の書き直し後も残ると、再開枠を消費した状態で新規実行が始まり、常にゼロから始めるという読み取り側の約束に反する。
    recordResume(plan, envOf('S1'));
    expect(readResumeMarker(plan).resumes).toHaveLength(1);
    // A fresh capture rewrites the plan. Nudged 3s forward — outside the
    // 1ms tolerance AND small enough that the entry's atMs stays inside the
    // new epoch window (a +60s jump put the epoch past atMs, so the entry
    // died on the window fence and the plan-mtime clause was deletable).
    // 新規取得で計画を書き直す。
    // 時刻を3秒先へ動かし、1ミリ秒の許容差は超えるが、項目の atMs は新しい実行の時間窓にまだ入るようにする。
    // 60秒先では時間窓で先に除かれ、計画の更新時刻の比較を削ってもテストが通っていた。
    writeFileSync(plan, JSON.stringify({ diffLines: 2, chunks: [] }));
    const later = new Date(Date.now() + 3_000);
    utimesSync(plan, later, later);
    expect(readResumeMarker(plan).resumes).toEqual([]);
  });

  it('dedupes identical restart entries on read', () => {
    // Each duplicate spends the once-per-review restart bound again.
    // 重複をそのまま数えると、レビューごとに1回の再始動枠を何度も消費する。
    recordRestart(plan, 'head-moved');
    const raw = JSON.parse(readFileSync(resumeMarkerPath(plan), 'utf8')) as {
      restarts: Array<Record<string, unknown>>;
    };
    raw.restarts.push({ ...raw.restarts[0] });
    writeFileSync(resumeMarkerPath(plan), JSON.stringify(raw));
    expect(readResumeMarker(plan).restarts).toHaveLength(1);
  });

  it('drops a v2 marker even when it carries entries', () => {
    // The schemaVersion refusal, discriminated with POPULATED arrays: on an
    // empty marker the refusal and the fallback are byte-identical.
    // 配列に要素を入れ、schemaVersion の拒否を区別する。
    // マーカーが空だと拒否して戻る値と代替値はバイト単位で同じ。
    recordResume(plan, envOf('S1'));
    const raw = JSON.parse(
      readFileSync(resumeMarkerPath(plan), 'utf8'),
    ) as Record<string, unknown>;
    raw['schemaVersion'] = 2;
    writeFileSync(resumeMarkerPath(plan), JSON.stringify(raw));
    expect(readResumeMarker(plan).resumes).toEqual([]);
  });

  it('folds case-variant marker resumes into one cap slot', () => {
    recordResume(plan, envOf('S2'));
    const raw = JSON.parse(readFileSync(resumeMarkerPath(plan), 'utf8')) as {
      resumes: Array<Record<string, unknown>>;
    };
    raw.resumes.push({ ...raw.resumes[0], sessionId: 's2' });
    writeFileSync(resumeMarkerPath(plan), JSON.stringify(raw));
    expect(readResumeMarker(plan).resumes).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')(
    'writes the marker through a planted symlink without following it',
    () => {
      // The noFollow property, pinned for BOTH ledger writes as the sibling
      // test's comment promises — this is the resume.json half.
      // 同列のテストの説明どおり、両方の台帳書き込みが noFollow を使うことを検証する。
      // こちらは resume.json の側。
      mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
        recursive: true,
      });
      const target = join(root, 'marker-outside.json');
      writeFileSync(target, '"untouched"');
      symlinkSync(target, resumeMarkerPath(plan));
      recordResume(plan, envOf('S1'));
      expect(readFileSync(target, 'utf8')).toBe('"untouched"');
      expect(lstatSync(resumeMarkerPath(plan)).isSymbolicLink()).toBe(false);
      expect(readResumeMarker(plan).resumes).toHaveLength(1);
    },
  );

  it('swallows a marker write into a colliding path, like the ledger', () => {
    // The "bookkeeping never takes the review down" property, pinned for
    // the writer that lacked it: a FILE standing where the record dir must
    // be makes mkdir throw, and that throw must not escape.
    // まだ検証のなかった書き手でも「記帳でレビューを停止させない」ことを確かめる。
    // 記録ディレクトリの位置に通常ファイルがあると mkdir が例外になるが、外には伝播させない。
    writeFileSync(join(root, 'qwen-review-pr-7-fetch-prompts'), 'a file');
    expect(() => recordResume(plan, envOf('S1'))).not.toThrow();
    expect(() => recordRestart(plan, 'head-moved')).not.toThrow();
  });

  it('collapses a duplicate flood BEFORE the cap can be consumed', () => {
    // 64 valid hand-written duplicates at the front used to evict every
    // genuine entry, and the next append rewrote the file from the filtered
    // survivors — laundering the plant permanently.
    // 以前は先頭に手書きの有効な重複項目を 64 件置くと本物の項目がすべて押し出され、次の追記が絞り込み後の残りからファイルを書き直していた。
    // その結果、仕込まれた項目が恒久的に正規の記録として定着してしまった。
    const mtime = statSync(plan).mtimeMs;
    const now = Date.now();
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    const dupes = Array.from({ length: 64 }, () => ({
      sessionId: 'DUP',
      atMs: now,
      planMtimeMs: mtime,
    }));
    writeFileSync(
      runSessionsPath(plan),
      JSON.stringify([
        ...dupes,
        { sessionId: 'S1', atMs: now - 1000, planMtimeMs: mtime },
      ]),
    );
    expect(sessionEntryCount(plan)).toBe(2);
    authorize('S9');
    expect(priorSessionIds(plan, envOf('S9'))).toEqual(['S1', 'DUP']);
  });

  it('treats a SUCCESSOR session as not-prior, with the window closed at self', () => {
    // A twice-resumed run read as the middle attempt: the successor is not
    // "earlier evidence", and the middle attempt's last prior window closes
    // at its OWN start — not at null.
    // 2回再開した実行を中間の試行として読む。
    // 続くセッションは過去の証拠ではなく、直前の時間枠は null のまま開けておかず、中間の試行自身の開始時刻で閉じる。
    const past = new Date(Date.now() - 3600_000);
    utimesSync(plan, past, past);
    const mtime = statSync(plan).mtimeMs;
    const base = Math.floor(mtime);
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(
      runSessionsPath(plan),
      JSON.stringify([
        { sessionId: 'S0', atMs: base, planMtimeMs: mtime },
        { sessionId: 'S1', atMs: base + 510_000, planMtimeMs: mtime },
        { sessionId: 'S2', atMs: base + 2_900_000, planMtimeMs: mtime },
      ]),
    );
    authorize('S1');
    const entries = priorSessionEntries(plan, envOf('S1'));
    expect(entries.map((e) => e.sessionId)).toEqual(['S0']);
    // S0's window closes when S1 began — not at S2, and never unbounded.
    // S0 の時間枠は S1 の開始時刻で閉じる。
    // S2 の開始まで延長したり、無制限にしたりしない。
    expect(entries[0].endsAtMs).toBe(base + 510_000);
  });

  it('drops an entry older than the slack window', () => {
    const mtimeMs = statSync(plan).mtimeMs;
    appendRunSession(plan, envOf('S1'), Math.floor(mtimeMs) - 3000);
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual([]);
  });

  it('writes through a planted symlink without following it', () => {
    // `noFollow: true` on both ledger writes: without it atomicWriteFileSync
    // resolves the chain and the rename lands on the TARGET.
    // 台帳の両方の書き込みで noFollow: true を使う。
    // これがないと atomicWriteFileSync がリンクの連鎖を解決し、rename がリンク先に届く。
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    const target = join(root, 'outside.json');
    writeFileSync(target, '"untouched"');
    symlinkSync(target, runSessionsPath(plan));
    appendRunSession(plan, envOf('S1'));
    expect(readFileSync(target, 'utf8')).toBe('"untouched"');
    expect(lstatSync(runSessionsPath(plan)).isSymbolicLink()).toBe(false);
    authorize('S2');
    expect(priorSessionIds(plan, envOf('S2'))).toEqual(['S1']);
  });

  it('bounds each prior session by the next attempt start', () => {
    // Inside BOTH halves of the fence: at or after the plan's capture, and
    // not in the future. Backdate the plan so a later entry is still past.
    // 計画の取得時刻以降で、現在より未来ではないという両側の条件を満たす。
    // 後の項目も過去になるよう計画の時刻を戻す。
    const past = new Date(Date.now() - 300_000);
    utimesSync(plan, past, past);
    const base = Math.floor(statSync(plan).mtimeMs);
    appendRunSession(plan, envOf('S0'), base);
    appendRunSession(plan, envOf('S1'), base + 60_000);
    authorize('S2');
    expect(priorSessionEntries(plan, envOf('S2'))).toEqual([
      { sessionId: 'S0', atMs: base, endsAtMs: base + 60_000 },
      { sessionId: 'S1', atMs: base + 60_000, endsAtMs: null },
    ]);
  });
});

// 【補足】台帳やマーカーの位置に置かれた「仕込み（plant）」の扱い。正規にはあり得ない形（ディレクトリ、巨大ファイル等）は
// 置き換えて記録を再開し（heal）、読めないだけの通常ファイルは既存記録を含み得るので残す、という境界を検証する。
describe('plant shapes — heal what cannot be legitimate, preserve what can', () => {
  // The boundary the occupant classifier draws: a symlink, FIFO, directory
  // or oversize regular file CANNOT be legitimate ledger state (this module
  // never writes one), so preserving it hands a planted shape a permanent
  // freeze of all recording — while a plausible regular file that merely
  // failed to read may hold every recorded entry, and must be preserved.
  // パスの状態を分類する境界。
  // リンク・FIFO・ディレクトリ・大きすぎる通常ファイルはこのモジュール自身が書かず、正規の台帳状態にならない。
  // それらを温存すると以降の記録がずっと止まり得るが、妥当な通常ファイルが一時的に読めないだけの場合は全記録を含み得るので保存する。

  it('heals an OVERSIZE regular-file plant instead of freezing the ledger', () => {
    // >256 KiB can never be legitimate (≤64 capped entries ≈ a few KB).
    // Treated as a transient fault it froze every future append: nothing
    // ever removed the file, so the ledger was dead for the life of the
    // plan — the resume cap's backstop read 0 permanently.
    // 正常な台帳は最大64件で数KBなので256 KiBを超えない。
    // 過大ファイルを一時的な読み取り失敗と扱うと除去されず、計画の有効期間中ずっと追記不能になり、再開回数を台帳から補完する処理も恒久的に0を返していた。
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(runSessionsPath(plan), 'x'.repeat(262 * 1024));
    appendRunSession(plan, envOf('S1'));
    expect(sessionEntryCount(plan)).toBe(1);
    expect(statSync(runSessionsPath(plan)).size).toBeLessThan(10_240);
    expect(currentSessionEntry(plan, envOf('S1'))?.sessionId).toBe('S1');
  });

  it('heals a DIRECTORY plant instead of dying on the rename forever', () => {
    // A directory passes an is-regular-file guard in the negative direction
    // and then fails the noFollow rename with EISDIR on every attempt —
    // swallowed, so nothing was ever recorded and nothing ever self-healed.
    // ディレクトリは通常ファイルの判定を満たさず、その後の noFollow の rename は毎回 EISDIR で失敗する。
    // 例外を抑えるため何も記録されないまま、自動復旧も働かなかった。
    mkdirSync(runSessionsPath(plan), { recursive: true });
    appendRunSession(plan, envOf('S1'));
    expect(lstatSync(runSessionsPath(plan)).isFile()).toBe(true);
    expect(sessionEntryCount(plan)).toBe(1);
  });

  it('heals both plant shapes at the resume marker too', () => {
    mkdirSync(resumeMarkerPath(plan), { recursive: true });
    recordResume(plan, envOf('S1'));
    expect(lstatSync(resumeMarkerPath(plan)).isFile()).toBe(true);
    expect(readResumeMarker(plan).resumes.map((r) => r.sessionId)).toEqual([
      'S1',
    ]);
    writeFileSync(resumeMarkerPath(plan), 'x'.repeat(262 * 1024));
    recordRestart(plan, 'head-moved');
    expect(readResumeMarker(plan).restarts.map((r) => r.reason)).toEqual([
      'head-moved',
    ]);
    expect(statSync(resumeMarkerPath(plan)).size).toBeLessThan(10_240);
  });

  it('a backdated flood of 65 distinct plants cannot evict the genuine entry', () => {
    // The cap keeps the NEWEST end. Keeping the oldest handed a flood of
    // distinct backdated ids the whole cap: they sorted ahead, truncation
    // evicted the genuine newest entries — the running session's own entry
    // included, so its cost floor silently vanished — and the next append
    // rewrote the file from the filtered list, laundering the eviction.
    // 上限で残すのは最も新しい側。以前は古い側を残していたため、日付をさかのぼらせた別々の ID を大量に置くと上限枠をすべて占められた。
    // それらが先頭に並び、切り詰めで本物の新しい項目（実行中のセッション自身の項目を含み、その費用の下限が黙って消えた）が押し出され、
    // 次の追記が絞り込み後の一覧でファイルを書き直して、押し出しを正規の状態として定着させていた。
    const past = new Date(Date.now() - 300_000);
    utimesSync(plan, past, past);
    const mtime = statSync(plan).mtimeMs;
    const base = Math.floor(mtime);
    const flood = Array.from({ length: 65 }, (_, i) => ({
      sessionId: `P${i}`,
      atMs: base + i,
      planMtimeMs: mtime,
    }));
    mkdirSync(join(root, 'qwen-review-pr-7-fetch-prompts'), {
      recursive: true,
    });
    writeFileSync(runSessionsPath(plan), JSON.stringify(flood));
    appendRunSession(plan, envOf('S-genuine'), base + 100_000);
    expect(currentSessionEntry(plan, envOf('S-genuine'))?.sessionId).toBe(
      'S-genuine',
    );
    expect(sessionEntryCount(plan)).toBe(64);
  });
});
