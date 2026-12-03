/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatSshWorkspaceUrl,
  parseSshWorkspaceUrl,
  quoteSshArgument,
  sshCommand,
  SshWorkspaceClient,
} from './ssh-workspace.js';

// 【補足】このファイルの役割: ssh-workspace.ts（SSH 越しのリモートワークスペース操作）の単体テスト。
// - 前半: ssh:// URL の解析/整形、危険な URL の拒否、ssh コマンド引数の組み立て（安全なオプション固定・引用）。
// - 後半: SshWorkspaceClient の通信（stdin に JSON を送り、stdout の JSON フレームを読む）、
//   エラー伝播、キャンセル/タイムアウト時の kill、出力サイズ上限、UTF-8 分割の復元などを検証する。
// 実際の ssh は起動せず、node:child_process の spawn をモックして偽の子プロセス（fakeChild）を返す。
// SshWorkspaceClient は ssh-execution-environment.ts（リモート実行環境）から使われる。

// 【補足】vi.hoisted() はこのブロックを import より前に実行させる仕組み。vi.mock() のファクトリは
// ファイル読み込み時（テスト実行前）に巻き上げられて評価されるため、そこから参照するモック関数も
// 先に作っておく必要がある。ここでは spawn を差し替え、テストごとに戻り値（偽プロセス）を指定する。
const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

// 【補足】spawn が返す ChildProcess の最小限の偽物を作る。EventEmitter（'close' 等のイベント発火用）に
// stdin/stdout/stderr として PassThrough ストリーム（書いた内容をそのまま読める双方向ストリーム）を付ける。
// テストは stdin.read() で「クライアントが送った要求」を読み取り、stdout/stderr に書き込んで
// 「リモートからの応答」を模擬する。kill は呼ばれたかどうかを検証するためのスパイ。
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn(() => true),
  });
  return child;
}

// 【補足】URL 解析とコマンド組み立て（純粋関数）のテスト群。プロセスは起動しない。
describe('SSH workspace addresses and command construction', () => {
  // 【補足】ssh://ユーザー@ホスト:ポート/パス を解析→整形して元に戻ること（往復一致）を確認する。
  // パス中の %20（空白）や %E4%BD%A0...（「你好」）がデコードされ、整形時に再エンコードされること、
  // IPv6 アドレス [::1] は解析時に角括弧が外れ、整形時に付け直されることも検証している。
  it('round trips an SSH config alias with a user, port and encoded path', () => {
    const workspace = parseSshWorkspaceUrl(
      'ssh://dev@work-alias:2222/home/dev/a%20b/%E4%BD%A0%E5%A5%BD',
    );
    expect(workspace).toEqual({
      host: 'dev@work-alias',
      port: 2222,
      directory: '/home/dev/a b/你好',
    });
    expect(formatSshWorkspaceUrl(workspace)).toBe(
      'ssh://dev@work-alias:2222/home/dev/a%20b/%E4%BD%A0%E5%A5%BD',
    );
    expect(parseSshWorkspaceUrl('ssh://user@[::1]/project')).toEqual({
      host: 'user@::1',
      directory: '/project',
    });
    expect(
      formatSshWorkspaceUrl({ host: 'user@::1', directory: '/project' }),
    ).toBe('ssh://user@[::1]/project');
  });

  it.each([
    'file:///project',
    'ssh://host',
    'ssh://user:password@host/project',
    'ssh://user:@host/project',
    'ssh://@host/project',
    'ssh://host/project?token=value',
    'ssh://host/project#fragment',
    'ssh://-oProxyCommand=bad/project',
    'ssh://host\n/project',
    'ssh://user%20-oProxyCommand@host/project',
    'ssh://host/project%00name',
    'ssh://host:65536/project',
    'ssh://host:0/project',
    // 【補足】拒否すべき URL の一覧: ssh 以外のスキーム、パスなし、URL 内パスワード、空ユーザー、
    // クエリ/フラグメント付き、'-' で始まるホスト（ssh のオプションとして解釈される引数注入）、改行・
    // NUL 文字・空白を含む値、範囲外ポート（0 や 65536）。セキュリティ上、曖昧な入力は全て例外にする。
  ])('rejects malformed or unsafe address %s', (value) => {
    expect(() => parseSshWorkspaceUrl(value)).toThrow();
  });

  // 【補足】sshCommand() が生成する ssh 引数の検証。
  // 1. quoteSshArgument はシングルクォートで囲み、内部の ' を '"'"' に置き換える（POSIX シェルの定石）。
  //    これで `; $(touch sentinel)` のようなコマンド注入がリモートシェルで実行されない。
  // 2. 対話プロンプトを出さない BatchMode=yes、未知ホストを拒否する StrictHostKeyChecking=yes、
  //    エージェント/ポート転送の無効化など、安全側のオプションが常に付くこと。
  // 3. 引数末尾が「-p ポート -- ホスト コマンド」の順で、'--' によりホストがオプション扱いされないこと。
  // 4. '-F' で始まるホスト（設定ファイル差し替えの注入）は例外になること。
  it('uses fixed SSH options and keeps the target and quoted shell data separate', () => {
    const quoted = quoteSshArgument("/tmp/a'b; $(touch sentinel)");
    expect(quoted).toBe("'/tmp/a'\"'\"'b; $(touch sentinel)'");
    const command = sshCommand(
      { host: 'dev@alias', port: 2222, directory: '/work' },
      `cd ${quoted}`,
      true,
    );
    expect(command.file).toBe('ssh');
    expect(command.args).toContain('-tt');
    expect(command.args).toContain('BatchMode=yes');
    expect(command.args).toContain('StrictHostKeyChecking=yes');
    for (const option of [
      'ConnectionAttempts=1',
      'ConnectTimeout=10',
      'ServerAliveInterval=15',
      'ServerAliveCountMax=3',
      'ForwardAgent=no',
      'ClearAllForwardings=yes',
    ])
      expect(command.args).toContain(option);
    expect(command.args.slice(-5)).toEqual([
      '-p',
      '2222',
      '--',
      'dev@alias',
      `cd ${quoted}`,
    ]);
    expect(() =>
      sshCommand({ host: '-Fconfig', directory: '/work' }, 'true'),
    ).toThrow();
  });
});

// 【補足】SshWorkspaceClient の通信層のテスト群。各テストの前に新しい偽プロセスを用意し、
// spawn がそれを返すように設定する。afterEach で dispose（実行中の子プロセスの後始末）、
// モック呼び出し履歴のクリア、偽タイマーの解除を行い、テスト間の干渉を防ぐ。
describe('SSH workspace transport', () => {
  let child: ReturnType<typeof fakeChild>;
  let client: SshWorkspaceClient;
  beforeEach(() => {
    child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    client = new SshWorkspaceClient({ host: 'host', directory: '/work' });
  });
  afterEach(() => {
    client.dispose();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  // 【補足】リモート側の応答を模擬するヘルパー。stdout/stderr に内容を書き込み、終了コードを設定して
  // 'close' イベントを発火させる（実際の子プロセス終了と同じ流れでクライアントに結果を確定させる）。
  function finish(stdout: string, exitCode = 0, stderr = '') {
    child.stdout.write(stdout);
    child.stderr.write(stderr);
    child.exitCode = exitCode;
    child.emit('close', exitCode, null);
  }

  // 【補足】要求データ（パスやファイル内容）は ssh のコマンドライン引数ではなく stdin の JSON で送ること、
  // つまり危険な文字列 'name; $(bad)' が ssh 引数（最後の要素＝リモートコマンド）に現れないことを確認する。
  // あわせて、リモートが返した { ok: false, error: { code, message } } が、同じ code/message を持つ
  // 例外として呼び出し元に伝わること（hash_mismatch: 書き込み前にファイルが変更されていた）を検証する。
  it('sends JSON through stdin and propagates a structured filesystem error', async () => {
    const pending = client.request('write', {
      path: 'name; $(bad)',
      content: "a'\nb",
    });
    const input = child.stdin.read()?.toString() as string;
    expect(JSON.parse(input)).toEqual({
      root: '/work',
      operation: 'write',
      params: { path: 'name; $(bad)', content: "a'\nb" },
    });
    const args = mocks.spawn.mock.calls[0]![1] as string[];
    expect(args.at(-1)).not.toContain('name; $(bad)');
    finish(
      JSON.stringify({
        ok: false,
        error: { code: 'hash_mismatch', message: 'File changed' },
      }),
    );
    await expect(pending).rejects.toMatchObject({
      code: 'hash_mismatch',
      message: 'File changed',
    });
  });

  // 【補足】検索系操作（glob）の要求に、有効な ignore ファイル一覧（ignoreFiles）が付くことを確認する。
  // - 指定なし(undefined) → 既定の .qwenignore/.agentignore/.aiignore
  // - 空配列 → .qwenignore のみ
  // - 独自指定 → .qwenignore + 指定分。ただしワークスペース外を指す '../outside' は除外される
  // %j はパラメータを JSON 形式でテスト名に埋め込む指定。
  it.each([
    [undefined, ['.qwenignore', '.agentignore', '.aiignore']],
    [[], ['.qwenignore']],
    [
      ['.config/ignore', '../outside'],
      ['.qwenignore', '.config/ignore'],
    ],
  ])(
    'forwards effective ignore files for search: %j',
    async (custom, expected) => {
      client.dispose();
      client = new SshWorkspaceClient(
        { host: 'host', directory: '/work' },
        custom,
      );
      const pending = client.request('glob', { pattern: '**/*' });
      expect(
        JSON.parse(child.stdin.read()?.toString() as string),
      ).toMatchObject({
        params: { ignoreFiles: expected },
      });
      finish(
        JSON.stringify({ ok: true, result: { paths: [], truncated: false } }),
      );
      await expect(pending).resolves.toEqual({ paths: [], truncated: false });
    },
  );

  // 【補足】2 種類の応答形式を確認する。
  // 1. ファイル操作（probe）: stdout 全体が 1 つの JSON { ok: true, result } で、result がそのまま返る。
  // 2. コマンド実行（execute）: 改行区切りの JSON フレームが流れてくる形式。
  //    { stream: 'stdout'|'stderr', data: Base64 } が出力の断片、最後の { ok, result: { exitCode } } が終了。
  //    出力は onOutput コールバックで逐次通知され、最終結果には stdout/stderr が別々に集約される。
  // execute では watchStdin: true が送られ、stdin を閉じない（writableEnded=false）ことも検証する。
  // 【推測】stdin を開いたままにするのは、ローカル側の ssh が死んだらリモート側で stdin の EOF を検知して
  // コマンドを止められるようにするため。
  it('decodes filesystem results and streams shell stdout and stderr separately', async () => {
    const pending = client.request<{ directory: string }>('probe', {});
    finish(JSON.stringify({ ok: true, result: { directory: '/work' } }));
    await expect(pending).resolves.toEqual({ directory: '/work' });
    child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const onOutput = vi.fn();
    const shell = client.execute('exit 7', {
      directory: '/work/sub',
      onOutput,
    });
    const shellInput = child.stdin.read().toString();
    expect(shellInput.endsWith('\n')).toBe(true);
    expect(JSON.parse(shellInput)).toMatchObject({
      operation: 'execute',
      watchStdin: true,
    });
    expect(child.stdin.writableEnded).toBe(false);
    finish(
      [
        { stream: 'stdout', data: Buffer.from('output').toString('base64') },
        { stream: 'stderr', data: Buffer.from('error').toString('base64') },
        { ok: true, result: { exitCode: 7 } },
      ]
        .map((frame) => JSON.stringify(frame) + '\n')
        .join(''),
    );
    await expect(shell).resolves.toEqual({
      stdout: 'output',
      stderr: 'error',
      exitCode: 7,
    });
    expect(onOutput.mock.calls).toEqual([['output'], ['error']]);
  });

  // 【補足】ssh 自体が終了コード 255（接続断など）で終わり、終了フレームが届かなかった場合の検証。
  // リモートでコマンドが実行済みかどうか分からないため、エラーメッセージに「状態は不確実・再試行していない」
  // と明示し、勝手に再実行しない（spawn は 1 回だけ）。既に終了したプロセスを kill しないことも確認する。
  // 再試行しないのは、ファイル書き込みのような副作用のある操作を二重実行しないため。
  it('rejects a disconnected SSH request without killing an exited process or retrying', async () => {
    const pending = client.execute('touch remote-marker');
    finish('', 255, 'connection lost');
    await expect(pending).rejects.toMatchObject({
      code: 'ssh_failed',
      message: expect.stringMatching(/status is uncertain.*not retried/),
    });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
  });

  // 【補足】AbortController（中断シグナル AbortSignal の発行元）で中断したとき、ローカルの ssh 子プロセスを
  // SIGKILL し、code: 'cancelled' かつ「状態は不確実」というメッセージで reject されることを確認する。
  it('cancels an active connection and reports uncertain remote command status', async () => {
    const controller = new AbortController();
    const pending = client.execute('sleep 100', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      message: expect.stringContaining('status is uncertain'),
    });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  // 【補足】timeoutMs を超えたら SIGKILL で止め、code: 'timeout' で失敗すること、再実行しないことを確認。
  // vi.useFakeTimers() で setTimeout を偽物にし、advanceTimersByTimeAsync で時間を進めて待ち時間なしに検証する。
  // .catch で先にエラーを値として受け取っておくのは、時間を進める間に未処理の reject 警告が出ないようにするため。
  it('times out and kills the local SSH child without replaying a write', async () => {
    vi.useFakeTimers();
    const pending = client
      .execute('sleep 100', { timeoutMs: 20 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toMatchObject({ code: 'timeout' });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  // 【補足】2 つの後始末を確認する。
  // 1. stdout+stderr の合計が上限（32MiB）を超えたら code: 'output_limit' で失敗し、子プロセスを kill する
  //    （無限に出力するコマンドでメモリを食い尽くさないため）。
  // 2. dispose() すると実行中の要求は 'cancelled' で終わり、以後の新しい要求も spawn せずに 'cancelled' になる。
  it('bounds combined output and releases active children on disposal', async () => {
    const pending = client.execute('yes');
    child.stdout.write('x'.repeat(32 * 1024 * 1024));
    child.stderr.write('overflow');
    await expect(pending).rejects.toMatchObject({ code: 'output_limit' });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const next = client.execute('sleep 100');
    client.dispose();
    await expect(next).rejects.toMatchObject({ code: 'cancelled' });
    await expect(client.request('probe', {})).rejects.toMatchObject({
      code: 'cancelled',
    });
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });
  // 【補足】ユーザーのコマンド自体が 255 で終了した場合は、終了フレーム（ok: true, exitCode: 255）が
  // 届くので正常な結果として扱う。ssh の接続断（同じく 255）と区別できることの確認。
  it('distinguishes a completed exit 255 from a disconnected SSH transport', async () => {
    const pending = client.execute('exit 255');
    finish(JSON.stringify({ ok: true, result: { exitCode: 255 } }) + '\n');
    await expect(pending).resolves.toEqual({
      stdout: '',
      stderr: '',
      exitCode: 255,
    });
  });

  // 【補足】実行前のエラー（作業ディレクトリが存在しない等）は、コマンド出力ではなく構造化エラー
  // （code: 'path_not_found'）として reject されることを確認する。directory は params.path として送られる。
  it('reports a remote pre-execution error without presenting it as command output', async () => {
    const pending = client.execute('pwd', { directory: '/work/missing' });
    expect(JSON.parse(child.stdin.read().toString()).params.path).toBe(
      '/work/missing',
    );
    finish(
      JSON.stringify({
        ok: false,
        error: { code: 'path_not_found', message: 'Missing directory' },
      }) + '\n',
    );
    await expect(pending).rejects.toMatchObject({ code: 'path_not_found' });
  });

  // 【補足】マルチバイト文字が途中で分割されても文字化けしないことの検証。
  // - 「你好」の UTF-8 バイト列を 1 バイト目とそれ以降で別フレームに分ける（フレーム境界での分割）。
  // - さらに通信データ（wire）を 11 文字目で 2 回に分けて書き込む（JSON 行の途中でのチャンク分割）。
  // どちらの分割でも、最終的に stdout が '你好' に復元されることを確認する。
  it('preserves UTF-8 split between framed output records and transport chunks', async () => {
    const pending = client.execute('printf 你好');
    const bytes = Buffer.from('你好');
    const wire = [
      { stream: 'stdout', data: bytes.subarray(0, 1).toString('base64') },
      { stream: 'stdout', data: bytes.subarray(1).toString('base64') },
      { ok: true, result: { exitCode: 0 } },
    ]
      .map((frame) => JSON.stringify(frame) + '\n')
      .join('');
    child.stdout.write(wire.slice(0, 11));
    finish(wire.slice(11));
    await expect(pending).resolves.toMatchObject({
      stdout: '你好',
      exitCode: 0,
    });
  });

  // 【補足】ssh がホスト鍵検証失敗などで即終了すると、stdin への書き込みが EPIPE（相手側が閉じたパイプ）
  // エラーになる。その場合でも EPIPE ではなく、ssh が stderr に出した本当の原因
  // （'Host key verification failed.'）がエラーメッセージに残ることを確認する。
  it('retains the SSH diagnostic after an early stdin EPIPE', async () => {
    const pending = client.execute('pwd');
    child.stdin.emit(
      'error',
      Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
    );
    finish('', 255, 'Host key verification failed.');
    await expect(pending).rejects.toMatchObject({
      message: expect.stringContaining('Host key verification failed'),
    });
  });

  // 【補足】timeoutMs: 0 は「タイムアウトなし」の意味。5 分（300_000ms）進めても kill されないが、
  // AbortSignal による中断は引き続き効くことを確認する。
  it('allows a disabled command deadline while retaining cancellation', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = client
      .execute('sleep 100', { timeoutMs: 0, signal: controller.signal })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(child.kill).not.toHaveBeenCalled();
    controller.abort();
    expect(await pending).toMatchObject({ code: 'cancelled' });
  });

  // 【補足】Unix 系のみ（Windows ではスキップ）。ssh は detached: true で起動され独自のプロセスグループを持つ。
  // 中断時は process.kill(-pid, 'SIGKILL') のように負の PID を渡してグループ全体を kill する
  // （ssh が生んだ ProxyCommand 等の孫プロセスも残さないため）。そのため child.kill は使われない。
  // process.kill は spyOn で差し替え、finally で必ず元に戻す。
  it.skipIf(process.platform === 'win32')(
    'kills the detached SSH process group on cancellation',
    async () => {
      Object.assign(child, { pid: 12345 });
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
      try {
        const controller = new AbortController();
        const pending = client
          .execute('sleep 100', { signal: controller.signal })
          .catch((error: unknown) => error);
        expect(mocks.spawn).toHaveBeenLastCalledWith(
          'ssh',
          expect.any(Array),
          expect.objectContaining({ detached: true }),
        );
        controller.abort();
        expect(await pending).toMatchObject({ code: 'cancelled' });
        expect(kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
        expect(child.kill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
      }
    },
  );

  // 【補足】事前検証のテスト 2 件。どちらも ssh を起動する前（spawn 未呼び出し）に失敗することが重要。
  // - 要求 JSON が大きすぎる（32MiB の書き込み内容）→ 'too_large'
  // - timeoutMs が setTimeout の上限（2^31-1 ms ≒ 24.8 日）を超える → 'invalid_argument'。
  //   Node はこの上限を超えた値を 1ms に丸めるため、放置すると即タイムアウトしてしまう。
  it('rejects oversized requests before spawning SSH', async () => {
    await expect(
      client.request('write', { content: 'x'.repeat(32 * 1024 * 1024) }),
    ).rejects.toMatchObject({ code: 'too_large' });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('rejects timeouts that would overflow the Node timer before starting SSH', async () => {
    await expect(
      client.execute('pwd', { timeoutMs: 2_147_483_648 }),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
