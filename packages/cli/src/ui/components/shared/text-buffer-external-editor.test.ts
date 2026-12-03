/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: text-buffer.ts の useTextBuffer() が返す openInExternalEditor()
// （入力中のテキストを外部エディタ（vi / notepad / VS Code など）で編集する機能）の単体テスト。
// 実際の呼び出し元は BaseTextInput.tsx / TextInput.tsx のキー操作（外部エディタで開くショートカット）。
// 処理の流れ: 1) mkdtempSync で非公開の一時ディレクトリを作る → 2) buffer.txt にモード 0o600 で書き出す →
// 3) 端末の raw モードと「プログラム状態」表示を解除して spawnSync でエディタを同期起動 →
// 4) 正常終了なら読み戻して（改行を LF に正規化）バッファを更新 → 5) finally で一時ディレクトリを削除。
// 子プロセス・ファイルシステム・OS・エディタ解決をすべてモックし、実際にエディタを起動せずに
// 各分岐（失敗時の後始末、エディタの選択順、Windows でのシェル引用とインジェクション防止）を検証する。
// 【補足】先頭の `@vitest-environment jsdom` は renderHook（React フックのテスト）用に DOM 環境を使う指定。

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// 【補足】vi.hoisted() はファイル先頭（import より前）に巻き上げられる vi.mock() のファクトリからも
// 参照できるよう、モック関数を先に生成するための仕組み。既定値: エディタは正常終了（status 0）、
// 優先エディタ解決は null（見つからない）。
const {
  mockSpawnSync,
  mockGetExternalEditorCommand,
  mockReleaseProgramStatus,
  mockRestoreProgramStatus,
} = vi.hoisted(() => ({
  mockSpawnSync: vi.fn().mockReturnValue({ status: 0, error: null }),
  mockGetExternalEditorCommand: vi.fn().mockReturnValue(null),
  mockReleaseProgramStatus: vi.fn(),
  mockRestoreProgramStatus: vi.fn(),
}));

// 【補足】program-status は端末に出している「実行中」状態表示を一時的に手放す/戻す仕組み。
// エディタが端末を占有する間は手放す必要があるので、呼び出し順序をテストで検証する。
vi.mock('../../../utils/program-status.js', () => ({
  releaseProgramStatus: mockReleaseProgramStatus,
  restoreProgramStatus: mockRestoreProgramStatus,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  // Named re-exports must be spelled out for vitest ESM mocking to rebind them.
  // vitest の ESM モックで差し替えるには、名前付きエクスポートを明示的に書き出す必要がある。
  // 【補足】`import cp from 'node:child_process'`（default）と `import { spawnSync }`（名前付き）の
  // どちらで読み込まれても同じモックになるよう、両方に spawnSync を設定している。
  return {
    ...actual,
    default: { ...actual, spawnSync: mockSpawnSync },
    spawnSync: mockSpawnSync,
  };
});

// 【補足】一時ディレクトリの場所を '/tmp' に固定し、OS に依存しないパスで検証できるようにする。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    default: { ...(actual['default'] as object), tmpdir: () => '/tmp' },
    tmpdir: () => '/tmp',
  };
});

// 【補足】ファイル操作をモックし、実ファイルを作らない。readFileSync は「エディタで編集後の内容」を返す役。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const mocks = {
    mkdtempSync: vi.fn().mockReturnValue('/tmp/qwen-edit-mock'),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn().mockReturnValue('edited text'),
    rmSync: vi.fn(),
  };
  return {
    ...actual,
    ...mocks,
    default: { ...(actual['default'] as object), ...mocks },
  };
});

// 【補足】getExternalEditorCommand は設定の preferredEditor（例: 'vscode'）から実際のコマンドと引数を解決する
// core 側の関数。モックして「見つかった/見つからない」を切り替える。
vi.mock('@qwen-code/qwen-code-core/utils/editor.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/editor.js')
    >();
  return {
    ...actual,
    getExternalEditorCommand: mockGetExternalEditorCommand,
  };
});

import fs from 'node:fs';
import pathMod from 'node:path';
import { useTextBuffer } from './text-buffer.js';

// 【補足】mkdtempSync のモックが返すディレクトリ + 'buffer.txt' が、期待される一時ファイルのパス。
const viewport = { height: 5, width: 40 };
const expectedTmpFile = pathMod.join('/tmp/qwen-edit-mock', 'buffer.txt');

describe('openInExternalEditor', () => {
  // 【補足】各テストの前にモックの戻り値を既定（すべて成功）に戻す。個々のテストは必要な部分だけ上書きする。
  beforeEach(() => {
    vi.restoreAllMocks();
    (fs.mkdtempSync as Mock).mockReturnValue('/tmp/qwen-edit-mock');
    (fs.writeFileSync as Mock).mockImplementation(() => {});
    (fs.readFileSync as Mock).mockReturnValue('edited text');
    (fs.rmSync as Mock).mockImplementation(() => {});
    mockSpawnSync.mockReturnValue({ status: 0, error: null });
    mockGetExternalEditorCommand.mockReturnValue(null);
    mockReleaseProgramStatus.mockClear();
    mockRestoreProgramStatus.mockClear();
  });

  // 【補足】エディタが成功しても失敗しても、「状態表示の解除 → エディタ起動 → 状態表示の復元」の順になることを、
  // モックの invocationCallOrder（全モック共通の呼び出し通し番号）で検証する。
  it.each([
    ['exits cleanly', { status: 0, error: null }],
    ['fails', { status: 1, error: null }],
  ])(
    'releases the program status around the editor when it %s',
    async (_label, spawnResult) => {
      mockSpawnSync.mockClear().mockReturnValue(spawnResult);
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      const [released] = mockReleaseProgramStatus.mock.invocationCallOrder;
      const [spawned] = mockSpawnSync.mock.invocationCallOrder;
      const [restored] = mockRestoreProgramStatus.mock.invocationCallOrder;
      expect(released).toBeLessThan(spawned);
      expect(restored).toBeGreaterThan(spawned);
    },
  );

  // 【補足】セキュリティ: 予測可能な固定パスではなく、mkdtempSync で作る推測困難な専用ディレクトリに
  // 一時ファイルを置くことを確認する（他ユーザーによるシンボリックリンク攻撃などを防ぐ）。
  it('should create temp file in private mkdtemp directory', async () => {
    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.mkdtempSync).toHaveBeenCalledWith(
      expect.stringContaining('qwen-edit-'),
    );
    const writePath = (fs.writeFileSync as Mock).mock.calls[0]?.[0] as string;
    expect(writePath).toBe(expectedTmpFile);
  });

  // 【補足】一時ファイルは所有者のみ読み書き可（0o600）で作られることを確認する。入力内容に機密が含まれうるため。
  it('should write temp file with mode 0o600', async () => {
    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    const writeOpts = (fs.writeFileSync as Mock).mock.calls[0]?.[2] as {
      mode?: number;
    };
    expect(writeOpts).toEqual(expect.objectContaining({ mode: 0o600 }));
  });

  // 【補足】以下 3 つは後始末のテスト: エディタ失敗・書き込み失敗・起動エラーでも rmSync が呼ばれ、
  // 一時ファイルが残らないこと。書き込み失敗時はエディタ自体を起動しないことも確認する。
  it('should clean up temp file even when editor fails', async () => {
    mockSpawnSync.mockReturnValue({ status: 1, error: null });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.rmSync).toHaveBeenCalled();
  });

  it('should clean up temp file when writeFileSync throws', async () => {
    (fs.writeFileSync as Mock).mockImplementation(() => {
      throw new Error('disk full');
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.rmSync).toHaveBeenCalled();
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  // 【補足】preferredEditor 未設定なら core のエディタ解決を呼ばず、環境変数または既定のエディタを
  // stdio: 'inherit'（子プロセスが端末をそのまま使う）で起動することを確認する。
  it('should fall back to env/default when no preferredEditor', async () => {
    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockGetExternalEditorCommand).not.toHaveBeenCalled();
    expect(mockSpawnSync).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([expect.stringMatching(/\.txt$/)]),
      expect.objectContaining({ stdio: 'inherit' }),
    );
  });

  // 【補足】preferredEditor があれば getExternalEditorCommand で解決したコマンド（code --wait）を使うことを確認する。
  it('should use getExternalEditorCommand when preferredEditor is set', async () => {
    mockGetExternalEditorCommand.mockReturnValue({
      command: 'code',
      args: [expectedTmpFile, '--wait'],
      needsShell: false,
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
        preferredEditor: 'vscode',
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockGetExternalEditorCommand).toHaveBeenCalledWith(
      'vscode',
      expect.stringMatching(/\.txt$/),
    );
    expect(mockSpawnSync).toHaveBeenCalledWith(
      'code',
      expect.arrayContaining(['--wait']),
      expect.objectContaining({ shell: false }),
    );
  });

  // 【補足】needsShell=true（Windows の .cmd など、シェル経由でしか起動できないもの）の場合、
  // コマンドと全引数をダブルクォートで囲み、shell: true で起動することを確認する
  // （パスに空白があってもシェルが分割しないようにするため）。
  it('should quote args when needsShell is true', async () => {
    mockGetExternalEditorCommand.mockReturnValue({
      command: 'code.cmd',
      args: [expectedTmpFile, '--wait'],
      needsShell: true,
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
        preferredEditor: 'vscode',
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    const spawnCmd = mockSpawnSync.mock.calls[0]?.[0] as string;
    expect(spawnCmd).toBe('"code.cmd"');
    const spawnArgs = mockSpawnSync.mock.calls[0]?.[1] as string[];
    for (const arg of spawnArgs) {
      expect(arg).toMatch(/^".*"$/);
    }
    expect(mockSpawnSync.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ shell: true }),
    );
  });

  // 【補足】preferredEditor が設定されていても解決できなければ（null）、環境変数/既定のエディタにフォールバックする。
  it('should fall back to env/default when preferredEditor is set but not found', async () => {
    mockGetExternalEditorCommand.mockReturnValue(null);

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
        preferredEditor: 'vscode',
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockGetExternalEditorCommand).toHaveBeenCalledWith(
      'vscode',
      expect.stringMatching(/\.txt$/),
    );
    expect(mockSpawnSync).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([expect.stringMatching(/\.txt$/)]),
      expect.objectContaining({ stdio: 'inherit' }),
    );
  });

  it('should clean up temp file when spawnSync returns error object', async () => {
    mockSpawnSync.mockReturnValue({
      status: 0,
      error: new Error('ENOENT'),
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.rmSync).toHaveBeenCalled();
    expect(result.current.text).toBe('hello');
  });

  // 【補足】Unix の慣習どおり、環境変数 VISUAL → EDITOR → 既定（vi / notepad）の優先順で選ぶことを確認する。
  // process.env を書き換えるため、finally で必ず元の値に戻す（他テストへの汚染防止）。
  it('should respect VISUAL > EDITOR > default fallback order', async () => {
    const origVISUAL = process.env['VISUAL'];
    const origEDITOR = process.env['EDITOR'];

    process.env['VISUAL'] = 'my-visual-editor';
    process.env['EDITOR'] = 'my-editor';
    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        'my-visual-editor',
        expect.any(Array),
        expect.any(Object),
      );
    } finally {
      if (origVISUAL === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = origVISUAL;
      if (origEDITOR === undefined) delete process.env['EDITOR'];
      else process.env['EDITOR'] = origEDITOR;
    }
  });

  it('should fall back to EDITOR when VISUAL is not set', async () => {
    const origVISUAL = process.env['VISUAL'];
    const origEDITOR = process.env['EDITOR'];

    delete process.env['VISUAL'];
    process.env['EDITOR'] = 'my-editor';
    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        'my-editor',
        expect.any(Array),
        expect.any(Object),
      );
    } finally {
      if (origVISUAL === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = origVISUAL;
      if (origEDITOR === undefined) delete process.env['EDITOR'];
      else process.env['EDITOR'] = origEDITOR;
    }
  });

  // 【補足】Windows では .cmd/.bat はシェル経由でないと起動できないため、環境変数で指定された場合も
  // 自動でシェルモードと引用を有効にすることを確認する。process.platform は読み取り専用なので
  // Object.defineProperty で一時的に 'win32' に差し替え、finally で戻している。
  it('should detect .cmd/.bat in env-var fallback and enable shell mode on Windows', async () => {
    const origPlatform = process.platform;
    const origVISUAL = process.env['VISUAL'];
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env['VISUAL'] = 'code.cmd';

    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        '"code.cmd"',
        expect.arrayContaining([expect.stringMatching(/^".*"$/)]),
        expect.objectContaining({ shell: true }),
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      if (origVISUAL === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = origVISUAL;
    }
  });

  // 【補足】エディタが終了しないまま CLI が永久に固まらないよう、30 分のタイムアウトを渡すことを確認する。
  it('should pass timeout to spawnSync', async () => {
    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockSpawnSync).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ timeout: 30 * 60 * 1000 }),
    );
  });

  it('should update text after successful editor session', async () => {
    (fs.readFileSync as Mock).mockReturnValue('new content');

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'old content',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(result.current.text).toBe('new content');
  });

  // 【補足】エディタがシグナル（SIGKILL など）で強制終了した場合、編集途中の内容を信用せず読み戻さないことを確認する。
  it('should not read temp file when editor is killed by signal', async () => {
    mockSpawnSync.mockReturnValue({
      status: null,
      error: null,
      signal: 'SIGKILL',
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'original',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(result.current.text).toBe('original');
  });

  // 【補足】以下 3 つは undo（元に戻す）履歴の扱い: 失敗時や内容が変わらないときは履歴を積まず、
  // 編集成功時は undo 1 回でエディタを開く前の内容に戻れることを確認する。
  it('should not create undo snapshot when editor fails — undo is no-op', async () => {
    mockSpawnSync.mockReturnValue({ status: 1, error: null });
    (fs.readFileSync as Mock).mockReturnValue('should not see this');

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'original',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(result.current.text).toBe('original');

    act(() => {
      result.current.undo();
    });
    expect(result.current.text).toBe('original');
  });

  it('should skip undo snapshot when content is unchanged', async () => {
    (fs.readFileSync as Mock).mockReturnValue('unchanged');

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'unchanged',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(result.current.text).toBe('unchanged');

    act(() => {
      result.current.undo();
    });
    expect(result.current.text).toBe('unchanged');
  });

  it('should undo to pre-editor content after successful edit', async () => {
    (fs.readFileSync as Mock).mockReturnValue('new content');

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'old content',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(result.current.text).toBe('new content');

    act(() => {
      result.current.undo();
    });
    expect(result.current.text).toBe('old content');
  });

  // 【補足】ファイル単体ではなく一時ディレクトリごと（recursive, force）削除することを確認する。
  it('should clean up tmpDir and file in finally', async () => {
    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.rmSync).toHaveBeenCalledWith('/tmp/qwen-edit-mock', {
      recursive: true,
      force: true,
    });
  });

  // 【補足】Windows のエディタが保存した CRLF（\r\n）や古い Mac 形式の CR（\r）を LF（\n）に統一することを確認する。
  it('should normalize CRLF to LF in editor output', async () => {
    (fs.readFileSync as Mock).mockReturnValue('line1\r\nline2\rline3\nline4');

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'original',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(result.current.text).toBe('line1\nline2\nline3\nline4');
  });

  // 【補足】読み戻しに失敗しても例外を外へ漏らさず、バッファは元のままで後始末も行うことを確認する。
  it('should keep buffer unchanged when readFileSync throws', async () => {
    (fs.readFileSync as Mock).mockImplementation(() => {
      throw new Error('EACCES');
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'original',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(result.current.text).toBe('original');
    expect(fs.rmSync).toHaveBeenCalled();
  });

  // 【補足】後始末（削除）自体が失敗しても例外を伝播させず、編集結果はバッファに反映されることを確認する。
  it('should not propagate when rmSync cleanup throws (e.g. EPERM)', async () => {
    (fs.rmSync as Mock).mockImplementation(() => {
      throw new Error('EPERM');
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(fs.rmSync).toHaveBeenCalledWith('/tmp/qwen-edit-mock', {
      recursive: true,
      force: true,
    });
    expect(result.current.text).toBe('edited text');
  });

  // 【補足】一時ディレクトリの作成に失敗したら、書き込みもエディタ起動もせずに静かに中止することを確認する。
  it('should abort gracefully when mkdtempSync fails', async () => {
    (fs.mkdtempSync as Mock).mockImplementation(() => {
      throw new Error('ENOSPC');
    });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'original',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(result.current.text).toBe('original');
  });

  // 【補足】空白を含むパス（C:\Program Files\...）の .cmd でも、全体をクォートして 1 つのコマンドとして渡すことを確認する。
  it('should quote editorCmd and args with shell:true when shell mode is enabled', async () => {
    const origPlatform = process.platform;
    const origVISUAL = process.env['VISUAL'];
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env['VISUAL'] = 'C:\\Program Files\\Code\\code.cmd';

    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        '"C:\\Program Files\\Code\\code.cmd"',
        expect.arrayContaining([expect.stringMatching(/^".*"$/)]),
        expect.objectContaining({ shell: true }),
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      if (origVISUAL === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = origVISUAL;
    }
  });

  // 【補足】呼び出し時の引数 opts.editor が最優先され、設定や環境変数の解決を経ずにそのまま使われることを確認する。
  it('should use opts.editor when provided', async () => {
    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor({ editor: 'nano' });
    });

    expect(mockGetExternalEditorCommand).not.toHaveBeenCalled();
    expect(mockSpawnSync).toHaveBeenCalledWith(
      'nano',
      expect.arrayContaining([expect.stringMatching(/\.txt$/)]),
      expect.objectContaining({ stdio: 'inherit', shell: false }),
    );
  });

  // 【補足】opts.editor で .cmd が渡された場合も Windows ではシェルモード + 引用になることを確認する。
  it('should enable shell mode for .cmd opts.editor on Windows', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor({ editor: 'C:\\editor.cmd' });
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        '"C:\\editor.cmd"',
        expect.arrayContaining([expect.stringMatching(/^".*"$/)]),
        expect.objectContaining({ shell: true }),
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }
  });

  // 【補足】セキュリティ（コマンドインジェクション対策）: Windows の cmd.exe では " で引用を抜け出せ、
  // %VAR% や !VAR!（遅延展開）で環境変数が展開される。これらの文字を含むエディタ指定は
  // シェルに渡すと任意コマンド実行につながるため、起動を拒否し、バッファは変えず後始末だけ行うことを確認する。
  it.each([
    { char: '"', editor: 'evil"|cmd.cmd' },
    { char: '%', editor: 'expand%PATH%.cmd' },
    { char: '!', editor: 'delayed!var!.cmd' },
  ])(
    'should reject opts.editor with unsafe "$char" on Windows',
    async ({ editor }) => {
      const origPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });

      try {
        const { result } = renderHook(() =>
          useTextBuffer({
            initialText: 'hello',
            viewport,
            isValidPath: () => false,
          }),
        );

        await act(async () => {
          await result.current.openInExternalEditor({ editor });
        });

        expect(mockSpawnSync).not.toHaveBeenCalled();
        expect(result.current.text).toBe('hello');
        expect(fs.rmSync).toHaveBeenCalledWith('/tmp/qwen-edit-mock', {
          recursive: true,
          force: true,
        });
      } finally {
        Object.defineProperty(process, 'platform', { value: origPlatform });
      }
    },
  );

  // 【補足】Ink は stdin を raw モード（キー入力を 1 文字ずつ受け取るモード）にしているが、
  // 外部エディタは通常の端末モードで動く必要がある。起動前に raw モードを解除（false）し、
  // 終了後に戻す（true）順序を、setRawMode のモック呼び出し順で確認する。
  it('should disable and restore raw mode around editor session', async () => {
    const mockSetRawMode = vi.fn();
    const mockStdin = { isRaw: true } as unknown as NodeJS.ReadStream;

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
        stdin: mockStdin,
        setRawMode: mockSetRawMode,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockSetRawMode).toHaveBeenCalledWith(false);
    expect(mockSetRawMode).toHaveBeenCalledWith(true);
    const falseIdx = mockSetRawMode.mock.calls.findIndex((c) => c[0] === false);
    const trueIdx = mockSetRawMode.mock.calls.findIndex((c) => c[0] === true);
    expect(falseIdx).toBeLessThan(trueIdx);
  });

  // 【補足】エディタが失敗しても raw モードが必ず復元されること（復元しないと以後キー入力が効かなくなる）を確認する。
  it('should restore raw mode even when editor fails', async () => {
    const mockSetRawMode = vi.fn();
    const mockStdin = { isRaw: true } as unknown as NodeJS.ReadStream;
    mockSpawnSync.mockReturnValueOnce({ status: 1, error: null, signal: null });

    const { result } = renderHook(() =>
      useTextBuffer({
        initialText: 'hello',
        viewport,
        isValidPath: () => false,
        stdin: mockStdin,
        setRawMode: mockSetRawMode,
      }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    expect(mockSetRawMode).toHaveBeenCalledWith(false);
    expect(mockSetRawMode).toHaveBeenCalledWith(true);
    const falseIdx = mockSetRawMode.mock.calls.findIndex((c) => c[0] === false);
    const trueIdx = mockSetRawMode.mock.calls.findIndex((c) => c[0] === true);
    expect(falseIdx).toBeLessThan(trueIdx);
    expect(result.current.text).toBe('hello');
  });

  // 【補足】環境変数が無いときの既定エディタ: Windows 以外は vi、Windows は notepad。
  it('should fall back to vi when VISUAL and EDITOR are unset on non-Windows', async () => {
    const origPlatform = process.platform;
    const origVISUAL = process.env['VISUAL'];
    const origEDITOR = process.env['EDITOR'];
    Object.defineProperty(process, 'platform', { value: 'linux' });
    delete process.env['VISUAL'];
    delete process.env['EDITOR'];

    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        'vi',
        expect.arrayContaining([expect.stringMatching(/\.txt$/)]),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      if (origVISUAL === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = origVISUAL;
      if (origEDITOR === undefined) delete process.env['EDITOR'];
      else process.env['EDITOR'] = origEDITOR;
    }
  });

  it('should fall back to notepad when VISUAL and EDITOR are unset on Windows', async () => {
    const origPlatform = process.platform;
    const origVISUAL = process.env['VISUAL'];
    const origEDITOR = process.env['EDITOR'];
    Object.defineProperty(process, 'platform', { value: 'win32' });
    delete process.env['VISUAL'];
    delete process.env['EDITOR'];

    try {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );

      await act(async () => {
        await result.current.openInExternalEditor();
      });

      expect(mockSpawnSync).toHaveBeenCalledWith(
        'notepad',
        expect.arrayContaining([expect.stringMatching(/\.txt$/)]),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      if (origVISUAL === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = origVISUAL;
      if (origEDITOR === undefined) delete process.env['EDITOR'];
      else process.env['EDITOR'] = origEDITOR;
    }
  });

  // 【補足】上の opts.editor と同じインジェクション対策を、環境変数 VISUAL 経由の指定にも適用していることを確認する。
  it.each([
    { char: '"', env: 'evil"cmd.cmd' },
    { char: '%', env: 'expand%PATH%.cmd' },
    { char: '!', env: 'delayed!var!.cmd' },
  ])(
    'should reject env-var .cmd with unsafe "$char" on Windows',
    async ({ env }) => {
      const origPlatform = process.platform;
      const origVISUAL = process.env['VISUAL'];
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env['VISUAL'] = env;

      try {
        const { result } = renderHook(() =>
          useTextBuffer({
            initialText: 'hello',
            viewport,
            isValidPath: () => false,
          }),
        );

        await act(async () => {
          await result.current.openInExternalEditor();
        });

        expect(mockSpawnSync).not.toHaveBeenCalled();
        expect(result.current.text).toBe('hello');
        expect(fs.rmSync).toHaveBeenCalledWith('/tmp/qwen-edit-mock', {
          recursive: true,
          force: true,
        });
      } finally {
        Object.defineProperty(process, 'platform', { value: origPlatform });
        if (origVISUAL === undefined) delete process.env['VISUAL'];
        else process.env['VISUAL'] = origVISUAL;
      }
    },
  );
});
