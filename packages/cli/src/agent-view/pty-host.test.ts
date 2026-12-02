/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pty-host.ts（Agent View のワーカーを PTY（擬似端末）上で起動・管理する層）の
// ユニットテスト。検証対象は大きく 4 つ:
//   1. BoundedOutputRing: 上限付き出力バッファの切り詰めと UTF-8 文字境界の扱い
//   2. checkAgentViewPtyAvailability: PTY 実装の有無の判定
//   3. validateAgentViewLaunchConfig: 起動設定（launch file）の検証
//   4. launchAgentViewPtyHost: 起動コマンド・環境変数・端末名・kill/dispose 等のハンドル動作
// 本物の node-pty は使わず、ファイル末尾の createFakePty()/FakePtyProcess で偽の PTY を注入し、
// spawn に渡された引数やハンドル経由の操作を記録して検証する（ネイティブモジュール不要で決定的に動く）。
// 本番の呼び出し元は pty-host-process.ts の runAgentViewPtyHostProcess()。
import { describe, expect, it } from 'vitest';
import type { AgentViewLaunchFile } from './protocol.js';
import { PTY_HOST_AUTH_TOKEN_ENV, PTY_HOST_ID_ENV } from './pty-host-env.js';
import {
  AgentViewLaunchConfigError,
  AgentViewPtyUnavailableError,
  BoundedOutputRing,
  checkAgentViewPtyAvailability,
  launchAgentViewPtyHost,
  validateAgentViewLaunchConfig,
  type AgentViewPtyImplementation,
  type AgentViewPtyProcess,
  type AgentViewPtySpawnOptions,
} from './pty-host.js';

// 【補足】BoundedOutputRing のテスト群。ワーカーの出力は無制限に溜めるとメモリを圧迫するため
// 末尾 maxBytes だけを保持する。その際、切り詰め位置が UTF-8 多バイト文字の途中になると
// 表示時に置換文字（U+FFFD, '�'）が出るので、それが起きないことを重点的に確認している。
describe('BoundedOutputRing', () => {
  // 【補足】上限 5 バイトに計 6 バイト書くと、最も古い 1 バイト（'a'）だけが捨てられること、
  // および累計/保持/破棄バイト数のカウンタが正しいことを確認する。
  it('retains only the newest bytes', () => {
    const ring = new BoundedOutputRing(5);

    ring.append('abc');
    ring.append('def');

    expect(ring.toString()).toBe('bcdef');
    expect(ring.totalBytes).toBe(6);
    expect(ring.retainedBytes).toBe(5);
    expect(ring.droppedBytes).toBe(1);
  });

  // 【補足】1 チャンクだけで上限以上の場合（append 内の専用分岐）、末尾 maxBytes だけが残ることを確認する。
  it('truncates oversized chunks to the tail', () => {
    const ring = new BoundedOutputRing(4);

    ring.append('123456');

    expect(ring.toString()).toBe('3456');
    expect(ring.totalBytes).toBe(6);
    expect(ring.retainedBytes).toBe(4);
  });

  // 【補足】'a你b' は 1+3+1=5 バイト（'你' は UTF-8 で 3 バイト: E4 BD A0）。上限 4 なので
  // 末尾 4 バイト（E4 BD A0 'b'）が残り、結果は '你b'。切り詰め後に文字の途中から
  // 始まらず、置換文字（U+FFFD）が混ざらないことを確認する。
  it('does not retain partial UTF-8 characters when trimming', () => {
    const ring = new BoundedOutputRing(4);

    ring.append('a你b');

    expect(ring.toString()).toBe('你b');
    expect(ring.toString()).not.toContain('\uFFFD');
    expect(ring.retainedBytes).toBeLessThanOrEqual(5);
  });

  // 【補足】'🙂'(4 バイト: F0 9F 99 82) + '你'(3 バイト) = 7 バイトを上限 5 に入れる。
  // 末尾 5 バイトは 99 82 E4 BD A0 で、先頭の 99 82 は '🙂' の継続バイト（0x80〜0xBF）。
  // 上限超えの単一チャンク分岐でも trimUtf8Start で継続バイトが落とされ '你' だけになることを確認する。
  it('does not retain partial UTF-8 characters from oversized chunks', () => {
    const ring = new BoundedOutputRing(5);

    ring.append('🙂你');

    expect(ring.toString()).toBe('你');
    expect(ring.toString()).not.toContain('\uFFFD');
    expect(ring.retainedBytes).toBeLessThanOrEqual(5);
  });

  // 【補足】'€'(E2 82 AC) を 2 回の append に分割して渡す（PTY 出力は文字境界を気にせず届き得るため）。
  // 結合後 6 バイトを上限 4 に切り詰めると先頭が 82 AC（継続バイト）になるが、
  // それが除去されて 'BC' だけ残ることを確認する。
  it('does not retain partial UTF-8 characters across chunks', () => {
    const ring = new BoundedOutputRing(4);

    ring.append(Buffer.from([0x41, 0xe2, 0x82]));
    ring.append(Buffer.from([0xac, 0x42, 0x43]));

    expect(ring.toString()).toBe('BC');
    expect(ring.toString()).not.toContain('\uFFFD');
    expect(ring.retainedBytes).toBeLessThanOrEqual(4);
  });

  // 【補足】どちらのチャンクも単独では上限未満（5 バイトと 4 バイト）だが、合計 9 バイトで上限 6 を超える。
  // 通常の trim() 経路で先頭 3 バイトを捨てると '你' の途中（BD A0）から始まるため、
  // それが取り除かれて '你x' になることを確認する（単一チャンク分岐とは別経路の検証）。
  it('does not retain partial UTF-8 characters when sub-capacity chunks overflow', () => {
    const ring = new BoundedOutputRing(6);

    ring.append('ab你');
    ring.append('你x');

    expect(ring.toString()).toBe('你x');
    expect(ring.toString()).not.toContain('\uFFFD');
    expect(ring.retainedBytes).toBeLessThanOrEqual(6);
  });

  // 【補足】先頭が継続バイト（0xAA）のデータでも、上限を一度も超えていない（切り詰めていない）なら
  // 1 バイトも捨てないことを確認する。trim() は切り詰めが起きた場合だけ継続バイトを除去する仕様で、
  // 空きがあるのにデータを失う退行を防ぐ。
  it('keeps leading continuation bytes when the window never overflowed', () => {
    const ring = new BoundedOutputRing(23);

    ring.append(Buffer.from('aa35d7e816b5', 'hex'));

    expect(ring.toBuffer().toString('hex')).toBe('aa35d7e816b5');
    expect(ring.droppedBytes).toBe(0);
  });

  // 【補足】巨大チャンクの末尾を保持するとき、subarray（元バッファを共有するビュー）ではなく
  // コピーを持つことを確認する。ビューだと元の 1024 バイト全体がメモリに残り続けるうえ、
  // 呼び出し側が元バッファを書き換えると保持内容まで変わってしまう。
  it('copies the retained tail of oversized chunks off the source buffer', () => {
    const ring = new BoundedOutputRing(4);
    const source = Buffer.alloc(1024, 0x61);

    ring.append(source);
    // A retained subarray view would observe this mutation.
    //
    // 日本語
    // subarray のビューをそのまま保持していれば、この変更がビューにも現れる。
    source.fill(0x62);

    expect(ring.toString()).toBe('aaaa');
  });

  // 【補足】1 バイトの append を 1 万回行っても、内容とバイト数が正しく保たれることを確認する。
  // 内部では小さいチャンクを最大 8 KiB まで結合（coalesce）して配列の要素数増加を抑えている。
  it('coalesces small chunks while preserving the byte cap', () => {
    const ring = new BoundedOutputRing(1024 * 1024);

    for (let index = 0; index < 10_000; index++) {
      ring.append('x');
    }

    expect(ring.retainedBytes).toBe(10_000);
    expect(ring.toString()).toBe('x'.repeat(10_000));
  });
});

// 【補足】checkAgentViewPtyAvailability のテスト。ローダー関数を引数で差し替え（依存性注入）、
// node-pty が「ある」「無い」の両ケースを実環境に依存せず再現する。
describe('PTY availability', () => {
  // 【補足】ローダーが PTY 実装を返せば available: true と実装名（ここでは 'injected'）を返すこと。
  it('reports injected PTY availability', async () => {
    await expect(
      checkAgentViewPtyAvailability(async () => createFakePty()),
    ).resolves.toEqual({
      available: true,
      implementationName: 'injected',
    });
  });

  // 【補足】ローダーが null（node-pty 未導入や Bun ランタイム）を返しても例外にせず、
  // reason: 'missing' で「利用不可」を返すこと。呼び出し側が機能を無効化して続行できるようにするため。
  it('reports missing PTY without throwing', async () => {
    await expect(
      checkAgentViewPtyAvailability(async () => null),
    ).resolves.toEqual({
      available: false,
      reason: 'missing',
    });
  });
});

// 【補足】validateAgentViewLaunchConfig のテスト。launch ファイルは JSON から読むので型が保証されず、
// 実行時に各フィールドを手作業で検証する。不正な設定のまま PTY を起動しないための入口チェック。
describe('validateAgentViewLaunchConfig', () => {
  // 【補足】必須項目だけを持つ最小構成（createLaunch()）が受理されること。
  it('accepts a minimal launch config', () => {
    const result = validateAgentViewLaunchConfig(createLaunch());

    expect(result.ok).toBe(true);
  });

  // 【補足】空の argv・数値を含む env・0 列の端末を同時に渡し、最初のエラーで止まらず
  // すべてのエラーが errors に集められることを確認する。
  // expect.arrayContaining は「少なくともこれらの要素を含む」部分一致マッチャー。
  it('rejects malformed launch config fields', () => {
    const result = validateAgentViewLaunchConfig({
      ...createLaunch(),
      argv: [],
      env: { OK: 'yes', BAD: 1 },
      terminal: { columns: 0, rows: 24 },
    });

    expect(result).toEqual({
      ok: false,
      errors: expect.arrayContaining([
        'argv must not be empty',
        'env must contain only string values',
        'terminal.columns must be a positive integer',
      ]),
    });
  });

  // 【補足】任意項目 initialPrompt は省略可だが、存在するなら文字列でなければならないことを確認する。
  it('rejects a non-string initialPrompt', () => {
    const result = validateAgentViewLaunchConfig({
      ...createLaunch(),
      initialPrompt: 42,
    });

    expect(result).toEqual({
      ok: false,
      errors: expect.arrayContaining([
        'initialPrompt must be a string when present',
      ]),
    });
  });
});

// 【補足】launchAgentViewPtyHost のテスト群。偽 PTY（createFakePty）を options.pty に注入し、
// spawn に渡されたファイル・引数・オプション（cwd/端末名/サイズ/環境変数）と、
// 戻り値のハンドル（write/onData/resize/kill/shutdown/dispose/exited）の振る舞いを検証する。
// 特に環境変数のテストが多いのは、親プロセスの秘密情報や端末多重化ソフトの情報が
// ワーカーへ漏れると、セキュリティ問題や表示崩れにつながるため。
describe('launchAgentViewPtyHost', () => {
  // 【補足】fakeCommand に空文字列の要素があれば起動前に拒否し、spawn が一度も呼ばれないこと。
  it('rejects commands containing empty segments', async () => {
    const pty = createFakePty();

    await expect(
      launchAgentViewPtyHost(createLaunch(), {
        pty,
        fakeCommand: ['fake-worker', ''],
      }),
    ).rejects.toThrow('command must contain at least one non-empty string');

    expect(pty.spawnCalls).toEqual([]);
  });

  // 【補足】一連の基本動作を確認する:
  //   1. fakeCommand の先頭が file、残りが args として spawn に渡る
  //   2. cwd は launch.activeCwd、cols/rows は launch.terminal、handleFlowControl は false
  //   3. workerPid は偽プロセスの pid（1234）
  //   4. 出力は maxOutputBytes=8 で切り詰められ 'hello world' の末尾 8 バイト 'lo world' が残る
  //   5. onExit が発火すると exited Promise が { kind: 'exited', exitCode } で解決される
  it('spawns the provided fake command in a PTY and captures output', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), {
      pty,
      fakeCommand: ['fake-worker', '--script', 'ready'],
      maxOutputBytes: 8,
    });

    expect(pty.spawnCalls).toEqual([
      {
        file: 'fake-worker',
        args: ['--script', 'ready'],
        options: expect.objectContaining({
          cwd: '/repo/work',
          cols: 100,
          rows: 30,
          handleFlowControl: false,
        }),
      },
    ]);
    expect(handle.workerPid).toBe(1234);

    pty.process.emitData('hello');
    pty.process.emitData(' world');
    pty.process.emitExit({ exitCode: 0 });

    await expect(handle.exited).resolves.toEqual({
      kind: 'exited',
      exitCode: 0,
    });
    expect(handle.output.toString()).toBe('lo world');
  });

  // 【補足】fakeCommand を渡さない本番相当の経路では launch.argv がそのまま起動コマンドになること。
  // `?.` はオプショナルチェーン（要素が無ければ例外ではなく undefined を返す）。
  it('uses launch argv when no fake command is provided', async () => {
    const pty = createFakePty();

    await launchAgentViewPtyHost(createLaunch(), { pty });

    expect(pty.spawnCalls[0]?.file).toBe('qwen');
    expect(pty.spawnCalls[0]?.args).toEqual(['--agent-view-worker']);
  });

  // 【補足】supervisor が TERM=dumb / NO_COLOR / FORCE_COLOR=0 / CI のような環境（例: CI 上や
  // 色無し端末）で動いていても、ワーカーはそれを引き継がず xterm-256color のカラー端末として
  // 起動されることを確認する。引き継ぐと、後からアタッチした端末で色が出ない・非対話扱いになる。
  // process.env を書き換えるテストなので、try/finally で必ず元の値に戻し他テストへの影響を防いでいる
  // （元が未定義なら delete、定義済みなら再代入）。
  it('does not inherit color-disabling or CI supervisor environment into workers', async () => {
    const pty = createFakePty();
    const originalTerm = process.env['TERM'];
    const originalNoColor = process.env['NO_COLOR'];
    const originalForceColor = process.env['FORCE_COLOR'];
    const originalCi = process.env['CI'];
    process.env['TERM'] = 'dumb';
    process.env['NO_COLOR'] = '1';
    process.env['FORCE_COLOR'] = '0';
    process.env['CI'] = '1';
    try {
      await launchAgentViewPtyHost(createLaunch(), { pty });
    } finally {
      if (originalTerm === undefined) {
        delete process.env['TERM'];
      } else {
        process.env['TERM'] = originalTerm;
      }
      if (originalNoColor === undefined) {
        delete process.env['NO_COLOR'];
      } else {
        process.env['NO_COLOR'] = originalNoColor;
      }
      if (originalForceColor === undefined) {
        delete process.env['FORCE_COLOR'];
      } else {
        process.env['FORCE_COLOR'] = originalForceColor;
      }
      if (originalCi === undefined) {
        delete process.env['CI'];
      } else {
        process.env['CI'] = originalCi;
      }
    }

    expect(pty.spawnCalls[0]?.options.name).toBe('xterm-256color');
    expect(pty.spawnCalls[0]?.options.env['TERM']).toBe('xterm-256color');
    expect(pty.spawnCalls[0]?.options.env['NO_COLOR']).toBeUndefined();
    expect(pty.spawnCalls[0]?.options.env['FORCE_COLOR']).toBeUndefined();
    expect(pty.spawnCalls[0]?.options.env['CI']).toBeUndefined();
  });

  // 【補足】launch.env の TERM が空文字列なら既定の xterm-256color にフォールバックすること。
  // 実装は `launch.env['TERM'] || 'xterm-256color'` で、`??` ではなく `||` なので空文字列も置き換わる。
  it('falls back when launch TERM is empty', async () => {
    const pty = createFakePty();

    await launchAgentViewPtyHost(
      {
        ...createLaunch(),
        env: { TERM: '' },
      },
      { pty },
    );

    expect(pty.spawnCalls[0]?.options.name).toBe('xterm-256color');
    expect(pty.spawnCalls[0]?.options.env['TERM']).toBe('xterm-256color');
  });

  // 【補足】launch.env に TERM が指定されていれば、PTY の端末名（name）と環境変数 TERM の両方にそれが使われること。
  it('honours a launch-provided TERM for the pty name and worker env', async () => {
    const pty = createFakePty();

    await launchAgentViewPtyHost(
      {
        ...createLaunch(),
        env: { TERM: 'xterm-direct' },
      },
      { pty },
    );

    expect(pty.spawnCalls[0]?.options.name).toBe('xterm-direct');
    expect(pty.spawnCalls[0]?.options.env['TERM']).toBe('xterm-direct');
  });

  // 【補足】ハンドルの操作が偽 PTY に正しく伝わることを確認する:
  //   - write: Buffer を UTF-8 文字列に変換して渡す。'好'(E5 A5 BD) の前の '你'(E4 BD A0) を
  //     2 回の write に分割しても、StringDecoder が途中バイトを保持して 'hello 你好' に復元する
  //   - resize/pause/resume: そのまま PTY プロセスに委譲される（pause?.() は省略可能メソッドの呼び出し）
  //   - onData: 購読中のデータだけ受け取り、dispose 後の 'ignored' は届かない
  it('exposes PTY write, data subscription, and resize controls', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), { pty });
    const data: string[] = [];
    const disposable = handle.onData((chunk) => data.push(chunk));

    handle.write(Buffer.from('hello '));
    handle.write(Buffer.from([0xe4, 0xbd]));
    handle.write(Buffer.from([0xa0, 0xe5, 0xa5, 0xbd]));
    handle.resize({ columns: 120, rows: 40 });
    handle.pause?.();
    handle.resume?.();
    pty.process.emitData('output');
    disposable?.dispose();
    pty.process.emitData('ignored');

    expect(pty.process.input).toBe('hello 你好');
    expect(pty.process.resizes).toEqual([{ columns: 120, rows: 40 }]);
    expect(pty.process.pauses).toBe(1);
    expect(pty.process.resumes).toBe(1);
    expect(data).toEqual(['output']);
  });

  // 【補足】Windows では node-pty の kill にシグナル文字列を渡すと例外になるため、
  // kill('SIGKILL') も shutdown() も引数なし（undefined）で呼ばれることを確認する。
  // process.platform は読み取り専用なので Object.defineProperty で一時的に 'win32' に差し替え、
  // finally で必ず元に戻している（どの OS でも Windows 分岐を検証できるようにするため）。
  it('passes no signal to the pty on Windows', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), { pty });

    const original = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      handle.kill('SIGKILL');
      handle.shutdown?.();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: original,
        configurable: true,
      });
    }

    expect(pty.process.killCalls).toEqual([undefined, undefined]);
  });

  it('spawns the worker with the bundled ConPTY backend on Windows', async () => {
    // The inbox backend orphans a `conhost.exe --headless` per natural worker
    // exit (microsoft/node-pty#965); Windows workers must spawn with the
    // bundled backend, which releases its host reference right after spawn.
    //
    // 日本語
    // Windows 標準のバックエンドでは、ワーカーが自然終了するたびに `conhost.exe --headless` が
    // 残る（microsoft/node-pty#965）。Windows でワーカーを起動するときは、
    // 起動直後にホストへの参照を解放する同梱バックエンドを使う必要がある。
    //
    // 【補足】ここでは platform を 'win32' に偽装し、spawn オプションの useConptyDll が true になることを確認する。
    const pty = createFakePty();
    const original = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      await launchAgentViewPtyHost(createLaunch(), { pty });
    } finally {
      Object.defineProperty(process, 'platform', {
        value: original,
        configurable: true,
      });
    }

    expect(pty.spawnCalls[0]?.options.useConptyDll).toBe(true);
  });

  // 【補足】resetInput() で入力デコーダー（StringDecoder）が作り直され、前のアタッチで
  // 途中まで送られた多バイト文字の断片が次のアタッチの入力に混ざらないことを確認する。
  it('resets the input decoder between attach sessions', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), { pty });

    // 0xE4 0xBD are the first two bytes of U+4F60 (你); without a reset
    // they would leak into the next session as a replacement character.
    //
    // 日本語
    // 0xE4 0xBD は U+4F60（你）の先頭 2 バイト。リセットしなければ
    // 次のセッションに持ち越され、置換文字として現れる。
    handle.write(Buffer.from([0xe4, 0xbd]));
    handle.resetInput?.();
    handle.write(Buffer.from('A'));

    expect(pty.process.input).toBe('A');
  });

  // 【補足】親プロセスの環境変数は基本的にワーカーへ引き継がれる（AMBIENT_MARKER が届く）一方、
  // PTY ホスト認証トークン（秘密情報）・TMUX（親の端末多重化情報）・COLUMNS（古い端末幅）は
  // 除去され、TERM は親の 'ambient-term' ではなく xterm-256color に固定されることを確認する。
  // トークンが漏れるとワーカー側から PTY ホストへ不正に接続できてしまうため重要な検証。
  it('passes worker env while stripping host-only secrets', async () => {
    const pty = createFakePty();
    const previousToken = process.env[PTY_HOST_AUTH_TOKEN_ENV];
    const previousTerm = process.env['TERM'];
    const previousMarker = process.env['QWEN_AGENT_VIEW_AMBIENT_MARKER'];
    const previousTmux = process.env['TMUX'];
    const previousColumns = process.env['COLUMNS'];
    process.env[PTY_HOST_AUTH_TOKEN_ENV] = 'host-secret';
    process.env['TERM'] = 'ambient-term';
    process.env['QWEN_AGENT_VIEW_AMBIENT_MARKER'] = 'ambient-value';
    process.env['TMUX'] = '/tmp/tmux-501/default,123,0';
    process.env['COLUMNS'] = '200';
    try {
      await launchAgentViewPtyHost(createLaunch(), { pty });
    } finally {
      if (previousToken === undefined) {
        delete process.env[PTY_HOST_AUTH_TOKEN_ENV];
      } else {
        process.env[PTY_HOST_AUTH_TOKEN_ENV] = previousToken;
      }
      if (previousTerm === undefined) {
        delete process.env['TERM'];
      } else {
        process.env['TERM'] = previousTerm;
      }
      if (previousMarker === undefined) {
        delete process.env['QWEN_AGENT_VIEW_AMBIENT_MARKER'];
      } else {
        process.env['QWEN_AGENT_VIEW_AMBIENT_MARKER'] = previousMarker;
      }
      if (previousTmux === undefined) {
        delete process.env['TMUX'];
      } else {
        process.env['TMUX'] = previousTmux;
      }
      if (previousColumns === undefined) {
        delete process.env['COLUMNS'];
      } else {
        process.env['COLUMNS'] = previousColumns;
      }
    }

    expect(pty.spawnCalls[0]?.options.env).toEqual(
      expect.objectContaining({
        QWEN_AGENT_VIEW_WORKER: '1',
        QWEN_AGENT_VIEW_AMBIENT_MARKER: 'ambient-value',
        TERM: 'xterm-256color',
      }),
    );
    expect(
      pty.spawnCalls[0]?.options.env[PTY_HOST_AUTH_TOKEN_ENV],
    ).toBeUndefined();
    expect(pty.spawnCalls[0]?.options.env['TMUX']).toBeUndefined();
    expect(pty.spawnCalls[0]?.options.env['COLUMNS']).toBeUndefined();
  });

  // 【補足】launch.env 側にホスト専用キー（認証トークン・ホスト ID・TMUX/screen 関連・端末サイズ）を
  // 明示的に入れても、spawn 直前の除去処理（INTERNAL_ONLY_WORKER_ENV_KEYS）で必ず消えることを確認する。
  // 除去は「親の環境 + launch.env」をマージした後に行われるので、どちらから来ても漏れない。
  // `[PTY_HOST_AUTH_TOKEN_ENV]: ...` は計算プロパティ名（定数の値をキーにする構文）。
  it('strips host-only secrets even when the launch env re-adds them', async () => {
    const pty = createFakePty();

    await launchAgentViewPtyHost(
      {
        ...createLaunch(),
        env: {
          QWEN_AGENT_VIEW_WORKER: '1',
          [PTY_HOST_AUTH_TOKEN_ENV]: 'injected-token',
          [PTY_HOST_ID_ENV]: 'injected-host-id',
          TMUX: '/tmp/tmux-501/default,456,0',
          TMUX_PANE: '%1',
          STY: '12345.pts-0.host',
          WINDOW: '2',
          WINDOWID: '77594631',
          TERMCAP: 'SC|screen|VT 100/ANSI X3.64 virtual terminal',
          COLUMNS: '80',
          LINES: '60',
        },
      },
      { pty },
    );

    expect(pty.spawnCalls[0]?.options.env).toEqual(
      expect.objectContaining({ QWEN_AGENT_VIEW_WORKER: '1' }),
    );
    for (const key of [
      PTY_HOST_AUTH_TOKEN_ENV,
      PTY_HOST_ID_ENV,
      'TMUX',
      'TMUX_PANE',
      'STY',
      'WINDOW',
      'WINDOWID',
      'TERMCAP',
      'COLUMNS',
      'LINES',
    ]) {
      expect(pty.spawnCalls[0]?.options.env[key]).toBeUndefined();
    }
  });

  // 【補足】入れ子（Agent View のワーカー内で、さらに Agent View を使う）を想定したテスト。
  // 外側のワーカー用サイドバンド変数（QWEN_AGENT_VIEW_*）は親の環境から除去され、
  // launch.env で明示された内側ワーカー用の値（WORKER, TOKEN）だけが使われることを確認する。
  // 除去しないと、内側ワーカーが外側のセッション ID/ソケット/作業ディレクトリで状態報告してしまう。
  it('strips the inherited sideband identity but honors the launch env', async () => {
    const pty = createFakePty();
    const savedEnv: Record<string, string | undefined> = {};
    const outerKeys = [
      'QWEN_AGENT_VIEW_WORKER',
      'QWEN_AGENT_VIEW_SESSION_ID',
      'QWEN_AGENT_VIEW_SIDEBAND',
      'QWEN_AGENT_VIEW_TOKEN',
      'QWEN_AGENT_VIEW_ACTIVE_CWD',
    ];
    for (const key of outerKeys) {
      savedEnv[key] = process.env[key];
      process.env[key] = `outer-${key}`;
    }
    try {
      await launchAgentViewPtyHost(
        {
          ...createLaunch(),
          env: {
            QWEN_AGENT_VIEW_WORKER: '1',
            QWEN_AGENT_VIEW_TOKEN: 'inner-token',
          },
        },
        { pty },
      );
    } finally {
      for (const key of outerKeys) {
        if (savedEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = savedEnv[key];
        }
      }
    }

    const env = pty.spawnCalls[0]?.options.env ?? {};
    expect(env['QWEN_AGENT_VIEW_TOKEN']).toBe('inner-token');
    expect(env['QWEN_AGENT_VIEW_WORKER']).toBe('1');
    expect(env['QWEN_AGENT_VIEW_SESSION_ID']).toBeUndefined();
    expect(env['QWEN_AGENT_VIEW_SIDEBAND']).toBeUndefined();
    expect(env['QWEN_AGENT_VIEW_ACTIVE_CWD']).toBeUndefined();
  });

  // 【補足】同じキーが親の環境と launch.env の両方にある場合、launch.env が優先されること
  // （スプレッド構文 `{ ...inheritedEnv, ...launch.env }` で後勝ちになる）。
  it('lets the launch env override inherited process env values', async () => {
    const pty = createFakePty();
    const key = 'QWEN_AGENT_VIEW_MERGE_TEST';
    const previous = process.env[key];
    process.env[key] = 'inherited';
    try {
      await launchAgentViewPtyHost(
        { ...createLaunch(), env: { [key]: 'from-launch' } },
        { pty },
      );
    } finally {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }

    expect(pty.spawnCalls[0]?.options.env[key]).toBe('from-launch');
  });

  // 【補足】launch.env に TERM が無い既定ケースで、端末名と env.TERM の両方が xterm-256color になること。
  it('spawns the PTY with an explicit xterm-256color terminal name', async () => {
    const pty = createFakePty();

    await launchAgentViewPtyHost(createLaunch(), { pty });

    // node-pty overrides env.TERM with the spawn name, so both must agree.
    //
    // 日本語
    // node-pty は起動時の端末名で env.TERM を上書きするため、両者を一致させる。
    expect(pty.spawnCalls[0]?.options.name).toBe('xterm-256color');
    expect(pty.spawnCalls[0]?.options.env['TERM']).toBe('xterm-256color');
  });

  // 【補足】launch.env が上書きしない場合でも、親から継承した外側のサイドバンドトークンが
  // ワーカーに残らないこと（「上書きされるから問題ない」ケースに頼らない除去の検証）。
  it('strips an inherited sideband token the launch env does not replace', async () => {
    const pty = createFakePty();
    const previous = process.env['QWEN_AGENT_VIEW_TOKEN'];
    process.env['QWEN_AGENT_VIEW_TOKEN'] = 'outer-token';
    try {
      await launchAgentViewPtyHost(createLaunch(), { pty });
    } finally {
      if (previous === undefined) {
        delete process.env['QWEN_AGENT_VIEW_TOKEN'];
      } else {
        process.env['QWEN_AGENT_VIEW_TOKEN'] = previous;
      }
    }

    expect(
      pty.spawnCalls[0]?.options.env['QWEN_AGENT_VIEW_TOKEN'],
    ).toBeUndefined();
  });

  // 【補足】POSIX では kill に渡したシグナル（SIGKILL）がそのまま PTY プロセスへ渡ること。
  // Windows ではシグナルを渡さない仕様なので it.skipIf で実行環境が Windows のときはスキップする。
  it.skipIf(process.platform === 'win32')(
    'passes kill signals through to the PTY process',
    async () => {
      const pty = createFakePty();
      const handle = await launchAgentViewPtyHost(createLaunch(), { pty });

      handle.kill('SIGKILL');

      expect(pty.process.killCalls).toEqual(['SIGKILL']);
    },
  );

  // 【補足】dispose() で onData の購読が解除され、その後の出力（'leak'）がリングバッファに入らないこと。
  it('stops capturing output after dispose', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), { pty });
    pty.process.emitData('before');

    handle.dispose();
    pty.process.emitData('leak');

    expect(handle.output.toString()).toBe('before');
  });

  // 【補足】dispose() がワーカーを停止すること（POSIX は SIGTERM、Windows は引数なし）と、
  // 自然終了を待たずに exited が { kind: 'unreachable' } で解決されることを確認する。
  // 引数なし kill は POSIX で SIGHUP になり nohup 系のワーカーが止まらないため、SIGTERM を明示している。
  it('kills the PTY process when disposed', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), { pty });

    handle.dispose();

    expect(pty.process.killedWith).toBe(
      process.platform === 'win32' ? undefined : 'SIGTERM',
    );
    expect(pty.process.killCalls).toEqual(
      process.platform === 'win32' ? [undefined] : ['SIGTERM'],
    );
    await expect(handle.exited).resolves.toEqual({ kind: 'unreachable' });
  });

  // 【補足】shutdown()（穏やかな停止要求）が POSIX で SIGTERM を送ること。Windows ではスキップ。
  it.skipIf(process.platform === 'win32')(
    'gracefully shuts down the PTY process with SIGTERM',
    async () => {
      const pty = createFakePty();
      const handle = await launchAgentViewPtyHost(createLaunch(), { pty });

      handle.shutdown?.();

      expect(pty.process.killedWith).toBe('SIGTERM');
    },
  );

  // 【補足】options.pty を省略した場合は options.loadPty（本番では動的 import する loadAgentViewPty）
  // 経由で PTY 実装を取得して起動すること。
  it('loads PTY through the configured loader', async () => {
    const pty = createFakePty();
    const handle = await launchAgentViewPtyHost(createLaunch(), {
      loadPty: async () => pty,
    });

    expect(handle.workerPid).toBe(1234);
    expect(pty.spawnCalls).toHaveLength(1);
  });

  // 【補足】pty: null（利用不可）なら AgentViewPtyUnavailableError を投げること。
  // 専用のエラークラスにしているのは、呼び出し側が instanceof で原因を区別できるようにするため。
  it('throws a typed error when PTY is unavailable', async () => {
    await expect(
      launchAgentViewPtyHost(createLaunch(), { pty: null }),
    ).rejects.toBeInstanceOf(AgentViewPtyUnavailableError);
  });

  // 【補足】terminal が欠けた不正な設定では AgentViewLaunchConfigError を投げること
  // （PTY の取得より先に検証されるので、pty オプションが無くても起動は試みられない）。
  it('throws a typed error for invalid launch config', async () => {
    await expect(
      launchAgentViewPtyHost({ ...createLaunch(), terminal: undefined }),
    ).rejects.toBeInstanceOf(AgentViewLaunchConfigError);
  });
});

// 【補足】テスト用の最小限の有効な起動設定を毎回新しく作るヘルパー。
// 各テストは `{ ...createLaunch(), env: ... }` のようにスプレッドで一部だけ差し替えて使う。
function createLaunch(): AgentViewLaunchFile {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    argv: ['qwen', '--agent-view-worker'],
    env: { QWEN_AGENT_VIEW_WORKER: '1' },
    entrypoint: 'qwen',
    projectCwd: '/repo',
    activeCwd: '/repo/work',
    includeDirectories: [],
    terminal: {
      columns: 100,
      rows: 30,
    },
  };
}

// 【補足】偽の PTY 実装を作るヘルパー。戻り値の型 `A & { ... }` は交差型（intersection type）で、
// 本物と同じ AgentViewPtyImplementation の形に、検証用の process（偽プロセス）と
// spawnCalls（spawn 呼び出しの記録）を足したもの。spawn は常に同じ偽プロセスを返す。
function createFakePty(): AgentViewPtyImplementation & {
  process: FakePtyProcess;
  spawnCalls: Array<{
    file: string;
    args: readonly string[] | string;
    options: AgentViewPtySpawnOptions;
  }>;
} {
  const process = new FakePtyProcess();
  const spawnCalls: Array<{
    file: string;
    args: readonly string[] | string;
    options: AgentViewPtySpawnOptions;
  }> = [];

  return {
    name: 'injected',
    process,
    spawnCalls,
    module: {
      spawn(file, args, options): AgentViewPtyProcess {
        spawnCalls.push({ file, args, options });
        return process;
      },
    },
  };
}

// 【補足】node-pty の IPty の代わりに使う偽プロセス。書き込まれた入力・リサイズ・kill・pause/resume の
// 呼び出しをフィールドに記録し、emitData()/emitExit() でテストから出力や終了イベントを
// 任意のタイミングで発生させられる（本物の子プロセスを起動せずに非同期イベントを再現するため）。
class FakePtyProcess implements AgentViewPtyProcess {
  readonly pid = 1234;
  private dataCallbacks: Array<(data: string) => void> = [];
  private exitCallbacks: Array<
    (event: { exitCode: number; signal?: number }) => void
  > = [];
  input = '';
  resizes: Array<{ columns: number; rows: number }> = [];
  killedWith: string | undefined;
  killCalls: Array<string | undefined> = [];
  pauses = 0;
  resumes = 0;

  write(data: string): void {
    this.input += data;
  }

  onData(callback: (data: string) => void) {
    this.dataCallbacks.push(callback);
    return {
      dispose: () => {
        this.dataCallbacks = this.dataCallbacks.filter(
          (item) => item !== callback,
        );
      },
    };
  }

  onExit(callback: (event: { exitCode: number; signal?: number }) => void) {
    this.exitCallbacks.push(callback);
    return {
      dispose: () => {
        this.exitCallbacks = this.exitCallbacks.filter(
          (item) => item !== callback,
        );
      },
    };
  }

  kill(signal?: string): void {
    this.killCalls.push(signal);
    this.killedWith = signal;
  }

  resize(columns: number, rows: number): void {
    this.resizes.push({ columns, rows });
  }

  pause(): void {
    this.pauses += 1;
  }

  resume(): void {
    this.resumes += 1;
  }

  emitData(data: string): void {
    for (const callback of this.dataCallbacks) {
      callback(data);
    }
  }

  emitExit(event: { exitCode: number; signal?: number }): void {
    for (const callback of this.exitCallbacks) {
      callback(event);
    }
  }
}
