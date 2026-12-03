/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 【補足】このファイルの役割: packages/cli/src/commands/sandbox.ts の `qwen sandbox` サブコマンドの単体テスト。
// `qwen sandbox` は「ツール実行用サンドボックス（tools.executionSandbox）」について
//   - 実効ポリシーの表示（引数なし）
//   - 閉じ込めの検証（--verify）
//   - 1 コマンドをサンドボックス内で実行（`qwen sandbox -- <cmd>`）
// を行う。ここでは実際のサンドボックス（bwrap 等）は起動せず、probe（バックエンドの事前確認）と
// execute（コマンド実行）をモックにして、次のような「境界の振る舞い」を検証する:
// 1. 設定が無い・probe が失敗した等の場合に、閉じ込められていないコマンドを絶対に実行しないこと（安全性）
// 2. 引数・標準入出力・終了コード・シグナル（SIGINT/SIGTERM）・EPIPE を本物のコマンドと同じように扱うこと
// 3. 書き込みの背圧（backpressure）を待ってから終了し、出力が欠けないこと
//
// 【補足】vi.hoisted() で作ったモック関数群。vi.mock() はファイル先頭に巻き上げられるため、
// ファクトリ内で参照する値は vi.hoisted() で先に作っておく必要がある。
//   settings / minimal … 通常の設定読み込み / --bare 用の最小設定
//   legacy  … 旧来の CLI 全体サンドボックス設定（loadSandboxConfig）
//   probe   … サンドボックスのバックエンド（bwrap 等）が使えるかの事前確認
//   execute … サンドボックス内でコマンドを実行する本体
//   stdout / stderr … 行単位の出力ヘルパー（レポート出力の確認用）
const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  minimal: vi.fn(),
  legacy: vi.fn(),
  probe: vi.fn(),
  execute: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
}));
vi.mock('../config/settings.js', () => ({
  loadSettings: mocks.settings,
  createMinimalSettings: mocks.minimal,
}));
vi.mock('../config/sandboxConfig.js', () => ({
  loadSandboxConfig: mocks.legacy,
}));
// 【補足】ポリシー生成は「設定値 + 固定のパス情報」を返すだけの簡易版にする。
// requestedBackend: 'auto' にしておき、probe 後の表示 `auto → bwrap` を確認できるようにする。
vi.mock('../config/execution-sandbox-config.js', () => ({
  createExecutionSandboxPolicy: (policy: object, workspace: string) => ({
    ...policy,
    requestedBackend: 'auto',
    workspace,
    state: '/state',
    installation: '/install',
  }),
}));
// 【補足】admitShellSandbox は渡されたポリシーをそのまま採用する（受け入れ判定は常に成功）。
vi.mock('@qwen-code/qwen-code-core/sandbox/runtime-shell-policy.js', () => ({
  admitShellSandbox: (params: { shellExecutionSandbox: unknown }) =>
    params.shellExecutionSandbox,
  probeShellSandbox: mocks.probe,
}));
vi.mock('@qwen-code/qwen-code-core/sandbox/execute-sandbox.js', () => ({
  executeSandbox: mocks.execute,
}));
vi.mock('../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
}));
import { sandboxCommand } from './sandbox.js';
// 【補足】「ツール実行サンドボックスが設定済み」の状態を表す設定。ワークスペースのみ書き込み可・ネットワーク遮断。
const configured = {
  tools: {
    executionSandbox: { filesystem: 'workspace-write', network: 'closed' },
  },
};
// 【補足】yargs を通さずにハンドラーを直接呼ぶヘルパー。args に `'--': [...]` を渡すと
// `qwen sandbox -- <cmd>` 相当（コマンド実行モード）になる。
async function run(args: Record<string, unknown> = {}) {
  await (sandboxCommand.handler as (argv: unknown) => Promise<void>)({
    _: ['sandbox'],
    $0: 'qwen',
    ...args,
  });
}
// 【補足】各テスト前の共通準備:
// - サンドボックス関連の環境変数を未設定にし、開発者の環境に左右されないようにする（vi.stubEnv は afterEach で戻る）
// - 既定は「設定済み・probe 成功（bwrap, full）・実行結果は終了コード 42」
// - process.exitCode をクリア（ハンドラーは終了コードをここに書くので、テスト間で持ち越さない）
beforeEach(() => {
  vi.clearAllMocks();
  for (const key of [
    'SANDBOX',
    'QWEN_SANDBOX',
    'QWEN_SANDBOX_NET',
    'QWEN_SANDBOX_PROXY_COMMAND',
    'PROXY_COMMAND',
    'QWEN_CODE_SIMPLE',
  ])
    vi.stubEnv(key, undefined);
  mocks.settings.mockReturnValue({ merged: configured });
  mocks.minimal.mockReturnValue({ merged: configured });
  mocks.legacy.mockResolvedValue(undefined);
  mocks.probe.mockImplementation(async (policy: object) => ({
    ...policy,
    effectiveBackend: 'bwrap',
    enforcement: 'full',
  }));
  mocks.execute.mockResolvedValue({
    result: Promise.resolve({ exitCode: 42, error: null, aborted: false }),
  });
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});
describe('qwen sandbox tool boundary', () => {
  // 【補足】設定が無い状態で `--sandbox` / `-s` の各書き方を yargs で解析し、旧来設定
  // loadSandboxConfig に渡る sandbox 値が正規化されること（大文字→小文字、'1'/'0' → true/false、
  // 複数指定は最後が勝つ）を確認する。表示だけの診断なので probe も execute も呼ばれてはならない。
  it.each([
    [[], undefined],
    [['--sandbox'], true],
    [['-s'], true],
    [['--sandbox', 'Docker'], 'docker'],
    [['-s', 'PODMAN'], 'podman'],
    [['--sandbox=FALSE'], false],
    [['--sandbox', '1'], true],
    [['--sandbox', '0'], false],
    [['--sandbox', 'docker', '-s', 'PODMAN'], 'podman'],
  ])('normalizes diagnostic selections %j to %s', async (flags, expected) => {
    mocks.settings.mockReturnValue({ merged: {} });
    await yargs(['sandbox', ...flags])
      .command(sandboxCommand)
      .exitProcess(false)
      .parseAsync();
    expect(mocks.legacy).toHaveBeenCalledOnce();
    expect(mocks.legacy.mock.calls[0]?.[0]).toEqual({});
    expect(mocks.legacy.mock.calls[0]?.[1].sandbox).toBe(expected);
    expect(process.exitCode).toBeUndefined();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  // 【補足】引数なしの `qwen sandbox` は、境界（tools）とバックエンドの解決結果（auto → bwrap）を表示し、
  // probe は行うがユーザーのコマンド（payload）は実行しないこと。
  it('reports actual scope and probes without running a user payload', async () => {
    await run();
    expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
      'Boundary: tools; backend: auto → bwrap (full)',
    );
    expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
      'traffic stay on the host',
    );
    expect(mocks.probe).toHaveBeenCalledOnce();
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  // 【補足】安全性の要。ポリシー未設定時にコマンドを渡されても、閉じ込め無しで実行せずエラー終了（1）する。
  it('does not run an unconfined payload when no policy is configured', async () => {
    mocks.settings.mockReturnValue({ merged: {} });
    await run({ '--': ['touch', '/outside'] });
    expect(process.exitCode).toBe(1);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  // 【補足】probe が失敗（例: ユーザー名前空間が使えない）したら、コマンドを実行せずに終了コード 1 にする。
  it('does not replay a payload after the backend probe fails', async () => {
    mocks.probe.mockRejectedValueOnce(new Error('fixture userns unavailable'));
    await run({ '--': ['touch', '/outside'] });
    expect(process.exitCode).toBe(1);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  // 【補足】--verify は検証用ファイルをホストの一時ディレクトリに作る。TMPDIR が「ディレクトリでない
  // 普通のファイル」を指していると作成に失敗するので、その原因（TMPDIR）を明示したエラーを出し、
  // probe の前に止まることを確認する。サンドボックスの問題と誤解させないためのメッセージ。
  it('reports an unusable host TMPDIR before attempting the backend probe', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-tmpdir-'));
    const temporaryRoot = path.join(root, 'not-a-directory');
    fs.writeFileSync(temporaryRoot, 'ordinary file');
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, temporaryRoot);
    try {
      await run({ verify: true });
      expect(process.exitCode).toBe(1);
      expect(mocks.stderr.mock.calls.flat().join('\n')).toContain(
        `host temporary directory ${temporaryRoot}`,
      );
      expect(mocks.stderr.mock.calls.flat().join('\n')).toContain(
        'Check TMPDIR and its permissions',
      );
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  // 【補足】旧来の「CLI 全体を bwrap で包む」方式を環境変数で指定した場合は、廃止済みである旨を伝えて
  // 設定エラー（FatalConfigError）の終了コード 52 で終わる（probe・実行はしない）。移行を促すための挙動。
  it.each(['SANDBOX', 'QWEN_SANDBOX'])(
    'migrates legacy %s without probing or launching',
    async (key) => {
      vi.stubEnv(key, 'bwrap');
      await run({ '--': ['touch', '/outside'] });
      expect(mocks.stderr.mock.calls.flat().join('\n')).toContain(
        'Whole-CLI bwrap has been removed',
      );
      expect(process.exitCode).toBe(52);
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    },
  );
  // 【補足】既にサンドボックス内で動く CLI（SANDBOX=docker が継承されている）でも、それは「ツール実行の
  // 閉じ込め」とは別物なので、ツール側は none と表示し、継承マーカーは括弧書きで区別して示す。
  it('reports inherited whole-CLI state separately from tool confinement', async () => {
    mocks.settings.mockReturnValue({ merged: {} });
    vi.stubEnv('SANDBOX', 'docker');
    await run();
    expect(mocks.stdout.mock.calls.flat().join('\n')).toContain(
      'Tool execution sandbox: none (inherited whole-CLI marker: docker)',
    );
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  // 【補足】--bare（ユーザー設定を読まない最小モード）でも、createMinimalSettings() 経由で
  // 管理者（operator）が定めたポリシーは残り、probe まで行われることを確認する。
  it('retains the operator policy in bare mode', async () => {
    await run({ bare: true });
    expect(mocks.minimal).toHaveBeenCalledOnce();
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(mocks.probe).toHaveBeenCalledOnce();
  });
  // 【補足】yargs が '1e5' や '0x10' を数値に変換したり、'$(...)' がシェル展開されたりしないこと。
  // コマンドは /usr/bin/env 経由で引数配列のまま渡される（シェルを介さない）ため、文字列がそのまま届く。
  // また子プロセスの終了コード 42 がそのまま qwen の終了コードになり、stdout にレポートが混ざらないことも確認する。
  it('preserves literal argv after yargs parsing and child exit status', async () => {
    await yargs([
      'sandbox',
      'printf',
      '--',
      '%s',
      '1e5',
      '0x10',
      'space separated',
      '$(touch /outside)',
    ])
      .command(sandboxCommand)
      .exitProcess(false)
      .parseAsync();
    expect(mocks.execute.mock.calls[0]?.[1]).toMatchObject({
      executable: '/usr/bin/env',
      args: [
        '--',
        'printf',
        '%s',
        '1e5',
        '0x10',
        'space separated',
        '$(touch /outside)',
      ],
    });
    expect(process.exitCode).toBe(42);
    expect(mocks.stdout).not.toHaveBeenCalled();
  });
  // 【補足】パイプやリダイレクトで使えるように、
  // - stdin が TTY でなければ子プロセスに引き継ぐ（inheritStdin: true）
  // - 出力は文字列にデコードせず生バイト（0xff 0x00 のような不正 UTF-8 も）のまま書き出す
  // ことを確認する。execute の 7 番目の引数（index 6）がストリーミング用オプション。
  it('inherits redirected stdin and preserves byte-exact output', async () => {
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk, callback) => {
        if (typeof callback === 'function')
          (callback as (error?: Error | null) => void)();
        return true;
      });
    mocks.execute.mockImplementationOnce(
      async (_policy, _payload, onOutput: (event: object) => void) => {
        onOutput({
          type: 'raw_data',
          chunk: Buffer.from([0xff, 0x00]),
          stream: 'stdout',
        });
        return {
          result: Promise.resolve({
            exitCode: 0,
            error: null,
            aborted: false,
          }),
        };
      },
    );

    await run({ '--': ['cat'] });

    expect(mocks.execute.mock.calls[0]?.[1]).toMatchObject({
      inheritStdin: true,
    });
    expect(mocks.execute.mock.calls[0]?.[6]).toEqual({
      streamStdout: true,
      streamRawOutput: true,
    });
    expect(write.mock.calls[0]?.[0]).toEqual(Buffer.from([0xff, 0x00]));
  });
  // 【補足】`qwen sandbox -- yes | head` のように読み手が先に閉じると stdout に EPIPE が発生する。
  // そのとき子プロセスを中断（AbortSignal 経由）し、Unix の慣習どおり終了コード 141（128 + SIGPIPE の 13）で
  // 終わること、EPIPE を余計なエラーとして表示しないことを確認する。
  // モックの execute は signal の 'abort' イベントで結果を解決する、つまり中断されるまで終わらない子プロセスを模している。
  it('aborts the confined command when a downstream reader closes', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(false);
    mocks.execute.mockImplementationOnce(
      async (
        _policy,
        _payload,
        onOutput: (event: object) => void,
        signal: AbortSignal,
      ) => {
        onOutput({
          type: 'raw_data',
          chunk: Buffer.from('payload'),
          stream: 'stdout',
        });
        return {
          result: new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () =>
                resolve({
                  exitCode: null,
                  error: null,
                  aborted: true,
                }),
              { once: true },
            );
          }),
        };
      },
    );
    const completion = run({ '--': ['yes'] });
    await vi.waitFor(() => expect(write).toHaveBeenCalled());

    process.stdout.emit(
      'error',
      Object.assign(new Error('broken pipe'), { code: 'EPIPE' }),
    );

    await completion;
    expect(mocks.execute.mock.calls[0]?.[3].aborted).toBe(true);
    expect(process.exitCode).toBe(141);
    expect(mocks.stderr.mock.calls.flat().join('\n')).not.toContain('EPIPE');
  });
  // 【補足】子プロセスは正常終了（0）したが、最後の書き込みが後から EPIPE で失敗したケース。
  // 書き込み完了コールバックを queueMicrotask で遅らせて再現し、それでも 141 が優先されることを確認する。
  it('preserves EPIPE exit status when the payload finishes before the final write fails', async () => {
    const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
    vi.spyOn(process.stdout, 'write').mockImplementation((_chunk, callback) => {
      if (typeof callback === 'function')
        queueMicrotask(() => {
          (callback as (error?: Error | null) => void)(error);
          process.stdout.emit('error', error);
        });
      return false;
    });
    mocks.execute.mockImplementationOnce(
      async (_policy, _payload, onOutput: (event: object) => void) => {
        onOutput({
          type: 'raw_data',
          stream: 'stdout',
          chunk: Buffer.from('tail'),
        });
        return {
          result: Promise.resolve({ exitCode: 0, error: null, aborted: false }),
        };
      },
    );
    await run({ '--': ['printf', 'tail'] });
    expect(process.exitCode).toBe(141);
  });

  // 【補足】背圧（backpressure）の確認。stdout.write が false を返す（バッファが一杯）と、
  // 書き込み完了コールバックが呼ばれるまでハンドラーは終了してはならない。先に終わってプロセスが
  // 終了すると、ファイルへリダイレクトした出力の末尾が失われるため。
  // 手順: 1) write を false で返す → 2) まだ completed が false → 3) コールバックを手動で呼ぶ → 4) 完了する。
  it('waits for redirected output backpressure before completing', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(false);
    mocks.execute.mockImplementationOnce(
      async (_policy, _payload, onOutput: (event: object) => void) => {
        onOutput({
          type: 'raw_data',
          chunk: Buffer.from('payload'),
          stream: 'stdout',
        });
        return {
          result: Promise.resolve({
            exitCode: 0,
            error: null,
            aborted: false,
          }),
        };
      },
    );
    let completed = false;
    const completion = run({ '--': ['printf', 'payload'] }).then(() => {
      completed = true;
    });
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    await Promise.resolve();
    expect(completed).toBe(false);
    const callback = write.mock.calls.at(-1)?.[1];
    if (typeof callback !== 'function')
      throw new Error('missing flush callback');
    (callback as (error?: Error | null) => void)();
    await completion;
    expect(completed).toBe(true);
  });
  // 【補足】実行が失敗しても、ハンドラーが登録した SIGINT/SIGTERM リスナーが finally で外され、
  // 呼び出し前の状態に戻ることを確認する（残ると Ctrl+C が効かなくなるなど他の処理に影響する）。
  it('restores signal listeners after failure', async () => {
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const before = signals.map((signal) => process.listeners(signal));
    mocks.execute.mockRejectedValueOnce(new Error('fixture launch failure'));
    await run({ '--': ['false'] });
    for (const [index, signal] of signals.entries())
      expect(process.listeners(signal)).toEqual(before[index]);
    expect(process.exitCode).toBe(1);
  });
  // 【補足】シグナルで中断された場合でも、それまでに受け取った stdout/stderr の出力は
  // すべて書き出し終わる（flush される）まで待ってから、130（SIGINT）/ 143（SIGTERM）で終わること。
  // stdout → stderr の順に完了コールバックを呼び、両方終わるまで completed が false のままであることを見る。
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'fences accepted output after %s cancellation',
    async (signal, code) => {
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(false);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(false);
      mocks.execute.mockImplementationOnce(
        async (_policy, _payload, onOutput: (event: object) => void) => {
          for (const stream of ['stdout', 'stderr'])
            onOutput({ type: 'raw_data', stream, chunk: Buffer.from('tail') });
          process.emit(signal);
          return {
            result: Promise.resolve({
              aborted: true,
              exitCode: null,
              error: null,
            }),
          };
        },
      );
      let completed = false;
      const completion = run({ '--': ['fixture'] }).then(() => {
        completed = true;
      });
      await vi.waitFor(() => expect(stdout.mock.calls).toHaveLength(2));
      expect(completed).toBe(false);
      const finish = (write: typeof stdout) => {
        const callback = write.mock.calls.at(-1)?.[1];
        if (typeof callback !== 'function')
          throw new Error('missing flush callback');
        (callback as (error?: Error | null) => void)();
      };
      finish(stdout);
      await Promise.resolve();
      expect(completed).toBe(false);
      finish(stderr);
      await completion;
      expect(process.exitCode).toBe(code);
    },
  );
  // 【補足】stdout が EPIPE で閉じた後でも、stderr への出力は有効なので書き切ってから終わること。
  // stdout は最初の 1 回だけ書かれ、stderr は 2 回（payload の出力 + レポート）書かれる。終了コードは EPIPE の 141。
  it('drains valid stderr after stdout closes, including after cancellation', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(false);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(false);
    mocks.execute.mockImplementationOnce(
      async (_policy, _payload, onOutput: (event: object) => void) => {
        for (const stream of ['stdout', 'stderr'])
          onOutput({ type: 'raw_data', stream, chunk: Buffer.from('tail') });
        process.emit('SIGINT');
        process.stdout.emit(
          'error',
          Object.assign(new Error('broken pipe'), { code: 'EPIPE' }),
        );
        return {
          result: Promise.resolve({
            aborted: true,
            exitCode: null,
            error: null,
          }),
        };
      },
    );
    let completed = false;
    const completion = run({ '--': ['fixture'] }).then(() => {
      completed = true;
    });
    await vi.waitFor(() => expect(stderr.mock.calls).toHaveLength(2));
    expect(stdout.mock.calls).toHaveLength(1);
    expect(completed).toBe(false);
    const callback = stderr.mock.calls.at(-1)?.[1];
    if (typeof callback !== 'function')
      throw new Error('missing stderr flush callback');
    (callback as (error?: Error | null) => void)();
    await completion;
    expect(process.exitCode).toBe(141);
  });
  // 【補足】SIGINT を受けたら、qwen 自身が即終了するのではなく、サンドボックス内の実行に中断を伝え
  // （execute の 4 番目の引数 = AbortSignal が aborted になる）、その終了を待ってから 130 で終わること。
  // `done!` の `!` は「代入済みで undefined ではない」と TypeScript に伝える非 null アサーション。
  it('forwards cancellation to the confined execution only', async () => {
    let done: (value: object) => void;
    mocks.execute.mockResolvedValueOnce({
      result: new Promise((resolve) => {
        done = resolve;
      }),
    });
    const completion = run({ '--': ['sleep', '99'] });
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
    process.emit('SIGINT');
    expect(mocks.execute.mock.calls[0]?.[3].aborted).toBe(true);
    done!({ aborted: true, exitCode: null, error: null });
    await completion;
    expect(process.exitCode).toBe(130);
  });
});
