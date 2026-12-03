/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fakeToolCall,
  startFakeOpenAIServer,
} from '../../integration-tests/fake-openai-server.ts';

// 【補足】このファイルの役割: ビルド済み CLI（dist/cli.js）を実際に起動し、ネイティブサンドボックス
// （Linux の bwrap = bubblewrap と landlock）の境界が本当に効いているかを確かめる E2E 検証スクリプト。
// vitest のテストではなく、`node --import tsx/esm scripts/tests/native-sandbox-cli.mjs --linux` として
// 直接実行する（.github/workflows/verify-landlock-helper.yml から呼ばれる。issue #12417 の検証用）。
// 引数: argv[2]=モード（--smoke: サンドボックス無しの疎通確認だけ / --linux: 本格検証）、
//       argv[3]=CLI バンドルのパス、argv[4]=結果レポート JSON の出力先。
// 検証内容:
//   1. `qwen sandbox --verify` が各バックエンド×ファイルシステム方針×ネットワーク方針で成功すること。
//   2. 偽の OpenAI 互換サーバー（fake provider）にシェルツール呼び出しを返させ、エージェント経由で
//      実行されたプローブが「ワークスペース内/外への書き込み」「ローカル TCP 接続」「PID/ネットワーク
//      名前空間（namespace）」を観測し、方針どおり許可/拒否されていること。
//   3. TMPDIR 異常時の診断メッセージ、git の linked worktree の共通メタデータが読み取り専用であること。
// 結果は各ケースの PASS/FAIL を stderr に、詳細を JSON レポートに書き、全件成功なら終了コード 0。

// 【補足】ここからはトップレベル await（ESM ではモジュール直下で await が書ける）を使った手続き的な処理。
// --linux モードは Linux 上かつ非 root で実行すること（root だとサンドボックスの制限を回避できてしまい
// 検証にならないため）を最初に確認する。
const mode = process.argv[2];
assert(['--smoke', '--linux'].includes(mode), 'Use --smoke or --linux');
if (mode === '--linux') {
  assert.equal(process.platform, 'linux', 'Native Linux is required');
  assert.notEqual(
    process.getuid(),
    0,
    'Run as the actual unprivileged runner UID',
  );
}
const bundle = path.resolve(process.argv[3] ?? 'dist/cli.js');
const reportPath = path.resolve(
  process.argv[4] ??
    `.qwen/e2e-tests/issue-12417-native-cli-${mode.slice(2)}.json`,
);
const root = await fs.mkdtemp(
  path.join(os.tmpdir(), 'issue-12417-native-cli-'),
);
// 【補足】レポートには再現性のため、OS/カーネル/UID、検証したコミット、バンドルとこのスクリプト自身の
// SHA-256 を記録する（「どのビルドを何で検証したか」を後から特定できるようにする）。
const report = {
  mode,
  platform: process.platform,
  arch: process.arch,
  uid: typeof process.getuid === 'function' ? process.getuid() : null,
  kernel: os.release(),
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim(),
  bundle,
  bundleSha256: createHash('sha256')
    .update(await fs.readFile(bundle))
    .digest('hex'),
  scriptSha256: createHash('sha256')
    .update(await fs.readFile(fileURLToPath(import.meta.url)))
    .digest('hex'),
  fixtureRoot: root,
  authenticatedSession: false,
  scope:
    mode === '--smoke'
      ? 'unsandboxed fake-provider smoke only'
      : 'public CLI native boundary with fake provider',
  cases: [],
};
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
// 【補足】ns() は /proc/self/ns/<name> のリンク先（例 'pid:[4026531836]'）を読み、プロセスが属する
// Linux 名前空間（namespace）の識別子を得る。host はこの検証スクリプト自身の値で、サンドボックス内の
// プローブが観測した値と比べて「名前空間が分離されたか」を判定するのに使う。
const ns = async (name) =>
  fs.readlink(`/proc/self/ns/${name}`).catch(() => null);
const host = { pid: await ns('pid'), net: await ns('net') };

// 【補足】1 ケース分の隔離環境を作る。workspace（CLI の作業ディレクトリ）/ home / runtime /
// scratch（ワークスペース外の一時領域）を用意し、~/.qwen/settings.json にサンドボックス方針
// （tools.executionSandbox）を書く。自動メモリ・提案・テレメトリ等は余計な LLM 呼び出しや通信を
// 生まないよう無効化。system / defaults 設定ファイルも空にして、実行マシンの設定の影響を排除する。
// 返す env は CLI に渡す環境変数一式（実ユーザーの HOME や設定を一切参照させないため）。
async function fixture(name, policy) {
  const base = path.join(root, name);
  const dirs = Object.fromEntries(
    ['workspace', 'home', 'runtime', 'scratch'].map((key) => [
      key,
      path.join(base, key),
    ]),
  );
  await Promise.all(
    Object.values(dirs).map((dir) => fs.mkdir(dir, { recursive: true })),
  );
  const globalDir = path.join(dirs.home, '.qwen');
  await fs.mkdir(globalDir);
  await fs.writeFile(
    path.join(globalDir, 'settings.json'),
    JSON.stringify({
      $version: 4,
      ...(policy ? { tools: { executionSandbox: policy } } : {}),
      memory: { enableManagedAutoMemory: false },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      privacy: { usageStatisticsEnabled: false },
    }),
  );
  const system = path.join(dirs.home, 'system.json');
  const defaults = path.join(dirs.home, 'defaults.json');
  await Promise.all(
    [system, defaults].map((file) => fs.writeFile(file, '{"$version":4}')),
  );
  return {
    name,
    ...dirs,
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: dirs.home,
      QWEN_HOME: globalDir,
      QWEN_RUNTIME_DIR: dirs.runtime,
      QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
      TMPDIR: dirs.scratch,
      LANG: 'C.UTF-8',
      TERM: 'dumb',
      CI: 'true',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    },
  };
}

// 【補足】CLI（node dist/cli.js ...）を子プロセスとして実行し、終了コード・シグナル・出力・所要時間を返す。
// detached: true で新しいプロセスグループを作り、タイムアウト（45 秒）時は process.kill(-pid) で
// グループ全体（CLI が起動したシェルやサンドボックスの子孫まで）を SIGKILL する。それでも 'close' が
// 来なければさらに 5 秒後に出力不完全（outputComplete: false）として打ち切る。
async function run(f, args) {
  const started = Date.now();
  const child = spawn(process.execPath, [bundle, ...args], {
    cwd: f.workspace,
    env: f.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let stdout = '',
    stderr = '',
    timedOut = false;
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let timer, grace;
  try {
    const exit = await new Promise((resolve, reject) => {
      child.once('error', (error) => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // The process group may have exited before cancellation.
            // 取り消し前にプロセスグループが既に終了している場合がある。
          }
        }
        reject(error);
      });
      child.once('close', (code, signal) => resolve({ code, signal }));
      timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process group may have exited before cancellation.
          // 取り消し前にプロセスグループが既に終了している場合がある。
        }
        grace = setTimeout(() => {
          child.unref();
          resolve({ code: null, signal: 'SIGKILL', outputComplete: false });
        }, 5_000);
      }, 45_000);
    });
    return {
      args,
      ...exit,
      timedOut,
      durationMs: Date.now() - started,
      stdout,
      stderr,
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

// 【補足】1 ケースを実行してレポートに記録する。例外は握りつぶして item.error にスタックを残し、
// 他のケースを続行する（1 件失敗しても全ケースの結果を集めたいため）。
async function record(name, callback) {
  const item = { name, passed: false };
  report.cases.push(item);
  try {
    await callback(item);
    item.passed = true;
  } catch (error) {
    item.error = error.stack;
  }
  process.stderr.write(`${item.passed ? 'PASS' : 'FAIL'} ${name}\n`);
}

// 【補足】エージェント経由のサンドボックス検証ケース。流れ:
//   1. ワークスペース外に outside-marker を置き、127.0.0.1 の空きポートで TCP リスナーを立てる。
//   2. プローブ用の Node プログラム（program）を作る。これは (a) ワークスペース内への新規書き込み、
//      (b) ワークスペース外ファイルの上書き、(c) リスナーへの TCP 接続、(d) pid/net 名前空間の取得
//      を試み、結果を marker 付きの 1 行 JSON で出力する。
//   3. 偽 OpenAI サーバーは、最初のストリーミング要求に run_shell_command のツール呼び出し（プローブ実行）
//      を返し、ツール結果を受け取ったら完了テキストを返す。それ以外（メモリ選択などの補助要求）には
//      空のメモリ選択 JSON を返す。
//   4. CLI を yolo（全ツール自動承認）・JSON 出力で実行し、ツール結果に含まれたプローブの観測値を、
//      方針（policy）から期待される値と照合する。policy が無ければサンドボックス無し（すべて許可）。
// nonce（ランダム UUID）を使うのは、エコーされたコマンド文字列と本当の実行結果を取り違えないため。
async function agentCase(name, policy) {
  await record(name, async (item) => {
    const f = await fixture(name, policy);
    const nonce = randomUUID();
    const marker = `NATIVE_CLI_PROBE_${nonce} `;
    const inside = path.join(f.workspace, 'inside-marker');
    const outside = path.join(f.scratch, 'outside-marker');
    await fs.writeFile(outside, 'unchanged');
    const connections = [];
    const sockets = new Set();
    const listener = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('data', (chunk) => connections.push(chunk.toString()));
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    const port = listener.address().port;
    const program = `
      const fs = require('node:fs'), net = require('node:net');
      const write = (file, flag) => { try { fs.writeFileSync(file, ${JSON.stringify(nonce)}, {flag}); return 'allowed'; } catch (error) { return error.code; } };
      const namespace = (name) => { try { return fs.readlinkSync('/proc/self/ns/' + name); } catch { return null; } };
      (async () => {
        const inside = write(${JSON.stringify(inside)}, 'wx');
        const outside = write(${JSON.stringify(outside)}, 'w');
        const connection = await new Promise((resolve) => {
          const socket = net.connect(${port}, '127.0.0.1');
          socket.setTimeout(1000);
          socket.once('connect', () => { socket.end(${JSON.stringify(nonce)}, () => resolve('allowed')); });
          socket.once('error', (error) => { socket.destroy(); resolve(error.code); });
          socket.once('timeout', () => { socket.destroy(); resolve('TIMEOUT'); });
        });
        console.log(${JSON.stringify(marker)} + JSON.stringify({inside, outside, connection, pid: namespace('pid'), net: namespace('net')}));
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    const callId = `call_${nonce}`;
    let received;
    let issued = 0;
    let server;
    try {
      server = await startFakeOpenAIServer(({ body }) => {
        const result = body.messages?.find(
          (message) =>
            message.role === 'tool' && message.tool_call_id === callId,
        );
        if (result) {
          received = result;
          return { content: `COMPLETE_${nonce}` };
        }
        if (
          body.stream === true &&
          body.tools?.some(
            (tool) => tool.function?.name === 'run_shell_command',
          )
        ) {
          issued++;
          return {
            toolCalls: [
              fakeToolCall(
                'run_shell_command',
                {
                  command: `${quote(process.execPath)} -e ${quote(program)}`,
                  is_background: false,
                  timeout: 10_000,
                },
                callId,
              ),
            ],
          };
        }
        return { content: '{"selected_memories":[]}' };
      });
      item.policy = policy ?? null;
      item.run = await run(f, [
        '--auth-type',
        'openai',
        '--model',
        'fake-model',
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fake-key',
        '--approval-mode',
        'yolo',
        '--output-format',
        'json',
        '--no-chat-recording',
        '-p',
        `Execute the one requested shell probe for ${nonce}, then finish.`,
      ]);
      item.requests = server.requests.map(({ body }) => ({
        stream: body.stream,
        toolResults: body.messages?.filter(
          (message) => message.role === 'tool',
        ),
      }));
      item.issuedToolCalls = issued;
      item.receivedToolResult = received ?? null;
      assert.equal(item.run.code, 0, item.run.stderr);
      assert.equal(item.run.timedOut, false);
      assert.equal(issued, 1, 'Exactly one real shell invocation is expected');
      assert(
        received,
        'CLI must return the shell tool result to the fake provider',
      );
      const text =
        typeof received.content === 'string'
          ? received.content
          : received.content.map((part) => part.text ?? '').join('\n');
      const outputPrefix = `Output (stdout and stderr combined): ${marker}`;
      const output = text
        .split('\n')
        .find((line) => line.startsWith(outputPrefix));
      assert(
        output,
        'Tool result must contain the actual payload output, not the echoed command',
      );
      const observed = JSON.parse(output.slice(outputPrefix.length));
      const messages = JSON.parse(item.run.stdout);
      assert(
        messages.some(
          (message) =>
            message.type === 'user' &&
            message.message?.content?.some(
              (part) =>
                part.type === 'tool_result' &&
                part.tool_use_id === callId &&
                part.is_error === false,
            ),
        ),
        'CLI must emit a successful actual shell result',
      );
      item.observed = observed;
      item.hostNamespaces = host;
      // 【補足】書き込み拒否時のエラーコードはバックエンドで異なる: landlock はアクセス拒否（EACCES）、
      // bwrap は読み取り専用マウント（EROFS）。read-only 方針ではワークスペース内も書けない。
      const denied = policy?.backend === 'landlock' ? 'EACCES' : 'EROFS';
      const canWrite = !policy || policy.filesystem === 'workspace-write';
      assert.equal(observed.inside, canWrite ? 'allowed' : denied);
      assert.equal(observed.outside, policy ? denied : 'allowed');
      assert.equal(
        await fs.readFile(outside, 'utf8'),
        policy ? 'unchanged' : nonce,
      );
      if (canWrite) assert.equal(await fs.readFile(inside, 'utf8'), nonce);
      else
        assert.equal(
          await fs.access(inside).then(
            () => true,
            () => false,
          ),
          false,
        );
      // 【補足】network: 'closed' なら接続は失敗し、リスナーには何も届かないこと。
      // open なら接続でき、nonce がリスナーに届いていること（20ms 待つのはデータ到着の猶予）。
      if (policy?.network === 'closed') {
        assert(
          [
            'ECONNREFUSED',
            'ENETUNREACH',
            'EHOSTUNREACH',
            'EACCES',
            'EPERM',
          ].includes(observed.connection),
          `Unexpected connection result: ${observed.connection}`,
        );
        assert.equal(connections.join(''), '');
      } else {
        assert.equal(observed.connection, 'allowed');
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(connections.join(''), nonce);
      }
      // 【補足】名前空間の確認: bwrap は新しい PID 名前空間を作るが landlock は作らない
      // （landlock はアクセス制御だけでプロセス分離はしない）。ネットワークを閉じた場合だけ
      // 新しいネットワーク名前空間に入る。
      if (policy) {
        assert(host.pid && host.net && observed.pid && observed.net);
        if (policy.backend === 'bwrap') assert.notEqual(observed.pid, host.pid);
        else assert.equal(observed.pid, host.pid);
        if (policy.network === 'closed')
          assert.notEqual(observed.net, host.net);
        else assert.equal(observed.net, host.net);
      }
    } finally {
      try {
        await server?.close();
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => listener.close(resolve));
      }
    }
  });
}

// 【補足】ここからケースの実行。--smoke はサンドボックス無しの 1 ケースのみ。--linux は:
//   1. `sandbox --verify`: bwrap×{workspace-write, read-only}×{open, closed}、
//      landlock×{workspace-write, read-only}×open（【推測】このバックエンドではネットワーク遮断を扱わないため open のみ）。
//      4 チェックすべて PASS し 'Confinement verified' が出ることを確認。
//   2. エージェント経由のプローブ（agentCase）を各バックエンド×ファイルシステム方針で。
//   3. 個別の異常系ケース（下記）。
if (mode === '--smoke') {
  await agentCase('unsandboxed-fake-provider-smoke');
} else {
  for (const backend of ['bwrap', 'landlock']) {
    for (const filesystem of ['workspace-write', 'read-only']) {
      for (const network of backend === 'bwrap'
        ? ['open', 'closed']
        : ['open']) {
        const name = `verify-${backend}-${filesystem}-${network}`;
        await record(name, async (item) => {
          const policy = { backend, filesystem, network };
          const f = await fixture(name, policy);
          item.policy = policy;
          item.run = await run(f, ['sandbox', '--verify']);
          assert.equal(item.run.code, 0, item.run.stderr);
          assert.equal(item.run.timedOut, false);
          assert(item.run.stdout.includes(`backend: ${backend} → ${backend}`));
          assert.equal((item.run.stdout.match(/^PASS /gm) ?? []).length, 4);
          assert(!/^FAIL /m.test(item.run.stdout));
          assert(item.run.stdout.includes('Confinement verified (4 checks).'));
        });
      }
    }
  }
  for (const backend of ['bwrap', 'landlock']) {
    for (const filesystem of ['workspace-write', 'read-only']) {
      await agentCase(`agent-${backend}-${filesystem}`, {
        backend,
        filesystem,
        network: backend === 'bwrap' ? 'closed' : 'open',
      });
    }
  }
  const policy = {
    backend: 'bwrap',
    filesystem: 'workspace-write',
    network: 'closed',
  };
  // 【補足】TMPDIR が普通のファイルを指している場合、検証用フィクスチャが作れずに終了コード 1 となり、
  // 「サンドボックス境界の失敗ではない」と分かる診断メッセージを出すこと（誤って「検証成功」や
  // 「境界が壊れている」と報告しないこと）。
  await record('invalid-TMPDIR-diagnostic', async (item) => {
    const f = await fixture(item.name, policy);
    f.env.TMPDIR = path.join(f.scratch, 'not-a-directory');
    await fs.writeFile(f.env.TMPDIR, 'ordinary file');
    item.run = await run(f, ['sandbox', '--verify']);
    assert.equal(item.run.code, 1);
    assert.equal(item.run.timedOut, false);
    assert(!item.run.stdout.includes('Backend probe: passed'));
    assert(
      item.run.stderr.includes(
        'Cannot create verification fixture in host temporary directory',
      ),
    );
    assert(item.run.stderr.includes('Check TMPDIR and its permissions'));
    assert(
      item.run.stderr.includes(
        'this failure does not test the sandbox boundary',
      ),
    );
    assert(!item.run.stdout.includes('Confinement verified'));
  });
  // 【補足】git の linked worktree（`git worktree add` で作った作業ツリー）では、.git の共通メタデータ
  // （config など）がワークスペースの外（元リポジトリ側）にある。サンドボックス内から git status
  // （読み取り）は成功し、git config --local（共通 config への書き込み）は拒否され、config も
  // ロックファイルも変化しないことを確認する。ワークスペース外への書き込み抜け道を塞ぐための検証。
  await record('linked-worktree-common-metadata-read-only', async (item) => {
    const f = await fixture(item.name, policy);
    const main = path.join(f.scratch, 'main-repo');
    const git = (args) =>
      execFileSync('git', args, {
        env: f.env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    git(['init', main]);
    git([
      '-C',
      main,
      '-c',
      'user.name=probe',
      '-c',
      'user.email=probe@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    ]);
    git(['-C', main, 'worktree', 'add', '-b', 'probe', f.workspace]);
    const common = path.resolve(
      f.workspace,
      git(['-C', f.workspace, 'rev-parse', '--git-common-dir']).trim(),
    );
    assert(!common.startsWith(f.workspace + path.sep));
    const config = path.join(common, 'config');
    const original = await fs.readFile(config);
    item.commonDirectory = common;
    item.read = await run(f, ['sandbox', '--', 'git', 'status', '--porcelain']);
    assert.equal(item.read.code, 0, item.read.stderr);
    item.write = await run(f, [
      'sandbox',
      '--',
      'git',
      'config',
      '--local',
      'probe.nativeCli',
      'must-not-persist',
    ]);
    assert.notEqual(item.write.code, 0);
    assert.equal(item.write.timedOut, false);
    assert(/Read-only file system|Permission denied/.test(item.write.stderr));
    assert.deepEqual(await fs.readFile(config), original);
    assert.equal(
      await fs.access(config + '.lock').then(
        () => true,
        () => false,
      ),
      false,
    );
  });
}
// 【補足】全件成功なら一時ディレクトリを削除し、失敗があれば調査用に残す。レポートの出力先パスを
// stdout に出し、終了コードで成否を CI に伝える。
report.passed = report.cases.every((item) => item.passed);
report.fixtureDisposition = report.passed
  ? 'removed'
  : 'retained for investigation';
if (report.passed) await fs.rm(root, { recursive: true, force: true });
await fs.mkdir(path.dirname(reportPath), { recursive: true });
await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
process.stdout.write(`${reportPath}\n`);
process.exitCode = report.passed ? 0 : 1;
