/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import {
  reply,
  startFakeModel,
  toolCall,
  type ChatRequest,
  type Step,
} from './fake-model.js';
import { createSandbox, type Sandbox } from './sandbox.js';

// 【補足】このファイルの役割: E2E テストの中核ヘルパー。ビルド済み CLI（dist/main.js）を子プロセスとして
// 隔離環境で 1 回実行し、終了コード・stdout/stderr・偽モデルへのリクエスト・外部通信の有無を
// Observation としてまとめて返す。e2e/*.e2e.test.ts のほぼ全テストが runQwen() を呼ぶ。
// 1 回の実行ごとに:
// 1. サンドボックス（一時 HOME・プロジェクト）を用意（sandbox.ts）
// 2. 偽モデル（fake-model.ts）と「ブラックホールプロキシ」（外部通信を数えて即切断）を起動
// 3. 認証方式に応じて設定ファイル/環境変数を整え、CLI を起動して終了を待つ
// 4. 結果を記録し、偽モデルとプロキシを停止

export const CLI = fileURLToPath(
  new URL('../../dist/main.js', import.meta.url),
);
export const FAKE_MODEL = 'fake-model';
const FAKE_API_KEY = 'sk-e2e';
const RUN_TIMEOUT_MS = 60_000;

// 【補足】runQwen() の入力。args は CLI 引数、stdin は標準入力に流す文字列、model は偽モデルの台本。
export interface RunOptions {
  args: string[];
  stdin?: string;
  /**
   * - `settings`: a custom provider in the sandbox's user settings, so tests
   *   do not depend on environment-variable auth compatibility.
   * - `openai-env`: only OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL.
   * - `none`: no provider at all.
   *
   * 日本語
   * - `settings`: サンドボックスのユーザー設定にカスタムプロバイダーを書く（既定）。
   *   環境変数による認証の互換性にテストが左右されないようにするため。
   * - `openai-env`: OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL の環境変数だけで認証する。
   * - `none`: プロバイダーを一切設定しない（認証エラーの検証用）。
   */
  auth?: 'settings' | 'openai-env' | 'none';
  model?: Step[];
  /** Merged into the sandbox's user settings. （サンドボックスのユーザー設定にマージする追加設定） */
  settings?: Record<string, unknown>;
  /** Reuse a sandbox across runs; otherwise a fresh one is removed when the test ends. （複数回の実行でサンドボックスを使い回す場合に指定。省略時は新規作成し、テスト終了時に削除） */
  sandbox?: Sandbox;
}

// 【補足】1 回の CLI 実行の観測結果。exitCode はシグナル終了時 null、timedOut は 60 秒超過で強制終了したか。
export interface Observation {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  model: { requests: ChatRequest[]; unexpected: number };
  /** Connections made through the black-hole HTTP(S) proxy. （ブラックホール HTTP(S) プロキシ経由で試みられた接続数。0 以外なら想定外の外部通信があった） */
  egress: number;
  sandbox: Sandbox;
}

/** Every observation in this worker, so `pending` can read the run behind a failure. （このワーカーでの全観測結果。失敗の原因となった実行を `pending` が参照できるようにする） */
export const runs: Observation[] = [];

// 【補足】新しいサンドボックスを作り、onTestFinished で現在のテスト終了時に自動削除されるよう登録する。
export async function newSandbox(): Promise<Sandbox> {
  const sandbox = await createSandbox();
  onTestFinished(() => sandbox.cleanup());
  return sandbox;
}

export async function runQwen(options: RunOptions): Promise<Observation> {
  const sandbox = options.sandbox ?? (await newSandbox());
  const auth = options.auth ?? 'settings';
  const fake = await startFakeModel(options.model ?? []);
  const proxy = await startBlackHoleProxy();

  try {
    // 【補足】全 HTTP(S) 通信をブラックホールプロキシへ向け、偽モデルのある localhost だけは除外する。
    // これで CLI が本物の外部サービスへ通信しようとすると egress として検出できる。
    // 大文字/小文字の両方を設定するのは、ツールによって読む変数名が違うため。
    const env: Record<string, string> = {
      ...sandbox.env,
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      http_proxy: proxy.url,
      https_proxy: proxy.url,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    };
    let settings: Record<string, unknown> = {};
    if (auth === 'settings') {
      settings = {
        providers: {
          fake: {
            type: 'openai-compatible',
            baseUrl: fake.baseUrl,
            apiKey: FAKE_API_KEY,
            model: FAKE_MODEL,
          },
        },
        model: { name: `fake/${FAKE_MODEL}` },
      };
    } else if (auth === 'openai-env') {
      env['OPENAI_API_KEY'] = FAKE_API_KEY;
      env['OPENAI_BASE_URL'] = fake.baseUrl;
      env['OPENAI_MODEL'] = FAKE_MODEL;
    }
    await sandbox.writeUserSettings(merge(settings, options.settings ?? {}));

    const result = await spawnCli(
      options.args,
      env,
      sandbox.project,
      options.stdin ?? '',
    );
    const observation: Observation = {
      ...result,
      model: { requests: fake.requests, unexpected: fake.unexpected },
      egress: proxy.connections,
      sandbox,
    };
    runs.push(observation);
    return observation;
  } finally {
    await Promise.all([fake.close(), proxy.close()]);
  }
}

// 【補足】CLI を子プロセスで起動し、stdout/stderr を集めて終了を待つ。
// RUN_TIMEOUT_MS を超えたらプロセスグループごと強制終了して timedOut=true にする。
// 正常終了後も killGroup するのは、CLI が残した孫プロセス（シェルツールなど）を確実に片付けるため。
function spawnCli(
  args: string[],
  env: Record<string, string>,
  cwd: string,
  stdin: string,
): Promise<Pick<Observation, 'exitCode' | 'timedOut' | 'stdout' | 'stderr'>> {
  return new Promise((resolve, reject) => {
    // process.execPath rather than `node`: version-manager shims on PATH
    // (Volta, nvm) read HOME and break once it points into the sandbox.
    // Detached puts the CLI in its own process group so its descendants can
    // be reaped with it.
    //
    // 日本語
    // `node` ではなく process.execPath（今動いている node の実体パス）を使う。PATH 上のバージョン管理ツールの
    // シム（Volta, nvm）は HOME を読むため、HOME をサンドボックス内に向けると壊れてしまう。
    // detached にすると CLI が独自のプロセスグループになり、その子孫プロセスもまとめて回収（kill）できる。
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    // 【補足】CLI が stdin を読まずに終了した場合の EPIPE エラーを握りつぶす（未処理だとテストプロセスが落ちる）。
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, RUN_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      killGroup(child.pid);
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
  });
}

// 【補足】負の PID を指定すると、そのプロセスグループ全体にシグナルを送る（POSIX の仕様）。
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
    // グループは既に存在しない。
  }
}

// 【補足】「ブラックホール」プロキシ: 接続を受けたら数を数えて即座に切断するだけの TCP サーバー。
// CLI が外部（テレメトリ、アップデート確認、本物の API 等）へ通信しようとしたかを egress として検出しつつ、
// 実際には一切外へ出さない。
async function startBlackHoleProxy(): Promise<{
  url: string;
  readonly connections: number;
  close(): Promise<void>;
}> {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get connections() {
      return connections;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// 【補足】オブジェクトの再帰的マージ（深いマージ）。両方がオブジェクトのキーは中身を混ぜ、それ以外は extra で上書き。
// 例: base の providers 設定を残したまま、テストが options.settings で別のキーを追加できる。
function merge(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const prev = out[key];
    out[key] = isRecord(prev) && isRecord(value) ? merge(prev, value) : value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MARKER = 'shell-ran.txt';

/** A model script whose single shell call leaves a marker file in the project. （シェル呼び出しを 1 回だけ行い、プロジェクト内に目印ファイルを残すモデル台本） */
// 【補足】shellRan() と組で使い、権限設定やツール除外フラグによって「シェルが実際に実行されたか」を検証する。
export const SHELL_SCRIPT: Step[] = [
  toolCall('Bash', { command: `touch ${MARKER}`, description: 'touch' }),
  reply('done'),
];

export function shellRan(r: Observation): boolean {
  return existsSync(path.join(r.sandbox.project, MARKER));
}

/** Parses stream-json stdout into frames; throws on any non-JSON line. （stream-json 形式の stdout をフレームの配列に分解する。JSON でない行があれば例外を投げる） */
// 【補足】--output-format stream-json は 1 行 1 JSON（NDJSON）で出力するので、空行を除いて行ごとにパースする。
// 非 JSON 行で例外にするのは、ログなどが stdout に混入していないことも同時に検証するため。
export function frames(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
