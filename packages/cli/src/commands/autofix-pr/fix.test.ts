/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen autofix-pr fix-start` / `fix-end`（./fix.ts）の単体テスト。
// バックグラウンド修正エージェントの「試行マーカー（fix marker）」ファイルの作成・引き取り・放置判定と、
// マーカーが新鮮な間は他のヘルパー（sync, snapshot, ci-log, push, reply, rerun, schedule, cleanup, prepare）が
// 作業ツリーや PR に触れずに拒否することを検証する。
// 実際に git init した一時リポジトリを作り、cwd とセッション ID 環境変数を切り替えて実ファイルで動かす。
// マーカーの鮮度は utimesSync でファイルの更新時刻（mtime）を過去にずらして再現する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// A move that fails: the round's snapshot onto the claimed one's path.
// 周期のスナップショットを引き取り済みの保存先へ移す操作が失敗する場合。
// 【補足】node:fs を部分モックし、renameSync だけを差し替える。failedMove.to に移動先パスを設定したときだけ
// EACCES を投げ、それ以外は本物の renameSync を呼ぶ。fix-end の「スナップショットの移動に失敗した」分岐の再現用。
const failedMove = vi.hoisted(() => ({ to: null as string | null }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (failedMove.to !== null && String(args[1]) === failedMove.to) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      actual.renameSync(...args);
    },
  };
});
import {
  assertNoFixInFlight,
  clearAbandonedFix,
  FIX_FRESH_MS,
  FIX_MAX_AGE_MS,
  FIX_SNAPSHOT_MAX_AGE_MS,
  fixInFlight,
  fixSnapshotPath,
  runFixEnd,
  runFixStart,
} from './fix.js';
import {
  FIX_CLAIM_DEADLINE_MS,
  FIX_HEARTBEAT_LATE_MS,
  FIX_HEARTBEAT_MS,
  FIX_TIME_LIMIT_MS,
} from '@qwen-code/qwen-code-core/tools/autofix-pr-grants.js';
import { autofixPrPaths, writeState, type AutofixPrState } from './state.js';
import { runCiLog } from './ci-log.js';
import { runCleanup } from './cleanup.js';
import { runPrepare } from './prepare.js';
import { runPush } from './push.js';
import { runReply } from './reply.js';
import { runRerun } from './rerun.js';
import { runSchedule } from './schedule.js';
import { runSnapshot } from './snapshot.js';
import { runSync } from './sync.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
// 拒否の内容とコード。
// スキルはこのコードに従って動く。
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

// 【補足】HEAD は 40 桁の SHA-1 コミットハッシュの代わり。ATTEMPT はセッションが randomBytes(6) から作る
// 12 桁の小文字 16 進 ID と同じ形式の試行 ID。
const HEAD = 'a'.repeat(40);
const ATTEMPT = '0123456789ab';

describe('fix-start and fix-end', () => {
  let repo: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;

  // 【補足】PR #7 を session-a が監視中（タスク feedc0ffee12）という監視状態ファイルを書くヘルパー。
  // patch で一部のフィールドだけ上書きし、in-place 監視・終了済み・タスクなし等の状態を作る。
  const write = (patch: Partial<AutofixPrState> = {}) =>
    writeState(paths.statePath, {
      version: 1,
      sessionId: 'session-a',
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: 'feat',
      baseRefName: 'main',
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: HEAD,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      authorCanPush: true,
      watch: {
        every: 2,
        reply: false,
        instructions: 'keep the API',
        task: 'feedc0ffee12',
      },
      ...patch,
    });

  /** The marker as the session last refreshed it, `ago` ms back. */
  // セッションが ago ミリ秒前に最後に更新した時点のマーカー。
  const age = (ago: number, path = paths.fixPath) => {
    const at = (Date.now() - ago) / 1000;
    utimesSync(path, at, at);
  };
  /** The round's prepared snapshot, as `snapshot` writes it. */
  // snapshot が書き込む、この周期で準備済みのスナップショット。
  const ROUND = {
    action: 'fix',
    headSha: HEAD,
    task: 'feedc0ffee12',
    readAt: '2026-10-26T10:00:00.000Z',
  };
  const round = (snapshot: object = ROUND) =>
    writeFileSync(paths.snapshotPath, JSON.stringify(snapshot));

  // 【補足】各テスト前に一時 git リポジトリを作り、監視状態と「fix アクションの周期スナップショット」を用意する。
  // realpathSync は macOS の /tmp → /private/tmp のようなシンボリックリンクを解決し、パス比較を安定させるため。
  // process.chdir とセッション ID 環境変数は afterEach で必ず元に戻す（後続テストへの影響を防ぐ）。
  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-fix-')));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    paths = autofixPrPaths(repo, 7);
    mkdirSync(dirname(paths.statePath), { recursive: true });
    write();
    round();
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    process.chdir(repo);
  });

  afterEach(() => {
    failedMove.to = null;
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    rmSync(repo, { recursive: true, force: true });
  });

  // 【補足】in-place 監視（ユーザー自身のチェックアウトで直接修正する方式）ではバックグラウンド修正を許さず、
  // no_background_fix で拒否してマーカーも作らないことを確認する。
  it('refuses an in-place watch: no background fix in the checkout', () => {
    write({ inPlace: true, worktreePath: repo, branch: 'main' });
    round();
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      refused('no_background_fix', /in-place watch/),
    );
    expect(existsSync(paths.fixPath)).toBe(false);
  });

  // 【補足】正常系の一連の流れ: fix-start でマーカーを作る → その間は assertNoFixInFlight が fix_in_flight で拒否
  // → fix-end でスナップショットを fix-snapshot へ移し（引き取り）、マーカーを消す。
  // 引き取り後は同じ周期からの再開始も、同じ試行の二重の fix-end もできないことを確認する。
  it('opens an attempt on the watch task and head, and claims it once', () => {
    const opened = runFixStart({ pr: 7, attempt: ATTEMPT });
    expect(opened).toMatchObject({
      attempt: ATTEMPT,
      task: 'feedc0ffee12',
      head: HEAD,
      marker: paths.fixPath,
    });
    expect(fixInFlight(paths)?.attempt).toBe(ATTEMPT);
    expect(() => assertNoFixInFlight(paths, 7)).toThrow(
      refused(
        'fix_in_flight',
        /a fix agent is working in PR #7's worktree \(attempt 0123456789ab/,
      ),
    );
    expect(
      runFixEnd({ pr: 7, attempt: ATTEMPT, task: 'feedc0ffee12' }),
    ).toEqual({
      attempt: ATTEMPT,
      head: HEAD,
      startedAt: opened.startedAt,
      snapshot: fixSnapshotPath(paths, 7),
      brief: join(dirname(paths.statePath), 'autofix-pr-7-brief.md'),
    });
    expect(existsSync(paths.fixPath)).toBe(false);
    // The round's snapshot, taken: no later attempt starts from it.
    // 周期のスナップショットを引き取った後は、それを使って別の試行を開始しない。
    expect(existsSync(paths.snapshotPath)).toBe(false);
    expect(JSON.parse(readFileSync(fixSnapshotPath(paths, 7), 'utf8'))).toEqual(
      ROUND,
    );
    expect(() => runFixStart({ pr: 7, attempt: 'ba9876543210' })).toThrow(
      refused('no_background_fix', /no round of PR #7 has a fix to start/),
    );
    expect(() => runFixEnd({ pr: 7, attempt: ATTEMPT })).toThrow(
      /attempt 0123456789ab of PR #7's fix is not in flight/,
    );
  });

  // 【補足】新鮮なマーカーがある間の 2 つ目の試行は fix_in_flight で拒否。マーカーが古く（放置済み）なっても、
  // sync による後始末（clearAbandonedFix）が済むまでは開始できないことを確認する。
  it('refuses a second attempt while one is fresh, and while one its session left behind is there', () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    expect(() => runFixStart({ pr: 7, attempt: 'ba9876543210' })).toThrow(
      refused(
        'fix_in_flight',
        // How that fix ends, as every refusal with this code says.
        // この拒否コードが常に示す、該当の修正が終わった理由。
        /a fix agent is working in PR #7's worktree \(attempt 0123456789ab.*\/autofix-pr stop 7.*within 255 minutes/,
      ),
    );
    age(FIX_FRESH_MS + 1000);
    // The round's sync removes it first, and the round discards its work.
    // 最初に次の周期の sync がそれを除き、その周期が残った作業を破棄する。
    expect(() => runFixStart({ pr: 7, attempt: 'ba9876543210' })).toThrow(
      /an earlier attempt of PR #7's fix was left behind/,
    );
    expect(clearAbandonedFix(paths)).not.toBeNull();
    round();
    expect(runFixStart({ pr: 7, attempt: 'ba9876543210' }).attempt).toBe(
      'ba9876543210',
    );
  });

  // 【補足】fix-end は自分の試行 ID でしか引き取れず、監視を担当していないタスク ID からの呼び出しも拒否する。
  it('claims only its own attempt, under the task that drives the watch', () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    expect(() => runFixEnd({ pr: 7, attempt: 'ba9876543210' })).toThrow(
      /not in flight/,
    );
    expect(() =>
      runFixEnd({ pr: 7, attempt: ATTEMPT, task: 'aaaaaaaaaaaa' }),
    ).toThrow(/task aaaaaaaaaaaa no longer drives/);
    expect(fixInFlight(paths)?.attempt).toBe(ATTEMPT);
    // A late claim of the same attempt still holds: nothing replaced it.
    // 同じ試行を遅れて引き取っても、別のものに置き換わっていなければ有効。
    age(FIX_FRESH_MS + 1000);
    expect(runFixEnd({ pr: 7, attempt: ATTEMPT }).attempt).toBe(ATTEMPT);
  });

  // 【補足】別セッションの監視、終了済みの監視、スケジュールされたタスクのない監視では fix-start を拒否する。
  it("refuses another session's watch, an ended one, and one with no task", () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      /watched by another session/,
    );
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    write({ ended: { at: new Date().toISOString(), reason: 'stopped' } });
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      /watch was stopped/,
    );
    write({ watch: undefined });
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      refused('no_background_fix', /has no scheduled task/),
    );
    expect(existsSync(paths.fixPath)).toBe(false);
  });

  // 【補足】abandon（起動失敗などで放棄）した場合は、マーカーだけを消し、周期のスナップショットは
  // その周期が前面で修正するために残す（fix-snapshot へは移さない）。
  it("ends an abandoned attempt keeping its round's snapshot, for the fix the round runs instead", () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    runFixEnd({ pr: 7, attempt: ATTEMPT, abandon: true });
    expect(existsSync(paths.fixPath)).toBe(false);
    expect(existsSync(paths.snapshotPath)).toBe(true);
    expect(existsSync(fixSnapshotPath(paths, 7))).toBe(false);
  });

  // 【補足】周期のスナップショットが既に無ければ、古い fix-snapshot を誤って引き取らず lostSnapshot: true を返し、
  // マーカーは古くなるまで残す（次の周期が破棄してやり直す）。
  it("claims nothing whose round's snapshot is gone, saying so, the attempt left to go stale", () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    rmSync(paths.snapshotPath);
    writeFileSync(fixSnapshotPath(paths, 7), '{"from":"an earlier round"}');
    expect(runFixEnd({ pr: 7, attempt: ATTEMPT })).toEqual({
      attempt: ATTEMPT,
      lostSnapshot: true,
    });
    expect(fixInFlight(paths)?.attempt).toBe(ATTEMPT);
    // Abandoned, it needs none.
    // 放置されたものには必要ない。
    expect(runFixEnd({ pr: 7, attempt: ATTEMPT, abandon: true }).attempt).toBe(
      ATTEMPT,
    );
  });

  // 【補足】スナップショットの移動（renameSync）が EACCES で失敗したら例外を伝え、マーカーとスナップショットを
  // そのまま残す。移動をマーカー削除より先に行うので、次の周期の sync が後始末できる状態が保たれる。
  it("keeps the attempt when the round's snapshot cannot be moved, for the next round's sync", () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    failedMove.to = fixSnapshotPath(paths, 7);
    expect(() => runFixEnd({ pr: 7, attempt: ATTEMPT })).toThrow(/EACCES/);
    expect(fixInFlight(paths)?.attempt).toBe(ATTEMPT);
    expect(JSON.parse(readFileSync(paths.snapshotPath, 'utf8'))).toEqual(ROUND);
  });

  // 【補足】移動先に（悪意ある）ディレクトリが置かれていても、それを削除してスナップショットを移せることを確認する。
  it("moves the round's snapshot over whatever is in its place", () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    mkdirSync(join(fixSnapshotPath(paths, 7), 'planted'), { recursive: true });
    runFixEnd({ pr: 7, attempt: ATTEMPT });
    expect(JSON.parse(readFileSync(fixSnapshotPath(paths, 7), 'utf8'))).toEqual(
      ROUND,
    );
    expect(existsSync(paths.fixPath)).toBe(false);
  });

  // 【補足】fix-start の前提となる周期スナップショットの条件を網羅的に確認する:
  // action が fix でない・先端 SHA が違う・task が無い（--once の周期）や別タスク・30 分より古い・JSON でない・
  // ファイルが無い、のいずれでも開始しない。さらに gate カーソルの reportedAt がスナップショットの readAt より
  // 新しければ（読み取り後に新しいイベントが報告された）前面修正に回すため拒否し、報告歴なし・同時刻以前・
  // カーソルが読めない場合は開始することを検証する。
  it("starts only from a round's recent snapshot to fix at the watch's head", () => {
    for (const snapshot of [
      { ...ROUND, action: 'wait' },
      { ...ROUND, headSha: 'b'.repeat(40) },
      // A `--once` round's, or another task's.
      // --once の周期、または別タスクの周期に属するもの。
      { action: 'fix', headSha: HEAD },
      { ...ROUND, task: 'aaaaaaaaaaaa' },
    ]) {
      round(snapshot);
      expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
        /no round of PR #7 has a fix to start/,
      );
    }
    round();
    age(FIX_SNAPSHOT_MAX_AGE_MS + 1000, paths.snapshotPath);
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      /no round of PR #7 has a fix to start/,
    );
    writeFileSync(paths.snapshotPath, 'not json');
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      /no round of PR #7 has a fix to start/,
    );
    rmSync(paths.snapshotPath);
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      /no round of PR #7 has a fix to start/,
    );
    expect(existsSync(paths.fixPath)).toBe(false);
    round();
    // The gate reported what it read after the snapshot read the PR: its
    // round must come after this fix.
    // スナップショットが PR を読んだ後の状態を gate が報告した。
    // この報告に対応する周期は今回の修正より後に実行する必要がある。
    const cursor = (reportedAt?: string) =>
      writeFileSync(
        paths.gatePath,
        JSON.stringify({
          version: 1,
          host: 'github.com',
          owner: 'o',
          repo: 'r',
          prNumber: 7,
          viewer: 'me',
          prAuthor: 'me',
          headSha: HEAD,
          reportedCommentIds: [],
          reportedChecks: [],
          conflictSha: null,
          stopped: null,
          reportedTruncated: [],
          ...(reportedAt ? { reportedAt } : {}),
        }),
      );
    cursor('2026-10-26T10:00:01.000Z');
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      refused(
        'no_background_fix',
        /no round of PR #7 has a fix to start: the gate reported more/,
      ),
    );
    // A snapshot from before snapshots said when they read: the same.
    // 読み取り時刻を記録する前の形式のスナップショットでも同じ扱い。
    round({ ...ROUND, readAt: undefined });
    cursor('2026-10-26T09:00:00.000Z');
    expect(() => runFixStart({ pr: 7, attempt: ATTEMPT })).toThrow(
      /the gate reported more/,
    );
    round();
    // A gate that never reported, or reported what the snapshot read since,
    // or a cursor it cannot read: the fix starts.
    // gate に報告歴がない、スナップショットがすでに読んだ内容を報告した、またはカーソルが読めない場合は修正を開始する。
    cursor();
    expect(runFixStart({ pr: 7, attempt: ATTEMPT }).attempt).toBe(ATTEMPT);
    rmSync(paths.fixPath);
    cursor('2026-10-26T10:00:00.000Z');
    expect(runFixStart({ pr: 7, attempt: ATTEMPT }).attempt).toBe(ATTEMPT);
    rmSync(paths.fixPath);
    writeFileSync(paths.gatePath, 'not json');
    expect(runFixStart({ pr: 7, attempt: ATTEMPT }).attempt).toBe(ATTEMPT);
  });

  // 【補足】試行 ID は 12 桁の小文字 16 進のみ受け付ける。空文字・オプション風の文字列・大文字・非 16 進は
  // fix-start / fix-end の両方で --attempt エラーになる（引数注入や取り違えの防止）。
  it('takes only an id the session makes', () => {
    for (const attempt of ['', '--force', '0123456789AB', 'x'.repeat(12)]) {
      expect(() => runFixStart({ pr: 7, attempt })).toThrow(/--attempt/);
      expect(() => runFixEnd({ pr: 7, attempt })).toThrow(/--attempt/);
    }
  });

  // 【補足】core（packages/core/src/tools/autofix-pr-grants.ts）側の定数と、CLI 側の鮮度判定定数の整合性テスト。
  // 両者は別パッケージにあるため、片方だけ変更されて取り決めが崩れるのをこのテストで検出する。
  it('reads a marker as fresh for as long as the session may keep its attempt live', () => {
    // The two halves of the marker's contract: the session (core) refreshes
    // and drops it, these helpers read it.
    // マーカーの取り決めの両側。
    // セッション側の core が更新と削除を行い、これらのヘルパーが読み取る。
    expect(FIX_HEARTBEAT_MS).toBe(30_000);
    expect(FIX_TIME_LIMIT_MS).toBe(240 * 60_000);
    expect(FIX_CLAIM_DEADLINE_MS).toBe(250 * 60_000);
    // Not stale before the session would drop it for a late refresh.
    // 更新の遅れを理由にセッション側が破棄する時刻より先に、古いものとして扱わない。
    expect(FIX_FRESH_MS).toBeGreaterThanOrEqual(
      FIX_HEARTBEAT_MS + FIX_HEARTBEAT_LATE_MS,
    );
    // Not too old while its round may still claim it.
    // その周期がまだ引き取れる間は、古すぎるとはみなさない。
    expect(FIX_MAX_AGE_MS).toBeGreaterThan(FIX_CLAIM_DEADLINE_MS);
  });

  // 【補足】マーカーの鮮度判定: mtime が FIX_FRESH_MS 以内なら新鮮、超えたら新鮮でない。
  // startedAt が FIX_MAX_AGE_MS より古い、または開始時刻や mtime が未来（時計のずれを超える）なら新鮮とみなさない。
  it('is fresh only while the session refreshes it and within the time an attempt lives', () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    age(FIX_FRESH_MS - 5000);
    expect(fixInFlight(paths)).not.toBeNull();
    age(FIX_FRESH_MS + 1000);
    expect(fixInFlight(paths)).toBeNull();
    // Refreshed past the time any attempt lives: not the session's.
    // 試行が生存しうる時間を超えて更新されていれば、そのセッションの試行ではない。
    const marker = JSON.parse(readFileSync(paths.fixPath, 'utf8'));
    const old = new Date(Date.now() - FIX_MAX_AGE_MS - 1000).toISOString();
    writeFileSync(paths.fixPath, JSON.stringify({ ...marker, startedAt: old }));
    expect(fixInFlight(paths)).toBeNull();
    // Started, or refreshed, ahead of this clock: never fresh.
    // この時計から見て開始または更新が未来なら、新しいマーカーとはみなさない。
    const ahead = new Date(Date.now() + 10 * 60_000).toISOString();
    writeFileSync(
      paths.fixPath,
      JSON.stringify({ ...marker, startedAt: ahead }),
    );
    expect(fixInFlight(paths)).toBeNull();
    writeFileSync(paths.fixPath, JSON.stringify(marker));
    expect(fixInFlight(paths)).not.toBeNull();
    age(-10 * 60_000);
    expect(fixInFlight(paths)).toBeNull();
  });

  // 【補足】clearAbandonedFix は新鮮なマーカーには触れず、古くなった（放置された）マーカーだけを
  // 周期のスナップショットと一緒に削除する。壊れた内容のファイルや同名ディレクトリも片付けることを確認する。
  it('removes only a marker its session left behind', () => {
    expect(clearAbandonedFix(paths)).toBeNull();
    const opened = runFixStart({ pr: 7, attempt: ATTEMPT });
    expect(clearAbandonedFix(paths)).toBeNull();
    expect(existsSync(paths.fixPath)).toBe(true);
    age(FIX_FRESH_MS + 1000);
    expect(clearAbandonedFix(paths)).toEqual({ startedAt: opened.startedAt });
    expect(existsSync(paths.fixPath)).toBe(false);
    // With its round's snapshot: no later attempt starts from it.
    // その周期のスナップショットも一緒に取り除き、後続の試行がそこから始まらないようにする。
    expect(existsSync(paths.snapshotPath)).toBe(false);
    // A file that is no attempt, or a directory under the name.
    // 試行を示す内容ではないファイル、または同じ名前のディレクトリ。
    writeFileSync(paths.fixPath, 'not json');
    expect(fixInFlight(paths)).toBeNull();
    expect(clearAbandonedFix(paths)).toEqual({ startedAt: null });
    mkdirSync(join(paths.fixPath, 'x'), { recursive: true });
    expect(clearAbandonedFix(paths)).toEqual({ startedAt: null });
    expect(existsSync(paths.fixPath)).toBe(false);
  });

  // 【補足】マーカーが新鮮な間、作業ツリーや PR を変更しうるヘルパーをすべて呼び、どれも同じ
  // "a fix agent is working in PR #7's worktree" で拒否されることを一括で確認する。
  // 修正エージェントの作業中に他の処理が作業ツリーを書き換えて競合するのを防ぐ排他制御の検証。
  // 最後に監視状態とマーカーが消されずに残っていることも確認する。
  it('keeps every helper that acts on the worktree or the PR off while it is fresh', () => {
    runFixStart({ pr: 7, attempt: ATTEMPT });
    const plan = join(dirname(paths.statePath), 'autofix-pr-7-plan.json');
    writeFileSync(
      plan,
      JSON.stringify({
        replies: [],
        summary: null,
        handled: [],
        handledChecks: [],
        handledConflict: false,
        needsHuman: [],
      }),
    );
    const helpers: Array<[string, () => unknown]> = [
      ['sync', () => runSync(7)],
      ['sync --discard', () => runSync(7, true)],
      ['snapshot', () => runSnapshot({ pr: 7, gate: false })],
      ['ci-log', () => runCiLog(7, 99, 200)],
      ['push', () => runPush(7)],
      ['reply', () => runReply({ pr: 7, planPath: plan, post: false })],
      ['rerun', () => runRerun(7, 99)],
      ['schedule', () => runSchedule({ pr: 7, again: true })],
      ['cleanup', () => runCleanup(7, false)],
      ['cleanup --force', () => runCleanup(7, true)],
      ['prepare', () => runPrepare({ pr: 7, repo: 'o/r' })],
    ];
    const refusals = helpers.map(([name, run]) => {
      try {
        run();
        return `${name}: ran`;
      } catch (err) {
        return `${name}: ${(err as Error).message.split(' (')[0]}`;
      }
    });
    expect(refusals).toEqual(
      helpers.map(
        ([name]) => `${name}: a fix agent is working in PR #7's worktree`,
      ),
    );
    expect(existsSync(paths.statePath)).toBe(true);
    expect(fixInFlight(paths)?.attempt).toBe(ATTEMPT);
  });
});
