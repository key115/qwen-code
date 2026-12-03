/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP 初回セッション起動ベンチマークで、計測対象の `qwen serve` デーモンを
// 起動する子プロセス側のスクリプト。run.mjs が `node daemon.mjs <fixture.json>` として IPC 付きで起動する。
// - バンドル済みの run-qwen-serve / fast-path チャンクを直接 import し、CLI の引数解析を経ずに
//   runQwenServe() でデーモンを立ち上げる。
// - 計測イベント（コンパイルキャッシュの状態、子プロセス起動、最初の HTTP リクエスト、準備完了など）を
//   高精度タイムスタンプ付きで process.send() により親（run.mjs）へ送る。
// - 親から 'close' メッセージが来たら正常終了処理を行う。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { createServer } from 'node:http';
import { enableCompileCache, syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
// 【補足】IPC チャネル必須。また、テストランナーやカバレッジ計測の環境変数が残っていると
// 起動時間が変わってしまうので、存在しないことを確認する。
assert(process.send, 'launch with an IPC channel');
for (const key of ['VITEST_WORKER_ID', 'NODE_OPTIONS', 'NODE_V8_COVERAGE']) {
  assert(!process.env[key], `${key} must be absent`);
}
const stamp = () => performance.timeOrigin + performance.now();
// 【補足】stamp() は「プロセス起動基準の相対時刻」ではなく、timeOrigin を足した絶対時刻（ミリ秒、小数あり）。
// 親プロセス run.mjs の stamp() と同じ基準になるので、プロセスをまたいで時刻を比較できる。
// emit() は親との IPC が繋がっているときだけイベントを送る。
const emit = (event) => {
  if (process.connected) process.send({ ...event, at: stamp() });
};
// 【補足】Node の V8 コンパイルキャッシュを有効化し（NODE_COMPILE_CACHE で指定された場所）、状態を親に報告する。
const cache = enableCompileCache();
emit({
  kind: 'compile-cache',
  status: cache.status,
  directory: cache.directory,
});
// 【補足】child_process.spawn をラップ（モンキーパッチ）し、子プロセス起動を記録する。
// 引数に `--acp` を含むものは ACP エージェントの子プロセスとみなし、その終了も記録する。
// 親 run.mjs はこれを使って「最初のリクエストより前に ACP 子プロセスが起動していない（事前起動なし）」ことや、
// 終了時に子プロセスが残っていないことを検証する。
// syncBuiltinESMExports() は、CommonJS 側で書き換えた組み込みモジュールの値を
// ESM の名前付き import（`import { spawn } from 'node:child_process'`）にも反映させるために必要。
const originalSpawn = childProcess.spawn;
childProcess.spawn = function (...args) {
  const at = stamp();
  const child = Reflect.apply(originalSpawn, this, args);
  const acp = Array.isArray(args[1]) && args[1].includes('--acp');
  process.send({ kind: 'child-spawn', pid: child.pid, acp, at });
  if (acp) {
    child.once('exit', (code, signal) =>
      emit({ kind: 'acp-exit', pid: child.pid, code, signal }),
    );
  }
  return child;
};
syncBuiltinESMExports();

// 【補足】動的 import を使うのは、上の spawn のパッチを当てた「後」に serve 本体を読み込むため。
// fast-path 側で環境（設定の読み込みなど）を先に準備し、その結果 bootSettings を runQwenServe に渡す。
const { bootstrapServeFastPathEnvironment } = await import(
  pathToFileURL(config.fastPathModule)
);
const bootSettings = await bootstrapServeFastPathEnvironment(config.workspace);
const { runQwenServe } = await import(pathToFileURL(config.serveModule));
let firstRequest = true;
// 【補足】runQwenServe() の主なオプション:
// - port: 0 で空きポートを自動選択（実際のポートは stdout の "listening on ..." から親が読み取る）
// - requireAuth: true + token でトークン認証を必須にする
// - preheatBridge: false で ACP 子プロセスの事前起動（preheat）を無効化し、
//   「初回リクエストで初めて起動するコスト」を正しく計測する
// - httpServerFactory: HTTP サーバー生成を差し替え、最初に来たリクエストのメソッドとパスを記録する
//   （prependListener なので、アプリの処理より前に呼ばれる）
const handle = await runQwenServe(
  {
    hostname: '127.0.0.1',
    port: 0,
    mode: 'http-bridge',
    workspace: config.workspace,
    token: process.env.QWEN_SERVER_TOKEN,
    requireAuth: true,
    tokenQr: false,
    maxSessions: 1000,
    enableSessionShell: true,
    initializeTimeoutMs: 60_000,
  },
  {
    ...(bootSettings ? { bootSettings } : {}),
    preheatBridge: false,
    resolveOnListen: true,
    deferRuntimeUntilFirstHealth: false,
    httpServerFactory: (app) => {
      const server = createServer(app);
      server.prependListener('request', (request) => {
        if (!firstRequest) return;
        firstRequest = false;
        emit({
          kind: 'first-http',
          method: request.method,
          route: new URL(request.url, 'http://localhost').pathname,
        });
      });
      return server;
    },
  },
);
// 【補足】親からの指示を受け取る。
// - 'evidence-barrier': そのまま返信する。ここまでに送ったイベントが親にすべて届いたことを確かめる「区切り」。
// - 'close': デーモンを正常終了し、成否を報告してから IPC を切断する。
process.on('message', async (message) => {
  if (message?.kind === 'evidence-barrier') {
    emit({ kind: 'evidence-barrier' });
  } else if (message?.kind === 'close') {
    try {
      await handle.close();
      emit({ kind: 'closed' });
    } catch (error) {
      emit({ kind: 'close-error', message: String(error) });
      process.exitCode = 1;
    }
    process.disconnect();
  }
});
// 【補足】ランタイムの準備完了を待ってから状態スナップショットを報告する。
// 親はセッション数 0・チャネル未接続であること（＝計測開始前に何も事前起動していないこと）を確認する。
await handle.runtimeReady;
const snapshot = handle.bridge.getDaemonStatusSnapshot();
emit({
  kind: 'daemon-ready',
  sessionCount: snapshot.sessionCount,
  channelLive: snapshot.channelLive,
  preheatBridge: false,
});
