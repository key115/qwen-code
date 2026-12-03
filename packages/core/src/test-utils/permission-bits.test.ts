/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permission-bits.ts の arePermissionBitsEnforced() のテスト。
// 偽の fs（probeFs()）を注入して readdir/writeFile/chmod/mkdtemp/rm の各段階でわざとエラーを起こし、
//  - 「EACCES で両方拒否されたときだけ true」という判定ルール
//  - 判定不能時の stderr への警告（書式、GitHub Actions 用の ::warning:: 接頭辞）
//  - どんな異常値が投げられても例外を外へ漏らさず false を返すこと
//  - 後片付け（プローブ用ディレクトリの削除）
// を検証する。この関数が誤るとパーミッション依存のテストが黙ってスキップされたり誤って失敗したりするため、細かく確認している。
// 各 it は Windows では skipIf でスキップする（chmod の意味が異なるため）。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import { arePermissionBitsEnforced } from './permission-bits.js';

/** The real filesystem, with each call the probe makes open to a fault. （本物のファイルシステム。ただしプローブが行う各呼び出しに障害を注入できる） */
// 【補足】各関数は既定では本物の fs に委譲する vi.fn()。テストでは mockImplementationOnce で 1 回だけエラーを起こす。
function probeFs() {
  return {
    mkdtempSync: vi.fn((prefix: string) => fs.mkdtempSync(prefix)),
    chmodSync: vi.fn((file: string, mode: number) => fs.chmodSync(file, mode)),
    readdirSync: vi.fn((file: string): unknown => fs.readdirSync(file)),
    writeFileSync: vi.fn((file: string, data: string) =>
      fs.writeFileSync(file, data),
    ),
    rmSync: vi.fn(
      (file: string, options: { recursive: boolean; force: boolean }) =>
        fs.rmSync(file, options),
    ),
  };
}

// 【補足】指定した errno コード（と syscall 名）を持つエラーを投げる関数を作る。例: refusal('EACCES')。
// 戻り値の型 `() => never` は「必ず例外を投げて正常に返らない関数」を表す。
function refusal(code: string, syscall?: string): () => never {
  return () => {
    throw Object.assign(new Error(code), { code, syscall });
  };
}

describe('arePermissionBitsEnforced', () => {
  const initialTmpdir = process.env['TMPDIR'];
  let tmp: string;
  let stderr: MockInstance<typeof process.stderr.write>;
  let probe: ReturnType<typeof probeFs>;

  // 【補足】各テストごとに専用の一時ディレクトリを作り、TMPDIR をそこへ向ける（os.tmpdir() は TMPDIR を参照する）。
  // これでプローブが作るディレクトリの場所を把握でき、後片付けを expectProbeCleanedUp() で確認できる。
  // stderr.write はスパイで置き換えて出力を捕捉し、実際の端末には出さない。
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-bits-test-'));
    process.env['TMPDIR'] = tmp;
    // The diagnostic's shape depends on it, and CI sets it.
    // 診断メッセージの形はこの環境変数に左右され、CI では設定されているので、ここで空にしておく。
    vi.stubEnv('GITHUB_ACTIONS', '');
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    probe = probeFs();
  });

  afterEach(() => {
    stderr.mockRestore();
    vi.unstubAllEnvs();
    if (initialTmpdir === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = initialTmpdir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** What the probe wrote to stderr about an inconclusive measurement. （判定不能について、プローブが stderr に書いた行） */
  function diagnostics(): string[] {
    return stderr.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => /^(::warning::)?\[permission-bits\]/.test(line));
  }

  /** The probe was made in os.tmpdir() and is gone again. （プローブ用ディレクトリが os.tmpdir() に作られ、その後削除されていること） */
  function expectProbeCleanedUp(): void {
    const dir = String(probe.chmodSync.mock.calls[0]?.[0]);
    expect(dir.startsWith(path.join(tmp, 'qwen-permission-probe-'))).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
  }

  // 【補足】読み取りと書き込みの両方が EACCES なら true。正常な判定なので警告は出ない。
  it.skipIf(process.platform === 'win32')(
    'answers true only when listing and writing are both refused',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      expect(arePermissionBitsEnforced(probe)).toBe(true);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([]);
    },
  );

  // 【補足】一覧が取れてしまう（root 等）なら false。
  it.skipIf(process.platform === 'win32')(
    'answers false when the directory can still be listed',
    () => {
      probe.readdirSync.mockImplementationOnce(() => []);
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      // Bits that do not bind are an answer, not a failed measurement.
      // ビットが効かないのは「答え」であって、計測の失敗ではない（なので警告は出ない）。
      expect(diagnostics()).toEqual([]);
    },
  );

  // 【補足】片方（書き込み）だけ通る場合も false。両方の拒否を必須にしていることの確認。
  it.skipIf(process.platform === 'win32')(
    'answers false when listing is refused but writing is not',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(() => undefined);
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([]);
    },
  );

  // 【補足】EPERM など EACCES 以外のエラーは判定不能扱い: false を返し、原因付きの警告を出す。
  it.skipIf(process.platform === 'win32')(
    'answers false for a refusal other than EACCES',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EPERM'));
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([
        expect.stringContaining('probe inconclusive (EPERM)'),
      ]);
    },
  );

  // 【補足】ファイルディスクリプタ枯渇（EMFILE）でも黙らず、「EMFILE in scandir」と依頼元のテストファイル名を出力することを確認。
  it.skipIf(process.platform === 'win32')(
    'names a measurement lost to fd exhaustion instead of skipping silently',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EMFILE', 'scandir'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([
        expect.stringMatching(
          /probe inconclusive \(EMFILE in scandir\) for .+permission-bits\.test\.ts;/,
        ),
      ]);
    },
  );

  // 【補足】一時ディレクトリが作れない（ENOSPC）場合: 例外を投げず false、chmod は呼ばれず、警告が 1 行で出ることを確認。
  it.skipIf(process.platform === 'win32')(
    'names a temp directory that cannot hold the probe, without throwing',
    () => {
      probe.mkdtempSync.mockImplementationOnce(refusal('ENOSPC'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expect(probe.chmodSync).not.toHaveBeenCalled();
      expect(fs.readdirSync(tmp)).toEqual([]);
      // One whole line, with no workflow command outside GitHub Actions.
      // 改行で終わる完全な 1 行で、GitHub Actions 外ではワークフローコマンドが付かないこと。
      expect(diagnostics()).toEqual([
        expect.stringMatching(
          /^\[permission-bits\] probe inconclusive \(ENOSPC\)[^\n]*\n$/,
        ),
      ]);
    },
  );

  // 【補足】GITHUB_ACTIONS=true のとき、行頭に '::warning::' が付くことを確認（CI のチェック画面に注釈として出る）。
  it.skipIf(process.platform === 'win32')(
    'opens the line with a warning command under GitHub Actions',
    () => {
      vi.stubEnv('GITHUB_ACTIONS', 'true');
      probe.mkdtempSync.mockImplementationOnce(refusal('ENOSPC'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      // A workflow command counts only at the start of a line.
      // ワークフローコマンドは行頭にあるときだけ有効なので、正規表現の ^ で行頭を確認している。
      expect(diagnostics()).toEqual([
        expect.stringMatching(
          /^::warning::\[permission-bits\] probe inconclusive \(ENOSPC\)[^\n]*\n$/,
        ),
      ]);
    },
  );

  // 【補足】chmod 自体が拒否された場合も例外を漏らさず false と警告。後片付けも行われること。
  it.skipIf(process.platform === 'win32')(
    'answers false, without throwing, when the directory refuses chmod',
    () => {
      probe.chmodSync.mockImplementationOnce(refusal('EPERM'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([
        expect.stringContaining('probe inconclusive (EPERM)'),
      ]);
    },
  );

  // 【補足】注入なしの本物の fs で、プローブの答えが「実際に chmod 000 のディレクトリを読めるか」と一致することを確認する統合的なテスト。
  it.skipIf(process.platform === 'win32')(
    'agrees with whether a mode-000 directory refuses this process',
    () => {
      const dir = fs.mkdtempSync(path.join(tmp, 'locked-'));
      fs.chmodSync(dir, 0o000);
      let refused = false;
      try {
        fs.readdirSync(dir);
      } catch (error) {
        refused = (error as NodeJS.ErrnoException).code === 'EACCES';
      } finally {
        fs.chmodSync(dir, 0o700);
        fs.rmSync(dir, { recursive: true, force: true });
      }
      expect(arePermissionBitsEnforced()).toBe(refused);
      expect(diagnostics()).toEqual([]);
    },
  );

  // 【補足】文字列化すらできない奇妙な値が投げられても、例外を漏らさないことを確認。
  it.skipIf(process.platform === 'win32')(
    'answers false, without throwing, for a value its diagnostic cannot print',
    () => {
      // Thrown where only the diagnostic's own guard stands between it and
      // a failed test file.
      // 診断処理自身のガード（attempt()）だけが、テストファイルの失敗を防いでいる箇所で投げる。
      // 【補足】プロトタイプを持たず、code がシンボルのオブジェクトは String() 変換すら失敗するため、'an unprintable value' になる。
      probe.chmodSync.mockImplementationOnce(() => {
        throw Object.assign(Object.create(null), { code: Symbol('odd') });
      });
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([
        expect.stringContaining('probe inconclusive (an unprintable value)'),
      ]);
    },
  );

  // 【補足】code が文字列でない（errno でない）エラーは、メッセージ（'Error: odd'）で原因を表示する。
  it.skipIf(process.platform === 'win32')(
    'prints an error whose code is not an errno by its message',
    () => {
      probe.readdirSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('odd'), { code: Symbol('odd') });
      });
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expect(diagnostics()).toEqual([
        expect.stringContaining('probe inconclusive (Error: odd)'),
      ]);
    },
  );

  // 【補足】syscall プロパティの読み取りが例外を投げても、errno（EPERM）だけは表示できること。
  it.skipIf(process.platform === 'win32')(
    'still names the errno when its syscall cannot be read',
    () => {
      probe.readdirSync.mockImplementationOnce(() => {
        const error = Object.assign(new Error('EPERM'), { code: 'EPERM' });
        Object.defineProperty(error, 'syscall', {
          get() {
            throw new Error('no syscall');
          },
        });
        throw error;
      });
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expect(diagnostics()).toEqual([
        expect.stringContaining('probe inconclusive (EPERM)'),
      ]);
    },
  );

  // 【補足】stderr への書き込み自体が失敗（EPIPE）しても、診断処理が例外を漏らさないこと。
  it.skipIf(process.platform === 'win32')(
    'answers false, without throwing, when stderr itself refuses the line',
    () => {
      stderr.mockImplementationOnce(() => {
        throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
      });
      // The outer catch reports here, so nothing else stands between the
      // throwing write and the test file.
      // ここでは外側の catch が報告するので、例外を投げる書き込みとテストファイルの間には他に何も挟まらない
      // （inconclusive() 内の try/catch だけが頼り）。
      probe.mkdtempSync.mockImplementationOnce(refusal('ENOSPC'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );

  // 【補足】後片付けの rmSync が失敗（EBUSY）しても、判定結果 true はそのまま返ること。
  it.skipIf(process.platform === 'win32')(
    'answers, without throwing, when the probe cannot be removed',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      probe.rmSync.mockImplementationOnce(refusal('EBUSY'));
      expect(arePermissionBitsEnforced(probe)).toBe(true);
      expect(diagnostics()).toEqual([]);
    },
  );

  // 【補足】1 回目の chmod（000 にする）は本物どおり、2 回目（700 に戻す）だけ失敗させても、判定結果が返ること。
  it.skipIf(process.platform === 'win32')(
    'answers, without throwing, when the probe mode cannot be restored',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      probe.chmodSync
        .mockImplementationOnce((file: string, mode: number) =>
          fs.chmodSync(file, mode),
        )
        .mockImplementationOnce(refusal('EPERM'));
      try {
        expect(arePermissionBitsEnforced(probe)).toBe(true);
        expect(diagnostics()).toEqual([]);
      } finally {
        // Newer Node versions cannot remove a mode-000 directory, so open
        // whatever the probe left behind before afterEach clears tmp.
        // 新しい Node はモード 000 のディレクトリを削除できないので、afterEach が tmp を消す前に、
        // プローブが残したものの権限を開けておく。
        const dir = probe.chmodSync.mock.calls[0]?.[0];
        if (dir !== undefined && fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
      }
    },
  );

  // 【補足】process.platform を一時的に 'win32' に書き換え、Windows では何も試さず false を返すことを確認。
  // platform は読み取り専用プロパティなので Object.defineProperty で上書きし、finally で元のディスクリプタに戻す。
  it('answers false on Windows without probing', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(arePermissionBitsEnforced(probe)).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(probe.chmodSync).not.toHaveBeenCalled();
    expect(diagnostics()).toEqual([]);
  });
});
