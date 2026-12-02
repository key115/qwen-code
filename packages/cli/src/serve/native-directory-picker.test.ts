/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: native-directory-picker.ts のユニットテスト。
// - pickNativeDirectory(): OS ごとのダイアログ起動コマンド（osascript / powershell.exe / zenity）の
//   呼び出し方と、成功・キャンセル・失敗（NativeDirectoryPickerUnavailableError）の判定を検証する。
// - isNativeDirectoryPickerAvailable(): 起動時プローブ（/capabilities の機能判定）が GUI を出せない
//   環境で false を返すことを検証する。
// 実際のダイアログは開けないため、child_process.execFile をモックし、process.platform を差し替える。
// 本体の呼び出し元: routes/workspace-management.ts（ピッカー起動）、run-qwen-serve.ts / server.ts（可用性）。
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// 【補足】vi.hoisted() は vi.mock() のファクトリ（モジュール読み込み時に実行される）より先に
// 評価されるので、ファクトリ内からこのモック関数を参照できる。
const { execFileAsyncMock } = vi.hoisted(() => ({
  execFileAsyncMock: vi.fn(),
}));

// 【補足】本体は promisify(execFile) を使う。Node の promisify は関数に
// Symbol.for('nodejs.util.promisify.custom') プロパティがあればそれを Promise 版として返すため、
// ダミーの execFile にそのシンボルで execFileAsyncMock を付けておくと、本体の execFileAsync が
// そのままモックになる（stdout を返す Promise を自由に組み立てられる）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = Object.assign(() => {}, {
    [Symbol.for('nodejs.util.promisify.custom')]: execFileAsyncMock,
  });
  return {
    ...actual,
    execFile,
    default: { ...actual, execFile },
  };
});

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済みの child_process を
// 本体モジュールに読み込ませる。
const {
  pickNativeDirectory,
  isNativeDirectoryPickerAvailable,
  NativeDirectoryPickerUnavailableError,
} = await import('./native-directory-picker.js');

// 【補足】isNativeDirectoryPickerAvailable() の PATH 探索用フィクスチャ（一時ディレクトリ）:
// - zenityDir: 実行可能な zenity スクリプトがある（利用可能）
// - emptyDir: zenity が無い
// - nonExecutableZenityDir: zenity はあるが実行ビットが無い（0o644）
// - zenityDirectoryEntryDir: zenity という名前の「ディレクトリ」がある（実行ファイル扱いしてはならない）
const zenityDir = mkdtempSync(join(tmpdir(), 'picker-zenity-'));
writeFileSync(join(zenityDir, 'zenity'), '#!/bin/sh\nexit 0\n');
chmodSync(join(zenityDir, 'zenity'), 0o755);
const emptyDir = mkdtempSync(join(tmpdir(), 'picker-empty-'));
const nonExecutableZenityDir = mkdtempSync(join(tmpdir(), 'picker-nonexec-'));
writeFileSync(join(nonExecutableZenityDir, 'zenity'), '#!/bin/sh\nexit 0\n');
chmodSync(join(nonExecutableZenityDir, 'zenity'), 0o644);
const zenityDirectoryEntryDir = mkdtempSync(join(tmpdir(), 'picker-subdir-'));
mkdirSync(join(zenityDirectoryEntryDir, 'zenity'));

// A `:<n>` DISPLAY is served by a local X server over `/tmp/.X11-unix/X<n>`,
// and the probe only advertises the picker when that socket exists. The
// positive arms need a real socket path, so the fixture puts one there; the
// display numbers are high enough to stay clear of any server the host
// actually runs, and each arm re-asserts the socket state it depends on.
//
// 日本語
// `:<n>` 形式の DISPLAY はローカル X サーバーが `/tmp/.X11-unix/X<n>` で提供し、プローブはその
// ソケットが存在するときだけピッカーを利用可能と宣言する。肯定側のケースには実在するソケットパスが
// 必要なのでフィクスチャがそこに作る。ディスプレイ番号はホストで実際に動くサーバーと衝突しないよう
// 大きめにしてあり、各ケースは自分が前提とするソケットの状態を改めてアサートする。
const X11_SOCKET_DIR = '/tmp/.X11-unix';
const REACHABLE_DISPLAY = ':97';
const REACHABLE_SOCKET = join(X11_SOCKET_DIR, 'X97');
const UNREACHABLE_DISPLAY = ':96';
const UNREACHABLE_SOCKET = join(X11_SOCKET_DIR, 'X96');
let createdX11SocketDir = false;

// 【補足】process.platform のゲッターをスパイして OS を偽装する。ファイルシステムは実ホストのまま
// である点に注意（後述の Windows でのスキップ理由）。afterEach の restoreAllMocks で元に戻る。
function setPlatform(platform: NodeJS.Platform) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
}

// 【補足】execFile が reject するときの Error を模擬する。本体は error.code（終了コード）・
// error.stderr・error.killed（タイムアウト/中断で kill されたか）を見て分岐するため、それらを付与する。
function pickerError(fields: {
  code?: number;
  stderr?: string;
  killed?: boolean;
}): Error {
  return Object.assign(new Error('picker failed'), fields);
}

beforeEach(() => {
  execFileAsyncMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】pickNativeDirectory() の OS 別挙動。共通の判定ルール:
// - 成功時は stdout をトリムしたパス、空なら undefined（選択なし）
// - ユーザーによるキャンセル（macOS の -128、zenity の終了コード 1、タイムアウト kill）は undefined
// - それ以外の失敗・未対応 OS は NativeDirectoryPickerUnavailableError（クライアントは機能なしと扱う）
// - タイムアウトは 5 分（300_000ms）固定で、AbortSignal が渡されればそのまま子プロセスへ転送する
describe('pickNativeDirectory', () => {
  // 【補足】macOS では osascript を起動し、末尾改行付きの stdout をトリムして返すこと。
  it('returns the trimmed path on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockResolvedValue({ stdout: '/Users/me/code\n' });

    await expect(pickNativeDirectory()).resolves.toBe('/Users/me/code');
    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'osascript',
      expect.any(Array),
      { timeout: 300_000 },
    );
  });

  // 【補足】AppleScript のエラー番号 -128 は「ユーザーがキャンセルした」を意味するので、
  // エラーではなく「選択なし」（undefined）として扱うこと。次のテストは英語メッセージ版。
  it('treats an AppleScript (-128) cancellation as no selection on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockRejectedValue(pickerError({ stderr: '(-128)' }));

    await expect(pickNativeDirectory()).resolves.toBeUndefined();
  });

  it('treats a "User canceled" cancellation as no selection on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockRejectedValue(
      pickerError({ stderr: 'User canceled. (-128)' }),
    );

    await expect(pickNativeDirectory()).resolves.toBeUndefined();
  });

  // 【補足】キャンセル以外の失敗は「利用不可」例外にすること（ルート側がエラー応答に変換する）。
  it('throws unavailable for a non-cancel failure on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockRejectedValue(pickerError({ stderr: 'boom' }));

    await expect(pickNativeDirectory()).rejects.toBeInstanceOf(
      NativeDirectoryPickerUnavailableError,
    );
  });

  it('returns the selected path on Windows', async () => {
    setPlatform('win32');
    execFileAsyncMock.mockResolvedValue({ stdout: 'C:\\code' });

    await expect(pickNativeDirectory()).resolves.toBe('C:\\code');
    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'powershell.exe',
      expect.any(Array),
      { timeout: 300_000 },
    );
  });

  // 【補足】PowerShell の既定出力エンコーディングはコードページ依存のため、日本語などを含むパスが
  // 文字化けしないよう、スクリプト（引数配列の最後の要素）が UTF-8 出力を設定していることを確認する。
  it('sets UTF-8 output encoding in the PowerShell script', async () => {
    setPlatform('win32');
    execFileAsyncMock.mockResolvedValue({ stdout: 'C:\\code' });

    await pickNativeDirectory();

    const args = execFileAsyncMock.mock.calls[0][1] as string[];
    const script = args[args.length - 1];
    expect(script).toContain(
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    );
  });

  // 【補足】Windows のスクリプトは OK 時だけパスを出力するので、空白のみの stdout は「閉じられた」扱い。
  it('returns undefined when the Windows dialog is dismissed', async () => {
    setPlatform('win32');
    execFileAsyncMock.mockResolvedValue({ stdout: '   ' });

    await expect(pickNativeDirectory()).resolves.toBeUndefined();
  });

  it('returns the trimmed path on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockResolvedValue({ stdout: '/home/me/code\n' });

    await expect(pickNativeDirectory()).resolves.toBe('/home/me/code');
    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'zenity',
      expect.any(Array),
      {
        timeout: 300_000,
      },
    );
  });

  // 【補足】zenity はキャンセル時に終了コード 1 を返す。ただしディスプレイ接続失敗も終了コード 1
  // なので、次の 2 テストで stderr の文言（zenity 3 / zenity 4 の両方）により区別することを検証する。
  it('treats zenity exit code 1 as a cancel on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockRejectedValue(pickerError({ code: 1, stderr: '' }));

    await expect(pickNativeDirectory()).resolves.toBeUndefined();
  });

  it('treats a headless "cannot open display" failure as unavailable on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockRejectedValue(
      pickerError({
        code: 1,
        stderr: 'Gtk-WARNING **: cannot open display:',
      }),
    );

    await expect(pickNativeDirectory()).rejects.toBeInstanceOf(
      NativeDirectoryPickerUnavailableError,
    );
  });

  it('treats a zenity 4 "Failed to open display" failure as unavailable on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockRejectedValue(
      pickerError({
        code: 1,
        stderr: '(zenity:167685): Gtk-WARNING **: Failed to open display',
      }),
    );

    await expect(pickNativeDirectory()).rejects.toBeInstanceOf(
      NativeDirectoryPickerUnavailableError,
    );
  });

  // 【補足】終了コード 127（コマンドが見つからない等）はキャンセルではなく利用不可。
  it('throws unavailable for a non-cancel zenity failure on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockRejectedValue(pickerError({ code: 127 }));

    await expect(pickNativeDirectory()).rejects.toBeInstanceOf(
      NativeDirectoryPickerUnavailableError,
    );
  });

  // 【補足】killed=true（タイムアウトや AbortSignal による強制終了）は OS を問わずキャンセル扱い。
  it('treats a timeout kill as a cancel on any platform', async () => {
    setPlatform('win32');
    execFileAsyncMock.mockRejectedValue(pickerError({ killed: true }));

    await expect(pickNativeDirectory()).resolves.toBeUndefined();
  });

  // 【補足】未対応 OS（aix）では子プロセスを一切起動せずに利用不可例外を投げること。
  it('throws unavailable on an unsupported platform', async () => {
    setPlatform('aix');

    await expect(pickNativeDirectory()).rejects.toBeInstanceOf(
      NativeDirectoryPickerUnavailableError,
    );
    expect(execFileAsyncMock).not.toHaveBeenCalled();
  });

  // 【補足】HTTP 要求が中断されたときにダイアログも閉じられるよう、AbortSignal が execFile の
  // オプションへ転送されること。
  it('forwards the abort signal to the child process', async () => {
    setPlatform('darwin');
    const controller = new AbortController();
    execFileAsyncMock.mockResolvedValue({ stdout: '/tmp\n' });

    await pickNativeDirectory(controller.signal);

    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'osascript',
      expect.any(Array),
      { timeout: 300_000, signal: controller.signal },
    );
  });
});

// 【補足】起動時プローブ isNativeDirectoryPickerAvailable(env, macOsSessionUids) の検証。
// 環境変数と macOS の uid は引数で注入できるので、実ホストの状態に依存せず判定ロジックを確かめられる。
describe('isNativeDirectoryPickerAvailable', () => {
  // 【補足】X11 ソケットの肯定ケース用に /tmp/.X11-unix/X97 を用意する。ディレクトリを自分で作った
  // ときだけ afterAll で片付ける（ホストの既存 X 環境を壊さないため）。
  beforeAll(() => {
    createdX11SocketDir = !existsSync(X11_SOCKET_DIR);
    mkdirSync(X11_SOCKET_DIR, { recursive: true });
    // A real X server puts a socket here; the probe only tests existence, so
    // an empty file stands in for it.
    // 本物の X サーバーはここにソケットを置く。プローブは存在しか調べないので、空ファイルで代用する。
    writeFileSync(REACHABLE_SOCKET, '');
  });

  afterAll(() => {
    rmSync(REACHABLE_SOCKET, { force: true });
    if (createdX11SocketDir) {
      // Only the directory this file created is removed, and only if nothing
      // else has since appeared in it.
      // このファイルが作ったディレクトリだけを、しかもその後に何も置かれていない場合に限って削除する
      // （rmdirSync は空でないディレクトリでは失敗する）。
      try {
        rmdirSync(X11_SOCKET_DIR);
      } catch {
        // left in place on purpose
        // 意図的にそのまま残す
      }
    }
  });

  // 【補足】macOS: root（uid 0）は不可、プロセス uid とコンソール所有者 uid が一致すれば可、
  // SSH 経由（SSH_CONNECTION）なら不可。Windows: SESSIONNAME が無い・'Services' なら不可、'Console' なら可。
  // いずれも「GUI セッションがある」という積極的な証拠が必要であることを検証する。
  it('requires positive graphical-session evidence on macOS and Windows', () => {
    setPlatform('darwin');
    expect(
      isNativeDirectoryPickerAvailable({}, { processUid: 0, consoleUid: 501 }),
    ).toBe(false);
    expect(
      isNativeDirectoryPickerAvailable(
        {},
        { processUid: 501, consoleUid: 501 },
      ),
    ).toBe(true);
    expect(
      isNativeDirectoryPickerAvailable(
        { SSH_CONNECTION: 'remote' },
        { processUid: 501, consoleUid: 501 },
      ),
    ).toBe(false);
    setPlatform('win32');
    expect(isNativeDirectoryPickerAvailable({})).toBe(false);
    expect(isNativeDirectoryPickerAvailable({ SESSIONNAME: 'Console' })).toBe(
      true,
    );
    expect(isNativeDirectoryPickerAvailable({ SESSIONNAME: 'Services' })).toBe(
      false,
    );
  });

  it('is unavailable on unsupported platforms', () => {
    setPlatform('aix');
    expect(
      isNativeDirectoryPickerAvailable({ DISPLAY: ':0', PATH: zenityDir }),
    ).toBe(false);
  });

  // 【補足】Linux では DISPLAY も WAYLAND_DISPLAY も無ければ zenity があっても不可。
  it('requires a display on Linux', () => {
    setPlatform('linux');
    expect(isNativeDirectoryPickerAvailable({ PATH: zenityDir })).toBe(false);
  });

  // 【補足】PATH 上に実行可能な zenity があるかで結果が変わること。Wayland セッション
  // （WAYLAND_DISPLAY のみ）は X11 ソケット検査の対象外なので zenity があれば可。
  it('requires an executable zenity on PATH on Linux', () => {
    setPlatform('linux');
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: REACHABLE_DISPLAY,
        PATH: emptyDir,
      }),
    ).toBe(false);
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: REACHABLE_DISPLAY,
        PATH: zenityDir,
      }),
    ).toBe(true);
    expect(
      isNativeDirectoryPickerAvailable({
        WAYLAND_DISPLAY: 'wayland-0',
        PATH: zenityDir,
      }),
    ).toBe(true);
  });

  it('rejects a DISPLAY whose X11 socket is absent on Linux', () => {
    setPlatform('linux');
    // The arm only means something if no server is listening on :96.
    // このケースは :96 で待ち受けるサーバーが無い場合にのみ意味を持つ（前提の確認）。
    expect(existsSync(UNREACHABLE_SOCKET)).toBe(false);
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: UNREACHABLE_DISPLAY,
        PATH: zenityDir,
      }),
    ).toBe(false);
    // A screen suffix resolves to the same socket, so it stays unreachable.
    // スクリーン番号の接尾辞（`.0`）が付いても同じソケットを指すので、到達不能のまま。
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: `${UNREACHABLE_DISPLAY}.0`,
        PATH: zenityDir,
      }),
    ).toBe(false);
  });

  // 【補足】beforeAll で作った X97 ソケットがあれば、`:97` と `:97.0` の両方で利用可能になること。
  it('keeps the picker available when the X11 socket exists on Linux', () => {
    setPlatform('linux');
    expect(existsSync(REACHABLE_SOCKET)).toBe(true);
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: REACHABLE_DISPLAY,
        PATH: zenityDir,
      }),
    ).toBe(true);
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: `${REACHABLE_DISPLAY}.0`,
        PATH: zenityDir,
      }),
    ).toBe(true);
  });

  // Only a local `:<n>` display can be probed from a filesystem path; a TCP
  // display's reachability would need a connection, which does not fit the
  // synchronous startup probe, so those forms keep the DISPLAY+zenity result.
  // ファイルシステムのパスで調べられるのはローカルの `:<n>` ディスプレイだけ。TCP ディスプレイの到達性を
  // 確かめるには接続が必要で、同期的な起動時プローブには合わないため、その形式は DISPLAY＋zenity の
  // 判定結果のまま（ここでは :96 のソケットが無くても true）とする。
  it('leaves a non-local DISPLAY to the existing probe on Linux', () => {
    setPlatform('linux');
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: `remote.example.com${UNREACHABLE_DISPLAY}`,
        PATH: zenityDir,
      }),
    ).toBe(true);
  });

  // Windows has no exec bit: libuv's fs__access ignores X_OK entirely, so
  // fs.accessSync succeeds for any existing path and this probe returns true
  // there. `process.platform` is mocked to 'linux' but the filesystem is the
  // real host's, so the assertion cannot hold on a Windows runner — and
  // ci.yml's merge-queue `test_windows` job collects this file. Same shape as
  // packages/core/src/utils/shellContextEnv.test.ts:157.
  // Windows には実行ビットが無い。libuv の fs__access は X_OK を完全に無視するため、存在する任意のパスで
  // fs.accessSync が成功し、このプローブは true を返してしまう。`process.platform` は 'linux' に
  // モックしていてもファイルシステムは実ホストのものなので、Windows のランナーではこのアサーションが
  // 成り立たない。そして ci.yml のマージキュー用 `test_windows` ジョブはこのファイルも実行する。
  // packages/core/src/utils/shellContextEnv.test.ts:157 と同じ形のスキップ。
  it.skipIf(process.platform === 'win32')(
    'rejects a zenity without the executable bit on Linux',
    () => {
      setPlatform('linux');
      expect(
        isNativeDirectoryPickerAvailable({
          DISPLAY: ':0',
          PATH: nonExecutableZenityDir,
        }),
      ).toBe(false);
    },
  );

  // 【補足】ディレクトリは X_OK（検索権限）を通るが実行できないので、zenity として数えないこと。
  it('rejects a directory named zenity on PATH on Linux', () => {
    setPlatform('linux');
    expect(
      isNativeDirectoryPickerAvailable({
        DISPLAY: ':0',
        PATH: zenityDirectoryEntryDir,
      }),
    ).toBe(false);
  });

  // 【補足】PATH が未設定なら zenity を探せないので不可（空文字列として扱われる）。
  it('requires PATH to be set on Linux', () => {
    setPlatform('linux');
    expect(isNativeDirectoryPickerAvailable({ DISPLAY: ':0' })).toBe(false);
  });
});
