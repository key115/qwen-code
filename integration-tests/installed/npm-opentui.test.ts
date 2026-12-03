/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, afterAll, it } from 'vitest';
import {
  InteractiveSession,
  sendAboutUntilRendered,
} from '../interactive/interactive-session.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import {
  descendants,
  descriptors,
  observe,
  sameProcess,
} from './process-observer.js';
import {
  sha,
  save,
  until,
  inventory,
  inventoryEntry,
  cells,
  type Entry,
} from './npm-distribution-fixture.js';

// 【補足】このファイルの役割: npm パッケージを「自前でビルド → pack → インストール」し、そのインストール物で
// OpenTUI レンダラーと Bun への引き渡し（handoff）が正しく動くかを確かめる受け入れテスト。
// CI（.github/workflows/tui-parity.yml の installed-npm ジョブ）で integration-tests/vitest.installed.config.ts により実行される。
// ここで作った AUDITED-ARTIFACT.json と tarball は後続ジョブに渡され、bind-distribution-artifact.ts を経て
// npm-distribution.test.ts の入力になる。
// テスト構成:
// 1. beforeAll: `npm run prepare:package` → `npm pack` → 中身の検証 → `npm install --ignore-scripts --prefix` で
//    隔離インストールし、同梱 Bun（@oven/bun-*）と libopentui の場所を確定する
// 2. strict-smoke: Node 26 で起動した CLI が同梱 Bun に処理を引き渡し、Bun が libopentui を読み込み、応答を描画して自然終了する
// 3. 引き渡し不可の 3 条件（no-relaunch / missing-bun / ffi-flag）× strict/fallback の 6 テスト:
//    strict なら理由付きで起動失敗、fallback なら Node + Ink で動作することを確認
// 4. npm-node-identity: Bun 上で動く CLI が更新確認のために起動する `npm view` 子プロセスが、Bun ではなく元の Node で動くこと
// 5. legacy-secret: Node 版が暗号化保存した拡張機能の秘密情報を、Bun 版が USER 環境変数の値によらず読めること
// 主な関連実装: packages/cli/src/utils/npm-runtime.ts（selectNpmBunHandoff()）。

// 【補足】リポジトリのルート。import.meta.url は ESM での自ファイルの URL（CommonJS の __dirname の代わり）。
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const base =
  process.env['QWEN_INSTALLED_OUT'] ??
  fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-installed-'));
fs.mkdirSync(base, { recursive: true });
// 【補足】Node 26 とその付属 npm を環境変数で明示させる。未指定時は存在しないパスになり、realpathSync が即座に失敗する。
const node = fs.realpathSync(
  process.env['QWEN_INSTALLED_NODE'] ?? 'NODE26_TOOLCHAIN_REQUIRED',
);
const npm = fs.realpathSync(
  process.env['QWEN_INSTALLED_NPM'] ?? 'NODE26_NPM_REQUIRED',
);
// 【補足】ソースの同一性（HEAD のコミット ID + 未コミット差分の SHA-256）。npm-distribution-fixture.ts の checkout() と同じ考え方。
const checkout = () => ({
  head: execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
  }).trim(),
  diff: createHash('sha256')
    .update(
      execFileSync('git', ['diff', 'HEAD', '--binary'], {
        cwd: root,
        timeout: 10_000,
      }),
    )
    .digest('hex'),
});
const initialCheckout = checkout();
// 【補足】テストの入力として固定しておくものの控え（Node/npm のハッシュ、空の npmrc、インストール受領書の出力先）。
// 空の npmrc を自前で用意し、開発者や CI ランナーの npm 設定が混入しないようにする。
const inputs = {
  actualNode26: {
    sha256: sha(node),
    mode: `0o${(fs.statSync(node).mode & 0o777).toString(8)}`,
  },
  actualNpm: { path: npm, sha256: sha(npm) },
  ownedEmptyNpmrc: path.join(base, 'empty-npmrc'),
  ownedEmptyGlobalNpmrc: path.join(base, 'empty-global-npmrc'),
  installAcceptance: { path: path.join(base, 'installation.json') },
};
fs.writeFileSync(inputs.ownedEmptyNpmrc, '');
fs.writeFileSync(inputs.ownedEmptyGlobalNpmrc, '');
// 【補足】以下は beforeAll で値が入り、各テストが参照する共有状態。
// bun: インストールされた同梱 Bun の実行ファイル、dylib: libopentui の実体パス、
// hostPackage: このプラットフォーム用の Bun パッケージ名、receipt: インストール結果の受領書。
let bun: string;
let dylib: string;
let hostPackage: string;
let receipt: {
  prefix: string;
  packageRoot: string;
  privateBun: { path: string; sha256: string; mode: string };
  installedMap: { path: string; sha256: string };
};
let pack: { tarball: { path: string; sha256: string; bytes: number } };
let installedMap: Record<string, Entry>;
let preparedMap: Record<string, Entry>;
let setupEnv: NodeJS.ProcessEnv;
// 【補足】外部コマンドを「所有」して実行し、成功時は出力ログ（stdout+stderr）の内容を返すヘルパー
// （npm-distribution-fixture.ts の ownedCommand() とほぼ同じ役割の、このファイル専用版）。
// 手順:
// 1. `<base>/<id>.log` を排他作成（'wx'）して出力先にし、observe() で子孫プロセスの追跡を始める
// 2. detached: true で新しいプロセスグループとして spawn する（後で負の pid 指定でグループごと kill できる）
// 3. seconds 秒で SIGTERM、さらに 5 秒後に SIGKILL するタイマーを仕掛け、終了コード 0・シグナルなしを確認
// 4. finally: 観測結果を集約し、残っているプロセスを後始末し、`<base>/<id>.json` に証跡を保存
//    「後始末前に生存していた子孫がいた」こと自体も失敗として扱う（コマンドが子を取り残さない保証）
async function command(
  id: string,
  bin: string,
  args: string[],
  cwd: string,
  seconds: number,
  env = setupEnv,
) {
  const started = Date.now();
  let timedOut = false;
  let log: number | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let observer: ReturnType<typeof observe> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let kill: ReturnType<typeof setTimeout> | undefined;
  let code: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let failure: unknown;
  let observerError: string | undefined;
  let captured: ReturnType<typeof descendants> = [];
  let rootProcess: ReturnType<typeof descendants>[number] | undefined;
  let live: ReturnType<typeof descendants> = [];
  const cleanupErrors: string[] = [];
  try {
    log = fs.openSync(path.join(base, id + '.log'), 'wx');
    const pidFile = path.join(base, id + '.pid');
    observer = observe(pidFile);
    child = spawn(bin, args, {
      cwd,
      env,
      stdio: ['ignore', log, log],
      detached: true,
    });
    const completion = new Promise<void>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('exit', (exit, sig) => {
        code = exit;
        signal = sig;
        resolve();
      });
    });
    // 【補足】completion を後で await するまでの間に reject されても「未処理の Promise 拒否」にならないよう、
    // 空の catch を付けておく（void は戻り値を意図的に捨てる印）。
    void completion.catch(() => {});
    assert.ok(child.pid);
    // Capture before the pid-file write, whose failure must still clean this child.
    // pid ファイルを書く前に記録しておく。書き込みが失敗した場合でも、この子プロセスを後始末できるようにするため。
    captured = descendants(child.pid);
    rootProcess = captured.find((row) => row.pid === child!.pid);
    timeout = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child!.pid!, 'SIGTERM');
      } catch {
        /* exited（既に終了している） */
      }
    }, seconds * 1000);
    kill = setTimeout(
      () => {
        try {
          process.kill(-child!.pid!, 'SIGKILL');
        } catch {
          /* exited（既に終了している） */
        }
      },
      seconds * 1000 + 5000,
    );
    fs.writeFileSync(pidFile, String(child.pid));
    observer.poll();
    await completion;
    assert.equal(timedOut, false);
    assert.equal(signal, null);
    assert.equal(code, 0);
  } catch (error) {
    failure = error;
  } finally {
    if (timeout) clearTimeout(timeout);
    if (kill) clearTimeout(kill);
    // 【補足】起動直後に記録した行と observer の記録を pid をキーにした Map でマージし、重複を除く。
    try {
      observerError = observer?.stop();
      captured = [
        ...new Map(
          [...captured, ...(observer?.snapshot() ?? [])].map((entry) => [
            entry.pid,
            entry,
          ]),
        ).values(),
      ];
      live = captured.filter(sameProcess);
    } catch (error) {
      cleanupErrors.push(`process observation: ${String(error)}`);
    }
    try {
      await observer?.cleanup();
    } catch (error) {
      cleanupErrors.push(`observer cleanup: ${String(error)}`);
    }
    // 【補足】ルートの子プロセスがまだ終了していなければ、グループに SIGTERM → 5 秒待って SIGKILL。
    // その後、記録した子孫にも SIGTERM を送り、5 秒以内に全員消えることを確認する。
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const owned = child;
        try {
          process.kill(-owned.pid!, 'SIGTERM');
        } catch {
          /* exit event may still be queued（exit イベントがまだキューに残っている可能性がある） */
        }
        if (
          !(await until(
            () => owned.exitCode !== null || owned.signalCode !== null,
            5000,
          ))
        ) {
          try {
            process.kill(-owned.pid!, 'SIGKILL');
          } catch {
            /* exited（既に終了している） */
          }
          assert.ok(
            await until(
              () => owned.exitCode !== null || owned.signalCode !== null,
              5000,
            ),
            'owned command did not exit after TERM5/KILL5',
          );
        }
      }
      for (const row of captured.filter(sameProcess))
        process.kill(row.pid, 'SIGTERM');
      assert.ok(
        await until(() => captured.every((row) => !sameProcess(row)), 5000),
        'captured setup processes gone',
      );
    } catch (error) {
      cleanupErrors.push(`owned cleanup: ${String(error)}`);
    }
    try {
      if (log !== undefined) fs.closeSync(log);
    } catch (error) {
      cleanupErrors.push(`log close: ${String(error)}`);
    }
    if (observerError) cleanupErrors.push(`observer: ${observerError}`);
    if (live.length)
      cleanupErrors.push('stage left owned children before cleanup');
    try {
      save(path.join(base, id + '.json'), {
        bin,
        args,
        cwd,
        seconds: (Date.now() - started) / 1000,
        code,
        signal,
        timedOut,
        rootPid: child?.pid,
        rootProcess,
        error: failure ? String(failure) : undefined,
        observerError,
        captured,
        liveBeforeCleanup: live,
        cleanupErrors,
      });
    } catch (error) {
      if (!failure) failure = error;
    }
    if (!failure && cleanupErrors.length)
      failure = new Error(cleanupErrors.join('\n'));
  }
  if (failure) throw failure;
  return fs.readFileSync(path.join(base, id + '.log'), 'utf8');
}
// 【補足】全テストの前に 1 回だけ、パッケージの作成からインストールまでを行う（タイムアウト 1_560_000ms = 26 分）。
// 手順:
// 1. 対象ホスト（macOS arm64 / glibc Linux x64）・Node v26.4.0・その Node 付属の npm であることを確認
// 2. `npm run prepare:package` で dist/ に配布用パッケージを用意し、その目録（preparedMap）を記録
// 3. dist/ で `npm pack --json` を実行して tarball を作り、メンバーのパス安全性・リンク不在・
//    展開後の中身と npm の報告（サイズ・モード）・dist/ の内容との一致を確認
//    （dist/ にあって tarball に無いのは review-sources.sha256 だけであるべき）
// 4. 受領書（AUDITED-ARTIFACT.json, published-files.json）を書き出す（後続ジョブの npm-distribution.test.ts 用）
// 5. `npm install --ignore-scripts --prefix <base>/install <tarball>` で隔離インストールし、
//    同梱 Bun 1.4.4 と libopentui が存在すること、.bin/qwen が cli-entry.js を指すことを確認
// 6. インストール結果の目録と受領書を保存し、guard() で入力が変わっていないことを確認
beforeAll(async () => {
  let failure: unknown;
  try {
    assert.ok(
      (process.platform === 'darwin' && process.arch === 'arm64') ||
        (process.platform === 'linux' && process.arch === 'x64'),
      'required host not covered; do not silently skip',
    );
    if (process.platform === 'linux') {
      const report = process.report.getReport() as {
        header?: { glibcVersionRuntime?: string };
      };
      assert.ok(report.header?.glibcVersionRuntime, 'GNU Linux required');
    }
    assert.equal(
      execFileSync(node, ['--version'], {
        encoding: 'utf8',
        timeout: 5_000,
      }).trim(),
      'v26.4.0',
    );
    assert.equal(
      fs.realpathSync(
        path.resolve(
          path.dirname(node),
          '../lib/node_modules/npm/bin/npm-cli.js',
        ),
      ),
      npm,
      'npm belongs to actual Node26 toolchain',
    );
    const home = path.join(base, 'setup-home');
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(base, 'tmp'));
    setupEnv = {
      PATH: path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: home,
      TMPDIR: path.join(base, 'tmp'),
      npm_config_cache: path.join(base, 'npm-cache'),
      npm_config_userconfig: inputs.ownedEmptyNpmrc,
      npm_config_globalconfig: inputs.ownedEmptyGlobalNpmrc,
      npm_config_update_notifier: 'false',
      QWEN_USAGE_STATISTICS_ENABLED: 'false',
      QWEN_TELEMETRY_ENABLED: 'false',
    };
    await command(
      'prepare',
      process.execPath,
      [
        path.resolve(
          path.dirname(process.execPath),
          '../lib/node_modules/npm/bin/npm-cli.js',
        ),
        'run',
        'prepare:package',
      ],
      root,
      600,
    );
    preparedMap = inventory(path.join(root, 'dist'));
    save(path.join(base, 'prepared-files.json'), preparedMap);
    const tarballs = path.join(base, 'tarballs');
    fs.mkdirSync(tarballs);
    const packed = await command(
      'pack',
      node,
      [npm, 'pack', '--json', '--pack-destination', tarballs],
      path.join(root, 'dist'),
      300,
    );
    const parsed = JSON.parse(packed);
    assert.equal(parsed.length, 1);
    const metadata = parsed[0] as {
      filename: string;
      unpackedSize: number;
      files: Array<{ path: string; size: number; mode: number }>;
    };
    assert.equal(path.basename(metadata.filename), metadata.filename);
    const tarball = path.join(tarballs, metadata.filename);
    const members = execFileSync('tar', ['-tzf', tarball], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    })
      .trim()
      .split('\n');
    for (const member of members)
      assert.ok(
        member.startsWith('package/') &&
          !member.split('/').includes('..') &&
          !member.includes('\\'),
        member,
      );
    const verbose = execFileSync('tar', ['-tvzf', tarball], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    })
      .trim()
      .split('\n');
    assert.ok(
      verbose.every((line) => line.startsWith('-') || line.startsWith('d')),
      'archive contains no symlink, hardlink or device',
    );
    const extracted = path.join(base, 'tar-verification');
    fs.mkdirSync(extracted);
    execFileSync('tar', ['-xzf', tarball, '-C', extracted], {
      timeout: 30_000,
    });
    const tarMap = inventory(path.join(extracted, 'package'));
    assert.deepEqual(
      Object.keys(tarMap).sort(),
      metadata.files.map((file) => file.path).sort(),
    );
    let unpacked = 0;
    for (const file of metadata.files) {
      assert.deepEqual(tarMap[file.path], preparedMap[file.path], file.path);
      assert.equal(tarMap[file.path].bytes, file.size);
      assert.equal(Number(tarMap[file.path].mode), file.mode & 0o777);
      unpacked += file.size;
    }
    assert.equal(unpacked, metadata.unpackedSize);
    assert.ok(unpacked <= 160 * 1024 * 1024);
    assert.deepEqual(
      Object.keys(preparedMap).filter((file) => !(file in tarMap)),
      ['review-sources.sha256'],
    );
    pack = {
      tarball: {
        path: tarball,
        sha256: sha(tarball),
        bytes: fs.statSync(tarball).size,
      },
    };
    save(path.join(base, 'packed-artifact.json'), {
      ...pack,
      metadata,
      unpacked,
    });
    const publishedFiles = path.resolve(base, 'published-files.json');
    save(publishedFiles, tarMap);
    save(path.join(base, 'AUDITED-ARTIFACT.json'), {
      source: initialCheckout,
      tarball: { ...pack.tarball, path: path.resolve(pack.tarball.path) },
      files: { path: publishedFiles, sha256: sha(publishedFiles) },
    });
    const prefix = path.join(base, 'install');
    await command(
      'install',
      node,
      [
        npm,
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        '--prefix',
        prefix,
        tarball,
      ],
      root,
      600,
    );
    const packageRoot = path.join(prefix, 'node_modules/@qwen-code/qwen-code');
    for (const [file, row] of Object.entries(tarMap))
      assert.deepEqual(inventoryEntry(path.join(packageRoot, file)), row, file);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
    );
    hostPackage =
      process.platform === 'darwin'
        ? '@oven/bun-darwin-aarch64'
        : '@oven/bun-linux-x64';
    assert.equal(manifest.optionalDependencies[hostPackage], '1.4.4');
    const privateRoot = path.join(prefix, 'node_modules', hostPackage);
    assert.equal(
      JSON.parse(
        fs.readFileSync(path.join(privateRoot, 'package.json'), 'utf8'),
      ).version,
      '1.4.4',
    );
    bun = path.join(privateRoot, 'bin/bun');
    assert.ok(fs.statSync(bun).mode & 0o111);
    dylib = path.join(
      packageRoot,
      'opentui-assets',
      process.platform === 'darwin'
        ? '@opentui/core-darwin-arm64/libopentui.dylib'
        : '@opentui/core-linux-x64/libopentui.so',
    );
    assert.ok(fs.statSync(dylib).isFile());
    dylib = fs.realpathSync(dylib);
    assert.equal(
      fs.realpathSync(path.join(prefix, 'node_modules/.bin/qwen')),
      fs.realpathSync(path.join(packageRoot, 'cli-entry.js')),
    );
    installedMap = inventory(prefix);
    const mapFile = path.join(base, 'installed-files.json');
    save(mapFile, installedMap);
    receipt = {
      prefix,
      packageRoot,
      privateBun: {
        path: bun,
        sha256: sha(bun),
        mode: `0o${(fs.statSync(bun).mode & 0o777).toString(8)}`,
      },
      installedMap: { path: mapFile, sha256: sha(mapFile) },
    };
    save(inputs.installAcceptance.path, {
      ...receipt,
      checkout: initialCheckout,
      platform: process.platform,
      arch: process.arch,
      inputs,
    });
    guard();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    save(path.join(base, 'setup-result.json'), {
      outcome: failure ? 'FAIL' : 'PASS',
      error: failure ? String(failure) : undefined,
      checkout: checkout(),
    });
  }
}, 1_560_000);
// 【補足】入力の不変性チェック。ソース・Node/npm・dist/・インストール先・同梱 Bun が beforeAll 時点から
// 変わっていないことを確認する。各テストの開始時と後始末時、afterAll で呼ばれ、
// CLI 実行が自己更新などでインストール物を書き換えていないことを保証する。
function guard() {
  assert.deepEqual(checkout(), initialCheckout);
  assert.equal(sha(node), inputs.actualNode26.sha256);
  assert.equal(sha(npm), inputs.actualNpm.sha256);
  assert.deepEqual(inventory(path.join(root, 'dist')), preparedMap);
  assert.deepEqual(inventory(receipt.prefix), installedMap);
  assert.equal(sha(bun), receipt.privateBun.sha256);
}
afterAll(() => {
  if (receipt) guard();
});
// 【補足】基本の成功ケース（strict-smoke）。検証内容:
// 1. record-pid.sh（自分の pid を書いてから exec で本体に置き換わるラッパー）経由で、Node 26 で cli-entry.js を PTY 上に起動
// 2. ルートプロセスの実行ファイルが指定の Node 26 であること
// 3. 子孫のどれかが同梱 Bun を実行しており、その Bun が libopentui を読み込んでいること（= handoff 成功）
// 4. /about の描画はローカル処理でモデルへの HTTP が 0 件であること
// 5. メッセージ送信で偽サーバーの応答が表示され、コードブロックに構文ハイライトの色が付き、HTTP 応答が正常に閉じられること
// 6. /quit で終了コード 0・シグナルなしで自然終了し、記録した全プロセスが消えること
// finally では端末出力・画面・プロセス証跡・HTTP リクエストを保存し、各リソースを後始末する。
it('actual installed Node26 hands strict OpenTUI to private Bun144 and exits naturally', async () => {
  process.env['QWEN_E2E_RENDERER'] = 'opentui';
  guard();
  const out = path.join(base, 'strict-smoke');
  assert.equal(fs.existsSync(out), false, 'never overwrite an attempt');
  const home = path.join(out, 'home');
  const workspace = path.join(out, 'workspace');
  for (const dir of [home, workspace, path.join(out, 'tmp')])
    fs.mkdirSync(dir, { recursive: true });
  const system = path.join(out, 'system-settings.json');
  const defaults = path.join(out, 'system-defaults.json');
  save(system, { $version: 4 });
  save(defaults, { $version: 4 });
  save(path.join(home, 'settings.json'), {
    $version: 4,
    experimental: { mods: false },
    security: {
      auth: { selectedType: 'openai' },
      folderTrust: { enabled: false },
    },
    general: { enableAutoUpdate: false, showSessionRecap: false },
    ui: { enableFollowupSuggestions: false },
    memory: E2E_MEMORY_SETTINGS_DEFAULTS,
  });
  const pidFile = path.join(out, 'pty-root.pid');
  const launcher = path.join(out, 'record-pid.sh');
  fs.writeFileSync(
    launcher,
    '#!/bin/sh\nprintf "%s\\n" "$$" > "$R3_PTY_PID_FILE"\nexec "$@"\n',
    { mode: 0o755 },
  );
  const observer = observe(pidFile);
  const server = await startFakeOpenAIServer(() => ({
    contentChunks: [
      '```javascript\nconst R3_HIGHLIGHT_VALUE = 42;\nconsole.log("R3_PARSER_READY", R3_HIGHLIGHT_VALUE);\n```\nR3_REPLY_DONE',
    ],
  }));
  let session: InteractiveSession | undefined;
  let failure: unknown;
  const facts: Record<string, unknown> = {
    outcome: 'RUNNING',
    tarball: pack.tarball,
    installReceipt: inputs.installAcceptance.path,
    privateBunBinary: receipt.privateBun,
    versionProbe:
      'No Bun version probe; installed optional package version and actual executable hash recorded',
    scope: `${process.platform}/${process.arch} owned local npm install; actual executable/native mapping; no NODE_OPTIONS or preload`,
  };
  try {
    session = await InteractiveSession.start({
      command: {
        bin: '/bin/sh',
        args: [
          launcher,
          node,
          path.join(receipt.packageRoot, 'cli-entry.js'),
          '--auth-type',
          'openai',
          '--openai-api-key',
          'local-fixture',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'fake-model',
          '--approval-mode',
          'default',
        ],
      },
      cwd: workspace,
      cols: 100,
      rows: 32,
      inheritEnv: false,
      env: {
        PATH: path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: home,
        QWEN_HOME: home,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
        QWEN_RUNTIME_DIR: path.join(out, 'runtime'),
        TMPDIR: path.join(out, 'tmp'),
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        QWEN_CODE_LANG: 'en',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        QWEN_USAGE_STATISTICS_ENABLED: 'false',
        QWEN_TELEMETRY_ENABLED: 'false',
        R3_PTY_PID_FILE: pidFile,
      },
    });
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 1);
    const rows = descendants(pid).map((entry) => ({
      ...entry,
      descriptors: descriptors(entry),
    }));
    facts.initialProcesses = rows;
    assert.ok(
      rows
        .find((row) => row.pid === pid)
        ?.descriptors.split('\n')
        .includes(`n${fs.realpathSync(node)}`),
      'actual launcher executable is accepted Node26',
    );
    const privateBun = rows.filter((row) =>
      row.descriptors.split('\n').includes(`n${fs.realpathSync(bun)}`),
    );
    assert.ok(
      privateBun.length > 0,
      'private installed Bun executable must actually own a live process',
    );
    assert.ok(
      privateBun.some((row) =>
        row.descriptors.split('\n').includes(`n${dylib}`),
      ),
      'private Bun must load installed OpenTUI native dylib',
    );
    observer.poll();
    await sendAboutUntilRendered(session);
    assert.equal(
      server.requests.length,
      0,
      '/about readiness is local, no model HTTP',
    );
    await session.idle(200, 1500);
    await session.send('R3_DISTRIBUTION_HIGHLIGHT');
    assert.ok(
      await until(async () =>
        (await session!.viewport()).includes('R3_REPLY_DONE'),
      ),
      'visible model response',
    );
    assert.equal(server.requests.length, 1);
    assert.ok(
      await until(async () => {
        await session!.viewport();
        return (await cells(session!))?.highlighted ?? false;
      }),
      'distinct nondefault keyword/number colors',
    );
    facts.codeCells = await cells(session);
    assert.ok(
      await until(
        () =>
          server.requests[0]?.transport.closedAt !== undefined &&
          server.requests[0].transport.writableEndedAtClose === true,
      ),
      'model HTTP response closed normally',
    );
    await session.idle();
    await session.send('/quit');
    assert.ok(
      await until(() => session!.exitResult() !== undefined),
      'natural exit before cleanup',
    );
    facts.naturalExit = session.exitResult();
    assert.equal(session.exitResult()!.exitCode, 0);
    assert.ok(!session.exitResult()!.signal, 'natural exit has no signal');
    assert.equal(server.requests.length, 1);
    observer.poll();
    assert.ok(
      await until(
        () => observer.snapshot().every((row) => !sameProcess(row)),
        3000,
      ),
      'all captured processes gone naturally',
    );
    facts.liveBeforeCleanup = observer.snapshot().filter(sameProcess);
    facts.outcome = 'PASS';
  } catch (error) {
    failure = error;
    facts.error = String(error);
  } finally {
    const errors: string[] = [];
    const cleanup = async (
      name: string,
      run: () => unknown | Promise<unknown>,
    ) => {
      try {
        await run();
      } catch (error) {
        errors.push(`${name}: ${String(error)}`);
      }
    };
    await cleanup('ANSI', () =>
      fs.writeFileSync(
        path.join(out, 'terminal.ansi'),
        session?.output() ?? '',
      ),
    );
    await cleanup('viewport', async () =>
      fs.writeFileSync(
        path.join(out, 'viewport.txt'),
        session ? await session.viewport() : 'STARTUP_NOT_RETURNED',
      ),
    );
    await cleanup('process evidence', () => {
      facts.exitBeforeCleanup = session?.exitResult();
      facts.observerError = observer.stop();
      facts.capturedProcesses = observer.snapshot();
      facts.liveBeforeForcedCleanup = observer.snapshot().filter(sameProcess);
    });
    await cleanup('owned processes', () => observer.cleanup());
    await cleanup('PTY', () => session?.close());
    await cleanup('HTTP evidence', () =>
      save(path.join(out, 'requests.json'), server.requests),
    );
    await cleanup('server', () => server.close());
    await cleanup('final guard', guard);
    await cleanup('captured processes gone', async () =>
      assert.ok(
        await until(
          () => observer.snapshot().every((row) => !sameProcess(row)),
          3000,
        ),
        'captured process survived cleanup',
      ),
    );
    if (facts.observerError) errors.push(String(facts.observerError));
    facts.cleanupErrors = errors;
    if (errors.length && !failure) failure = new Error(errors.join('\n'));
    if (failure) facts.outcome = 'FAIL';
    save(path.join(out, 'result.json'), facts);
  }
  if (failure) throw failure;
}, 120_000);

// 【補足】Bun への引き渡しができない 3 つの条件と、そのとき CLI が stderr に出すべき理由文。
// - no-relaunch: 環境変数 QWEN_CODE_NO_RELAUNCH で再起動（引き渡し）を禁止
// - missing-bun: 同梱 Bun の実行ファイルを一時的にリネームして「無い」状態を作る
//   （理由文はテスト内で hostPackage を含む文に差し替えられる）
// - ffi-flag: Node に --experimental-ffi を付けて起動し、実行時フラグを引き継げない状態を作る
// 各条件 × strict/fallback で 6 個のテストを生成する（npm-runtime.ts の selectNpmBunHandoff() の分岐に対応）。
const conditions = [
  {
    id: 'no-relaunch',
    reason: 'QWEN_CODE_NO_RELAUNCH disables runtime handoff',
  },
  { id: 'missing-bun', reason: 'host optional Bun is missing' },
  {
    id: 'ffi-flag',
    reason: 'inherited runtime flags prevent Bun handoff',
  },
];
for (const condition of conditions)
  for (const strict of [false, true]) {
    const id = `${condition.id}-${strict ? 'strict' : 'fallback'}`;
    it(
      id,
      async () => {
        const reason =
          condition.id === 'missing-bun'
            ? `install the published optional dependency ${hostPackage}`
            : condition.reason;
        process.env['QWEN_E2E_RENDERER'] = 'ink';
        guard();
        const out = path.join(base, 'products', id);
        assert.equal(fs.existsSync(out), false, 'never overwrite an attempt');
        const home = path.join(out, 'home');
        const workspace = path.join(out, 'workspace');
        for (const d of [home, workspace, path.join(out, 'tmp')])
          fs.mkdirSync(d, { recursive: true });
        const system = path.join(out, 'system.json');
        const defaults = path.join(out, 'defaults.json');
        save(system, { $version: 4 });
        save(defaults, { $version: 4 });
        save(path.join(home, 'settings.json'), {
          $version: 4,
          experimental: { mods: false },
          security: {
            auth: { selectedType: 'openai' },
            folderTrust: { enabled: false },
          },
          general: { enableAutoUpdate: false, showSessionRecap: false },
          ui: { enableFollowupSuggestions: false },
          memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        });
        const pidFile = path.join(out, 'pty-root.pid');
        const exitFile = path.join(out, 'product-exit.txt');
        const launcher = path.join(out, 'launch.sh');
        const stderrFile = path.join(out, 'product-stderr.log');
        // Override only the test helper's renderer overlay. Node retains real argv and TTY.
        // 上書きするのはテストヘルパーが重ねるレンダラー指定だけである。Node は本物の argv と TTY をそのまま保持する。
        // 【補足】launch.sh は QWEN_TUI_RENDERER=opentui と STRICT を設定して本体を実行し、終了コードを exitFile に残す。
        // strict のときだけ stderr をファイルへ転送し、理由文を後で検証できるようにする。
        fs.writeFileSync(
          launcher,
          '#!/bin/sh\nprintf "%s\\n" "$$" > "$R3_PTY_PID_FILE"\nexport QWEN_TUI_RENDERER=opentui\nexport QWEN_TUI_RENDERER_STRICT="$R3_CASE_STRICT"\nif [ "$R3_CASE_STRICT" = 1 ]; then\n  "$@" 2> "$R3_STDERR_FILE"\nelse\n  "$@"\nfi\ncode=$?\nprintf "%s\\n" "$code" > "$R3_EXIT_FILE"\nexit "$code"\n',
          { mode: 0o755 },
        );
        const observer = observe(pidFile);
        const server = await startFakeOpenAIServer(() => ({
          contentChunks: ['UNEXPECTED_MODEL_REQUEST'],
        }));
        const parked = bun + '.r3-refusal-' + id;
        const privateBunExecutable = fs.realpathSync(bun);
        let renamed = false;
        let session: InteractiveSession | undefined;
        let failure: unknown;
        const facts: Record<string, unknown> = {
          id,
          outcome: 'RUNNING',
          installedArtifactSource: `${process.platform}/${process.arch} same fresh tarball owned installation`,
          installReceipt: inputs.installAcceptance.path,
          tarball: pack.tarball,
          expectedReason: strict ? reason : undefined,
          processEvidenceScope:
            'captured PID/start identities only; absence of a captured child is not proof no spawn occurred',
        };
        // 【補足】missing-bun では同梱 Bun を parked（別名）へ退避する。finally の 'restore owned Bun' で必ず元に戻し、
        // guard() のハッシュ検証が後続テストで通るようにする。
        try {
          if (condition.id === 'missing-bun') {
            assert.equal(fs.existsSync(parked), false);
            fs.renameSync(bun, parked);
            renamed = true;
            assert.equal(fs.existsSync(bun), false);
            assert.equal(sha(parked), receipt.privateBun.sha256);
          }
          const args = [
            launcher,
            node,
            ...(condition.id === 'ffi-flag' ? ['--experimental-ffi'] : []),
            path.join(receipt.packageRoot, 'cli-entry.js'),
            '--auth-type',
            'openai',
            '--openai-api-key',
            'local-fixture',
            '--openai-base-url',
            server.baseUrl,
            '--model',
            'fake-model',
            '--approval-mode',
            'default',
          ];
          facts.actualArgv = ['/bin/sh', ...args];
          let startupError: unknown;
          try {
            session = await InteractiveSession.start({
              command: { bin: '/bin/sh', args },
              cwd: workspace,
              cols: 100,
              rows: 32,
              inheritEnv: false,
              env: {
                PATH: path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
                HOME: home,
                QWEN_HOME: home,
                QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
                QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
                QWEN_RUNTIME_DIR: path.join(out, 'runtime'),
                TMPDIR: path.join(out, 'tmp'),
                TERM: 'xterm-256color',
                LANG: 'en_US.UTF-8',
                QWEN_CODE_LANG: 'en',
                QWEN_SANDBOX: 'false',
                QWEN_CODE_DISABLE_CRON: '1',
                QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
                QWEN_CODE_MODELS_DEV_REFRESH: 'off',
                QWEN_USAGE_STATISTICS_ENABLED: 'false',
                QWEN_TELEMETRY_ENABLED: 'false',
                R3_PTY_PID_FILE: pidFile,
                R3_EXIT_FILE: exitFile,
                R3_STDERR_FILE: stderrFile,
                R3_CASE_STRICT: strict ? '1' : '0',
                ...(condition.id === 'no-relaunch'
                  ? { QWEN_CODE_NO_RELAUNCH: '1' }
                  : {}),
              },
            });
          } catch (error) {
            startupError = error;
          }
          facts.startupError = startupError ? String(startupError) : undefined;
          observer.poll();
          // 【補足】strict: 起動は失敗すべきで、stderr に「OpenTUI npm Bun handoff unavailable: <理由>」が出て、
          // 終了コードが 0 以外であること。
          // fallback: 起動に成功し、元の Node のまま動いて同梱 Bun も libopentui も読み込まれていない（Ink にフォールバックした）こと。
          // どちらの場合もモデルへの HTTP リクエストは 0 件であるべき。
          if (strict) {
            assert.equal(session, undefined, 'strict must refuse startup');
            assert.ok(startupError, 'strict must throw');
            const stderr = fs.readFileSync(stderrFile, 'utf8');
            facts.productStderr = stderr;
            assert.ok(
              stderr.includes('OpenTUI npm Bun handoff unavailable: ' + reason),
              stderr,
            );
            assert.ok(
              fs.existsSync(exitFile),
              'shell records actual product exit before helper cleanup',
            );
            const code = Number(fs.readFileSync(exitFile, 'utf8').trim());
            assert.ok(Number.isInteger(code) && code !== 0);
            facts.productExitCode = code;
          } else {
            if (startupError) throw startupError;
            assert.ok(session);
            const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            const rows = descendants(pid).map((row) => ({
              ...row,
              descriptors: descriptors(row),
            }));
            facts.readyProcesses = rows;
            assert.ok(
              rows.some((row) =>
                row.descriptors
                  .split('\n')
                  .includes(`n${fs.realpathSync(node)}`),
              ),
              'actual accepted Node26 owns fallback process',
            );
            await sendAboutUntilRendered(session);
            assert.equal(server.requests.length, 0);
            facts.aboutViewport = await session.viewport();
            const readyRows = descendants(pid).map((row) => ({
              ...row,
              descriptors: descriptors(row),
            }));
            facts.afterAboutProcesses = readyRows;
            assert.ok(
              readyRows.some((row) =>
                row.descriptors
                  .split('\n')
                  .includes(`n${fs.realpathSync(node)}`),
              ),
              'original Node remains live at fallback readiness',
            );
            assert.ok(
              readyRows.every(
                (row) =>
                  !row.descriptors
                    .split('\n')
                    .includes(`n${privateBunExecutable}`) &&
                  !row.descriptors.split('\n').includes(`n${dylib}`),
              ),
              'fallback readiness has neither installed Bun nor OpenTUI native mapping',
            );
            await session.idle();
            await session.send('/quit');
            assert.ok(
              await until(() => session!.exitResult() !== undefined),
              'natural quit before cleanup',
            );
            assert.equal(session.exitResult()!.exitCode, 0);
            assert.ok(!session.exitResult()!.signal);
            facts.naturalExit = session.exitResult();
          }
          assert.equal(server.requests.length, 0);
          observer.poll();
          assert.ok(
            await until(
              () => observer.snapshot().every((row) => !sameProcess(row)),
              3000,
            ),
          );
          facts.outcome = 'PASS';
        } catch (error) {
          failure = error;
          facts.error = String(error);
        } finally {
          const errors: string[] = [];
          const cleanup = async (
            name: string,
            run: () => unknown | Promise<unknown>,
          ) => {
            try {
              await run();
            } catch (error) {
              errors.push(`${name}: ${String(error)}`);
            }
          };
          await cleanup('ANSI', () =>
            fs.writeFileSync(
              path.join(out, 'terminal.ansi'),
              session?.output() ??
                String(facts.startupError ?? 'STARTUP_NOT_RETURNED'),
            ),
          );
          await cleanup('process evidence', () => {
            facts.exitBeforeCleanup = session?.exitResult();
            facts.observerError = observer.stop();
            facts.capturedProcesses = observer.snapshot();
            facts.liveBeforeForcedCleanup = observer
              .snapshot()
              .filter(sameProcess);
          });
          await cleanup('owned processes', () => observer.cleanup());
          await cleanup('PTY', () => session?.close());
          await cleanup('HTTP evidence', () =>
            save(path.join(out, 'requests.json'), server.requests),
          );
          await cleanup('server', () => server.close());
          await cleanup('restore owned Bun', () => {
            if (renamed) {
              assert.equal(fs.existsSync(bun), false);
              fs.renameSync(parked, bun);
              renamed = false;
            }
          });
          await cleanup('final artifact guard', guard);
          if (server.requests.length) errors.push('unexpected model HTTP');
          if (facts.observerError) errors.push(String(facts.observerError));
          facts.cleanupErrors = errors;
          if (errors.length && !failure) failure = new Error(errors.join('\n'));
          if (failure) facts.outcome = 'FAIL';
          save(path.join(out, 'result.json'), facts);
        }
        if (failure) throw failure;
      },
      120_000,
    );
  }

// 【補足】npm-node-identity テスト。目的: CLI が Bun 上で動いていても、更新確認などで起動する npm 子プロセスは
// Bun ではなく「元の Node」で実行されることを確認する（Bun で npm を動かすと互換性問題が起きうるため【推測】）。
// 仕組み:
// 1. 本物の Node 26 をバイト単位でコピーした observedNode と、起動・終了を JSONL に記録してから本物の npm を
//    require する npm-cli.js（ログ取り用ラッパー）を用意する
// 2. ローカルに偽の npm レジストリ（@qwen-code/qwen-code のメタデータだけを返す HTTP サーバー）を立てる
// 3. enableAutoUpdate: true で CLI を起動すると、CLI が `npm view` を実行して最新版を問い合わせる
// 4. 記録された各 npm 起動が observedNode で実行され、process.versions.bun が無く、
//    QWEN_CODE_NPM_RUNTIME_CONTEXT の node が observedNode を指し、全員が終了コード 0 で終わったことを確認する
// 5. その後も前面のプロセスは同梱 Bun + libopentui のままで、通常の応答描画と自然終了ができることを確認する
it('actual installed npm registry subprocess retains original Node26 identity', async () => {
  process.env['QWEN_E2E_RENDERER'] = 'opentui';
  guard();
  const out = path.join(base, 'npm-node-identity');
  assert.equal(fs.existsSync(out), false, 'never overwrite an attempt');
  const home = path.join(out, 'home');
  const workspace = path.join(out, 'workspace');
  for (const dir of [home, workspace, path.join(out, 'tmp')])
    fs.mkdirSync(dir, { recursive: true });
  const system = path.join(out, 'system-settings.json');
  const defaults = path.join(out, 'system-defaults.json');
  save(system, { $version: 4 });
  save(defaults, { $version: 4 });
  save(path.join(home, 'settings.json'), {
    $version: 4,
    experimental: { mods: false },
    security: {
      auth: { selectedType: 'openai' },
      folderTrust: { enabled: false },
    },
    general: { enableAutoUpdate: true, showSessionRecap: false },
    ui: { enableFollowupSuggestions: false },
    memory: E2E_MEMORY_SETTINGS_DEFAULTS,
  });
  const pidFile = path.join(out, 'pty-root.pid');
  const launcher = path.join(out, 'record-pid.sh');
  fs.writeFileSync(
    launcher,
    '#!/bin/sh\nprintf "%s\\n" "$$" > "$R3_PTY_PID_FILE"\nexec "$@"\n',
    { mode: 0o755 },
  );
  const observer = observe(pidFile);
  const server = await startFakeOpenAIServer(() => ({
    contentChunks: [
      '```javascript\nconst R3_HIGHLIGHT_VALUE = 42;\nconsole.log("R3_PARSER_READY", R3_HIGHLIGHT_VALUE);\n```\nR3_REPLY_DONE',
    ],
  }));
  let session: InteractiveSession | undefined;
  let failure: unknown;
  let registry: ReturnType<typeof createServer> | undefined;
  const npmLog = path.join(out, 'actual-npm-processes.jsonl');
  const npmExitLog = path.join(out, 'npm-exits.jsonl');
  const registryRequests: string[] = [];
  const observedNode = path.join(out, 'observed-node/bin/node');
  const npmEntry = path.join(
    out,
    'observed-node/lib/node_modules/npm/bin/npm-cli.js',
  );
  let registryBase = '';
  const installedVersion = JSON.parse(
    fs.readFileSync(path.join(receipt.packageRoot, 'package.json'), 'utf8'),
  ).version as string;
  const facts: Record<string, unknown> = {
    outcome: 'RUNNING',
    tarball: pack.tarball,
    installReceipt: inputs.installAcceptance.path,
    privateBunBinary: receipt.privateBun,
    versionProbe:
      'No Bun version probe; installed optional package version and actual executable hash recorded',
    scope: `${process.platform}/${process.arch} owned local npm install; actual executable/native mapping; no NODE_OPTIONS or preload`,
  };
  try {
    // Exact core11 identity branch: real Node bytes and logging delegation to unchanged real npm.
    // core11 の同一性検証の分岐そのもの。本物の Node と同じバイト列を使い、記録だけ行って処理は変更していない本物の npm に委譲する。
    // 【補足】COPYFILE_FICLONE は、対応するファイルシステムでは copy-on-write のクローンでコピーする指定（非対応なら通常コピー）。
    fs.mkdirSync(path.dirname(observedNode), { recursive: true });
    fs.mkdirSync(path.dirname(npmEntry), { recursive: true });
    fs.copyFileSync(node, observedNode, fs.constants.COPYFILE_FICLONE);
    assert.equal(sha(observedNode), inputs.actualNode26.sha256);
    assert.equal(
      fs.statSync(observedNode).mode & 0o777,
      Number(inputs.actualNode26.mode),
    );
    fs.writeFileSync(
      npmEntry,
      `const fs=require('node:fs');process.once('exit',code=>fs.appendFileSync(${JSON.stringify(npmExitLog)},JSON.stringify({pid:process.pid,execPath:process.execPath,bun:process.versions.bun??null,code})+'\\n'));fs.appendFileSync(${JSON.stringify(npmLog)},JSON.stringify({pid:process.pid,execPath:process.execPath,bun:process.versions.bun??null,argv:process.argv,context:process.env.QWEN_CODE_NPM_RUNTIME_CONTEXT??null})+'\\n');require(${JSON.stringify(inputs.actualNpm.path)});\n`,
    );
    fs.symlinkSync(npmEntry, path.join(out, 'observed-node/bin/npm'));
    registry = createServer((request, response) => {
      registryRequests.push(request.url ?? '');
      const requested = decodeURIComponent(
        new URL(request.url ?? '/', 'http://127.0.0.1').pathname,
      );
      if (request.method !== 'GET' || requested !== '/@qwen-code/qwen-code') {
        response.writeHead(404);
        response.end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          'dist-tags': { latest: installedVersion, nightly: installedVersion },
          versions: {
            [installedVersion]: {
              name: '@qwen-code/qwen-code',
              version: installedVersion,
            },
          },
        }),
      );
    });
    await new Promise<void>((done) => registry!.listen(0, '127.0.0.1', done));
    const address = registry.address();
    assert.ok(address && typeof address !== 'string');
    registryBase = `http://127.0.0.1:${address.port}/`;
    facts.identityObserver = {
      node: observedNode,
      nodeSha256: sha(observedNode),
      originalNpm: inputs.actualNpm.path,
      syntheticRegistry: true,
      realNpmDelegation: true,
      installationScope:
        'same current owned local-prefix install; not historical global-layout acceptance',
    };
    session = await InteractiveSession.start({
      command: {
        bin: '/bin/sh',
        args: [
          launcher,
          observedNode,
          path.join(receipt.packageRoot, 'cli-entry.js'),
          '--auth-type',
          'openai',
          '--openai-api-key',
          'local-fixture',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'fake-model',
          '--approval-mode',
          'default',
        ],
      },
      cwd: workspace,
      cols: 100,
      rows: 32,
      inheritEnv: false,
      env: {
        PATH:
          path.dirname(observedNode) +
          ':' +
          path.dirname(node) +
          ':/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: home,
        QWEN_HOME: home,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
        QWEN_RUNTIME_DIR: path.join(out, 'runtime'),
        TMPDIR: path.join(out, 'tmp'),
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        QWEN_CODE_LANG: 'en',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        npm_config_registry: registryBase,
        npm_config_cache: path.join(out, 'npm-cache'),
        npm_config_userconfig: inputs.ownedEmptyNpmrc,
        npm_config_globalconfig: inputs.ownedEmptyGlobalNpmrc,
        npm_config_update_notifier: 'false',
        QWEN_USAGE_STATISTICS_ENABLED: 'false',
        QWEN_TELEMETRY_ENABLED: 'false',
        R3_PTY_PID_FILE: pidFile,
      },
    });
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 1);
    const rows = descendants(pid).map((entry) => ({
      ...entry,
      descriptors: descriptors(entry),
    }));
    facts.initialProcesses = rows;
    assert.ok(
      rows
        .find((row) => row.pid === pid)
        ?.descriptors.split('\n')
        .includes(`n${fs.realpathSync(observedNode)}`),
      'actual launcher executable is accepted same-byte Node26 copy',
    );
    const privateBun = rows.filter((row) =>
      row.descriptors.split('\n').includes(`n${fs.realpathSync(bun)}`),
    );
    assert.ok(
      privateBun.length > 0,
      'private installed Bun executable must actually own a live process',
    );
    assert.ok(
      privateBun.some((row) =>
        row.descriptors.split('\n').includes(`n${dylib}`),
      ),
      'private Bun must load installed OpenTUI native dylib',
    );
    observer.poll();
    // 【補足】nightly 版では packages/cli/src/ui/utils/updateCheck.ts が latest と nightly の 2 つの dist-tag を `npm view` で
    // 問い合わせるため、期待する問い合わせ回数は 2 回（安定版なら 1 回）になる。
    // 起動記録と終了記録を pid で突き合わせ、すべての npm 子プロセスが完了してから前面の検証に進む。
    const expectedChecks = installedVersion.includes('nightly') ? 2 : 1;
    assert.ok(
      await until(
        () =>
          fs.existsSync(npmLog) && registryRequests.length >= expectedChecks,
      ),
      'actual npm registry subprocesses must run',
    );
    const invocations = fs
      .readFileSync(npmLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    facts.npmInvocations = invocations;
    facts.registryRequests = registryRequests;
    assert.ok(invocations.length >= expectedChecks);
    for (const invocation of invocations) {
      assert.equal(
        fs.realpathSync(invocation.execPath),
        fs.realpathSync(observedNode),
      );
      assert.equal(invocation.bun, null);
      assert.ok(invocation.argv.includes('view'));
      assert.equal(
        JSON.parse(invocation.context).node,
        fs.realpathSync(observedNode),
      );
    }
    assert.ok(
      await until(() => {
        if (!fs.existsSync(npmExitLog)) return false;
        const starts = fs
          .readFileSync(npmLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const exits = fs
          .readFileSync(npmExitLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        return (
          starts.length >= expectedChecks &&
          exits.length === starts.length &&
          starts.every(
            (entry) =>
              exits.filter((exit) => exit.pid === entry.pid).length === 1,
          )
        );
      }),
      'all observed npm registry subprocesses complete before foreground verification',
    );
    const finalInvocations = fs
      .readFileSync(npmLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const npmExits = fs
      .readFileSync(npmExitLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    facts.npmInvocations = finalInvocations;
    facts.npmExits = npmExits;
    assert.ok(finalInvocations.length >= expectedChecks);
    assert.equal(
      new Set(finalInvocations.map((entry) => entry.pid)).size,
      finalInvocations.length,
      'one start per npm PID',
    );
    assert.equal(
      new Set(npmExits.map((entry) => entry.pid)).size,
      npmExits.length,
      'one exit per npm PID',
    );
    assert.deepEqual(
      finalInvocations.map((entry) => entry.pid).sort(),
      npmExits.map((entry) => entry.pid).sort(),
      'bidirectional complete npm PID matching',
    );
    for (const invocation of finalInvocations) {
      assert.equal(
        fs.realpathSync(invocation.execPath),
        fs.realpathSync(observedNode),
      );
      assert.equal(invocation.bun, null);
      assert.ok(invocation.argv.includes('view'));
      assert.equal(
        JSON.parse(invocation.context).node,
        fs.realpathSync(observedNode),
      );
    }
    for (const entry of npmExits) {
      assert.equal(
        fs.realpathSync(entry.execPath),
        fs.realpathSync(observedNode),
      );
      assert.equal(entry.bun, null);
      assert.equal(entry.code, 0, 'real npm query exits successfully');
    }
    const afterNpm = descendants(pid).map((entry) => ({
      ...entry,
      descriptors: descriptors(entry),
    }));
    facts.processesAfterNpm = afterNpm;
    assert.ok(
      afterNpm.some(
        (entry) =>
          entry.descriptors.split('\n').includes(`n${fs.realpathSync(bun)}`) &&
          entry.descriptors.split('\n').includes(`n${dylib}`),
      ),
      'same installation private Bun/native remains foreground after npm query',
    );
    await sendAboutUntilRendered(session);
    assert.equal(
      server.requests.length,
      0,
      '/about readiness is local, no model HTTP',
    );
    await session.idle(200, 1500);
    await session.send('R3_DISTRIBUTION_HIGHLIGHT');
    assert.ok(
      await until(async () =>
        (await session!.viewport()).includes('R3_REPLY_DONE'),
      ),
      'visible model response',
    );
    assert.equal(server.requests.length, 1);
    assert.ok(
      await until(async () => {
        await session!.viewport();
        return (await cells(session!))?.highlighted ?? false;
      }),
      'distinct nondefault keyword/number colors',
    );
    facts.codeCells = await cells(session);
    assert.ok(
      await until(
        () =>
          server.requests[0]?.transport.closedAt !== undefined &&
          server.requests[0].transport.writableEndedAtClose === true,
      ),
      'model HTTP response closed normally',
    );
    await session.idle();
    await session.send('/quit');
    assert.ok(
      await until(() => session!.exitResult() !== undefined),
      'natural exit before cleanup',
    );
    facts.naturalExit = session.exitResult();
    assert.equal(session.exitResult()!.exitCode, 0);
    assert.ok(!session.exitResult()!.signal, 'natural exit has no signal');
    assert.equal(server.requests.length, 1);
    observer.poll();
    assert.ok(
      await until(
        () => observer.snapshot().every((row) => !sameProcess(row)),
        3000,
      ),
      'all captured processes gone naturally',
    );
    facts.liveBeforeCleanup = observer.snapshot().filter(sameProcess);
    facts.outcome = 'PASS';
  } catch (error) {
    failure = error;
    facts.error = String(error);
  } finally {
    const errors: string[] = [];
    const cleanup = async (
      name: string,
      run: () => unknown | Promise<unknown>,
    ) => {
      try {
        await run();
      } catch (error) {
        errors.push(`${name}: ${String(error)}`);
      }
    };
    await cleanup('ANSI', () =>
      fs.writeFileSync(
        path.join(out, 'terminal.ansi'),
        session?.output() ?? '',
      ),
    );
    await cleanup('viewport', async () =>
      fs.writeFileSync(
        path.join(out, 'viewport.txt'),
        session ? await session.viewport() : 'STARTUP_NOT_RETURNED',
      ),
    );
    await cleanup('process evidence', () => {
      facts.exitBeforeCleanup = session?.exitResult();
      facts.observerError = observer.stop();
      facts.capturedProcesses = observer.snapshot();
      facts.liveBeforeForcedCleanup = observer.snapshot().filter(sameProcess);
    });
    await cleanup('owned processes', () => observer.cleanup());
    await cleanup('PTY', () => session?.close());
    await cleanup('HTTP evidence', () =>
      save(path.join(out, 'requests.json'), server.requests),
    );
    await cleanup('server', () => server.close());
    await cleanup('registry evidence', () =>
      save(path.join(out, 'registry-requests.json'), registryRequests),
    );
    await cleanup('registry', async () => {
      registry?.closeAllConnections();
      await new Promise<void>((done, reject) =>
        registry
          ? registry.close((error) => (error ? reject(error) : done()))
          : done(),
      );
    });
    await cleanup('observed Node identity', () =>
      assert.equal(sha(observedNode), inputs.actualNode26.sha256),
    );
    await cleanup('final guard', guard);
    await cleanup('captured processes gone', async () =>
      assert.ok(
        await until(
          () => observer.snapshot().every((row) => !sameProcess(row)),
          3000,
        ),
        'captured process survived cleanup',
      ),
    );
    if (facts.observerError) errors.push(String(facts.observerError));
    facts.cleanupErrors = errors;
    if (errors.length && !failure) failure = new Error(errors.join('\n'));
    if (failure) facts.outcome = 'FAIL';
    save(path.join(out, 'result.json'), facts);
  }
  if (failure) throw failure;
}, 120_000);

// 【補足】legacy-secret テスト。目的: Node 版の CLI が暗号化ファイルに保存した拡張機能の秘密情報（sensitive な設定）を、
// 同梱 Bun で直接起動した CLI が初回（cold）でも読めることを、USER 環境変数が正しい/無い/誤っている 3 通りで確認する。
// 手順:
// 1. node-legacy-writer.mjs を Node 26 で実行し、旧形式の暗号化ファイル extension-secrets-v1.json と拡張機能の設定を作る。
//    暗号鍵は scrypt('qwen-code-oauth', '<hostname>-<OS ユーザー名>-qwen-code') で、AES-256-GCM で暗号化する
//    （packages/core/src/mcp/token-storage/file-token-storage.ts の deriveEncryptionKey() と同じ方式）
// 2. Bun で `cli-entry.js extensions settings list <name>` を実行し、値が「keychain に保存済み」と表示され、
//    [not set] にならず、平文の秘密情報が出力に漏れないことを確認する
// 3. 実装は鍵に USER 環境変数ではなく os.userInfo() のユーザー名を使うため、USER が無い・誤っていても復号できるはず
// 4. 秘密情報ファイル群が一切書き換えられていない（パーミッション 0o600 も維持）ことを確認する
it('actual installed private Bun cold-reads Node legacy secrets with correct, absent and wrong USER', async () => {
  guard();
  const out = path.join(base, 'legacy-secret');
  assert.equal(fs.existsSync(out), false, 'never overwrite an attempt');
  const home = path.join(out, 'home');
  const workspace = path.join(out, 'workspace');
  const tmp = path.join(out, 'tmp');
  for (const directory of [home, workspace, tmp])
    fs.mkdirSync(directory, { recursive: true });
  const system = path.join(out, 'system.json');
  const defaults = path.join(out, 'defaults.json');
  save(system, { $version: 4 });
  save(defaults, { $version: 4 });
  const name = 'owned-legacy-secret';
  const secret = 'OWNED_NODE_LEGACY_SECRET_019';
  const writer = path.join(out, 'node-legacy-writer.mjs');
  fs.writeFileSync(
    writer,
    `
import { createCipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [home, name] = process.argv.slice(2);
const secret = 'OWNED_NODE_LEGACY_SECRET_019';
const dir = path.join(home, 'extensions', name);
fs.mkdirSync(dir, { recursive: true });
const envVar = 'OWNED_LEGACY_SECRET';
const id = createHash('sha256').update(name).digest('hex');
const bundleKey = '$qwen:extension-settings:v2:11111111-1111-4111-8111-111111111111';
fs.writeFileSync(path.join(dir, 'qwen-extension.json'), JSON.stringify({ name, version: '1.0.0', settings: [{ name: 'Owned legacy secret', description: 'Test-only existing Node encrypted data', envVar, sensitive: true }] }));
fs.writeFileSync(path.join(dir, '.env'), '');
fs.writeFileSync(path.join(dir, '.qwen-extension-settings.json'), JSON.stringify({ version: 1, backend: 'encrypted_file', bundleKey }), { mode: 0o600 });
const username = os.userInfo().username;
const key = scryptSync('qwen-code-oauth', os.hostname() + '-' + username + '-qwen-code', 32);
const iv = randomBytes(16);
const cipher = createCipheriv('aes-256-gcm', key, iv);
const plaintext = JSON.stringify({ ['Qwen Code Extensions ' + name + ' ' + id]: { [envVar]: secret, [bundleKey]: JSON.stringify({ [envVar]: secret }) } });
const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
fs.writeFileSync(path.join(home, 'extension-secrets-v1.json'), [iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':'), { mode: 0o600 });
console.log(JSON.stringify({ username, node: process.versions.node, id }));
`,
  );
  let failure: unknown;
  let server: Awaited<ReturnType<typeof startFakeOpenAIServer>> | undefined;
  const facts: Record<string, unknown> = { outcome: 'RUNNING', rows: [] };
  try {
    const seeded = JSON.parse(
      await command(
        'legacy-secret-writer',
        node,
        [writer, home, name],
        workspace,
        15,
      ),
    ) as { username: string; node: string; id: string };
    assert.equal(seeded.node, '26.4.0');
    assert.equal(seeded.id, createHash('sha256').update(name).digest('hex'));
    assert.ok(seeded.username && seeded.username !== 'unknown');
    facts.nodeWriter = seeded;
    const immutable = [
      path.join(home, 'extension-secrets-v1.json'),
      path.join(home, 'extensions', name, '.qwen-extension-settings.json'),
      path.join(home, 'extensions', name, 'qwen-extension.json'),
      path.join(home, 'extensions', name, '.env'),
    ];
    const before = immutable.map((file) => ({
      path: file,
      ...inventoryEntry(file),
    }));
    assert.equal(before[0].mode, '0o600');
    assert.equal(before[1].mode, '0o600');
    save(path.join(out, 'before.json'), before);
    server = await startFakeOpenAIServer(() => ({
      content: 'UNEXPECTED_SECRET_MODEL_HTTP',
    }));
    for (const mode of ['correct', 'missing', 'wrong'] as const) {
      const env: NodeJS.ProcessEnv = {
        ...setupEnv,
        HOME: home,
        USERPROFILE: home,
        QWEN_HOME: home,
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp,
        QWEN_RUNTIME_DIR: path.join(out, 'runtime'),
        QWEN_CODE_FORCE_FILE_STORAGE: 'true',
        QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
        QWEN_CODE_LANG: 'en',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        OPENAI_API_KEY: 'owned-test-only',
        OPENAI_BASE_URL: server.baseUrl,
      };
      if (mode === 'missing') delete env['USER'];
      else
        env['USER'] =
          mode === 'correct'
            ? seeded.username
            : seeded.username + '-owned-wrong';
      const id = 'legacy-secret-' + mode;
      const stdout = await command(
        id,
        bun,
        [
          path.join(receipt.packageRoot, 'cli-entry.js'),
          'extensions',
          'settings',
          'list',
          name,
        ],
        workspace,
        15,
        env,
      );
      assert.ok(stdout.includes('Settings for "owned-legacy-secret":'));
      assert.ok(stdout.includes('Owned legacy secret (OWNED_LEGACY_SECRET)'));
      assert.ok(stdout.includes('Value: [value stored in keychain] (user)'));
      assert.ok(!stdout.includes('[not set]'));
      assert.ok(!stdout.includes(secret));
      const completed = JSON.parse(
        fs.readFileSync(path.join(base, id + '.json'), 'utf8'),
      );
      assert.equal(completed.bin, bun);
      assert.equal(completed.code, 0);
      assert.equal(completed.signal, null);
      assert.equal(completed.timedOut, false);
      assert.deepEqual(completed.liveBeforeCleanup, []);
      assert.deepEqual(completed.cleanupErrors, []);
      assert.ok(completed.rootProcess);
      assert.equal(completed.rootProcess.pid, completed.rootPid);
      assert.ok(completed.rootProcess.birth);
      assert.ok(!completed.rootProcess.state.startsWith('Z'));
      assert.ok(
        completed.rootProcess.command.includes(
          path.join(receipt.packageRoot, 'cli-entry.js'),
        ),
      );
      assert.ok(
        completed.captured.some(
          (row: { pid: number; birth: string }) =>
            row.pid === completed.rootProcess.pid &&
            row.birth === completed.rootProcess.birth,
        ),
      );
      assert.deepEqual(
        immutable.map((file) => ({ path: file, ...inventoryEntry(file) })),
        before,
      );
      assert.equal(server.requests.length, 0);
      guard();
      (facts.rows as unknown[]).push({
        mode,
        USER: env['USER'] ?? null,
        commandReceipt: id + '.json',
      });
    }
    facts.outcome = 'PASS';
  } catch (error) {
    failure = error;
    facts.outcome = 'FAIL';
    facts.error = String(error);
  } finally {
    const errors: string[] = [];
    try {
      save(path.join(out, 'requests.json'), server?.requests ?? []);
    } catch (error) {
      errors.push(String(error));
    }
    try {
      await server?.close();
    } catch (error) {
      errors.push(String(error));
    }
    try {
      guard();
    } catch (error) {
      errors.push(String(error));
    }
    facts.cleanupErrors = errors;
    if (errors.length) {
      facts.outcome = 'FAIL';
      failure ??= new Error(errors.join('\n'));
    }
    save(path.join(out, 'result.json'), facts);
  }
  if (failure) throw failure;
}, 120_000);
