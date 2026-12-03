/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  loadAccount,
  saveAccount,
  clearAccount,
  DEFAULT_BASE_URL,
  type AccountData,
} from './accounts.js';

// 【補足】このファイルの役割: accounts.ts の WeChat ログイン情報（トークン）保存処理を検証する。
// saveAccount() は「推測不能な名前の一時ファイルに 0600・排他作成（wx）で書き込み → rename で
// account.json に置き換える」というアトミック書き込み（atomic write）を行う。テストはその安全性を中心に確認する:
// - 権限: トークンを含むファイルが一瞬でも他ユーザーから読める状態にならないこと
// - シンボリックリンク攻撃: 他人が仕込んだ symlink を経由してトークンが別ファイルへ書かれないこと
// - 後始末: 書き込み/rename 失敗時やログアウト（clearAccount）時に一時ファイルが残らないこと
// 呼び出し元は login.ts（ログイン成功時の保存）と WeixinAdapter.ts（起動時の読み込み）。
// 各テストは mkdtempSync で作った一時ディレクトリを WEIXIN_STATE_DIR に設定し、本物のファイルシステムで動かす。

// Pass-through spies: the real fs is used, but the mode and flag the credential
// file is *created* with stay observable, and the rename can be made to fail on
// demand. A permission check after the fact cannot see the mode — write-then-
// chmod ends at 0600 too, it is just briefly readable on the way there.
//
// 日本語
// 素通し（pass-through）のスパイ: 実際の fs をそのまま使いつつ、認証情報ファイルを
// *作成する時点* の mode と flag を観測できるようにし、rename を任意のタイミングで失敗させられるようにする。
// 書き込み後に権限を確認するだけでは作成時の mode は分からない —— 「書いてから chmod」でも最終的には 0600 になるが、
// その途中で一瞬だけ他人から読める状態になってしまう。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

// Spied so one test can pin the temp path and plant a symlink on it. Left
// pass-through everywhere else, so every other test still exercises a real
// unguessable name.
//
// 日本語
// 1 つのテストで一時ファイル名を固定し、そこに symlink を仕込めるようにするためスパイ化している。
// それ以外では素通しのままなので、他のテストはすべて本物の推測不能な名前で動作する。
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

// Permission bits and symlinks only behave as asserted on POSIX: on Windows
// Node reports 0o666/0o444 and `chmod` moves nothing but the read-only bit.
// Same guard the core `atomicFileWrite` suite uses for its mode assertions.
//
// 日本語
// 権限ビットや symlink がここで検証するとおりに振る舞うのは POSIX 環境だけ。Windows では Node は
// 0o666/0o444 を報告し、`chmod` は読み取り専用ビットしか変えない。
// core の `atomicFileWrite` テストが mode の検証に使っているのと同じガード。
// 【補足】it.skipIf(条件) は条件が true のときそのテストをスキップする it を返す。
const posixOnly = it.skipIf(process.platform === 'win32');

const DATA: AccountData = {
  token: 'super-secret-token',
  baseUrl: DEFAULT_BASE_URL,
  userId: 'user-1',
  savedAt: '2026-01-01T00:00:00.000Z',
};

let stateDir: string;
const previous = process.env['WEIXIN_STATE_DIR'];

/** Permission bits of a path, as an octal string like "600". （パスの権限ビットを "600" のような 8 進文字列で返す） */
function mode(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

/** Temp files left in the state dir. The name is unique per save, so this
 *  cannot be a fixed path.
 *
 *  日本語
 *  状態ディレクトリに残っている一時ファイル（*.tmp）の一覧。名前は保存ごとに一意なので、固定パスでは確認できない。 */
function tmpFiles(): string[] {
  return readdirSync(stateDir).filter((f) => f.endsWith('.tmp'));
}

// 【補足】各テストの前にスパイの呼び出し履歴を消し、新しい一時ディレクトリを状態ディレクトリとして設定する。
// afterEach で環境変数を元に戻し、ディレクトリごと削除する（テスト間で状態を共有しないため）。
beforeEach(() => {
  vi.mocked(writeFileSync).mockClear();
  vi.mocked(renameSync).mockClear();
  vi.mocked(randomBytes).mockClear();
  stateDir = mkdtempSync(join(tmpdir(), 'weixin-accounts-'));
  process.env['WEIXIN_STATE_DIR'] = stateDir;
});

afterEach(() => {
  if (previous === undefined) delete process.env['WEIXIN_STATE_DIR'];
  else process.env['WEIXIN_STATE_DIR'] = previous;
  rmSync(stateDir, { recursive: true, force: true });
});

describe('saveAccount', () => {
  it('round-trips the account data', () => {
    saveAccount(DATA);
    expect(loadAccount()).toEqual(DATA);
  });

  it('never creates the credential file at umask-default permissions', () => {
    saveAccount(DATA);

    // Every write that carries the token must request 0600 up front. Under the
    // usual 022 umask an unmoded write lands at 0644 — group- and
    // world-readable until a follow-up chmod closes it. `wx` is what makes the
    // mode take effect at all: it is ignored for a path that already exists.
    //
    // 日本語
    // トークンを含む書き込みはすべて、最初から 0600 を指定していなければならない。一般的な umask 022 の下では
    // mode 指定なしの書き込みは 0644 —— 後から chmod で閉じるまでグループ・他ユーザーから読める状態 —— になる。
    // mode を実際に効かせているのは `wx`（排他作成）フラグ: mode は既存パスに対しては無視されるため。
    // 【補足】writeFileSync の呼び出し履歴（mock.calls）から、内容にトークンを含むものだけを取り出して
    // 第 3 引数（options）を検査している。
    const tokenWrites = vi
      .mocked(writeFileSync)
      .mock.calls.filter(([, contents]) =>
        String(contents).includes(DATA.token),
      );
    expect(tokenWrites.length).toBeGreaterThan(0);
    for (const [, , options] of tokenWrites) {
      expect(options).toMatchObject({ mode: 0o600, flag: 'wx' });
    }
  });

  posixOnly('leaves the credential file private to the owner', () => {
    saveAccount(DATA);
    expect(mode(join(stateDir, 'account.json'))).toBe('600');
  });

  posixOnly('narrows a world-readable file left by an older version', () => {
    // `mode` on writeFileSync is ignored for a file that already exists, so a
    // fix that only passes the option would leave this at 644. The rename is
    // what repairs it: it carries the temp file's 0600 onto the destination.
    //
    // 日本語
    // writeFileSync の `mode` は既存ファイルには無視されるので、オプションを渡すだけの修正ではここは 644 のまま残る。
    // それを直しているのは rename: 一時ファイルの 0600 がそのまま保存先に引き継がれる。
    // 【補足】旧バージョンが 644 で作った account.json が残っているケースの移行（修復）を確認している。
    const p = join(stateDir, 'account.json');
    writeFileSync(p, '{"token":"stale"}', 'utf-8');
    chmodSync(p, 0o644);
    expect(mode(p)).toBe('644');

    saveAccount(DATA);

    expect(mode(p)).toBe('600');
    expect(loadAccount()).toEqual(DATA);
  });

  it('never writes through a planted account.json.tmp', () => {
    // A fixed `${p}.tmp` was guessable: on a shared host anyone able to write
    // to the directory could pre-create it — as a symlink, this redirects the
    // token. The unique name means a planted file is simply never opened.
    //
    // 日本語
    // 固定の `${p}.tmp` という名前は推測可能だった: 共有ホストでディレクトリに書き込める者なら誰でも
    // 事前に作っておける —— symlink として作れば、トークンの書き込み先を横取りできる。
    // 名前を一意にすれば、仕込まれたファイルはそもそも開かれない。
    const planted = join(stateDir, 'account.json.tmp');
    writeFileSync(planted, 'planted', 'utf-8');

    saveAccount(DATA);

    expect(readFileSync(planted, 'utf-8')).toBe('planted');
    expect(loadAccount()).toEqual(DATA);
  });

  posixOnly('refuses to write through a symlink on the exact temp path', () => {
    // The unguessable name makes a plant unlikely; it is not what makes one
    // ineffective. So pin the name and plant on it anyway: `wx`
    // (O_CREAT|O_EXCL) fails on a symlink at the final component instead of
    // following it. Without the flag the token lands in the victim file, the
    // 0600 is silently dropped because the target "already exists", and the
    // rename then makes account.json a permanent symlink to it.
    //
    // 日本語
    // 推測不能な名前は仕込みを起こりにくくするだけで、仕込みを無効化しているわけではない。そこで名前を固定して
    // あえて仕込む: `wx`（O_CREAT|O_EXCL）は最終要素が symlink だとそれを辿らずに失敗する。
    // このフラグが無いと、トークンは被害ファイルに書き込まれ、対象が「既に存在する」ため 0600 は黙って無視され、
    // さらに rename によって account.json がそのファイルへの恒久的な symlink になってしまう。
    // 【補足】手順: (1) 本物の randomBytes で接尾辞を作る (2) 次回の randomBytes がその値を返すよう固定する
    // (3) 同じ名前の一時パスに victim.txt への symlink を置く (4) saveAccount が EEXIST で失敗し、
    // victim.txt が書き換わらず account.json も作られないことを確認する。
    const suffix = randomBytes(6).toString('hex');
    const victim = join(stateDir, 'victim.txt');
    writeFileSync(victim, 'not the token', 'utf-8');
    vi.mocked(randomBytes).mockReturnValueOnce(
      Buffer.from(suffix, 'hex') as unknown as ReturnType<typeof randomBytes>,
    );
    symlinkSync(victim, join(stateDir, `account.json.${suffix}.tmp`));

    expect(() => saveAccount(DATA)).toThrow(/EEXIST/);

    expect(readFileSync(victim, 'utf-8')).toBe('not the token');
    expect(existsSync(join(stateDir, 'account.json'))).toBe(false);
  });

  posixOnly('never leaves account.json as a symlink', () => {
    // A plain write would follow a symlink planted at the destination itself.
    // The rename replaces it, so the credential cannot be redirected that way.
    //
    // 日本語
    // 素朴な書き込みだと、保存先そのものに仕込まれた symlink を辿ってしまう。
    // rename は symlink 自体を置き換えるので、この方法で認証情報の書き込み先を逸らすことはできない。
    const victim = join(stateDir, 'victim.txt');
    writeFileSync(victim, 'not the token', 'utf-8');
    symlinkSync(victim, join(stateDir, 'account.json'));

    saveAccount(DATA);

    expect(lstatSync(join(stateDir, 'account.json')).isSymbolicLink()).toBe(
      false,
    );
    expect(readFileSync(victim, 'utf-8')).toBe('not the token');
    expect(loadAccount()).toEqual(DATA);
  });

  // 【補足】5 回保存し、rename の第 1 引数（一時ファイルのパス）が毎回異なることを確認する（名前の推測不能性）。
  it('uses a different temp path on every save', () => {
    const paths = new Set<string>();
    for (let i = 0; i < 5; i++) {
      saveAccount(DATA);
      paths.add(String(vi.mocked(renameSync).mock.calls.at(-1)?.[0]));
    }
    expect(paths.size).toBe(5);
  });

  it('leaves no tmp file behind on success', () => {
    saveAccount(DATA);
    expect(tmpFiles()).toEqual([]);
  });

  it('removes the tmp file and re-throws when the rename fails', () => {
    // The rename is one of the two steps that can fail with the temp file
    // already on disk, so it exercises the cleanup path.
    //
    // 日本語
    // rename は「一時ファイルが既にディスク上にある状態で失敗しうる 2 つの手順」の 1 つなので、
    // 後始末（cleanup）の経路を実際に通すことになる。
    // 【補足】EXDEV（別デバイス間の rename 不可）を模して 1 回だけ例外を投げさせる。
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error('EXDEV: cross-device link not permitted');
    });

    expect(() => saveAccount(DATA)).toThrow('EXDEV');
    expect(tmpFiles()).toEqual([]);
  });

  it('removes the partial tmp file and re-throws when the write fails', () => {
    // A real ENOSPC fails partway: the file exists, holding a truncated token.
    // A mock that throws before creating anything makes the cleanup assertion
    // below vacuous — it would pass with no cleanup code at all.
    //
    // 日本語
    // 実際の ENOSPC（ディスク容量不足）は途中で失敗する: ファイルは作られ、途中までのトークンが書かれている。
    // 何も作らずに例外を投げるモックだと、下の後始末の検証が空振り（vacuous）になる ——
    // 後始末のコードが全く無くても通ってしまう。
    // 【補足】そのため、モック内で途中までの内容を実際に書き込んでから例外を投げている。
    vi.mocked(writeFileSync).mockImplementationOnce((path) => {
      appendFileSync(path as string, `{"token":"${DATA.token.slice(0, 8)}`);
      throw new Error('ENOSPC: no space left on device');
    });

    expect(() => saveAccount(DATA)).toThrow('ENOSPC');
    expect(tmpFiles()).toEqual([]);
    expect(existsSync(join(stateDir, 'account.json'))).toBe(false);
  });

  it('replaces the previous account rather than appending', () => {
    saveAccount(DATA);
    const next: AccountData = { ...DATA, token: 'rotated', userId: 'user-2' };
    saveAccount(next);

    expect(loadAccount()).toEqual(next);
    expect(() =>
      JSON.parse(readFileSync(join(stateDir, 'account.json'), 'utf-8')),
    ).not.toThrow();
  });
});

// 【補足】loadAccount は未保存・壊れた JSON のどちらでも例外を投げず null を返す（呼び出し側は「未ログイン」として扱える）。
describe('loadAccount', () => {
  it('returns null when no account is stored', () => {
    expect(loadAccount()).toBeNull();
  });

  it('returns null for a corrupt file rather than throwing', () => {
    writeFileSync(join(stateDir, 'account.json'), 'not json', 'utf-8');
    expect(loadAccount()).toBeNull();
  });
});

describe('clearAccount', () => {
  it('removes a stored account', () => {
    saveAccount(DATA);
    clearAccount();
    expect(loadAccount()).toBeNull();
    expect(existsSync(join(stateDir, 'account.json'))).toBe(false);
  });

  it('sweeps a temp file orphaned by a killed save', () => {
    // A hard kill between the write and the rename leaves a live token in a
    // temp file whose name is never reused, so nothing else would ever remove
    // it. Logging out has to, or the credential outlives its own revocation.
    //
    // 日本語
    // 書き込みと rename の間で強制終了されると、二度と再利用されない名前の一時ファイルに有効なトークンが残り、
    // 他の何もそれを消さない。ログアウト時に消さなければ、認証情報が失効（ログアウト）後も残り続けてしまう。
    saveAccount(DATA);
    writeFileSync(
      join(stateDir, 'account.json.a1b2c3d4e5f6.tmp'),
      JSON.stringify(DATA),
      'utf-8',
    );
    expect(tmpFiles()).toHaveLength(1);

    clearAccount();

    expect(tmpFiles()).toEqual([]);
    expect(existsSync(join(stateDir, 'account.json'))).toBe(false);
  });

  it('leaves unrelated files in the state dir alone', () => {
    // `monitor.ts` keeps cursor.txt in this same directory.
    // `monitor.ts` は同じディレクトリに cursor.txt（受信位置）を置いているので、ログアウトで消してはいけない。
    const cursor = join(stateDir, 'cursor.txt');
    writeFileSync(cursor, '42', 'utf-8');
    saveAccount(DATA);

    clearAccount();

    expect(readFileSync(cursor, 'utf-8')).toBe('42');
  });

  it('is a no-op when nothing is stored', () => {
    expect(() => clearAccount()).not.toThrow();
  });
});
