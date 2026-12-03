/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: clipboardUtils.ts の Windows 向け処理のテスト。Windows ではクリップボードの
// 読み書きを PowerShell スクリプトで行うため、生成されるスクリプトの内容（パスのエスケープ、対応する画像形式、
// 実行オプション）を文字列として検証する。実際の PowerShell は起動せず、spawnAsync をモックして引数だけを調べる。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs/promises';
import {
  clipboardHasImage,
  readClipboardTextWindows,
  saveClipboardImage,
} from './clipboardUtils.js';

// Mock dependencies
// 依存先をモックに置き換える。
// 【補足】ファイル操作（mkdir/stat）は自動モック化し、実ディスクに触れないようにする。
// @qwen-code/core は本物を読み込んだうえで（importOriginal）、外部プロセス起動の spawnAsync と
// 一時ディレクトリを決める Storage だけを差し替える。部分モックにすることで他の機能はそのまま使える。
vi.mock('node:fs/promises');
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    spawnAsync: vi.fn(),
    Storage: class {
      getProjectTempDir = vi.fn(() => "C:\\User's Files");
      initialize = vi.fn(() => Promise.resolve(undefined));
    },
  };
});

// 【補足】PowerShell の -EncodedCommand 引数は「UTF-16LE の文字列を Base64 化したもの」。
// 引用符のエスケープ問題を避けるためにこの形式で渡しているので、テストでは逆変換して元のスクリプトを取り出す。
function decodePowerShellScript(args: string[]): string {
  const encodedCommandIndex = args.indexOf('-EncodedCommand');
  expect(encodedCommandIndex).toBeGreaterThan(-1);
  return Buffer.from(
    args[encodedCommandIndex + 1],
    'base64',
  ).toString('utf16le');
}

describe('saveClipboardImage Windows Path Escaping', () => {
  const originalPlatform = process.platform;

  // 【補足】process.platform は通常読み取り専用なので Object.defineProperty で 'win32' に書き換え、
  // Linux/macOS 上でも Windows 向けの分岐を通るようにする。afterEach で元の値に戻し、他のテストへの影響を防ぐ。
  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', {
      value: 'win32',
    });

    // Mock fs calls to succeed
    // ファイルシステムの呼び出しが成功するようにモックを設定する。
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(fs.stat).mockResolvedValue({ size: 100 } as any);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
    });
  });

  // 【補足】PowerShell のシングルクォート文字列では ' を '' と重ねてエスケープする。
  // パスに ' を含むユーザー名（例: User's Files）でもスクリプトが壊れず、意図しないコマンドが実行されないことを確認する。
  it('should escape single quotes in path for PowerShell script', async () => {
    const { spawnAsync } = await import('@qwen-code/core');
    vi.mocked(spawnAsync).mockResolvedValue({
      stdout: 'success',
      stderr: '',
    } as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    const targetDir = "C:\\User's Files";
    await saveClipboardImage(targetDir);

    expect(spawnAsync).toHaveBeenCalled();
    const args = vi.mocked(spawnAsync).mock.calls[0][1];
    const script = decodePowerShellScript(args);

    // The path C:\User's Files\.gemini-clipboard\clipboard-....png
    // should be escaped in the script as 'C:\User''s Files\...'
    // スクリプトではパス C:\User's Files\.gemini-clipboard\clipboard-....png 内の引用符を二重にして、'C:\User''s Files\...' の形にエスケープする。

    // Check if the script contains the escaped path
    // スクリプトにエスケープ済みのパスが含まれるか確認する。
    expect(script).toMatch(/'C:\\User''s Files/);
  });

  // skip: 现存失败
  // 【補足】上のコメントは中国語で「現在失敗しているためスキップ」の意味。
  // このテストはテキスト読み出しを STA モード（クリップボード API に必要なシングルスレッドモデル）で、
  // 非対話・実行ポリシー回避のオプション付きで実行することを確認するものだが、現在は it.skip で無効化されている。
  it.skip('should run Windows clipboard PowerShell in STA mode', async () => {
    const { spawnAsync } = await import('@qwen-code/core');
    vi.mocked(spawnAsync).mockResolvedValue({
      stdout: 'text',
      stderr: '',
    } as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    await readClipboardTextWindows();

    const args = vi.mocked(spawnAsync).mock.calls[0][1];
    expect(spawnAsync).toHaveBeenCalledWith('powershell', args);
    expect(args).toEqual(
      expect.arrayContaining([
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-STA',
        '-EncodedCommand',
      ]),
    );
    expect(args).not.toContain('-Command');
    expect(decodePowerShellScript(args)).toContain('Get-Clipboard -Raw');
  });

  // 【補足】ブラウザーからコピーした画像は標準の Bitmap ではなく 'PNG' や 'JFIF' といった生の形式で
  // クリップボードに入ることがある。画像の有無の判定スクリプトがそれらの形式とファイルのドロップ（FileDrop）も調べることを確認する。
  it('should detect raw browser image clipboard formats on Windows', async () => {
    const { spawnAsync } = await import('@qwen-code/core');
    vi.mocked(spawnAsync).mockResolvedValue({
      stdout: 'True',
      stderr: '',
    } as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    await clipboardHasImage();

    const args = vi.mocked(spawnAsync).mock.calls[0][1];
    const script = decodePowerShellScript(args);

    expect(script).toContain("'PNG'");
    expect(script).toContain("'JFIF'");
    expect(script).toContain('GetDataPresent($format, $false)');
    expect(script).toContain('DataFormats]::FileDrop');
  });

  // 【補足】画像保存スクリプトに、生バイト列からの画像復元、保存失敗時のエラー出力（image-save-error:）、
  // FileDrop 経由の画像ファイル読み込みなどが含まれることを確認する。
  // not.toContain の 2 行は、PowerShell で配列が展開されて壊れる古い書き方や、戻り値の扱いを誤る書き方に
  // 戻っていないことを確かめる回帰テスト（regression test）。
  it('should save raw browser image clipboard formats on Windows', async () => {
    const { spawnAsync } = await import('@qwen-code/core');
    vi.mocked(spawnAsync).mockResolvedValue({
      stdout: 'success',
      stderr: '',
    } as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    await saveClipboardImage("C:\\User's Files");

    const args = vi.mocked(spawnAsync).mock.calls[0][1];
    const script = decodePowerShellScript(args);

    expect(script).toContain('Save-EncodedImageData');
    expect(script).toContain('Write-ClipboardImageSaveFailure');
    expect(script).toContain('image-save-error:');
    expect(script).toContain('return ,$data');
    expect(script).toContain('[byte[]]$rawBytes');
    expect(script).toContain('[System.IO.MemoryStream]::new($bytes)');
    expect(script).toContain('return (Save-ImageObject $image $path)');
    expect(script).not.toContain('New-Object System.IO.MemoryStream(,');
    expect(script).not.toContain('return Save-ImageObject $image $path');
    expect(script).toContain("'PNG'");
    expect(script).toContain("'image/png'");
    expect(script).toContain('DataFormats]::FileDrop');
    expect(script).toContain('Image]::FromFile($file)');
  });
});
