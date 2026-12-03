#!/usr/bin/env node

// 【補足】このファイルの役割: prepare-runtime.js が組み立てた同梱ランタイム（packages/desktop/runtime/qwen-code）を、
// アプリに梱包する前に単体で起動して検証するスモークテスト。`npm run smoke:runtime` で実行され、
// .github/workflows/desktop-release.yml の「Verify bundled runtime」ステップ（macOS ではコード署名と
// チェックサム更新の後）から呼ばれる。
// 処理の流れ:
//   1. verifyRuntimeIntegrity / verifyBundledRipgrep（runtime-smoke-checks.js）でファイル完全性と ripgrep を確認
//   2. verifyPtySupport で同梱 Node から node-pty の擬似端末（PTY）が実際に使えるか確認
//   3. 同梱 Node で `qwen serve` デーモンを起動（ポート 0 = 空きポート自動割当、127.0.0.1、認証必須）
//   4. 標準出力の "qwen serve listening on <URL>" を検出したら verify() で
//      /health（浅い）→ /health?deep=true（深い）→ Web Shell の HTML を順に確認
//   5. finish() でデーモンを止め、失敗なら終了コード 1
// 認証付きの経路はここで、認証なしのナビゲーション境界は smoke-packaged.js で検証する役割分担。
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  verifyBundledRipgrep,
  verifyRuntimeIntegrity,
} from './runtime-smoke-checks.js';

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const runtimeRoot = path.join(packageDir, 'runtime', 'qwen-code');
const nodePath =
  process.platform === 'win32'
    ? path.join(runtimeRoot, 'node', 'node.exe')
    : path.join(runtimeRoot, 'node', 'bin', 'node');
const entryPath = path.join(runtimeRoot, 'lib', 'cli-entry.js');
// 【補足】このテスト専用のランダムな Bearer トークン（256 ビット）。環境変数 QWEN_SERVER_TOKEN でデーモンに渡し、
// 検証リクエストの Authorization ヘッダーにも同じ値を付ける。
const token = crypto.randomBytes(32).toString('hex');

const manifest = verifyRuntimeIntegrity(runtimeRoot);
verifyBundledRipgrep(runtimeRoot, manifest.target);
verifyPtySupport();

const child = spawn(
  nodePath,
  [
    entryPath,
    'serve',
    '--port',
    '0',
    '--hostname',
    '127.0.0.1',
    '--require-auth',
    '--workspace',
    packageDir,
    '--no-open',
  ],
  {
    cwd: packageDir,
    env: { ...process.env, QWEN_SERVER_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

// 【補足】状態とイベント処理:
//   - output: 子の stdout/stderr を連結した文字列（待受 URL の検出と、失敗時のメッセージに使う）
//   - done: finish() 済みか（二重終了の防止）
//   - verifying: verify() を開始済みか（data イベントが何度来ても 1 回だけ検証する）
// 全体の上限は 45 秒で、超えたら finish() でタイムアウトとして失敗させる。
// 準備完了前に子が終了した場合も失敗。`void verify(...).catch(finish)` は、Promise を待たずに走らせつつ
// 例外だけは finish に渡して失敗扱いにする書き方（void は「戻り値を意図的に使わない」ことの明示）。
let output = '';
let done = false;
let verifying = false;
const timeout = setTimeout(
  () => finish(new Error('Timed out waiting for bundled daemon startup')),
  45_000,
);
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  output += chunk;
  const match = output.match(/qwen serve listening on (http:\/\/[^\s]+)/);
  if (match && !verifying) {
    verifying = true;
    void verify(match[1]).catch(finish);
  }
});
child.stderr.on('data', (chunk) => {
  output += chunk;
});
child.on('exit', (code) => {
  if (!done)
    finish(
      new Error(
        `Bundled daemon exited before readiness (code ${code})\n${output}`,
      ),
    );
});

async function verify(baseUrl) {
  const response = await fetch(`${baseUrl}/health`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await response.text();
  if (!response.ok || !text.includes('"status":"ok"')) {
    finish(new Error(`Health check failed: ${response.status} ${text}`));
    return;
  }
  // The shallow health probe triggers the deferred runtime start. Wait for
  // deep health (served by the runtime app) before asserting the
  // unauthenticated shell, which the delegating app 401s until the runtime
  // is mounted.
  //
  // 日本語
  // 浅いヘルスチェック（/health）が遅延ランタイムの起動を引き起こす。認証なしのシェル取得を確認する前に、
  // （ランタイムアプリが応答する）深いヘルスチェックの成功を待つ。委譲側のアプリは、ランタイムが
  // マウントされるまで認証なしのシェル取得に 401 を返すためである。
  // 【補足】その後、Web Shell の HTML に React のマウント先 `<div id="root"></div>` が含まれることを確認する。
  await waitForDeepHealth(baseUrl);
  const shell = await fetch(baseUrl, {
    headers: { Accept: 'text/html' },
  });
  const html = await shell.text();
  if (!shell.ok || !html.includes('<div id="root"></div>')) {
    finish(new Error(`Web Shell check failed: ${shell.status}`));
    return;
  }
  console.log(`Bundled daemon and Web Shell ready at ${baseUrl}`);
  finish();
}

// 【補足】/health?deep=true が 2xx を返すまで 500ms 間隔で最大 30 秒ポーリングする。
// 超えたら例外を投げ、呼び出し元の verify() → catch(finish) で失敗として扱われる。
async function waitForDeepHealth(baseUrl) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/health?deep=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Timed out waiting for runtime deep health');
}

// 【補足】テストの終了処理（1 回だけ実行）。タイマーを解除してデーモンに SIGTERM を送り、エラーがあれば表示して
// process.exitCode = 1 にする。process.exit() ではなく exitCode を設定するのは、残りの非同期処理
// （子プロセスの終了など）を待ってから自然に終了させるため。
function finish(error) {
  if (done) return;
  done = true;
  clearTimeout(timeout);
  child.kill('SIGTERM');
  if (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

// 【補足】PTY（擬似端末）の往復テスト。同梱 Node で小さな ESM スクリプト（下の script 文字列）を実行し、
// @lydell/node-pty でシェル（Windows は cmd.exe、それ以外は /bin/sh）を起動して `echo <ランダムなマーカー>` を実行、
// 15 秒以内に出力にマーカーが現れ、pid が正であることを確認する。失敗すれば例外を投げてスモーク全体を止める。
// ランダムなマーカーを使うのは、コマンドのエコーや無関係な出力を誤って成功と判定しないため。
// 【補足】script はテンプレートリテラルで組み立てたコードで、シェル名・引数・マーカーは JSON.stringify で
// JS リテラルとして安全に埋め込んでいる。
function verifyPtySupport() {
  const marker = crypto.randomBytes(8).toString('hex');
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : '/bin/sh';
  const command = `echo ${marker}`;
  // cmd.exe's command switch is /C, and node-pty's argsToCommandLine re-quotes
  // array elements that contain spaces, so cmd.exe takes a single joined
  // string: the shape shellExecutionService.ts builds from
  // getShellConfiguration()'s ['/d', '/s', '/c'] (shell-utils.ts).
  //
  // 日本語
  // cmd.exe のコマンド指定スイッチは /C であり、node-pty の argsToCommandLine は空白を含む配列要素を
  // クォートし直してしまうので、cmd.exe には 1 つに連結した文字列を渡す: これは shellExecutionService.ts が
  // getShellConfiguration() の ['/d', '/s', '/c']（shell-utils.ts）から組み立てる形と同じである。
  const args = isWindows
    ? ['/d', '/s', '/c', command].join(' ')
    : ['-c', command];
  const script = `
const pty = await import('@lydell/node-pty');
const child = pty.spawn(${JSON.stringify(shell)}, ${JSON.stringify(args)}, {
  name: 'xterm-color',
  cols: 80,
  rows: 24,
  cwd: process.cwd(),
  env: process.env,
});
let output = '';
child.onData((data) => {
  output += data;
});
const deadline = Date.now() + 15_000;
while (!output.includes(${JSON.stringify(marker)}) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
child.kill();
if (!(child.pid > 0) || !output.includes(${JSON.stringify(marker)})) {
  throw new Error(
    'PTY round-trip failed: ' + JSON.stringify({ pid: child.pid, output }),
  );
}
console.log('pid=' + child.pid);
`;
  // cwd lib/ is the resolution root of the bundled lib/cli-entry.js, so this
  // asks the same question getPty() asks at runtime: a real spawn round-trip
  // through the bundled Node, not a file-existence check. A prebuild that is
  // staged but cannot load (unsigned native library, older glibc) fails here
  // exactly like an absent one (#11872).
  //
  // 日本語
  // cwd の lib/ は同梱された lib/cli-entry.js のモジュール解決の起点なので、これは getPty() が実行時に
  // 問うのと同じ問いになる: ファイルの存在確認ではなく、同梱 Node を通した実際の spawn の往復である。
  // 配置はされているがロードできないプリビルド（署名されていないネイティブライブラリ、古い glibc）は、
  // 存在しない場合とまったく同じようにここで失敗する（#11872）。
  // 【補足】`--input-type=module -e` で文字列のスクリプトを ESM として実行する（トップレベル await が使える）。
  const result = spawnSync(nodePath, ['--input-type=module', '-e', script], {
    cwd: path.join(runtimeRoot, 'lib'),
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.status !== 0) {
    throw new Error(
      'Bundled runtime cannot run a PTY, so the Web Terminal would report ' +
        `"PTY not available":\n${result.stdout}${result.stderr}`,
    );
  }
  console.log(`Bundled runtime PTY round-trip ok (${result.stdout.trim()})`);
}
