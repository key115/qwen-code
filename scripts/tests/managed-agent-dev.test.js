/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割:
// scripts/managed-agent-dev.js（`npm run dev:managed-agent` で起動する開発用ランチャー）の単体テスト。
// ランチャーは Managed Agent の Web Shell を開発するために、次の順でプロセスを起動・待機する:
//   1. 通常の `qwen serve` デーモン（daemon）
//   2. 非公開の Hosted Harness（`qwen serve --profile hosted-harness`）
//   3. 別途 Maven で起動する Spring 製 Managed Agent Server（Java）のヘルスチェック待ち
//   4. Web Shell の Vite 開発サーバー（Managed パネル選択済みの URL を開く）
// テスト対象は、引数解析・ポート選択・プロセス停止（kill）計画・spring.env の生成と安全な書き込み・
// HTTP ヘルス待機・URL 生成・スクリプト入口の挙動など、ランチャーを構成する純粋関数や小さな関数群。
// 【補足】実プロセスを起動しないよう node:child_process の spawn をモックしているのが大きな特徴。

// spawn returns a self-registering fake child so spawnDevProcess can be
// driven without a real process; spawnSync stays real for script-entry cases.
// spawn は「自身を登録する」偽の子プロセスを返すので、本物のプロセスなしで spawnDevProcess を
// 動かせる。spawnSync は、スクリプト入口（script entry）のテストのために本物のままにしておく。
// 【補足】vi.mock はモジュール単位のモック（Java の Mockito とは異なり、import 自体を差し替える）。
// vitest は vi.mock を import より前に巻き上げ（hoist）るので、下の import は差し替え後のモジュールを受け取る。
// importOriginal() で本物を取得し、spawn だけを偽物に置き換えている。
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    // No pid: a fake pushed into the module's children registry stays a
    // 'direct' kill target whose fake kill() is a no-op, so teardown code
    // can never signal a real process through this fixture.
    // pid を持たせない: モジュール内の子プロセス登録簿（children registry）に入った偽物は
    // 「直接 kill（direct）」の対象のままで、その kill() は何もしない。こうしておけば、後片付け
    // （teardown）処理がこのフィクスチャ経由で本物のプロセスにシグナルを送ることは決してない。
    // 【補足】pid があると「プロセスグループへ負の pid で kill」する経路に入り、偶然実在する
    // プロセスを殺してしまう危険があるため。
    spawn: vi.fn(() => ({
      on: vi.fn(),
      kill: vi.fn(),
      killed: false,
      pid: undefined,
      exitCode: null,
      signalCode: null,
    })),
    spawnSync: original.spawnSync,
  };
});

import {
  buildHarnessWiring,
  buildKillPlan,
  buildManagedWebShellPath,
  buildServeStages,
  buildSpringRecipeLines,
  buildWebShellLaunch,
  buildWebShellUrl,
  ensurePortFree,
  executeKillPlan,
  findAvailablePort,
  findWebPort,
  generateDaemonToken,
  generateHarnessSecrets,
  installTeardownHandlers,
  isLiveChild,
  launchWebShell,
  parseLauncherArgs,
  renderSpringEnv,
  renderSpringPs1Env,
  runJavaGate,
  runServeStages,
  spawnDevProcess,
  springEnvDir,
  springEnvFilePath,
  springEnvPs1FilePath,
  springEnvReuseWarning,
  springHealthExpectBody,
  TEARDOWN_SIGNALS,
  waitForHttpOk,
  writeSpringEnvFiles,
} from '../managed-agent-dev.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const script = path.join(__dirname, '..', 'managed-agent-dev.js');

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;
const onWindows = process.platform === 'win32';

// 【補足】parseLauncherArgs: コマンドライン引数（process.argv.slice(2)）をオプションオブジェクトに変換する。
// `--key value` と `--key=value` の両形式、値の欠落・不正ポート・同一ポート・非 http URL・
// Spring 側が invalid_tenant で拒否するテナント ID などを、起動前の早い段階でエラーにすることを検証する。
// 起動後に Java 側で失敗するより、引数の段階で分かりやすいメッセージを出す方が開発者に親切なため。
describe('parseLauncherArgs', () => {
  it('returns defaults with no arguments', () => {
    expect(parseLauncherArgs([])).toEqual({
      daemonPort: undefined,
      harnessPort: undefined,
      javaUrl: 'http://127.0.0.1:8080',
      tenant: 'local-java-demo',
      workspace: undefined,
      skipJavaWait: false,
    });
  });

  it('accepts separate and joined option forms', () => {
    expect(
      parseLauncherArgs([
        '--daemon-port',
        '4200',
        '--harness-port=4300',
        '--tenant',
        'team-a',
        '--workspace=/tmp/ws',
        '--skip-java-wait',
      ]),
    ).toEqual({
      daemonPort: 4200,
      harnessPort: 4300,
      javaUrl: 'http://127.0.0.1:8080',
      tenant: 'team-a',
      workspace: '/tmp/ws',
      skipJavaWait: true,
    });
  });

  it('rejects an unsupported option', () => {
    expect(() => parseLauncherArgs(['--port', '4170'])).toThrow(
      'Unsupported managed-agent-dev option: --port',
    );
  });

  it('rejects a missing value, including a following flag', () => {
    expect(() => parseLauncherArgs(['--tenant'])).toThrow(
      '--tenant requires a value.',
    );
    expect(() => parseLauncherArgs(['--tenant', '--skip-java-wait'])).toThrow(
      '--tenant requires a value.',
    );
    expect(() => parseLauncherArgs(['--tenant='])).toThrow(
      '--tenant requires a value.',
    );
  });

  it('rejects a value for the boolean flag', () => {
    expect(() => parseLauncherArgs(['--skip-java-wait=yes'])).toThrow(
      '--skip-java-wait does not take a value.',
    );
  });

  it('rejects ports outside a fixed pollable range', () => {
    expect(() => parseLauncherArgs(['--daemon-port=abc'])).toThrow(
      '--daemon-port must be an integer 1–65535',
    );
    expect(() => parseLauncherArgs(['--daemon-port=0'])).toThrow(
      '--daemon-port must be an integer 1–65535',
    );
    expect(() => parseLauncherArgs(['--harness-port', '65536'])).toThrow(
      '--harness-port must be an integer 1–65535',
    );
  });

  it('rejects two explicitly equal ports', () => {
    expect(() =>
      parseLauncherArgs(['--daemon-port', '4170', '--harness-port=4170']),
    ).toThrow('--daemon-port and --harness-port must differ.');
    expect(
      parseLauncherArgs(['--daemon-port=4170', '--harness-port=4270']),
    ).toMatchObject({ daemonPort: 4170, harnessPort: 4270 });
    expect(parseLauncherArgs(['--daemon-port=4270'])).toMatchObject({
      daemonPort: 4270,
      harnessPort: undefined,
    });
  });

  it('rejects a non-http java url', () => {
    expect(() => parseLauncherArgs(['--java-url=not-a-url'])).toThrow(
      '--java-url must be a valid URL',
    );
    expect(() => parseLauncherArgs(['--java-url=ftp://127.0.0.1'])).toThrow(
      '--java-url must be an http(s) URL',
    );
  });

  it('strips trailing slashes from the java url', () => {
    expect(
      parseLauncherArgs(['--java-url=http://127.0.0.1:8080/']).javaUrl,
    ).toBe('http://127.0.0.1:8080');
  });

  it('trims whitespace around the java url before validating', () => {
    expect(
      parseLauncherArgs(['--java-url', ' http://127.0.0.1:18218 ']).javaUrl,
    ).toBe('http://127.0.0.1:18218');
    expect(() => parseLauncherArgs(['--java-url=   '])).toThrow(
      '--java-url must be a valid URL',
    );
  });

  it('preserves values that contain an equals sign', () => {
    expect(parseLauncherArgs(['--workspace=/tmp/with=equals']).workspace).toBe(
      '/tmp/with=equals',
    );
  });

  it('rejects tenants Spring would refuse with invalid_tenant', () => {
    expect(() => parseLauncherArgs(['--tenant', 'team a'])).toThrow(
      '--tenant must match',
    );
    expect(() => parseLauncherArgs(['--tenant=team a/b?c'])).toThrow(
      '--tenant must match',
    );
    expect(() => parseLauncherArgs(['--tenant', 'x'.repeat(129)])).toThrow(
      '--tenant must match',
    );
    expect(parseLauncherArgs(['--tenant', 'a:b.c-d_e']).tenant).toBe(
      'a:b.c-d_e',
    );
    expect(parseLauncherArgs(['--tenant', 'x'.repeat(128)])?.tenant).toBe(
      'x'.repeat(128),
    );
    expect(parseLauncherArgs([]).tenant).toBe('local-java-demo');
  });
});

// 【補足】ensurePortFree: ユーザーが明示指定（pin）したポートが既に使われていたら、ヘルス待機より前に
// 即座にエラーにする。使用中ポートのまま起動すると、別プロセスの応答を「起動成功」と誤認しかねないため。
// テストでは net.createServer().listen(0) で OS に空きポートを割り当てさせ、それを占有/解放して使う。
describe('ensurePortFree', () => {
  it('rejects a busy pinned port before any health wait', async () => {
    const blocker = net.createServer();
    await new Promise((resolveListen) =>
      blocker.listen(0, '127.0.0.1', resolveListen),
    );
    const occupied = blocker.address().port;
    try {
      await expect(ensurePortFree(occupied, '--daemon-port')).rejects.toThrow(
        `--daemon-port ${occupied} is already in use`,
      );
    } finally {
      await new Promise((resolveClose) => blocker.close(resolveClose));
    }
  });

  it('resolves on a free pinned port', async () => {
    const blocker = net.createServer();
    await new Promise((resolveListen) =>
      blocker.listen(0, '127.0.0.1', resolveListen),
    );
    const free = blocker.address().port;
    await new Promise((resolveClose) => blocker.close(resolveClose));
    await expect(
      ensurePortFree(free, '--harness-port'),
    ).resolves.toBeUndefined();
  });
});

// 【補足】findAvailablePort(start, excluded, host): start から順に空きポートを探す。
// excluded（既に他の段で使うと決めたポートの Set）はプローブせずに飛ばすこと、
// 指定したアドレスファミリー（IPv4 / IPv6）での見え方だけで判定することを検証する。
describe('findAvailablePort', () => {
  it('skips an excluded port without probing it', async () => {
    const blocker = net.createServer();
    await new Promise((resolveListen) =>
      blocker.listen(0, '127.0.0.1', resolveListen),
    );
    const occupied = blocker.address().port;
    const logs = [];
    const spy = vi
      .spyOn(console, 'log')
      .mockImplementation((msg) => logs.push(String(msg)));
    try {
      const found = await findAvailablePort(occupied, new Set([occupied]));
      expect(found).not.toBe(occupied);
      expect(logs.some((line) => line.includes(`${occupied}`))).toBe(false);
    } finally {
      spy.mockRestore();
      await new Promise((resolveClose) => blocker.close(resolveClose));
    }
  });

  it('walks by family and reports only its own family’s view', async () => {
    // On IPv6-first hosts Vite binds ::1 only; a probe on the other family
    // cannot see that hold, which the web probe must not share. The exact
    // port the blind-side probe returns is a kernel choice (a cross-family
    // ephemeral collision is legal), so only the direction is pinned, plus
    // the guarantee that whatever it returns is free on that family.
    // IPv6 優先のホストでは Vite は ::1 だけにバインドする。別のアドレスファミリー（IPv4）での
    // プローブ（空き確認）からはその占有が見えないが、Web 用プローブがその見え方を共有しては
    // いけない。IPv4 側（見えない側）のプローブが返す具体的なポートはカーネル次第（ファミリーを
    // またいだエフェメラルポートの衝突は合法）なので、固定するのは「進む方向（held 以上）」と
    // 「返したポートがそのファミリーで本当に空いている」ことだけにする。
    // 【補足】::1 にバインドできない（IPv6 無効）環境ではテストを何もせず return する。
    const viteStandIn = net.createServer();
    const bound = await new Promise((resolveListen) => {
      viteStandIn.once('error', () => resolveListen(false));
      viteStandIn.listen(0, '::1', () => resolveListen(true));
    });
    if (!bound) {
      return;
    }
    const held = viteStandIn.address().port;
    try {
      expect(await findAvailablePort(held, new Set(), '::1')).not.toBe(held);
      const blind = await findAvailablePort(held, new Set(), '127.0.0.1');
      expect(blind).toBeGreaterThanOrEqual(held);
      const check = net.createServer();
      await new Promise((resolveListen, rejectListen) => {
        check.once('error', rejectListen);
        check.listen(blind, '127.0.0.1', resolveListen);
      });
      await new Promise((resolveClose) => check.close(resolveClose));
    } finally {
      await new Promise((resolveClose) => viteStandIn.close(resolveClose));
    }
  });
});

// 【補足】findWebPort: Vite 開発サーバー用のポートを選ぶ。Vite は 'localhost' が解決される
// アドレス（IPv4 の 127.0.0.1 か IPv6 の ::1）にバインドするので、dns.lookup('localhost') の結果と
// 同じファミリーでプローブしなければ占有を見逃す。既定ポート 5174 が埋まっていれば 5183 までの範囲で次を探す。
// 環境によって localhost が解決できない / バインドできない場合は、テストを黙って終える（return）。
describe('findWebPort', () => {
  it('probes the family Vite actually binds', async () => {
    const localAddress = await new Promise((resolveLookup) => {
      dns.lookup('localhost', (_err, address) => resolveLookup(address));
    });
    if (!localAddress) {
      return;
    }
    const viteStandIn = net.createServer();
    const bound = await new Promise((resolveListen) => {
      viteStandIn.once('error', () => resolveListen(false));
      viteStandIn.listen(0, localAddress, () => resolveListen(true));
    });
    if (!bound) {
      return;
    }
    const held = viteStandIn.address().port;
    try {
      expect(await findWebPort(new Set())).not.toBe(held);
    } finally {
      await new Promise((resolveClose) => viteStandIn.close(resolveClose));
    }
  });

  it('skips DEFAULT_WEB_PORT when Vite’s family already holds it', async () => {
    const localAddress = await new Promise((resolveLookup) => {
      dns.lookup('localhost', (_err, address) => resolveLookup(address));
    });
    if (!localAddress) {
      return;
    }
    const viteStandIn = net.createServer();
    const bound = await new Promise((resolveListen) => {
      viteStandIn.once('error', () => resolveListen(false));
      viteStandIn.listen(5174, localAddress, () => resolveListen(true));
    });
    if (!bound) {
      return;
    }
    try {
      const found = await findWebPort(new Set());
      expect(found).toBeGreaterThan(5174);
      expect(found).toBeLessThanOrEqual(5183);
    } finally {
      await new Promise((resolveClose) => viteStandIn.close(resolveClose));
    }
  });
});

// 【補足】buildKillPlan(isWin, hasPid): 子プロセスの止め方を決める純粋関数。
//   - Windows かつ pid あり → taskkill（/T で子孫ごと強制終了）
//   - POSIX かつ pid あり → process-group（負の pid でプロセスグループごと SIGTERM）
//   - pid なし → direct（child.kill() を直接呼ぶ）
// 【補足】npm/tsx 経由で起動した子は孫プロセスを持つので、子だけ殺すと孫（実サーバー）が残ってしまう。
// それを防ぐための「ツリーごと停止」の設計。
describe('buildKillPlan', () => {
  it('uses a tree kill on Windows, a process group on POSIX', () => {
    expect(buildKillPlan(true, true)).toEqual({ kind: 'taskkill' });
    expect(buildKillPlan(false, true)).toEqual({ kind: 'process-group' });
    expect(buildKillPlan(true, false)).toEqual({ kind: 'direct' });
    expect(buildKillPlan(false, false)).toEqual({ kind: 'direct' });
  });
});

// 【補足】executeKillPlan(plan, pid, child, runners): buildKillPlan の結果を実行する。
// runners（taskkill / killProcess）は依存性注入（DI）用の引数で、テストでは vi.fn() を渡して
// 実際のプロセス停止を起こさずに「どう呼ばれたか」だけを確認する。省略時は本物の実装が使われる。
describe('executeKillPlan', () => {
  it('runs taskkill /T on the Windows plan', () => {
    const taskkill = vi.fn();
    executeKillPlan(
      { kind: 'taskkill' },
      1234,
      { kill: vi.fn() },
      { taskkill, killProcess: vi.fn() },
    );
    expect(taskkill).toHaveBeenCalledWith(['/pid', '1234', '/T', '/F']);
  });

  it('signals the process group on the POSIX plan', () => {
    const killProcess = vi.fn();
    executeKillPlan(
      { kind: 'process-group' },
      1234,
      { kill: vi.fn() },
      { taskkill: vi.fn(), killProcess },
    );
    expect(killProcess).toHaveBeenCalledWith(-1234, 'SIGTERM');
  });

  it('falls back to a direct kill when there is no pid', () => {
    const directChild = { kill: vi.fn() };
    executeKillPlan({ kind: 'direct' }, undefined, directChild, {
      taskkill: vi.fn(),
      killProcess: vi.fn(),
    });
    expect(directChild.kill).toHaveBeenCalled();
  });

  it('defaults to signalling the process group through process.kill', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      // No runners argument: killChild's production call site hits this
      // default, which must target the NEGATIVE pid.
      // runners 引数を渡さない: 本番の killChild の呼び出し箇所はこの既定経路を通るので、
      // 必ず「負の pid」を対象にしなければならない。
      // 【補足】POSIX では process.kill(-pid) がプロセスグループ全体（子の子まで）へのシグナルになる。
      executeKillPlan({ kind: 'process-group' }, 4242, { kill: vi.fn() });
      expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM');
    } finally {
      killSpy.mockRestore();
    }
  });
});

// 【補足】TEARDOWN_SIGNALS: 受け取ったら子プロセスを片付けて終了するシグナルの一覧。
// Windows には SIGHUP / SIGQUIT が無いので、POSIX のときだけ含まれることを確認する。
describe('TEARDOWN_SIGNALS', () => {
  it('covers SIGINT, SIGTERM and (on POSIX) SIGHUP and SIGQUIT', () => {
    expect(TEARDOWN_SIGNALS).toContain('SIGINT');
    expect(TEARDOWN_SIGNALS).toContain('SIGTERM');
    if (process.platform === 'win32') {
      expect(TEARDOWN_SIGNALS).not.toContain('SIGHUP');
      expect(TEARDOWN_SIGNALS).not.toContain('SIGQUIT');
    } else {
      expect(TEARDOWN_SIGNALS).toContain('SIGHUP');
      expect(TEARDOWN_SIGNALS).toContain('SIGQUIT');
    }
  });
});

// 【補足】installTeardownHandlers: 各 teardown シグナルと 'exit' イベントに process.on でハンドラーを登録する。
// process.on をスパイ（mockImplementation で実登録を抑止）し、登録順と関数であることだけを確認する。
// 'exit' のハンドラーは、どんな終わり方でも子プロセスを刈り取る（reap）ための最後の砦。
describe('installTeardownHandlers', () => {
  it('registers one handler per teardown signal plus the exit reaper', () => {
    const onSpy = vi.spyOn(process, 'on').mockImplementation(() => process);
    try {
      installTeardownHandlers();
      const registered = onSpy.mock.calls.map((call) => call[0]);
      expect(registered).toEqual([...TEARDOWN_SIGNALS, 'exit']);
      for (const [, handler] of onSpy.mock.calls) {
        expect(typeof handler).toBe('function');
      }
    } finally {
      onSpy.mockRestore();
    }
  });
});

// 【補足】isLiveChild: Node.js の ChildProcess は終了すると exitCode か signalCode のどちらかが
// null 以外になる。両方 null のときだけ「まだ生きている」と判定することを検証する（停止済みの子を再度 kill しないため）。
describe('isLiveChild', () => {
  it('is true only while both exit channels are unset', () => {
    expect(isLiveChild({ exitCode: null, signalCode: null })).toBe(true);
    expect(isLiveChild({ exitCode: 0, signalCode: null })).toBe(false);
    expect(isLiveChild({ exitCode: 130, signalCode: null })).toBe(false);
    expect(isLiveChild({ exitCode: 0, signalCode: 'SIGKILL' })).toBe(false);
    expect(isLiveChild({ exitCode: null, signalCode: 'SIGKILL' })).toBe(false);
  });
});

// 【補足】spawnDevProcess: 開発用の子プロセスを起動し登録簿に記録する。POSIX では detached: true で
// 新しいプロセスグループのリーダーにする必要がある（そうしないと負の pid による kill がグループに届かない）。
// spawn はファイル冒頭の vi.mock で偽物になっているので、渡したオプションだけを検査できる。
describe('spawnDevProcess', () => {
  it('spawns POSIX children detached so a negative-pid kill reaches the group', () => {
    spawnDevProcess('detached-witness', 'echo', ['x'], {});
    expect(spawn).toHaveBeenCalledWith(
      'echo',
      ['x'],
      expect.objectContaining({ detached: process.platform !== 'win32' }),
    );
  });
});

// 【補足】renderSpringEnv: Maven で起動する Spring サーバー向けの env ファイル（spring.env）の本文を作る。
// 開発者は `source spring.env` してから Spring を起動し、Hosted Harness への接続先（BASE_URL）・
// 認証トークン・能力ダイジェスト（capability digest: Harness の同一性を確かめる値）を Spring に渡す。
describe('renderSpringEnv', () => {
  it('exports the four harness wiring values Spring needs', () => {
    const content = renderSpringEnv({
      harnessPort: 4270,
      harnessToken: 'harness-token',
      capabilityDigest: VALID_DIGEST,
    });
    expect(content).toContain(
      `export QWEN_MANAGED_AGENT_HARNESS_ENABLED='true'`,
    );
    expect(content).toContain(
      `export QWEN_MANAGED_AGENT_HARNESS_BASE_URL='http://127.0.0.1:4270'`,
    );
    expect(content).toContain(
      `export QWEN_MANAGED_AGENT_HARNESS_TOKEN='harness-token'`,
    );
    expect(content).toContain(
      `export QWEN_MANAGED_AGENT_CAPABILITY_DIGEST='${VALID_DIGEST}'`,
    );
    expect(content.startsWith('#')).toBe(true);
    expect(content.endsWith('\n')).toBe(true);
  });
});

describe('Session Store wiring in spring.env', () => {
  // Without these the Hosted Harness rejects every POST /session
  // (invalid_managed_session_store) and each Managed Turn fails.
  // これらの設定が無いと、Hosted Harness はすべての POST /session を
  // （invalid_managed_session_store で）拒否し、Managed のターンがことごとく失敗する。
  // 【補足】spring.env は POSIX シェル用（export X='…'）、spring.env.ps1 は PowerShell 用（$env:X='…'）の
  // 2 種類を出力するので、両方の表記で同じ値になっていることを確認する。
  it('enables the Store on the Java URL in both renderings', () => {
    const input = {
      harnessPort: 4270,
      harnessToken: 't',
      capabilityDigest: VALID_DIGEST,
      javaUrl: 'http://127.0.0.1:18218',
    };
    const sh = renderSpringEnv(input);
    const ps1 = renderSpringPs1Env(input);
    expect(sh).toContain(
      `export QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED='true'`,
    );
    expect(sh).toContain(
      `export QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL='http://127.0.0.1:18218'`,
    );
    expect(sh).toMatch(/^export QWEN_MANAGED_AGENT_WORKSPACE_ID='[^']+'$/m);
    expect(ps1).toContain(
      `$env:QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED='true'`,
    );
    expect(ps1).toContain(
      `$env:QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL='http://127.0.0.1:18218'`,
    );
    expect(ps1).toMatch(/^\$env:QWEN_MANAGED_AGENT_WORKSPACE_ID='[^']+'$/m);
  });

  it('defaults the Store URL to the default Java URL', () => {
    expect(
      renderSpringEnv({
        harnessPort: 4270,
        harnessToken: 't',
        capabilityDigest: VALID_DIGEST,
      }),
    ).toContain(
      `export QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL='http://127.0.0.1:8080'`,
    );
  });

  it('quotes a Java URL that carries a single quote', () => {
    const input = {
      harnessPort: 4270,
      harnessToken: 't',
      capabilityDigest: VALID_DIGEST,
      javaUrl: "http://127.0.0.1:8080/a'b",
    };
    expect(renderSpringEnv(input)).toContain(
      `SESSION_STORE_BASE_URL='http://127.0.0.1:8080/a'\\''b'`,
    );
    expect(renderSpringPs1Env(input)).toContain(
      `SESSION_STORE_BASE_URL='http://127.0.0.1:8080/a''b'`,
    );
  });
});

describe('SERVER_PORT wiring in spring.env', () => {
  // Without it Spring binds 8080 no matter what --java-url said, and the
  // launcher waits on a port nothing serves.
  // これが無いと Spring は --java-url の指定に関係なく 8080 にバインドし、ランチャーは
  // 誰も応答しないポートを待ち続けることになる。
  it('pins SERVER_PORT from a loopback http --java-url in both renderings', () => {
    const input = {
      harnessPort: 4270,
      harnessToken: 't',
      capabilityDigest: VALID_DIGEST,
      javaUrl: 'http://127.0.0.1:18218',
    };
    expect(renderSpringEnv(input)).toContain(`export SERVER_PORT='18218'`);
    expect(renderSpringPs1Env(input)).toContain(`$env:SERVER_PORT='18218'`);
  });

  it('pins the default port too, and skips https and non-loopback URLs', () => {
    const base = {
      harnessPort: 4270,
      harnessToken: 't',
      capabilityDigest: VALID_DIGEST,
    };
    expect(renderSpringEnv(base)).toContain(`export SERVER_PORT='8080'`);
    expect(
      renderSpringEnv({ ...base, javaUrl: 'https://127.0.0.1:8443' }),
    ).not.toContain('SERVER_PORT');
    expect(
      renderSpringPs1Env({ ...base, javaUrl: 'https://127.0.0.1:8443' }),
    ).not.toContain('SERVER_PORT');
    expect(
      renderSpringEnv({ ...base, javaUrl: 'http://10.0.0.5:8080' }),
    ).not.toContain('SERVER_PORT');
  });
});

// 【補足】renderSpringPs1Env: spring.env と同じ 4 値を PowerShell 構文（$env:NAME='値'）で出力する。
// Windows の開発者が `. spring.env.ps1` で読み込めるようにするための版。
describe('renderSpringPs1Env', () => {
  it('emits the same four values in PowerShell syntax', () => {
    const content = renderSpringPs1Env({
      harnessPort: 4270,
      harnessToken: 'harness-token',
      capabilityDigest: VALID_DIGEST,
    });
    expect(content).toContain(`$env:QWEN_MANAGED_AGENT_HARNESS_ENABLED='true'`);
    expect(content).toContain(
      `$env:QWEN_MANAGED_AGENT_HARNESS_BASE_URL='http://127.0.0.1:4270'`,
    );
    expect(content).toContain(
      `$env:QWEN_MANAGED_AGENT_HARNESS_TOKEN='harness-token'`,
    );
    expect(content).toContain(
      `$env:QWEN_MANAGED_AGENT_CAPABILITY_DIGEST='${VALID_DIGEST}'`,
    );
    expect(content.endsWith('\n')).toBe(true);
  });
});

// 【補足】springEnvDir(root): spring.env を置くディレクトリ。トークンを含むので、
//   1. エージェントが読み書きできる（サーブ対象の）ワークスペース内に置かない
//   2. チェックアウト（worktree）ごとに別の場所にし、並行起動した 2 つが互いのファイルを上書き（truncate）しない
// ことを検証する。同じ入力なら同じパスになる（決定的）ことも確認している。
describe('springEnvDir', () => {
  it('never resolves inside the served workspace', () => {
    expect(springEnvFilePath(root).startsWith(root + path.sep)).toBe(false);
  });

  it('differs per checkout so two worktrees cannot truncate each other', () => {
    expect(springEnvDir('/checkout/a')).not.toBe(springEnvDir('/checkout/b'));
    expect(springEnvDir('/checkout/a')).toBe(springEnvDir('/checkout/a'));
  });
});

// 【補足】writeSpringEnvFiles: 秘密情報（トークン）入りの env ファイルを安全に書き込む。
// このブロックはセキュリティ上の防御を中心に検証する:
//   - POSIX: ディレクトリは 0700、ファイルは 0600（他ユーザーから読めない）。既存ファイル上書き時も 0600 を強制
//   - ディレクトリや書き込み先に仕込まれたシンボリックリンク（symlink 攻撃）を拒否し、リンク先を汚さない
//   - 他ユーザー所有のファイル・0700 でないディレクトリを拒否
//   - Windows 用（isWinPlatform: true）のときだけ .ps1 も書き、0700 チェックは NTFS ACL に任せて省略
// 権限ビットに依存するテストは、実ホストが Windows ならスキップする（Windows は POSIX 権限を模擬するだけのため）。
describe('writeSpringEnvFiles', () => {
  const envContent = "export TOKEN='t'\n";
  const ps1Content = "$env:TOKEN='t'\n";

  function freshDir() {
    const dir = mkdtempSync(path.join(tmpdir(), 'spring-env-writer-'));
    return {
      dir,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  // `isWinPlatform: false` here is the injected flag, not the host: on a
  // real Windows runner the production 0700 gate reads the synthesized 777
  // dir mode and the writer throws before either assertion, so this case
  // too must gate on the host like its six siblings.
  // ここでの `isWinPlatform: false` は注入したフラグであって、実行ホストではない。実際の
  // Windows ランナーでは本番コードの「0700 チェック」が Windows が合成する 777 のディレクトリ権限を
  // 読んで、どちらのアサーションより前に例外を投げる。だからこのケースも、他の 6 つの兄弟テストと
  // 同様にホスト OS でスキップ判定しなければならない。
  // 【補足】`(onWindows ? it.skip : it)(...)` は条件に応じて登録関数そのものを切り替えるイディオム。
  (onWindows ? it.skip : it)(
    'writes the env content and no ps1 sibling on the POSIX arm',
    () => {
      const nestedRoot = mkdtempSync(path.join(tmpdir(), 'spring-env-nested-'));
      const nested = path.join(nestedRoot, 'a', 'b');
      try {
        writeSpringEnvFiles({
          directory: nested,
          springEnv: envContent,
          springPs1Env: ps1Content,
          isWinPlatform: false,
        });
        expect(readFileSync(path.join(nested, 'spring.env'), 'utf8')).toBe(
          envContent,
        );
        expect(existsSync(path.join(nested, 'spring.env.ps1'))).toBe(false);
      } finally {
        rmSync(nestedRoot, { recursive: true, force: true });
      }
    },
  );

  (onWindows ? it.skip : it)(
    'creates the directory 0700 and the env file 0600 on POSIX',
    () => {
      const nestedRoot = mkdtempSync(path.join(tmpdir(), 'spring-env-perms-'));
      const nested = path.join(nestedRoot, 'a', 'b');
      try {
        writeSpringEnvFiles({
          directory: nested,
          springEnv: envContent,
          springPs1Env: ps1Content,
          isWinPlatform: false,
        });
        expect(lstatSync(nested).mode & 0o077).toBe(0);
        expect(statSync(path.join(nested, 'spring.env')).mode & 0o777).toBe(
          0o600,
        );
      } finally {
        rmSync(nestedRoot, { recursive: true, force: true });
      }
    },
  );

  it('writes the ps1 sibling exactly when the Windows arm asks', () => {
    const { dir, cleanup } = freshDir();
    try {
      writeSpringEnvFiles({
        directory: dir,
        springEnv: envContent,
        springPs1Env: ps1Content,
        isWinPlatform: true,
      });
      expect(lstatSync(path.join(dir, 'spring.env.ps1')).isFile()).toBe(true);
      expect(readFileSync(path.join(dir, 'spring.env.ps1'), 'utf8')).toBe(
        ps1Content,
      );
    } finally {
      cleanup();
    }
  });

  it('the printed ps1 path is the very file the writer creates on Windows', () => {
    const dir = springEnvDir(root);
    try {
      writeSpringEnvFiles({
        directory: dir,
        springEnv: envContent,
        springPs1Env: ps1Content,
        isWinPlatform: true,
      });
      expect(existsSync(springEnvPs1FilePath(root))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  (onWindows ? it.skip : it)(
    'refuses a symlink planted at the directory and leaves its victim untouched',
    () => {
      const { dir, cleanup } = freshDir();
      const victimDir = mkdtempSync(path.join(tmpdir(), 'spring-env-victim-'));
      chmodSync(victimDir, 0o700);
      try {
        const victimEnv = path.join(victimDir, 'spring.env');
        writeFileSync(victimEnv, 'PRE-EXISTING VICTIM DATA');
        const planted = path.join(dir, 'planted');
        symlinkSync(victimDir, planted, 'dir');
        expect(() =>
          writeSpringEnvFiles({
            directory: planted,
            springEnv: envContent,
            springPs1Env: ps1Content,
            isWinPlatform: false,
          }),
        ).toThrow(/is a symlink/);
        expect(readFileSync(victimEnv, 'utf8')).toBe(
          'PRE-EXISTING VICTIM DATA',
        );
        expect(lstatSync(planted).isSymbolicLink()).toBe(true);
      } finally {
        cleanup();
        rmSync(victimDir, { recursive: true, force: true });
      }
    },
  );

  (onWindows ? it.skip : it)(
    'refuses a dangling symlink planted at a credential target',
    () => {
      const { dir, cleanup } = freshDir();
      try {
        const danglingTarget = path.join(
          tmpdir(),
          `nowhere-exists-${Date.now()}`,
        );
        symlinkSync(danglingTarget, path.join(dir, 'spring.env.ps1'));
        expect(() =>
          writeSpringEnvFiles({
            directory: dir,
            springEnv: envContent,
            springPs1Env: ps1Content,
            isWinPlatform: true,
          }),
        ).toThrow(/not a regular file/);
        expect(existsSync(danglingTarget)).toBe(false);
      } finally {
        cleanup();
      }
    },
  );

  (onWindows ? it.skip : it)('refuses a target owned by another user', () => {
    const { dir, cleanup } = freshDir();
    const getuidSpy = vi.spyOn(process, 'getuid').mockReturnValue(9999999);
    try {
      expect(() =>
        writeSpringEnvFiles({
          directory: dir,
          springEnv: envContent,
          springPs1Env: ps1Content,
          isWinPlatform: false,
        }),
      ).toThrow(/owned by another user/);
    } finally {
      getuidSpy.mockRestore();
      cleanup();
    }
  });

  (onWindows ? it.skip : it)(
    'forces 0600 on the overwrite path where writeFileSync mode is a no-op',
    () => {
      const { dir, cleanup } = freshDir();
      try {
        const target = path.join(dir, 'spring.env');
        writeFileSync(target, 'stale');
        chmodSync(target, 0o666);
        writeSpringEnvFiles({
          directory: dir,
          springEnv: envContent,
          springPs1Env: ps1Content,
          isWinPlatform: false,
        });
        expect(statSync(target).mode & 0o777).toBe(0o600);
      } finally {
        cleanup();
      }
    },
  );

  (onWindows ? it.skip : it)('refuses a directory that is not 0700', () => {
    const { dir, cleanup } = freshDir();
    try {
      chmodSync(dir, 0o755);
      expect(() =>
        writeSpringEnvFiles({
          directory: dir,
          springEnv: envContent,
          springPs1Env: ps1Content,
          isWinPlatform: false,
        }),
      ).toThrow(/must be 0700/);
    } finally {
      cleanup();
    }
  });

  (onWindows ? it.skip : it)(
    'skips the 0700 gate on the Windows arm, where NTFS ACLs own the boundary',
    () => {
      const { dir, cleanup } = freshDir();
      try {
        chmodSync(dir, 0o755);
        writeSpringEnvFiles({
          directory: dir,
          springEnv: envContent,
          springPs1Env: ps1Content,
          isWinPlatform: true,
        });
        expect(existsSync(path.join(dir, 'spring.env.ps1'))).toBe(true);
      } finally {
        cleanup();
      }
    },
  );
});

// 【補足】springEnvReuseWarning(preExisted): spring.env が既に存在していたときだけ警告文を返す。
// 実行のたびにトークンを作り直すので、既に起動中の Spring が古いファイルを読み込んだままだと
// 「古い harness トークン」で接続し失敗する。それを開発者に気付かせるための警告。
describe('springEnvReuseWarning', () => {
  it('warns only when the file pre-existed', () => {
    expect(springEnvReuseWarning(false)).toBeNull();
    expect(springEnvReuseWarning(true)).toContain('old harness token');
  });
});

// 【補足】トークン・能力ダイジェストの生成関数。受理される形式（16 進 32 桁 / sha256:16 進 64 桁）で、
// 呼び出しごとに毎回異なる値（ローテーション）になることを検証する。固定値だと前回起動の古い
// プロセスが新しい起動に応答しても見分けられないため。
describe('generateDaemonToken / generateHarnessSecrets', () => {
  it('mints accepted formats', () => {
    const secrets = generateHarnessSecrets();
    expect(secrets.harnessToken).toMatch(/^[0-9a-f]{32}$/);
    expect(secrets.capabilityDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('rotates: two mints never agree', () => {
    const a = generateHarnessSecrets();
    const b = generateHarnessSecrets();
    expect(a.harnessToken).not.toBe(b.harnessToken);
    expect(a.capabilityDigest).not.toBe(b.capabilityDigest);
    expect(generateDaemonToken()).not.toBe(generateDaemonToken());
  });
});

// 【補足】buildHarnessWiring: 1 つの入力（ポート・ワークスペース・トークン・ダイジェスト）から、
//   - Hosted Harness 起動用の argv（serveArgs）と環境変数（extraEnv）
//   - Spring 側に渡す spring.env / spring.env.ps1 の本文
// をまとめて作る。両側を同じ入力から作るので、トークンやポートの食い違いが構造的に起きない。
// 「5 条件の契約」= hosted-harness プロファイル・127.0.0.1 限定・指定ポート・認証必須（--require-auth）・Web UI 無し（--no-web）。
describe('buildHarnessWiring', () => {
  it('produces the five-condition hosted-harness contract', () => {
    const wiring = buildHarnessWiring({
      harnessPort: 4270,
      workspace: '/ws',
      harnessToken: 'harness-token',
      capabilityDigest: VALID_DIGEST,
    });
    expect(wiring.serveArgs).toEqual([
      'scripts/dev.js',
      'serve',
      '--profile',
      'hosted-harness',
      '--hostname',
      '127.0.0.1',
      '--port',
      '4270',
      '--require-auth',
      '--no-web',
      '--workspace',
      '/ws',
    ]);
    expect(wiring.extraEnv).toEqual({
      QWEN_SERVER_TOKEN: 'harness-token',
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: VALID_DIGEST,
    });
  });

  it('feeds the Spring side and the harness side from one input', () => {
    const wiring = buildHarnessWiring({
      harnessPort: 4270,
      workspace: '/ws',
      harnessToken: 'the-one-token',
      capabilityDigest: VALID_DIGEST,
    });
    expect(wiring.springEnv).toContain(
      `export QWEN_MANAGED_AGENT_HARNESS_TOKEN='${wiring.extraEnv.QWEN_SERVER_TOKEN}'`,
    );
    expect(wiring.springEnv).toContain(
      `export QWEN_MANAGED_AGENT_CAPABILITY_DIGEST='${wiring.extraEnv.QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST}'`,
    );
    expect(wiring.springPs1Env).toContain(
      `$env:QWEN_MANAGED_AGENT_HARNESS_TOKEN='${wiring.extraEnv.QWEN_SERVER_TOKEN}'`,
    );
  });

  it('renders the same harness port into argv and both base URLs', () => {
    const wiring = buildHarnessWiring({
      harnessPort: 4321,
      workspace: '/ws',
      harnessToken: 't',
      capabilityDigest: VALID_DIGEST,
    });
    expect(wiring.serveArgs).toContain('4321');
    expect(wiring.springEnv).toContain(
      `HARNESS_BASE_URL='http://127.0.0.1:4321'`,
    );
    expect(wiring.springPs1Env).toContain(
      `HARNESS_BASE_URL='http://127.0.0.1:4321'`,
    );
  });
});

// 【補足】buildServeStages: 起動する段（stage）の配列 [daemon, harness] を作る。各段は
// label・args（argv）・env・health（ヘルスチェック URL / トークン / 応答本文の判定関数 expectBody）を持つ。
// 検証のポイント:
//   - serveEnv に紛れ込んだ QWEN_SERVER_TOKEN 等（'ambient-must-lose'）は各段固有の値で上書きされる
//   - daemon のヘルスチェックに harness が答えても受理しない（ポート取り違えの検出）
//   - harness は「この実行で生成したダイジェスト」を持つインスタンスだけを受理する（古いプロセスの誤認防止）
//   - ユーザーが pin したポートのときだけ pinnedPort を記録する（起動直前の再チェックに使う）
// 【補足】expectBody は true なら受理、文字列なら「却下理由」を返す設計。
describe('buildServeStages', () => {
  const wiring = buildHarnessWiring({
    harnessPort: 4270,
    workspace: '/ws',
    harnessToken: 'harness-token',
    capabilityDigest: VALID_DIGEST,
  });
  const stages = buildServeStages({
    workspace: '/ws',
    daemonPort: 4170,
    daemonToken: 'daemon-token',
    serveEnv: {
      MARKER: '1',
      QWEN_SERVER_TOKEN: 'ambient-must-lose',
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: `sha256:${'f'.repeat(64)}`,
    },
    harnessWiring: wiring,
  });

  it('boots the daemon before the harness', () => {
    expect(stages.map((stage) => stage.label)).toEqual(['daemon', 'harness']);
  });

  it('wires each stage with its own credentials', () => {
    expect(stages[0].env).toMatchObject({
      MARKER: '1',
      QWEN_SERVER_TOKEN: 'daemon-token',
    });
    expect(stages[1].env).toMatchObject({
      MARKER: '1',
      QWEN_SERVER_TOKEN: 'harness-token',
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: VALID_DIGEST,
    });
    expect(stages[0].health).toMatchObject({
      url: 'http://127.0.0.1:4170/capabilities',
      token: 'daemon-token',
    });
    expect(stages[1].health).toMatchObject({
      url: 'http://127.0.0.1:4270/capabilities',
      token: 'harness-token',
    });
  });

  it('pins both stage argvs exactly', () => {
    expect(stages[0].args).toEqual([
      'scripts/dev.js',
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      '4170',
      '--workspace',
      '/ws',
    ]);
    expect(stages[1].args).toEqual(wiring.serveArgs);
  });

  it('records pinned ports only when the caller pinned them', () => {
    const pinned = buildServeStages({
      workspace: '/ws',
      daemonPort: 4170,
      daemonToken: 'daemon-token',
      serveEnv: {},
      harnessWiring: wiring,
      pinnedDaemonPort: 4170,
      pinnedHarnessPort: 4270,
    });
    expect(pinned[0]).toMatchObject({
      pinnedPort: 4170,
      pinnedLabel: '--daemon-port',
    });
    expect(pinned[1]).toMatchObject({
      pinnedPort: 4270,
      pinnedLabel: '--harness-port',
    });
    expect('pinnedPort' in stages[0]).toBe(false);
    expect('pinnedPort' in stages[1]).toBe(false);
  });

  it('rejects a harness answering the daemon health check', () => {
    const daemonExpect = stages[0].health.expectBody;
    expect(daemonExpect({ v: 1 })).toBe(true);
    expect(
      daemonExpect({ v: 1, hostedHarness: { capabilityDigest: 'x' } }),
    ).not.toBe(true);
    expect(daemonExpect(null)).not.toBe(true);
  });

  it('accepts only the harness instance holding this run’s digest', () => {
    const harnessExpect = stages[1].health.expectBody;
    expect(
      harnessExpect({
        v: 1,
        hostedHarness: { capabilityDigest: VALID_DIGEST },
      }),
    ).toBe(true);
    expect(
      harnessExpect({
        v: 1,
        hostedHarness: { capabilityDigest: `sha256:${'b'.repeat(64)}` },
      }),
    ).not.toBe(true);
    expect(harnessExpect({ v: 1 })).toBe('not a hosted-harness responder');
    expect(harnessExpect(undefined)).not.toBe(true);
  });
});

// 【補足】runServeStages(stages, { preflightStage, spawnStage, waitStage }): 段を 1 つずつ
// 「事前チェック → 起動 → ヘルス待機」の順に厳密に直列実行する。待機が失敗（reject）したら次の段は起動しない。
// 処理本体はコールバックとして注入されるので、テストでは呼び出し順を配列に記録して検証する。
// 【補足】pin されたポートの再チェックを各段の起動「直前」に行うのは、前の段の起動待ちの間に
// 別プロセスがそのポートを取る可能性（TOCTOU: 確認時と使用時のずれ）を減らすため。
describe('runServeStages', () => {
  it('spawns and gates strictly in turn; a failed gate stops the next spawn', async () => {
    const calls = [];
    const stages = [{ label: 'daemon' }, { label: 'harness' }];
    await runServeStages(stages, {
      spawnStage: (stage) => {
        calls.push(`spawn:${stage.label}`);
      },
      waitStage: async (stage) => {
        calls.push(`wait:${stage.label}`);
      },
    });
    expect(calls).toEqual([
      'spawn:daemon',
      'wait:daemon',
      'spawn:harness',
      'wait:harness',
    ]);

    const failingCalls = [];
    await expect(
      runServeStages(stages, {
        spawnStage: (stage) => {
          failingCalls.push(`spawn:${stage.label}`);
        },
        waitStage: async (stage) => {
          failingCalls.push(`wait:${stage.label}`);
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
    expect(failingCalls).toEqual(['spawn:daemon', 'wait:daemon']);
  });

  it('rechecks each stage’s pinned port immediately before that stage’s spawn', async () => {
    const calls = [];
    const stages = [
      { label: 'daemon', pinnedPort: 4170, pinnedLabel: '--daemon-port' },
      { label: 'harness', pinnedPort: 4270, pinnedLabel: '--harness-port' },
    ];
    await runServeStages(stages, {
      preflightStage: (stage) => {
        calls.push(`preflight:${stage.label}:${stage.pinnedPort}`);
      },
      spawnStage: (stage) => {
        calls.push(`spawn:${stage.label}`);
      },
      waitStage: async (stage) => {
        calls.push(`wait:${stage.label}`);
      },
    });
    expect(calls).toEqual([
      'preflight:daemon:4170',
      'spawn:daemon',
      'wait:daemon',
      'preflight:harness:4270',
      'spawn:harness',
      'wait:harness',
    ]);
  });
});

// 【補足】runJavaGate: Spring（Java）サーバーのヘルス待ちの関門。戻り値は
//   'skipped'（--skip-java-wait 指定）/ 'teardown'（終了処理中なので何も出さず中断）/ 'continue'（続行）。
// Spring が起動していなくても警告を出して続行する（Web Shell 自体は開けるように）。
// 終了処理（Ctrl+C 等）の最中にヘルス待機が失敗した場合は、紛らわしい警告を出さないことも検証している。
// healthWait / isShuttingDownNow は注入されるので、実際の HTTP 通信は行わない。
describe('runJavaGate', () => {
  const base = {
    javaHealthUrl: 'http://127.0.0.1:1/actuator/health',
    reuseWarning: null,
  };

  it('skips the wait when asked to', async () => {
    const outcome = await runJavaGate({
      ...base,
      skipJavaWait: true,
      isShuttingDownNow: () => false,
    });
    expect(outcome).toBe('skipped');
  });

  it('prints nothing once teardown has begun, skipping both warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const outcome = await runJavaGate({
        ...base,
        skipJavaWait: false,
        isShuttingDownNow: () => true,
        reuseWarning: 'REUSE',
        healthWait: async () => {
          throw new Error('shutting down');
        },
      });
      expect(outcome).toBe('teardown');
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('continues and prints both warnings when teardown has not begun', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const outcome = await runJavaGate({
        ...base,
        skipJavaWait: false,
        isShuttingDownNow: () => false,
        healthWait: async () => {
          throw new Error('spring is down');
        },
      });
      expect(outcome).toBe('continue');
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[1][0]).toContain('continuing anyway');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('repeats the reuse warning after a healthy wait', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const outcome = await runJavaGate({
        ...base,
        skipJavaWait: false,
        isShuttingDownNow: () => false,
        reuseWarning: 'REUSE-LINE',
        healthWait: async () => {},
      });
      expect(outcome).toBe('continue');
      expect(warnSpy).toHaveBeenCalledWith('REUSE-LINE');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// 【補足】springHealthExpectBody: /actuator/health の応答本文が Spring Boot Actuator の形
// （status フィールドを持つオブジェクト）かを判定する。同じポートで別サーバーが 200 を返しても
// 「Spring が起動した」と誤認しないための同一性チェック。
describe('springHealthExpectBody', () => {
  it('accepts only a Spring Boot actuator health shape', () => {
    expect(springHealthExpectBody({ status: 'UP' })).toBe(true);
    expect(springHealthExpectBody({ status: 'OUT_OF_SERVICE' })).toBe(true);
    expect(springHealthExpectBody(null)).toBe(
      'not a Spring Boot actuator health response',
    );
    expect(springHealthExpectBody({})).toBe(
      'not a Spring Boot actuator health response',
    );
    expect(springHealthExpectBody('<html>ok</html>')).toBe(
      'not a Spring Boot actuator health response',
    );
  });
});

// 【補足】launchWebShell: 最終段で Vite 開発サーバーを起動する。検証内容:
//   - 終了処理が始まっていたらポート探索も起動もしない（false を返す）
//   - Web ポートは起動直前に決める（daemon / harness のポートは excluded として除外）
//   - ポート探索（await）の最中に終了処理が始まった場合も起動しない（非同期の隙間で起きる競合への対策）
// 【補足】JavaScript は await のたびに他のイベント（Ctrl+C のシグナル処理など）が割り込めるため、
// await の後で isShuttingDownNow() を再確認する必要がある。
describe('launchWebShell', () => {
  const base = {
    isTTY: false,
    webShellPath: '/?managed=1&token=T',
    daemonUrl: 'http://127.0.0.1:4170',
    javaUrl: 'http://127.0.0.1:8080',
    excludedPorts: new Set([4170, 4270]),
  };

  it('spawns nothing once teardown has begun', async () => {
    const resolveWebPort = vi.fn();
    const spawnShell = vi.fn();
    const launched = await launchWebShell({
      ...base,
      isShuttingDownNow: () => true,
      resolveWebPort,
      spawnShell,
    });
    expect(launched).toBe(false);
    expect(resolveWebPort).not.toHaveBeenCalled();
    expect(spawnShell).not.toHaveBeenCalled();
  });

  it('resolves the port at spawn time and spawns Vite with it', async () => {
    const resolveWebPort = async (excluded) => {
      expect([...excluded].sort()).toEqual([4170, 4270]);
      return 5199;
    };
    const spawnShell = vi.fn();
    const launched = await launchWebShell({
      ...base,
      isShuttingDownNow: () => false,
      resolveWebPort,
      spawnShell,
    });
    expect(launched).toBe(true);
    expect(spawnShell).toHaveBeenCalledTimes(1);
    const launch = spawnShell.mock.calls[0][0];
    expect(launch.args).toContain('5199');
    expect(launch.env.QWEN_WEB_SHELL_OPEN_PATH).toContain('token=T');
  });

  it('spawns nothing when teardown begins while the port probe runs', async () => {
    let torn = false;
    const spawnShell = vi.fn();
    const launched = await launchWebShell({
      ...base,
      isShuttingDownNow: () => torn,
      resolveWebPort: async () => {
        torn = true;
        return 5199;
      },
      spawnShell,
    });
    expect(launched).toBe(false);
    expect(spawnShell).not.toHaveBeenCalled();
  });
});

// 【補足】waitForHttpOk(url, { timeoutMs, intervalMs, token, expectBody }): 指定 URL が 2xx を返し、
// かつ expectBody（同一性の判定関数）が受理するまでポーリング（一定間隔で再試行）する。
// タイムアウト時のエラーメッセージに「最後の HTTP ステータス」か「最後の接続エラー（原因 cause）」の
// 新しい方を含めることで、開発者が「誰も応答していない」のか「別の何かが応答している」のかを区別できる。
// テストでは http.createServer で本物のローカル HTTP サーバーを立て、ポート 0（OS 任せ）で待ち受ける。
describe('waitForHttpOk', () => {
  // 【補足】常に同じステータスと本文を返すテスト用 HTTP サーバーを起動するヘルパー。
  function serve(alwaysStatus, alwaysBody = '{}') {
    const server = http.createServer((_req, res) => {
      res.writeHead(alwaysStatus, { 'content-type': 'application/json' });
      res.end(alwaysBody);
    });
    return new Promise((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen(server));
    });
  }

  it('resolves on a 2xx responder', async () => {
    const server = await serve(200);
    try {
      const { port } = server.address();
      await expect(
        waitForHttpOk(`http://127.0.0.1:${port}/health`, {
          timeoutMs: 1_000,
          intervalMs: 25,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it('sends the bearer token when one is given and none otherwise', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise((resolveListen) =>
      server.listen(0, '127.0.0.1', resolveListen),
    );
    try {
      const { port } = server.address();
      await waitForHttpOk(`http://127.0.0.1:${port}/capabilities`, {
        token: 'abc',
        timeoutMs: 1_000,
        intervalMs: 25,
      });
      await waitForHttpOk(`http://127.0.0.1:${port}/capabilities`, {
        timeoutMs: 1_000,
        intervalMs: 25,
      });
      expect(seen[0]).toBe('Bearer abc');
      expect(seen[1]).toBeUndefined();
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it('reports the last HTTP status on timeout instead of implying no responder', async () => {
    const server = await serve(404);
    try {
      const { port } = server.address();
      await expect(
        waitForHttpOk(`http://127.0.0.1:${port}/actuator/health`, {
          timeoutMs: 300,
          intervalMs: 50,
        }),
      ).rejects.toThrow(/last response: HTTP 404/);
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it('carries the connection error cause through the generic fetch failure', async () => {
    const blocker = net.createServer();
    await new Promise((resolveListen) =>
      blocker.listen(0, '127.0.0.1', resolveListen),
    );
    const deadPort = blocker.address().port;
    await new Promise((resolveClose) => blocker.close(resolveClose));
    await expect(
      waitForHttpOk(`http://127.0.0.1:${deadPort}/actuator/health`, {
        timeoutMs: 300,
        intervalMs: 50,
      }),
    ).rejects.toThrow(/last error: .*ECONNREFUSED/);
  });

  it('lets a fresh error supersede an older response status', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      // `connection: close` keeps undici from pooling a keep-alive socket,
      // so after the listener stops the next attempt really is a refusal.
      // `connection: close` により undici（Node.js 組み込み fetch の実装）が keep-alive ソケットを
      // プールしないので、リスナー停止後の次の試行は本当に接続拒否（ECONNREFUSED）になる。
      res.writeHead(503, {
        'content-type': 'application/json',
        connection: 'close',
      });
      res.end('{}');
      // The responder dies early: the next attempts are refusals, and the
      // stale 503 must not outlive them.
      // 応答側が早々に死ぬ: 以降の試行は接続拒否になり、古い 503 がそれらより長く残っては
      // いけない（エラーメッセージには最新の失敗理由を出すべき）。
      if (hits >= 2) server.close();
    });
    await new Promise((resolveListen) =>
      server.listen(0, '127.0.0.1', resolveListen),
    );
    const { port } = server.address();
    try {
      const err = await waitForHttpOk(`http://127.0.0.1:${port}/capabilities`, {
        timeoutMs: 2_000,
        intervalMs: 50,
      }).then(
        () => new Error('unexpected resolve'),
        (caught) => caught,
      );
      expect(String(err)).toMatch(/ECONNREFUSED/);
      // Matches the response suffix only: the URL carries ephemeral port
      // digits ('503' appears in some of them by accident).
      // 応答の接尾辞（'last response'）だけで照合する: URL にはエフェメラルポートの数字が入るので、
      // '503' が偶然そこに現れることがあるため。
      expect(String(err)).not.toContain('last response');
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it('rejects when a responder accepts but never answers', async () => {
    const server = http.createServer(() => {});
    await new Promise((resolveListen) =>
      server.listen(0, '127.0.0.1', resolveListen),
    );
    const { port } = server.address();
    try {
      await expect(
        waitForHttpOk(`http://127.0.0.1:${port}/capabilities`, {
          timeoutMs: 50,
          intervalMs: 25,
        }),
      ).rejects.toThrow(/Timed out waiting/);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it('keeps waiting until the identity predicate accepts the body', async () => {
    const server = await serve(200, JSON.stringify({ digest: 'wrong' }));
    try {
      const { port } = server.address();
      await expect(
        waitForHttpOk(`http://127.0.0.1:${port}/capabilities`, {
          timeoutMs: 300,
          intervalMs: 50,
          expectBody: (body) =>
            body?.digest === 'right' ? true : 'digest mismatch',
        }),
      ).rejects.toThrow(/last response: HTTP 200, digest mismatch/);
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it('resolves when a later attempt finally satisfies the predicate', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ digest: hits < 3 ? 'wrong' : 'right' }));
    });
    await new Promise((resolveListen) =>
      server.listen(0, '127.0.0.1', resolveListen),
    );
    try {
      const { port } = server.address();
      await expect(
        waitForHttpOk(`http://127.0.0.1:${port}/capabilities`, {
          timeoutMs: 2_000,
          intervalMs: 25,
          expectBody: (body) =>
            body?.digest === 'right' ? true : 'digest mismatch',
        }),
      ).resolves.toBeUndefined();
      expect(hits).toBeGreaterThanOrEqual(3);
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });
});

// 【補足】buildManagedWebShellPath: Web Shell を開くときのパス（クエリ文字列）を作る。
// managed=1（Managed パネル選択）・managedProvider=java・tenant・token（daemon の認証トークン）を含める。
// テナント ID にクエリで特殊な意味を持つ文字（空白・/・?）があっても URL エンコードされることを確認する。
describe('buildManagedWebShellPath', () => {
  it('selects the Managed panel with the Java provider and daemon token', () => {
    const openPath = buildManagedWebShellPath({
      tenant: 'local-java-demo',
      daemonToken: 'daemon-token',
    });
    const params = new URLSearchParams(openPath.split('?', 2)[1]);
    expect(openPath.startsWith('/?')).toBe(true);
    expect(params.get('managed')).toBe('1');
    expect(params.get('managedProvider')).toBe('java');
    expect(params.get('tenant')).toBe('local-java-demo');
    expect(params.get('token')).toBe('daemon-token');
  });

  it('url-encodes tenant ids that are not query-safe', () => {
    const openPath = buildManagedWebShellPath({
      tenant: 'team a/b?c',
      daemonToken: 't',
    });
    const params = new URLSearchParams(openPath.split('?', 2)[1]);
    expect(params.get('tenant')).toBe('team a/b?c');
    expect(openPath).not.toContain('team a/b?c');
  });
});

// 【補足】buildWebShellUrl: ブラウザで開く完全 URL。Vite は --host localhost でバインドするので、
// 127.0.0.1 ではなく必ず localhost と書く（IPv6 優先環境で ::1 にしかいない Vite に届くように）。
describe('buildWebShellUrl', () => {
  it('always spells localhost, matching Vite’s bind host', () => {
    expect(
      buildWebShellUrl({
        port: 5174,
        webShellPath:
          '/?managed=1&managedProvider=java&tenant=local-java-demo&token=t',
      }),
    ).toBe(
      'http://localhost:5174/?managed=1&managedProvider=java&tenant=local-java-demo&token=t',
    );
  });
});

// 【補足】buildWebShellLaunch: Vite 起動コマンド（npm run dev --workspace=packages/web-shell …）を組み立てる。
// トークンを含む開くパスは argv ではなく環境変数（QWEN_WEB_SHELL_OPEN_PATH）で渡す。
// argv は `ps` コマンド等で他ユーザーからも見えてしまうため、秘密情報を載せてはいけない。
describe('buildWebShellLaunch', () => {
  it('carries the token-bearing open path by environment, never by argv', () => {
    const launch = buildWebShellLaunch({
      webShellPath: '/?managed=1&token=TOPSECRET',
      webPort: 5199,
      daemonUrl: 'http://127.0.0.1:4170',
      javaUrl: 'http://127.0.0.1:8080',
    });
    expect(launch.command).toBe('npm');
    expect(launch.args).toEqual([
      'run',
      'dev',
      '--workspace=packages/web-shell',
      '--',
      '--port',
      '5199',
      '--host',
      'localhost',
      '--strictPort',
    ]);
    expect(JSON.stringify(launch.args)).not.toContain('TOPSECRET');
    expect(launch.env.QWEN_WEB_SHELL_OPEN_PATH).toContain('TOPSECRET');
    expect(launch.env.QWEN_DAEMON_URL).toBe('http://127.0.0.1:4170');
    expect(launch.env.QWEN_MANAGED_AGENT_JAVA_URL).toBe(
      'http://127.0.0.1:8080',
    );
    expect(launch.env.PATH).toBe(process.env.PATH);
  });
});

// 【補足】buildSpringRecipeLines: ランチャーが画面に表示する「Spring サーバーの起動手順（レシピ）」の行を作る。
// 検証内容:
//   - POSIX では `source "spring.env"` と mvn コマンドを `&&` で連結して表示し、PowerShell 用の行は出さない
//   - Windows では実行ポリシーを一時的に緩める Set-ExecutionPolicy 付きで .ps1 を読み込む行を 1 行だけ出し、
//     PowerShell では動かない素の `source` は出さない（mvn は `;` で連結）
//   - MySQL の CREATE DATABASE / CREATE USER 文が、参照 E2E スクリプト（scripts/run-managed-agent-server-e2e.ts）
//     および packages/managed-agent-server/README.md と一字一句一致する（ドキュメントとのずれ防止）
//   - 作成するユーザーのパスワードと、export する SPRING_DATASOURCE_PASSWORD が同じ
describe('buildSpringRecipeLines', () => {
  const envPath = '/tmp/x/spring.env';
  const ps1Path = '/tmp/x/spring.env.ps1';

  it('prints a POSIX source line and no PowerShell bypass on POSIX', () => {
    const lines = buildSpringRecipeLines({
      isWinPlatform: false,
      springEnvPath: envPath,
      springPs1Path: ps1Path,
    });
    const joined = lines.join('\n');
    expect(joined).toContain(`source "${envPath}"`);
    expect(joined).toContain('export SPRING_DATASOURCE_URL=');
    expect(joined).toContain(
      'mvn -f packages/managed-agent-server/pom.xml -pl server -am -DskipTests install && mvn -f packages/managed-agent-server/server/pom.xml spring-boot:run',
    );
    expect(joined).toContain('packages/sdk-java/qwencode/pom.xml');
    expect(joined).not.toContain('runtime-broker/pom.xml');
    expect(joined).not.toContain('Set-ExecutionPolicy');
  });

  it('prints one uncommented self-enabling actionable line on Windows, never a bare source', () => {
    const lines = buildSpringRecipeLines({
      isWinPlatform: true,
      springEnvPath: envPath,
      springPs1Path: ps1Path,
    });
    const actionable = lines
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(actionable).toContain(
      'mvn -f packages/managed-agent-server/pom.xml -pl server -am -DskipTests install; mvn -f packages/managed-agent-server/server/pom.xml spring-boot:run',
    );
    const dotPointers = actionable.filter((line) => line.includes(ps1Path));
    expect(dotPointers).toHaveLength(1);
    expect(
      dotPointers[0].startsWith('Set-ExecutionPolicy -Scope Process'),
    ).toBe(true);
    const bareSources = actionable.filter((line) => /\bsource\s+"/.test(line));
    expect(bareSources).toEqual([]);
    expect(
      actionable.some((line) => line.includes('$env:SPRING_DATASOURCE_URL=')),
    ).toBe(true);
  });

  it('creates the database and user exactly as the reference e2e does', () => {
    const e2eSource = readFileSync(
      path.join(root, 'scripts', 'run-managed-agent-server-e2e.ts'),
      'utf8',
    );
    const clause = e2eSource.match(
      /CREATE DATABASE qwen_managed_agent[^']+unicode_ci/,
    )?.[0];
    expect(clause).toBeTruthy();
    const posix = buildSpringRecipeLines({
      isWinPlatform: false,
      springEnvPath: envPath,
      springPs1Path: ps1Path,
    }).join('\n');
    expect(posix).toContain(clause);
    const readme = readFileSync(
      path.join(root, 'packages', 'managed-agent-server', 'README.md'),
      'utf8',
    );
    expect(readme).toContain(clause);
  });

  it('grants every documented host at the very password the recipe exports', () => {
    const joined = buildSpringRecipeLines({
      isWinPlatform: false,
      springEnvPath: envPath,
      springPs1Path: ps1Path,
    }).join('\n');
    const creators = [
      ...joined.matchAll(
        /CREATE USER 'qwen'@'([^']+)' IDENTIFIED BY '([^']+)'/g,
      ),
    ];
    expect(creators.map((match) => match[1]).sort()).toEqual([
      '127.0.0.1',
      'localhost',
    ]);
    const exportedPassword = joined.match(
      /SPRING_DATASOURCE_PASSWORD='([^']+)'/,
    )?.[1];
    expect(exportedPassword).toBe('replace-me');
    expect(creators.every((match) => match[2] === exportedPassword)).toBe(true);
    const exportedUrl = joined.match(/SPRING_DATASOURCE_URL='([^']+)'/)?.[1];
    expect(exportedUrl).toContain('127.0.0.1');
    const readme = readFileSync(
      path.join(root, 'packages', 'managed-agent-server', 'README.md'),
      'utf8',
    );
    for (const creator of creators) {
      expect(readme).toContain(
        `CREATE USER 'qwen'@'${creator[1]}' IDENTIFIED BY '${exportedPassword}'`,
      );
    }
  });

  it('prints the README MySQL one-liner verbatim, grants included', () => {
    const readme = readFileSync(
      path.join(root, 'packages', 'managed-agent-server', 'README.md'),
      'utf8',
    );
    const oneLiner = readme.match(/mysql -u root -e "[^"]+"/)?.[0];
    expect(oneLiner).toBeTruthy();
    const joined = buildSpringRecipeLines({
      isWinPlatform: false,
      springEnvPath: envPath,
      springPs1Path: ps1Path,
    }).join('\n');
    expect(joined).toContain(oneLiner);
  });
});

// 【補足】script entry: managed-agent-dev.js を実際に node で起動したときの入口の挙動を検証する。
// ここだけは本物の spawnSync で別プロセスを起動する（ファイル冒頭の vi.mock で spawnSync は本物のまま）。
//   - 未対応オプションで終了コード 1 と分かりやすいメッセージ
//   - シンボリックリンク経由で起動しても main() が走る
//   - import しただけではシグナルハンドラーを登録しない（取り込み側のシグナル挙動を変えない）
describe('script entry', () => {
  it('exits 1 with a clear message on an unsupported option', () => {
    const result = spawnSync(process.execPath, [script, '--bogus'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Unsupported managed-agent-dev option: --bogus',
    );
  });

  // File symlinks on Windows need a privilege the runner may not grant;
  // the guard logic this pins is platform-agnostic.
  // Windows でファイルのシンボリックリンクを作るにはランナーが与えないかもしれない特権が要る。
  // ここで固定するガードのロジック自体はプラットフォームに依存しないので、Windows ではスキップする。
  // 【補足】「ガード」とは、スクリプトが直接実行されたとき（import されたときではなく）だけ main() を
  // 走らせる判定（Java の `public static void main` に相当する入口判定）のこと。
  (onWindows ? it.skip : it)(
    'still runs main when invoked through a symlink',
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'managed-agent-dev-link-'));
      try {
        const link = path.join(dir, 'managed-agent-dev.js');
        symlinkSync(script, link);
        const result = spawnSync(process.execPath, [link, '--bogus'], {
          encoding: 'utf8',
        });
        // Before realpathSync joined the guard, this invocation exited 0 in
        // silence — resolve() never unwraps the symlink.
        // ガードに realpathSync が加わる前は、この起動は黙って終了コード 0 で終わっていた。
        // resolve() はシンボリックリンクを実体パスに展開しないため、「直接実行された」と判定できなかった。
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'Unsupported managed-agent-dev option: --bogus',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  (onWindows ? it.skip : it)(
    'leaves an importer’s signal semantics untouched',
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'managed-agent-dev-probe-'));
      try {
        const probe = path.join(dir, 'probe.mjs');
        writeFileSync(
          probe,
          `await import(${JSON.stringify(pathToFileURL(script).href)});\n` +
            `process.kill(process.pid, 'SIGTERM');\n`,
        );
        const result = spawnSync(process.execPath, [probe], {
          encoding: 'utf8',
        });
        // With top-level handler registration, shutdown(0) ran and the probe
        // exited 0 instead of dying by the signal.
        // シグナルハンドラーをモジュールのトップレベルで登録していた頃は、shutdown(0) が走って
        // プローブは（シグナルで死ぬのではなく）終了コード 0 で終わっていた。
        // 【補足】つまり、import しただけのモジュールがプロセス全体の SIGTERM 挙動を乗っ取らないことを確認している。
        expect(result.status).not.toBe(0);
        expect(result.signal).toBe('SIGTERM');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
