/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: file-worker-client.ts の writeSandboxFile()（ファイル書き込みをサンドボックス内の
// ワーカープロセスに依頼するクライアント）の単体テスト。
// executeSandbox() をモックにして実プロセスは起動せず、「どんな起動内容（引数・環境変数・stdin）で呼ぶか」と
// 「ワーカーの応答やサンドボックスの終了状態をどう解釈して成功/失敗にするか」を検証する。
// 特に、結果が曖昧なときに勝手に再実行（replay）しないこと、エラーコード（ESTALE 等）を呼び出し元に伝えることが重要。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSandboxFile } from './file-worker-client.js';
import { executeSandbox } from './execute-sandbox.js';
import type { SandboxExecutionResult } from './sandbox-execution.js';
import { readSandboxWriteRequest } from './file-worker-protocol.js';
import { Readable } from 'node:stream';

// 【補足】モックの意図:
// - execute-sandbox.js: 実際の bwrap/Landlock 起動を避け、各テストで応答を差し替えられるようにする。
// - sandbox-execution.js: 本物のモジュールを importOriginal で読み込んだうえで sandboxAsset だけを固定パスに置き換える
//   （本物はビルド成果物の存在を確認するので、テスト環境では失敗するため）。
vi.mock('./execute-sandbox.js', () => ({
  executeSandbox: vi.fn(),
}));
vi.mock('./sandbox-execution.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sandbox-execution.js')>()),
  sandboxAsset: () => '/installed/file-worker.js',
}));
const policy = {
  workspace: '/workspace',
  installation: '/installation',
  state: '/state',
  filesystem: 'workspace-write' as const,
  network: 'closed' as const,
  effectiveBackend: 'bwrap' as const,
  enforcement: 'full' as const,
};
// 【補足】書き込み要求。本文に 0x00・0xff・改行を含め、バイナリが壊れずに stdin へ載ることを確認できるようにしている。
const request = {
  operation: 'write' as const,
  destination: '/workspace/file',
  expected: null,
  content: Buffer.from([0, 0xff, 10]),
};
// 【補足】executeSandbox のモック実装を設定するヘルパー。
// - overrides: 最終結果（終了コード・サンドボックス状態・エラーなど）の上書き。Partial<T> は全プロパティを省略可能にした型。
// - reply: ワーカーが stdout に出す応答（実際は onOutput コールバック args[2] にデータイベントとして流す）。
// - diagnostics: stderr に流す診断メッセージ。
// executeSandbox は「pid・settled・result の Promise を持つハンドル」を返す設計なので、それを模した値を返す。
function result(
  overrides: Partial<SandboxExecutionResult> = {},
  reply = '{"ok":true}',
  diagnostics = '',
) {
  vi.mocked(executeSandbox).mockImplementation(async (...args) => {
    args[2]({ type: 'data', chunk: reply, stream: 'stdout' });
    if (diagnostics)
      args[2]({ type: 'data', chunk: diagnostics, stream: 'stderr' });
    return {
      pid: 1,
      settled: Promise.resolve({ state: 'confirmed', exitCode: 0 }),
      result: Promise.resolve({
        output: '{"ok":true}',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 1,
        executionMethod: 'child_process',
        sandboxStatus: { state: 'confirmed', exitCode: 0 },
        ...overrides,
      } as SandboxExecutionResult),
    };
  });
}
describe('sandbox file worker client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    result();
  });
  // 【補足】起動内容の確認: 引数はワーカースクリプトのパスだけ、環境変数は PATH と LANG の最小限
  // （本体プロセスの API キー等をサンドボックスへ漏らさないため）、stdout をストリーミングで受け取る指定、
  // そして stdin に載せたバイト列をデコードすると元の要求と一致すること。
  it('uses only pipe stdin and accepts a confirmed successful reply', async () => {
    await writeSandboxFile(policy, request, new AbortController().signal);
    const launch = vi.mocked(executeSandbox).mock.calls[0][1];
    expect(launch.args).toEqual(['/installed/file-worker.js']);
    expect(launch.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' });
    expect(vi.mocked(executeSandbox).mock.calls[0][6]).toEqual({
      streamStdout: true,
    });
    expect(
      await readSandboxWriteRequest(Readable.from([launch.stdin])),
    ).toEqual(request);
  });
  // 【補足】output（画面表示用にまとめられた出力）に Node の警告などの雑音が混ざっていても、
  // stdout の応答が {"ok":true} で正常終了していれば成功とみなす。判定は output ではなく stdout の応答で行う。
  it('accepts a confirmed successful write despite display-channel noise', async () => {
    result({ output: 'node warning on stderr' });
    await expect(
      writeSandboxFile(policy, request, new AbortController().signal),
    ).resolves.toBeUndefined();
  });
  // 【補足】終了コードが 0 でも、応答が JSON として読めない／ok:false なら失敗にする（終了コードだけを信用しない）。
  it.each([
    ['invalid JSON', 'not json'],
    ['negative reply', '{"ok":false,"error":"partial write"}'],
  ])('rejects a zero exit with %s', async (_name, reply) => {
    result({}, reply);
    await expect(
      writeSandboxFile(policy, request, new AbortController().signal),
    ).rejects.toThrow();
  });
  // 【補足】ワーカーが応答を書く前に非 0 で終了した場合、「応答が不正」という分かりにくいエラーではなく、
  // 終了コードと出力内容を含むメッセージで報告することを確認する。
  it('reports a confirmed nonzero exit before parsing an invalid reply', async () => {
    result(
      {
        exitCode: 1,
        sandboxStatus: { state: 'confirmed', exitCode: 1 },
        output: 'worker terminated before replying',
      },
      '',
    );
    await expect(
      writeSandboxFile(policy, request, new AbortController().signal),
    ).rejects.toThrow(
      'Sandbox file worker exited 1: worker terminated before replying',
    );
  });
  // 【補足】起動自体の失敗（spawn denied など）のエラーメッセージに、stderr の診断（bwrap のエラー等）を
  // 改行でつなげて含めること。原因調査に必要な情報を失わないため。
  it('preserves transport errors together with bounded stderr diagnostics', async () => {
    result(
      {
        sandboxStatus: { state: 'unconfirmed' },
        error: new Error('spawn denied'),
      },
      '',
      'bwrap: permission denied',
    );
    await expect(
      writeSandboxFile(policy, request, new AbortController().signal),
    ).rejects.toThrow('spawn denied\nbwrap: permission denied');
  });
  // 【補足】mock.calls[0] は 1 回目の呼び出しの引数配列。[3] が AbortSignal、[4] が usePty（PTY を使うか）。
  it('forwards the caller abort signal and stays on the pipe transport', async () => {
    const signal = new AbortController().signal;
    await writeSandboxFile(policy, request, signal);
    const call = vi.mocked(executeSandbox).mock.calls[0];
    // The caller's signal is the only cancellation path for a sandboxed
    // write; swapping it for a fresh controller lets a cancelled write run
    // to completion and commit after the caller gave up (PR #12067 review).
    //
    // 日本語
    // サンドボックス内の書き込みを取り消す手段は、呼び出し元のシグナルだけです。
    // 別のコントローラーに置き換えると、中断した書き込みが最後まで動き、
    // 呼び出し元が処理を諦めた後で確定します（PR #12067 のレビュー）。
    expect(call[3]).toBe(signal);
    // The wire protocol frames the request on stdin; a PTY would merge the
    // reply into a terminal stream.
    //
    // 日本語
    // 通信プロトコルでは標準入力に要求のフレームを載せます。
    // PTY を使うと応答が端末ストリームに混ざります。
    expect(call[4] ?? false).toBe(false);
  });
  // 【補足】ワーカーが返した errno 由来のコード（ESTALE: 他者が先に変更、EACCES: 権限なし、ENOSPC: 容量不足）が
  // 例外の code プロパティとして呼び出し元に届くこと。Edit ツール等はこの code を見て「再読み込みして」等の案内を出す。
  // また executeSandbox が 1 回しか呼ばれない（失敗時に自動で再試行しない）ことも確認する。
  it.each(['ESTALE', 'EACCES', 'ENOSPC'])(
    'preserves worker error code %s',
    async (code) => {
      result(
        {
          exitCode: 1,
          sandboxStatus: { state: 'confirmed', exitCode: 1 },
          output: JSON.stringify({ ok: false, code, error: 'worker failure' }),
        },
        JSON.stringify({ ok: false, code, error: 'worker failure' }),
        'node warning',
      );
      await expect(
        writeSandboxFile(policy, request, new AbortController().signal),
      ).rejects.toMatchObject({ code });
      expect(executeSandbox).toHaveBeenCalledTimes(1);
    },
  );
  // 【補足】状態が不明（unconfirmed）・中断（interrupted）・非 0 終了のときは失敗にし、再実行もしない。
  // 不明な状態で再実行すると、実は書き込み済みだったファイルを二重に処理してしまう恐れがあるため。
  it.each([
    { sandboxStatus: { state: 'unconfirmed' as const } },
    { sandboxStatus: { state: 'interrupted' as const } },
    {
      sandboxStatus: { state: 'confirmed' as const, exitCode: 1 },
      exitCode: 1,
    },
  ])(
    'rejects ambiguous or unsuccessful completion without replay',
    async (overrides) => {
      result(overrides);
      await expect(
        writeSandboxFile(policy, request, new AbortController().signal),
      ).rejects.toThrow();
      expect(executeSandbox).toHaveBeenCalledTimes(1);
    },
  );
  // 【補足】起動前のガード: read-only ポリシーなら EROFS（読み取り専用ファイルシステム）エラー、
  // 既に中断済みのシグナルなら中断理由のエラーで、どちらもワーカーを起動せずに失敗すること。
  it('rejects read-only and pre-aborted requests before launching', async () => {
    await expect(
      writeSandboxFile(
        { ...policy, filesystem: 'read-only' },
        request,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'EROFS' });
    const ac = new AbortController();
    ac.abort(new Error('stopped'));
    await expect(writeSandboxFile(policy, request, ac.signal)).rejects.toThrow(
      'stopped',
    );
    expect(executeSandbox).not.toHaveBeenCalled();
  });
});
