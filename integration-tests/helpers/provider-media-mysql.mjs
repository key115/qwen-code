/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロバイダーメディアゲート（M4）を「本物の MySQL」で実行するための起動スクリプト。
// 使い捨て（disposable）の mysqld を一時ディレクトリに初期化・起動し、Maven（failsafe）で
// HostedWorkspaceToolTurnIT#providerMediaReachesModelAndSurvivesReplyLossAndBrokerRestartOnMySql を実行し、
// 最後に MySQL を必ず停止して一時ディレクトリを消す（packages/managed-agent-server/README.md の
// 「Disposable MySQL safety」で、起動と停止を対にしたスクリプトの例として挙げられている）。
// 使い方:
// - `node provider-media-mysql.mjs --prepare-only` : MySQL の起動〜DB 作成だけを試して片付ける（環境確認用）。
// - `node provider-media-mysql.mjs --bundle-ready <dist/cli.js の SHA-256>` : 事前にビルド済みのバンドルが
//   確認したものと同一であることをハッシュで確かめてからゲートを実行し、実行後も変わっていないことを再確認する。
// 標準出力の M4_* 行（M4_BUNDLE_SHA256, M4_ISOLATED_MYSQL, M4_ISOLATED_MYSQL_CLEANED）は実行証跡。
import assert from 'node:assert/strict';
import console from 'node:console';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PROVIDER_MEDIA_MYSQL_PREFIX,
  stopFixtureProcess,
} from './provider-media-process-cleanup.mjs';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const maven = process.env['MAVEN_EXECUTABLE'] ?? 'mvn';
const settings = process.env['MAVEN_SETTINGS'];
const prepareOnly = process.argv[2] === '--prepare-only';
if (!prepareOnly) {
  assert.equal(
    process.argv[2],
    '--bundle-ready',
    'Requires the parent bundle-ready confirmation and SHA-256',
  );
  const hash = createHash('sha256')
    .update(await readFile(path.join(root, 'dist/cli.js')))
    .digest('hex');
  assert.equal(process.argv[3], hash, 'The confirmed packaged CLI has changed');
  console.log(`M4_BUNDLE_SHA256 ${hash}`);
}
// 【補足】MySQL のデータディレクトリ・ソケット・ログ・QWEN_HOME をすべて 1 つの一時ディレクトリ（権限 700）に
// 閉じ込め、他の環境（ユーザーの ~/.qwen や既存の MySQL）に影響しないようにする。
const temporary = await mkdtemp(
  path.join(tmpdir(), PROVIDER_MEDIA_MYSQL_PREFIX),
);
const datadir = path.join(temporary, 'data');
const socket = path.join(temporary, 'mysql.sock');
let mysql;
let mysqlFailure;
let verification;
try {
  await chmod(temporary, 0o700);
  await mkdir(datadir);
  // 【補足】空きポートの取得: 一旦 port 0 で listen して OS に割り当てさせ、番号だけ控えて閉じる
  // （閉じた直後に別プロセスに取られる可能性はあるが、テスト用途では許容）。
  const listener = createServer();
  let port;
  try {
    await new Promise((resolve, reject) =>
      listener.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    port = listener.address().port;
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
  // 【補足】--initialize-insecure で root パスワード無しのデータディレクトリを初期化し、その後 mysqld を
  // 子プロセスとして起動する。--no-defaults でユーザー/システムの my.cnf を読まない。--mysqlx=OFF で X プロトコルの
  // ポートを開かない。--log-error で mysqld 自身にログを書かせる（README の安全規則に対応）。
  execFileSync(
    'mysqld',
    ['--no-defaults', '--initialize-insecure', `--datadir=${datadir}`],
    { stdio: 'pipe', timeout: 30_000, killSignal: 'SIGKILL' },
  );
  mysql = spawn(
    'mysqld',
    [
      '--no-defaults',
      `--datadir=${datadir}`,
      `--socket=${socket}`,
      '--bind-address=127.0.0.1',
      `--port=${port}`,
      '--mysqlx=OFF',
      `--pid-file=${temporary}/mysql.pid`,
      `--log-error=${temporary}/mysql.log`,
    ],
    { stdio: 'ignore' },
  );
  mysql.on('error', (cause) => {
    mysqlFailure = cause;
  });
  // 【補足】起動待ち: 30 秒を期限に 100ms 間隔で mysqladmin ping を繰り返す。途中で mysqld が終了したり
  // spawn エラーが起きたりしたら即座に失敗させる。
  const startupDeadline = Date.now() + 30_000;
  for (;;) {
    try {
      execFileSync(
        'mysqladmin',
        ['--no-defaults', `--socket=${socket}`, '-u', 'root', 'ping'],
        { stdio: 'pipe', timeout: 1000, killSignal: 'SIGKILL' },
      );
      break;
    } catch {
      assert(
        Date.now() < startupDeadline &&
          mysql.exitCode === null &&
          mysql.signalCode === null &&
          mysqlFailure === undefined,
        'Isolated MySQL failed to start',
      );
      await delay(100);
    }
  }
  execFileSync(
    'mysql',
    [
      '--no-defaults',
      `--socket=${socket}`,
      '-u',
      'root',
      '-e',
      'CREATE DATABASE provider_media_m4',
    ],
    { stdio: 'pipe', timeout: 30_000, killSignal: 'SIGKILL' },
  );
  console.log(
    'M4_ISOLATED_MYSQL ' +
      execFileSync(
        'mysql',
        [
          '--no-defaults',
          `--socket=${socket}`,
          '-u',
          'root',
          '-N',
          '-e',
          'SELECT VERSION()',
        ],
        { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' },
      ).trim(),
  );
  // 【補足】Maven で Java の結合テストを 1 メソッドだけ実行する。-Phosted-workspace-tools プロファイル、
  // テスト対象の CLI バンドル（dist/cli.js）・Node 実行ファイル・MySQL 接続先をシステムプロパティで渡す。
  // stdio: 'inherit' で Maven の出力をそのまま流す。終了コード 0 以外はゲート失敗。
  if (!prepareOnly) {
    verification = spawn(
      maven,
      [
        '-q',
        ...(settings ? ['-s', settings] : []),
        '-f',
        'packages/managed-agent-server/pom.xml',
        '-Phosted-workspace-tools',
        '-Dit.test=HostedWorkspaceToolTurnIT#providerMediaReachesModelAndSurvivesReplyLossAndBrokerRestartOnMySql',
        '-Dqwen.provider.media.bundle-ready=true',
        `-Dnode.executable=${process.execPath}`,
        `-Dqwen.cli.entry=${root}/dist/cli.js`,
        `-Dmysql.url=jdbc:mysql://127.0.0.1:${port}/provider_media_m4?allowPublicKeyRetrieval=true&useSSL=false`,
        '-Dmysql.user=root',
        'test-compile',
        'failsafe:integration-test',
        'failsafe:verify',
      ],
      {
        cwd: root,
        stdio: 'inherit',
        env: {
          ...process.env,
          QWEN_HOME: temporary,
          QWEN_RUNTIME_DIR: `${temporary}/qwen-runtime`,
        },
      },
    );
    let code;
    try {
      [code] = await once(verification, 'exit');
    } catch {
      throw new Error('Maven failed to start. Check MAVEN_EXECUTABLE.');
    }
    assert.equal(code, 0, 'M4 real MySQL provider gate failed');
    const finalHash = createHash('sha256')
      .update(await readFile(path.join(root, 'dist/cli.js')))
      .digest('hex');
    assert.equal(
      finalHash,
      process.argv[3],
      'Packaged CLI changed during M4 acceptance',
    );
  }
} finally {
  // 【補足】後片付け（失敗時も必ず実行）: Maven → MySQL の順に停止する。MySQL はまず mysqladmin shutdown で
  // 穏当に止め、失敗したら SIGKILL（stopFixtureProcess は猶予後にも SIGKILL する）。最後に一時ディレクトリを削除。
  // 【補足】datadir を消した後に mysqld が生き残ると巨大なエラーログを出し続けるため、削除は停止の後に行う。
  await stopFixtureProcess(verification);
  await stopFixtureProcess(mysql, () => {
    try {
      execFileSync(
        'mysqladmin',
        ['--no-defaults', `--socket=${socket}`, '-u', 'root', 'shutdown'],
        { stdio: 'pipe', timeout: 1000, killSignal: 'SIGKILL' },
      );
    } catch {
      mysql.kill('SIGKILL');
    }
  });
  await rm(temporary, { recursive: true, force: true });
  console.log('M4_ISOLATED_MYSQL_CLEANED');
}
