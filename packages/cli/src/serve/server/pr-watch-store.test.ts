/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pr-watch-store.ts（PR ウォッチの永続化層）の単体テスト。
// 一時ディレクトリを実際のウォッチディレクトリとして使い、次の点を実ファイル I/O で検証する:
// - ファイルキー/ファイル名の導出、JSON 状態の厳密な検証（上限件数・形状・PR 識別子の一致）
// - 読み取り結果の区別（absent / invalid / state / error）、アトミック書き込み、削除、クラッシュ一時ファイルの掃除
// - 所有者レコード（owner.pid）による所有権の取得・保持・解放（claimed / retained / blocked）
// - セキュリティ: 他 UID 所有の拒否、0700/0600 のパーミッション、シンボリックリンク・FIFO を辿らないこと
// 本番の利用側は pr-watch-observation.ts（観測ティック）と pr-watch-drain.ts（配信ティック）。
import { execSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPidfileProcessToken } from '../../commands/channel/pidfile.js';
import {
  buildPrWatchOwnerRecord,
  claimPrWatchOwnershipSync,
  defaultPrWatchDir,
  deletePrWatchStateSync,
  parsePrWatchState,
  PR_WATCH_CI_FIRED_CAP,
  PR_WATCH_DELIVERED_CAP,
  PR_WATCH_PENDING_CAP,
  prWatchFileKey,
  prWatchFilePath,
  prWatchOwnerPath,
  readPrWatchStateSync,
  releasePrWatchOwnershipSync,
  sweepPrWatchTempFilesSync,
  writePrWatchStateSync,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

// 【補足】テスト全体で使うウォッチ対象 PR の識別子（github.com の owner/repo の PR #42）。
const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};

// 【補足】必須項目 pr だけを持つ最小の状態を作り、overrides で任意項目を上書きする。
// `Partial<T>` は T の全プロパティを省略可能にした型（Java にはない TypeScript の型変換ユーティリティ）。
function minimalState(overrides: Partial<PrWatchState> = {}): PrWatchState {
  return { pr: identity, ...overrides };
}

describe('pr-watch-store', () => {
  let dir: string;

  // 【補足】テストごとに独立した一時ディレクトリを作り、終了時に削除する。削除は Windows 等でファイルが
  // まだ掴まれている場合に備えてリトライ付き（maxRetries / retryDelay）。vi.restoreAllMocks() で
  // geteuid などのスパイも元に戻す。
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-store-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  // 【補足】検証内容: 識別キーはホスト・リポジトリを小文字化した 'host/owner/repo#番号' 形式になり、
  // ファイル名は 40 桁の 16 進数 + .json（キーのハッシュ）で、同じ入力なら常に同じパスになること。
  // 既定ディレクトリが `serve/pr-watch` を含むことも確認する。
  it('derives a lowercased identity key and a 40-hex file name', () => {
    expect(
      prWatchFileKey({ host: 'GitHub.com', repo: 'Owner/Repo', number: 42 }),
    ).toBe('github.com/owner/repo#42');
    const filePath = prWatchFilePath(dir, identity);
    expect(path.basename(filePath)).toMatch(/^[0-9a-f]{40}\.json$/);
    expect(prWatchFilePath(dir, identity)).toBe(filePath);
    expect(defaultPrWatchDir()).toContain(path.join('serve', 'pr-watch'));
  });

  // 【補足】検証内容: 最小状態はそのまま解析でき、期待する PR 番号と違う状態や、PR 番号 0 のような
  // 不正な識別子は null（不正）として扱われること。ハッシュ衝突や取り違えたファイルを誤用しないための確認。
  it('parses a minimal state and rejects identity mismatches', () => {
    expect(parsePrWatchState(minimalState(), identity)).toEqual(minimalState());
    expect(
      parsePrWatchState(minimalState(), { ...identity, number: 43 }),
    ).toBeNull();
    expect(parsePrWatchState({ pr: { ...identity, number: 0 } })).toBeNull();
  });

  // 【補足】検証内容: ciFired / delivered / pending の各配列が上限件数（CAP）を 1 件でも超えると null に
  // なること、また pending の served に未知のロールグループ（'bogus'）が含まれると null になること。
  // `as never` は型検査をすり抜けて不正値を入れるためのキャスト。
  it('enforces the durable caps and pending shape', () => {
    expect(
      parsePrWatchState(
        minimalState({
          ciFired: Array.from(
            { length: PR_WATCH_CI_FIRED_CAP + 1 },
            (_, i) => `h${i}`,
          ),
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          delivered: Array.from(
            { length: PR_WATCH_DELIVERED_CAP + 1 },
            (_, i) => `k${i}`,
          ),
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          pending: Array.from({ length: PR_WATCH_PENDING_CAP + 1 }, (_, i) => ({
            type: 'head_change' as const,
            key: `k${i}`,
            summary: 's',
            detectedAt: new Date().toISOString(),
          })),
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          pending: [
            {
              type: 'head_change',
              key: 'k',
              summary: 's',
              detectedAt: new Date().toISOString(),
              served: ['review', 'bogus' as never],
            },
          ],
        }),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: ファイル無しは absent、壊れた JSON は invalid（パス付き）、正しい JSON は state と、
  // 3 つの結果を区別して返すこと。呼び出し側は invalid なら初期化し直すなど対応を変えるため区別が必要。
  // `if (result.kind === 'state')` は判別可能なユニオン型（discriminated union）の絞り込みで、
  // この分岐内でだけ result.state にアクセスできる。
  it('reads absent, invalid, and valid files distinctly', () => {
    expect(readPrWatchStateSync(dir, identity)).toEqual({ kind: 'absent' });
    const filePath = prWatchFilePath(dir, identity);
    writeFileSync(filePath, '{not json');
    expect(readPrWatchStateSync(dir, identity)).toEqual({
      kind: 'invalid',
      filePath,
    });
    writeFileSync(filePath, JSON.stringify(minimalState({ headSha: 'abc' })));
    const result = readPrWatchStateSync(dir, identity);
    expect(result.kind).toBe('state');
    if (result.kind === 'state') expect(result.state.headSha).toBe('abc');
  });

  // 【補足】検証内容: ウォッチファイルの位置にディレクトリがあると、absent ではなく error（コード ENOTREG）を
  // 返すこと。「無いもの」と見なして上書きせず、安全側に倒す（fail closed）ことの確認。
  it('fails closed when the watch path is not a regular file', () => {
    const filePath = prWatchFilePath(dir, identity);
    mkdirSync(filePath);
    const result = readPrWatchStateSync(dir, identity);
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect((result.error as NodeJS.ErrnoException).code).toBe('ENOTREG');
    }
  });

  // 【補足】検証内容: 上限件数ちょうどの配列は受理されること（境界値の確認。上の「超過で拒否」と対になる）。
  it('accepts arrays at exactly the durable caps', () => {
    expect(
      parsePrWatchState(
        minimalState({
          ciFired: Array.from(
            { length: PR_WATCH_CI_FIRED_CAP },
            (_, i) => `h${i}`,
          ),
          delivered: Array.from(
            { length: PR_WATCH_DELIVERED_CAP },
            (_, i) => `k${i}`,
          ),
          pending: Array.from({ length: PR_WATCH_PENDING_CAP }, (_, i) => ({
            type: 'head_change' as const,
            key: `p${i}`,
            summary: 's',
            detectedAt: new Date().toISOString(),
          })),
        }),
      ),
    ).not.toBeNull();
  });

  // 【補足】検証内容: 書いた状態を読み戻すと同じ内容になること（往復 round-trip）、および識別子の一致しない
  // 不正な状態の書き込みは例外になり、既存ファイルの内容は変わらないこと（書き込み前に検証している）。
  it('round-trips a state and refuses invalid writes without touching the old file', () => {
    const state = minimalState({
      observedAt: new Date().toISOString(),
      state: 'open',
      headSha: 'abc',
      checks: 'passing',
      pending: [
        {
          type: 'head_change',
          key: 'pr-state:github.com/owner/repo#42:head_change:abc',
          summary: 'head moved',
          detectedAt: new Date().toISOString(),
        },
      ],
    });
    writePrWatchStateSync(dir, identity, state);
    const result = readPrWatchStateSync(dir, identity);
    expect(result.kind).toBe('state');
    if (result.kind === 'state') expect(result.state).toEqual(state);
    expect(() =>
      writePrWatchStateSync(dir, identity, {
        ...state,
        pr: { ...identity, number: 43 },
      }),
    ).toThrow(/invalid PR watch state/);
    const after = readPrWatchStateSync(dir, identity);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') expect(after.state).toEqual(state);
  });

  // 【補足】検証内容: ファイルが無ければ削除は false、あれば削除して true を返し、その後は absent になること。
  it('deletes only an existing regular watch file', () => {
    expect(deletePrWatchStateSync(dir, identity)).toBe(false);
    writePrWatchStateSync(dir, identity, minimalState());
    expect(deletePrWatchStateSync(dir, identity)).toBe(true);
    expect(readPrWatchStateSync(dir, identity)).toEqual({ kind: 'absent' });
  });

  // 【補足】検証内容: 一時ファイル掃除は、書き込み途中のクラッシュで残った `.<40桁hex>.json.<UUID>.tmp`
  // 形式のファイルだけを消し（戻り値は削除件数 1）、通常ファイル・ダイジェストが短いもの・UUID が 16 進でない
  // ものは残すこと。パターンを厳密にして無関係なファイルを誤って消さないための確認。
  it('sweeps only crash temp files after a claim', () => {
    const filePath = prWatchFilePath(dir, identity);
    const temp = path.join(
      dir,
      `.${path.basename(filePath)}.11111111-2222-3333-4444-555555555555.tmp`,
    );
    writeFileSync(temp, 'partial');
    writeFileSync(path.join(dir, 'keep.json'), '{}');
    const shortDigest = path.join(
      dir,
      '.abc.json.11111111-2222-3333-4444-555555555555.tmp',
    );
    writeFileSync(shortDigest, 'not a crash temp');
    const nonHexUuid = path.join(dir, `.${path.basename(filePath)}.zzzz.tmp`);
    writeFileSync(nonHexUuid, 'not a crash temp');
    expect(sweepPrWatchTempFilesSync(dir)).toBe(1);
    expect(existsSync(temp)).toBe(false);
    expect(existsSync(path.join(dir, 'keep.json'))).toBe(true);
    expect(existsSync(shortDigest)).toBe(true);
    expect(existsSync(nonHexUuid)).toBe(true);
  });

  // 【補足】検証内容: 所有権のライフサイクル。初回は claimed（owner.pid 作成）、同じプロセスの再取得は
  // retained、解放は 1 回目 true・2 回目 false（既に無い）、解放後は再び claimed になること。
  it('claims, retains, releases, and reclaims ownership', () => {
    const first = claimPrWatchOwnershipSync(dir);
    expect(first.kind).toBe('claimed');
    if (first.kind !== 'claimed') return;
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    const second = claimPrWatchOwnershipSync(dir);
    expect(second.kind).toBe('retained');
    expect(releasePrWatchOwnershipSync(dir, first.record)).toBe(true);
    expect(releasePrWatchOwnershipSync(dir, first.record)).toBe(false);
    const third = claimPrWatchOwnershipSync(dir);
    expect(third.kind).toBe('claimed');
  });

  // 【補足】検証内容: 別マシン/別起動（boot ID が異なる 'foreign-boot'）のレコードは、このマシンでは生死を
  // 検証できないため削除せず blocked とし、試行のたびにそのファイルパスをログに出すこと（2 回呼べば 2 回）。
  // 共有ホームなどで他ホストの daemon の所有権を勝手に奪わないための確認。
  it('keeps an unverifiable owner record and names it on every attempt', () => {
    const ownerPath = prWatchOwnerPath(dir);
    const record = {
      pid: process.pid,
      procStart: 'foreign-boot:0',
      startedAt: new Date().toISOString(),
    };
    writeFileSync(ownerPath, JSON.stringify(record));
    const log = vi.fn();
    const first = claimPrWatchOwnershipSync(dir, log);
    expect(first.kind).toBe('blocked');
    expect(existsSync(ownerPath)).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(ownerPath));
    claimPrWatchOwnershipSync(dir, log);
    expect(log).toHaveBeenCalledTimes(2);
  });

  // 【補足】検証内容: 同じ起動（boot ID 一致）だが開始トークンが異なる（':0'）レコードは、PID が再利用された
  // 「確実に死んだプロセス」のものと判断して掃除し、claimed になること。
  // readPidfileProcessToken（commands/channel/pidfile.ts）は Linux では '<boot ID>:<starttime>' 形式の
  // トークンを返し（core の process-liveness.ts の readProcStartToken）、Linux 以外では null を返しうる。
  it('sweeps a provably dead local owner record', () => {
    const token = readPidfileProcessToken(process.pid);
    if (!token) return; // No start token on this platform; covered by channel pidfile tests. （このプラットフォームでは開始トークンが取れない。チャネルの pidfile テストで網羅済み）
    const separator = token.indexOf(':');
    const stale = {
      pid: process.pid,
      procStart: `${token.slice(0, separator)}:0`,
      startedAt: new Date().toISOString(),
    };
    writeFileSync(prWatchOwnerPath(dir), JSON.stringify(stale));
    const result = claimPrWatchOwnershipSync(dir);
    expect(result.kind).toBe('claimed');
  });

  // 【補足】検証内容: 壊れた JSON の owner.pid は古いレコードとして置き換えられ、現在のプロセスが取得すること。
  it('sweeps a corrupt local owner record before claiming', () => {
    writeFileSync(prWatchOwnerPath(dir), '{corrupt');
    const result = claimPrWatchOwnershipSync(dir);
    expect(result.kind).toBe('claimed');
    if (result.kind === 'claimed') {
      expect(result.record.pid).toBe(process.pid);
    }
  });

  // 【補足】検証内容: 現在プロセス用のレコードが自分の PID と解析可能な ISO 日時を持つこと。
  it('builds an owner record for the current process', () => {
    const record = buildPrWatchOwnerRecord();
    expect(record.pid).toBe(process.pid);
    expect(Number.isNaN(Date.parse(record.startedAt))).toBe(false);
  });

  // 【補足】UID・パーミッション・FIFO・シンボリックリンクは POSIX 固有なので、Windows ではスキップする it。
  const itPosix = process.platform === 'win32' ? it.skip : it;

  // 【補足】検証内容: process.geteuid() をスパイで「ファイル所有者 + 1」に偽装し、他 UID 所有のファイル・
  // ディレクトリに対して読み取りは error、書き込み・削除は例外、所有権取得は blocked になること。
  // 他ユーザーが置いたファイルを信用・改変しないためのセキュリティ確認。
  itPosix('refuses files and directories owned by another uid', () => {
    writePrWatchStateSync(dir, identity, minimalState());
    const filePath = prWatchFilePath(dir, identity);
    const uid = lstatSync(filePath).uid;
    const processWithUid = process as unknown as { geteuid: () => number };
    const spy = vi.spyOn(processWithUid, 'geteuid').mockReturnValue(uid + 1);
    try {
      const result = readPrWatchStateSync(dir, identity);
      expect(result.kind).toBe('error');
      expect(() =>
        writePrWatchStateSync(dir, identity, minimalState()),
      ).toThrow(/owned by uid/);
      expect(() => deletePrWatchStateSync(dir, identity)).toThrow(
        /owned by uid/,
      );
      const claim = claimPrWatchOwnershipSync(dir, vi.fn());
      expect(claim.kind).toBe('blocked');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】検証内容: 所有権取得時に作られるディレクトリは 0700、owner.pid は 0600（本人のみ読み書き可）であること。
  itPosix('creates the watch directory with private permissions', () => {
    const nested = path.join(dir, 'watch');
    const result = claimPrWatchOwnershipSync(nested);
    expect(result.kind).toBe('claimed');
    const mode = lstatSync(nested).mode & 0o777;
    expect(mode).toBe(0o700);
    const ownerMode = lstatSync(prWatchOwnerPath(nested)).mode & 0o777;
    expect(ownerMode).toBe(0o600);
  });

  // 【補足】検証内容: 既存ディレクトリが 0755（グループ/他者が閲覧可能）でも、所有権取得時に 0700 へ修正されること。
  // mkdirSync の mode は umask の影響を受けるため、chmodSync で確実に 0755 にしてから試している。
  itPosix(
    'heals an existing watch directory that is group/world accessible',
    () => {
      const nested = path.join(dir, 'watch');
      mkdirSync(nested, { mode: 0o755 });
      chmodSync(nested, 0o755);
      const result = claimPrWatchOwnershipSync(nested);
      expect(result.kind).toBe('claimed');
      expect(lstatSync(nested).mode & 0o777).toBe(0o700);
    },
  );

  // 【補足】検証内容: owner.pid が FIFO（名前付きパイプ）だと、通常の open は書き手が現れるまで永久に
  // ブロックしうる。ハングせずに blocked を返し、解放も false になること（O_NONBLOCK と通常ファイル確認の検証）。
  itPosix('blocks instead of hanging on a FIFO owner record', () => {
    const ownerPath = prWatchOwnerPath(dir);
    execSync(`mkfifo ${JSON.stringify(ownerPath)}`);
    const result = claimPrWatchOwnershipSync(dir, vi.fn());
    expect(result.kind).toBe('blocked');
    expect(releasePrWatchOwnershipSync(dir, buildPrWatchOwnerRecord())).toBe(
      false,
    );
  });

  // 【補足】検証内容: owner.pid がシンボリックリンクなら、リンク先が正しいレコードでも辿らずに blocked とすること
  // （シンボリックリンク攻撃で別ファイルを読み書きさせないため）。
  itPosix('blocks on a symlinked owner record', () => {
    const target = path.join(dir, 'elsewhere.json');
    writeFileSync(target, JSON.stringify(buildPrWatchOwnerRecord()));
    symlinkSync(target, prWatchOwnerPath(dir));
    const result = claimPrWatchOwnershipSync(dir, vi.fn());
    expect(result.kind).toBe('blocked');
  });

  // 【補足】検証内容: ディレクトリのパーミッションを 0000 にして一覧できない状態でも、例外ではなく blocked を
  // 返すこと。finally で 0700 に戻し、afterEach の削除が失敗しないようにしている。
  // root はパーミッションを無視できるので、その場合はテストを実質スキップする。
  itPosix('returns blocked when the watch directory cannot be listed', () => {
    if (process.geteuid?.() === 0) return; // root bypasses mode bits （root はモードビットを無視できてしまう）
    chmodSync(dir, 0o000);
    try {
      const result = claimPrWatchOwnershipSync(dir, vi.fn());
      expect(result.kind).toBe('blocked');
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  // 【補足】検証内容: 実際に生きている別プロセス（10 秒待機する子 node プロセス）の PID と開始トークンを
  // owner.pid に書くと、所有権は blocked となり、理由とログに `live pid <PID>` が含まれること。
  // 子プロセスの開始トークンが取れるまで最大 50 回（約 1 秒）待ち、取れなければ検証をスキップする。
  // finally で子プロセスを SIGKILL して後始末する。
  itPosix('blocks when a different live process holds the owner record', () => {
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      {
        stdio: 'ignore',
      },
    );
    try {
      const pid = child.pid;
      expect(pid).toBeTypeOf('number');
      let token: string | null = null;
      for (let i = 0; i < 50 && !token; i += 1) {
        try {
          token = readPidfileProcessToken(pid!);
        } catch {
          token = null;
        }
        if (!token) execSync('sleep 0.02');
      }
      if (!token) return;
      writeFileSync(
        prWatchOwnerPath(dir),
        JSON.stringify({
          pid,
          procStart: token,
          startedAt: new Date().toISOString(),
        }),
      );
      const log = vi.fn();
      const result = claimPrWatchOwnershipSync(dir, log);
      expect(result.kind).toBe('blocked');
      if (result.kind === 'blocked') {
        expect(result.reason).toContain(`live pid ${pid}`);
      }
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(`live pid ${pid}`),
      );
    } finally {
      child.kill('SIGKILL');
    }
  });

  // 【補足】検証内容: 呼び出し側オブジェクトに余計なプロパティ（extra、pr.injected）があっても、書き込まれるのは
  // 正規化された既知の項目だけであること。任意データがディスクに永続化されるのを防ぐ。
  it('writes the normalized state, not caller-owned extra properties', () => {
    const state = {
      ...minimalState({ headSha: 'abc' }),
      pr: { ...identity, injected: 'must not persist' },
      extra: 'must not persist',
    } as PrWatchState;
    writePrWatchStateSync(dir, identity, state);
    const result = readPrWatchStateSync(dir, identity);
    expect(result.kind).toBe('state');
    if (result.kind === 'state') {
      expect(result.state).toEqual(minimalState({ headSha: 'abc' }));
      expect(result.state).not.toHaveProperty('extra');
      expect(result.state.pr).toEqual(identity);
    }
  });

  // 【補足】検証内容: pending の served に同じロールグループが重複していると不正（null）と判定されること。
  it('rejects duplicate served role groups', () => {
    expect(
      parsePrWatchState(
        minimalState({
          pending: [
            {
              type: 'head_change',
              key: 'k',
              summary: 's',
              detectedAt: new Date().toISOString(),
              served: ['review', 'review'],
            },
          ],
        }),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 存在しないウォッチディレクトリに対する解放は false を返し、ディレクトリを作らないこと
  // （ロックヘルパーが副作用でディレクトリを作ってしまわないための事前チェックの確認）。
  it('release does not create a missing watch directory', () => {
    const missing = path.join(dir, 'missing');
    expect(
      releasePrWatchOwnershipSync(missing, buildPrWatchOwnerRecord()),
    ).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  // 【補足】検証内容: 別スレッド（Worker）がウォッチディレクトリを絶えず削除し続ける競合状態で、解放処理を
  // 2000 回繰り返しても、グループ/他者がアクセス可能な（mode & 0o077 が非 0 の）ディレクトリが一度も
  // 残らないこと。解放中にロックヘルパーがディレクトリを作り直す場合も 0700 で作ることの確認。
  // Worker のコードは文字列で渡し eval: true で実行する（CommonJS の require を使う点に注意）。
  // 終了時は 'stop' を送り、'stopped' 応答を待ってから terminate する。
  itPosix(
    'release racing a concurrent rmdir never leaves a world-listable directory',
    async () => {
      const watchDir = path.join(dir, 'watch');
      const worker = new Worker(
        `const { parentPort } = require('node:worker_threads');
         const fs = require('node:fs');
         const target = ${JSON.stringify(watchDir)};
         const timer = setInterval(() => {
           try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
         }, 0);
         parentPort.on('message', (m) => {
           if (m === 'stop') { clearInterval(timer); parentPort.postMessage('stopped'); }
         });`,
        { eval: true },
      );
      const stopped = new Promise((resolve) => worker.once('message', resolve));
      const record = buildPrWatchOwnerRecord();
      let leaks = 0;
      try {
        for (let i = 0; i < 2000; i += 1) {
          try {
            mkdirSync(watchDir, { recursive: true, mode: 0o700 });
            writeFileSync(prWatchOwnerPath(watchDir), JSON.stringify(record));
          } catch {
            // The worker removed the directory mid-setup; skip this attempt.
            // 準備中に Worker がディレクトリを削除した。この試行は飛ばす。
            continue;
          }
          releasePrWatchOwnershipSync(watchDir, record);
          try {
            if ((lstatSync(watchDir).mode & 0o077) !== 0) leaks += 1;
          } catch {
            // Directory absent at observation time: nothing leaked.
            // 確認時点でディレクトリが無い: 何も漏れていない。
          }
        }
      } finally {
        worker.postMessage('stop');
        await stopped;
        await worker.terminate();
      }
      expect(leaks).toBe(0);
    },
  );

  // 【補足】検証内容: 取得後に owner.pid が別のレコード（startedAt が異なる後継の所有者）に置き換わっていたら、
  // 古いレコードでの解放は false となり、後継のレコードを削除しないこと（他者の所有権を消さない）。
  it('release refuses to delete a successor owner record', () => {
    const claim = claimPrWatchOwnershipSync(dir);
    expect(claim.kind).toBe('claimed');
    if (claim.kind !== 'claimed') return;
    const successor = {
      ...claim.record,
      startedAt: new Date(Date.now() + 60_000).toISOString(),
    };
    writeFileSync(prWatchOwnerPath(dir), JSON.stringify(successor));
    expect(releasePrWatchOwnershipSync(dir, claim.record)).toBe(false);
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
  });

  // 【補足】検証内容: ウォッチファイルがシンボリックリンクだと、書き込みは「not a regular file」で拒否され、
  // リンク先のファイル内容は変わらないこと。
  itPosix('write refuses a symlinked watch target', () => {
    const target = path.join(dir, 'target.json');
    writeFileSync(target, JSON.stringify(minimalState()));
    symlinkSync(target, prWatchFilePath(dir, identity));
    expect(() =>
      writePrWatchStateSync(dir, identity, minimalState({ headSha: 'new' })),
    ).toThrow(/not a regular file/);
    expect(readFileSync(target, 'utf-8')).toBe(JSON.stringify(minimalState()));
  });
});
