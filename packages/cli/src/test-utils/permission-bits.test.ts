/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

// 【補足】このファイルの役割: permission-bits.ts の arePermissionBitsEnforced() を検証する。
// 本物の fs を包んだ差し替え可能な fs（probeFs）を引数で渡し、各呼び出しに好きな失敗（EACCES、EPERM、
// ENOSPC など）を注入して、(1) 判定結果、(2) 一時ディレクトリが必ず片付くこと、(3) 判定不能時に
// stderr へ出す診断メッセージの形式、(4) どんな異常でも例外を投げないこと、を確認する。
// プローブが誤ると、権限依存のテストが黙ってスキップされたり、逆に root 環境で失敗したりする。

/** The real filesystem, with each call the probe makes open to a fault. （本物のファイルシステム。ただしプローブが行う各呼び出しに障害を注入できる） */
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

// 【補足】指定した errno コード（と syscall 名）付きのエラーを投げる関数を作る。mockImplementationOnce に渡して使う。
// 戻り値型 `never` は「決して正常に戻らない」ことを表す TypeScript の型。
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

  // 【補足】各テストで専用の一時ディレクトリを作り、TMPDIR をそこへ向ける。os.tmpdir() は TMPDIR を見るので、
  // プローブはこの中にディレクトリを作る。テスト後に中身が空かを調べれば後片付けを検証できる。
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-bits-test-'));
    process.env['TMPDIR'] = tmp;
    // The diagnostic's shape depends on it, and CI sets it.
    // 診断メッセージの形式はこの環境変数で変わり、CI ではこれが設定されているため、空にして揃える。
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

  /** What the probe wrote to stderr about an inconclusive measurement. （プローブが判定不能について stderr に書いた行） */
  function diagnostics(): string[] {
    return stderr.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => /^(::warning::)?\[permission-bits\]/.test(line));
  }

  /** The probe was made in os.tmpdir() and is gone again. （プローブ用ディレクトリが os.tmpdir() に作られ、その後消えていること） */
  function expectProbeCleanedUp(): void {
    const dir = String(probe.chmodSync.mock.calls[0]?.[0]);
    expect(dir.startsWith(path.join(tmp, 'qwen-permission-probe-'))).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
  }

  it.skipIf(process.platform === 'win32')(
    // 【補足】一覧取得と書き込みの両方が EACCES で拒否されたときだけ true（権限ビットが効く）になる。
    'answers true only when listing and writing are both refused',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      expect(arePermissionBitsEnforced(probe)).toBe(true);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】権限 000 でも一覧取得できてしまう（root 等）なら false。
    'answers false when the directory can still be listed',
    () => {
      probe.readdirSync.mockImplementationOnce(() => []);
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      // Bits that do not bind are an answer, not a failed measurement.
      // 権限ビットが効かないのは「答え」であって、測定の失敗ではない（だから診断は出さない）。
      expect(diagnostics()).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】片方だけ拒否される中途半端な状態も false（両方拒否が条件）。
    'answers false when listing is refused but writing is not',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(() => undefined);
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expectProbeCleanedUp();
      expect(diagnostics()).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】EACCES 以外（EPERM）での失敗は判定不能として false にし、診断を出す。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】ファイルディスクリプタ枯渇（EMFILE）でも黙らず、原因の syscall と問い合わせ元のテストファイル名を出す。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】一時ディレクトリが作れない（ENOSPC: 容量不足）場合も例外を投げずに false を返し、診断を出す。
    'names a temp directory that cannot hold the probe, without throwing',
    () => {
      probe.mkdtempSync.mockImplementationOnce(refusal('ENOSPC'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expect(probe.chmodSync).not.toHaveBeenCalled();
      expect(fs.readdirSync(tmp)).toEqual([]);
      // One whole line, with no workflow command outside GitHub Actions.
      // 改行で終わる 1 行全体であり、GitHub Actions 外ではワークフローコマンド（::warning::）が付かないこと。
      expect(diagnostics()).toEqual([
        expect.stringMatching(
          /^\[permission-bits\] probe inconclusive \(ENOSPC\)[^\n]*\n$/,
        ),
      ]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】GITHUB_ACTIONS=true のとき、診断行の先頭に ::warning:: が付く（チェック画面に警告として表示される）。
    'opens the line with a warning command under GitHub Actions',
    () => {
      vi.stubEnv('GITHUB_ACTIONS', 'true');
      probe.mkdtempSync.mockImplementationOnce(refusal('ENOSPC'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      // A workflow command counts only at the start of a line.
      // ワークフローコマンドは行頭にあるときだけ有効なので、行頭一致で検証する。
      expect(diagnostics()).toEqual([
        expect.stringMatching(
          /^::warning::\[permission-bits\] probe inconclusive \(ENOSPC\)[^\n]*\n$/,
        ),
      ]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】chmod 自体が拒否された場合も例外を投げずに false を返し、後片付けもされる。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】モックを使わず本物の fs で、実際のカーネルの挙動と判定結果が一致することを確認する。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】文字列化すらできない値が投げられても、例外を漏らさず「an unprintable value」と出力する。
    'answers false, without throwing, for a value its diagnostic cannot print',
    () => {
      // Thrown where only the diagnostic's own guard stands between it and
      // a failed test file.
      // 診断処理自身の防御（attempt()）だけが、テストファイルの失敗を防いでいる場所で投げる。
      // 【補足】プロトタイプを持たないオブジェクトは String() で変換できず例外になる。それでも落ちないことを確認する。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】code が文字列でない（errno ではない）エラーは、メッセージ（Error: odd）で表示する。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】syscall の getter が例外を投げても、errno（EPERM）だけは出力できる。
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

  it.skipIf(process.platform === 'win32')(
    // 【補足】stderr への書き込み自体が失敗（EPIPE）しても、例外を投げずに false を返す。
    'answers false, without throwing, when stderr itself refuses the line',
    () => {
      stderr.mockImplementationOnce(() => {
        throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
      });
      // The outer catch reports here, so nothing else stands between the
      // throwing write and the test file.
      // ここでは外側の catch が報告するので、例外を投げる書き込みとテストファイルの間には他に何も無い。
      probe.mkdtempSync.mockImplementationOnce(refusal('ENOSPC'));
      expect(arePermissionBitsEnforced(probe)).toBe(false);
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】後片付けの削除が失敗（EBUSY）しても、判定結果は正しく返る。
    'answers, without throwing, when the probe cannot be removed',
    () => {
      probe.readdirSync.mockImplementationOnce(refusal('EACCES'));
      probe.writeFileSync.mockImplementationOnce(refusal('EACCES'));
      probe.rmSync.mockImplementationOnce(refusal('EBUSY'));
      expect(arePermissionBitsEnforced(probe)).toBe(true);
      expect(diagnostics()).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】2 回目の chmod（権限を戻す処理）が失敗しても、判定結果は正しく返る。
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
        // 新しい Node は権限 000 のディレクトリを削除できないので、afterEach が tmp を消す前に、
        // プローブが残したものの権限を開けておく。
        const dir = probe.chmodSync.mock.calls[0]?.[0];
        if (dir !== undefined && fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
      }
    },
  );

  // 【補足】process.platform を一時的に 'win32' に書き換え、Windows では試行せず即 false を返すことを確認する。
  // Object.defineProperty を使うのは、platform が通常の代入では書き換えられない読み取り専用プロパティだから。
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
