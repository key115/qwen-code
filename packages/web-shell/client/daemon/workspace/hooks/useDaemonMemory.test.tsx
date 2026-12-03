// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonMemory.ts（QWEN.md などの「メモリファイル」= エージェントに常に
// 読ませる指示・知識ファイルの状態取得・読み込み・書き込みを行う React フック）の単体テスト。
// 特に readMemoryFile() の読み込み経路の選び方を検証する:
//   1. デーモンのメモリ状態 API（includeContent: true）が内容を返せばそれを使い、ファイル API は使わない
//   2. truncated（内容を伏せた/途中まで）の印が付いていれば読み取り専用扱いのまま返す
//   3. 内容が無い旧デーモンではファイル API へフォールバックする（global スコープは非スコープのクライアントで）
//   4. 別ワークスペース指定時は workspaceByCwd() のクライアント経由で読み書きする

// 【補足】React に「act() で囲むテスト環境」だと伝えるフラグ（act 警告の扱いのため）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に作る。
//   - actions: Provider（プライマリワークスペース）用操作のモック
//   - scopedHandle: client.workspaceByCwd() が返す別ワークスペース用クライアントのモック
const actions = vi.hoisted(() => ({
  loadMemoryStatus: vi.fn(),
  readWorkspaceFile: vi.fn(),
  writeMemory: vi.fn(),
}));
const scopedHandle = vi.hoisted(() => ({
  workspaceMemory: vi.fn(),
  readWorkspaceFile: vi.fn(),
  writeWorkspaceMemory: vi.fn(),
}));
const client = vi.hoisted(() => ({
  workspaceByCwd: vi.fn(() => scopedHandle),
}));

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({ actions, client }),
  useDaemonWorkspaceActions: () => actions,
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => undefined,
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonMemory } = await import('./useDaemonMemory.js');

// 【補足】global スコープ（ユーザーのホーム配下）と workspace スコープのメモリファイルのパス例。

const GLOBAL_PATH = '/home/u/.qwen/QWEN.md';
const WORKSPACE_PATH = '/w/QWEN.md';

// 【補足】フックを一度だけ描画して戻り値（操作関数群）を取り出すヘルパー。
// 描画後すぐ unmount するが、取り出した関数はクロージャとして呼び出し可能なので、
// 以降は普通の非同期関数としてテストできる。
function captureMemoryHook(options?: { workspaceCwd?: string }) {
  let hook: ReturnType<typeof useDaemonMemory> | undefined;
  function Probe() {
    hook = useDaemonMemory(options);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
  act(() => root.unmount());
  return hook!;
}

function captureReadMemoryFile(options?: { workspaceCwd?: string }) {
  return captureMemoryHook(options).readMemoryFile;
}

// 【補足】デーモンのメモリ状態レスポンスを作るヘルパー。既定は global スコープの 1 ファイルで、
// 引数で content / truncated / bytes / scope などを上書きしてケースを作り分ける。
function statusWith(file: Record<string, unknown>) {
  return {
    v: 1,
    workspaceCwd: '/w',
    initialized: true,
    files: [
      { kind: 'memory_file', path: GLOBAL_PATH, scope: 'global', ...file },
    ],
  };
}

describe('useDaemonMemory.readMemoryFile', () => {
  // 【補足】resetAllMocks で全モックの呼び出し履歴と mockResolvedValue 等の設定を消す。
  // Vitest 3 では vi.fn(impl) に渡した元の実装には戻るので、workspaceByCwd は引き続き scopedHandle を返す。
  beforeEach(() => vi.resetAllMocks());

  // 【補足】メモリ状態 API が内容を返す場合はそれを使い、ワークスペース外を読めない
  // サンドボックス化されたファイル API（readWorkspaceFile）は呼ばないことを検証する。
  // global の QWEN.md はホームディレクトリにありワークスペース外なので、ファイル API では読めないことがある。
  it('reads through the memory route instead of the sandboxed file API', async () => {
    actions.loadMemoryStatus.mockResolvedValue(
      statusWith({ bytes: 4, content: 'mem\n' }),
    );

    await expect(captureReadMemoryFile()(GLOBAL_PATH)).resolves.toEqual({
      content: 'mem\n',
      truncated: false,
    });
    expect(actions.loadMemoryStatus).toHaveBeenCalledWith({
      includeContent: true,
    });
    expect(actions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】it.each で global / workspace の両スコープについて同じ検証を行う（$scope はテスト名に値が埋め込まれる）。
  // デーモンが内容を伏せて truncated: true を返した場合、ファイル API で読み直さず空文字 + truncated で返す。
  // ファイル API で読むと BOM 除去などで内容が変わり得て、それを保存すると元ファイルを壊すため、
  // 編集不可（読み取り専用）の扱いを維持する。
  it.each([
    { path: GLOBAL_PATH, scope: 'global' },
    { path: WORKSPACE_PATH, scope: 'workspace' },
  ])(
    'keeps explicitly withheld $scope content read-only without using the file API',
    async ({ path, scope }) => {
      actions.loadMemoryStatus.mockResolvedValue(
        statusWith({ path, scope, bytes: 4, truncated: true }),
      );
      actions.readWorkspaceFile.mockResolvedValue({
        content: 'decoded without its BOM',
        truncated: false,
      });

      await expect(captureReadMemoryFile()(path)).resolves.toEqual({
        content: '',
        truncated: true,
      });
      expect(actions.readWorkspaceFile).not.toHaveBeenCalled();
    },
  );

  // 【補足】内容の先頭部分だけ（truncated: true）が返った場合も、その部分と読み取り専用の印をそのまま返す。
  it('preserves the read-only marker for a partial content prefix', async () => {
    actions.loadMemoryStatus.mockResolvedValue(
      statusWith({ bytes: 8, content: 'part', truncated: true }),
    );

    await expect(captureReadMemoryFile()(GLOBAL_PATH)).resolves.toEqual({
      content: 'part',
      truncated: true,
    });
    expect(actions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】空文字 '' も「内容あり」として扱う（falsy だからとフォールバックしない）ことを検証する。
  // 実装が typeof === 'string' で判定していることの確認。
  it('accepts complete empty content without falling back', async () => {
    actions.loadMemoryStatus.mockResolvedValue(
      statusWith({ bytes: 0, content: '', truncated: false }),
    );

    await expect(captureReadMemoryFile()(GLOBAL_PATH)).resolves.toEqual({
      content: '',
      truncated: false,
    });
    expect(actions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】内容フィールドが無い（旧デーモン）場合はファイル API にフォールバックし、
  // そのエラー（ここではパスがワークスペース外）を握りつぶさず呼び出し側へ伝えることを検証する。
  it('falls back to the file API when the daemon returns no content', async () => {
    actions.loadMemoryStatus.mockResolvedValue(statusWith({ bytes: 4 }));
    actions.readWorkspaceFile.mockRejectedValue(
      new Error('path escapes workspace'),
    );

    await expect(captureReadMemoryFile()(GLOBAL_PATH)).rejects.toThrow(
      'path escapes workspace',
    );
    expect(actions.readWorkspaceFile).toHaveBeenCalledWith(GLOBAL_PATH);
  });

  // 【補足】workspace スコープのファイルも、内容非対応の旧デーモンではファイル API で読めることを検証する。
  it('preserves workspace fallback for daemons without content support', async () => {
    actions.loadMemoryStatus.mockResolvedValue(
      statusWith({ path: WORKSPACE_PATH, scope: 'workspace', bytes: 4 }),
    );
    actions.readWorkspaceFile.mockResolvedValue({
      content: 'mem\n',
      truncated: false,
    });

    await expect(captureReadMemoryFile()(WORKSPACE_PATH)).resolves.toEqual({
      content: 'mem\n',
      truncated: false,
    });
    expect(actions.readWorkspaceFile).toHaveBeenCalledWith(WORKSPACE_PATH);
  });

  // 【補足】別ワークスペース（/secondary）を対象にしたダイアログでも、global ファイルのフォールバック読み込みは
  // スコープ無しの actions.readWorkspaceFile を使い、別ワークスペースのクライアントは使わないことを検証する。
  // ワークスペース限定の /file ルートではホームの QWEN.md を読めないため。
  it('keeps global fallback reads on the unscoped client inside a workspace-scoped memory dialog', async () => {
    scopedHandle.workspaceMemory.mockResolvedValue({
      v: 1,
      workspaceCwd: '/secondary',
      initialized: true,
      files: [
        {
          kind: 'memory_file',
          path: GLOBAL_PATH,
          scope: 'global',
          bytes: 7,
        },
      ],
    });
    actions.readWorkspaceFile.mockResolvedValue({
      content: 'global\n',
      truncated: false,
    });

    const hook = captureMemoryHook({ workspaceCwd: '/secondary' });
    await expect(hook.readMemoryFile(GLOBAL_PATH)).resolves.toEqual({
      content: 'global\n',
      truncated: false,
    });
    expect(actions.readWorkspaceFile).toHaveBeenCalledWith(GLOBAL_PATH);
    expect(scopedHandle.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】別ワークスペース指定時の振り分けを検証する:
  //   - 読み込み: workspaceByCwd('/secondary') のクライアントの workspaceMemory を使う
  //   - workspace スコープの書き込み: そのクライアントの writeWorkspaceMemory を使う
  //   - global スコープの書き込み: ワークスペースに依存しないので actions.writeMemory を使う
  it('routes workspace-scoped reads and writes through workspaceByCwd while keeping global writes unscoped', async () => {
    client.workspaceByCwd.mockClear();
    actions.writeMemory.mockClear();
    scopedHandle.workspaceMemory.mockResolvedValue({
      v: 1,
      workspaceCwd: '/secondary',
      initialized: true,
      files: [
        {
          kind: 'memory_file',
          path: '/secondary/QWEN.md',
          scope: 'workspace',
          bytes: 5,
          content: 'hello',
        },
      ],
    });
    scopedHandle.writeWorkspaceMemory.mockResolvedValue({
      ok: true,
      filePath: '/secondary/QWEN.md',
      bytesWritten: 5,
      mode: 'replace',
    });
    actions.writeMemory.mockResolvedValue({
      ok: true,
      filePath: GLOBAL_PATH,
      bytesWritten: 6,
      mode: 'replace',
    });

    const hook = captureMemoryHook({ workspaceCwd: '/secondary' });
    await expect(hook.readMemoryFile('/secondary/QWEN.md')).resolves.toEqual({
      content: 'hello',
      truncated: false,
    });
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(scopedHandle.workspaceMemory).toHaveBeenCalledWith({
      includeContent: true,
    });

    await hook.writeMemory({
      scope: 'workspace',
      mode: 'replace',
      content: 'hello',
    });
    expect(scopedHandle.writeWorkspaceMemory).toHaveBeenCalledWith({
      scope: 'workspace',
      mode: 'replace',
      content: 'hello',
    });
    expect(actions.writeMemory).not.toHaveBeenCalled();

    await hook.writeMemory({
      scope: 'global',
      mode: 'replace',
      content: 'global',
    });
    expect(actions.writeMemory).toHaveBeenCalledWith({
      scope: 'global',
      mode: 'replace',
      content: 'global',
    });
  });
});
