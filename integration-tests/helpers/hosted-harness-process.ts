/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness モード（`qwen serve --profile hosted-harness`）のデーモンを
// 実プロセスとして起動・停止するテスト用ヘルパー。hosted-*-driver.ts 群や cli/hosted-harness-process.test.ts
// から使われる。バンドル済み CLI（dist/cli.js）を、隔離した一時ホーム・最小限の環境変数・フェイクモデルの
// 設定で起動し、起動完了（待ち受けポートの出力と /capabilities の応答）まで待つ。
// 起動処理は daemon-process.ts の LISTENING_LINE_RE / stopDaemon を cli/_daemon-harness.ts と共有している。
import { spawn, type ChildProcess } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HOSTED_HOME_PREFIX } from '../scratch-dir.js';
import { LISTENING_LINE_RE, stopDaemon } from './daemon-process.js';

// 【補足】HOSTED_TOKEN はデーモンへの Bearer 認証トークン、HOSTED_DIGEST はダミーの
// ケイパビリティダイジェスト（sha256: + 64 桁）、HOSTED_CLI はバンドル済み CLI のパス。
export const HOSTED_TOKEN = 'hosted-process-fixture-token';
export const HOSTED_DIGEST = `sha256:${'a'.repeat(64)}`;
export const HOSTED_CLI = path.resolve(
  import.meta.dirname,
  '../../dist/cli.js',
);

// 【補足】check() が true を返すまで 30ms 間隔でポーリングし、timeout を超えたら例外を投げる。
// check() 自体が例外を投げた場合はそのまま伝播する（起動失敗の即時検出に使う）。
export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeout = 30_000,
) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= end) throw new Error(`Timed out after ${timeout}ms`);
    await delay(30);
  }
}

// 【補足】Hosted Harness デーモン 1 個分のプロセス管理。root は一時ホーム兼ワークスペース、
// baseUrl はデーモンの URL、bootId は起動ごとに変わる ID（リクエストヘッダーに付けて送る）、
// output は stdout/stderr の末尾 16 KiB。
export class HostedHarnessProcess {
  root = '';
  baseUrl = '';
  bootId = '';
  output = '';
  child?: ChildProcess;
  private spawnError?: Error;

  // 【補足】デーモンを起動する。手順:
  //   1. バンドル済み CLI の存在確認
  //   2. 一時ホームを作り、.qwen/settings.json に openai 認証とフェイクモデル（modelUrl）を書く
  //   3. PATH や一時ディレクトリ系など最小限の環境変数だけを引き継いでプロセスを起動
  //   4. 出力から待ち受けポートを検出し、/capabilities が 503 以外を返すまで待って bootId を得る
  // 途中で失敗したら close() で片付けてから例外を投げ直す。
  async start(
    modelUrl: string,
    options: {
      hostname?: string;
      /** A pinned port instead of the ephemeral default — the FG10
       * fixture pins it so the in-JVM Spring can name the Harness in its
       * boot-time harness.base-url.
       * （既定の一時ポートの代わりに固定するポート。FG10 フィクスチャはこれを固定し、同じ JVM 内の
       * Spring が起動時の harness.base-url で Harness を指定できるようにする。） */
      port?: number;
      startupTimeout?: number;
      args?: string[];
      extraArgs?: string[];
      env?: Record<string, string>;
    } = {},
  ) {
    await access(HOSTED_CLI).catch(() => {
      throw new Error(
        'Missing packaged CLI: run npm run build && npm run bundle',
      );
    });
    this.root = await mkdtemp(path.join(tmpdir(), HOSTED_HOME_PREFIX));
    try {
      const config = path.join(this.root, '.qwen');
      await mkdir(config);
      await writeFile(
        path.join(config, 'settings.json'),
        JSON.stringify({
          security: { auth: { selectedType: 'openai' } },
          model: { name: 'hosted-fixture' },
          telemetry: { enabled: false },
          modelProviders: {
            openai: [
              {
                id: 'hosted-fixture',
                envKey: 'OPENAI_API_KEY',
                baseUrl: modelUrl,
              },
            ],
          },
        }),
      );
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (
          /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR)$/i.test(
            key,
          )
        )
          env[key] = value;
      }
      this.child = spawn(
        process.execPath,
        options.args ?? [
          HOSTED_CLI,
          'serve',
          '--profile',
          'hosted-harness',
          '--http-bridge',
          '--no-web',
          '--hostname',
          options.hostname ?? '127.0.0.1',
          '--port',
          String(options.port ?? 0),
          '--token',
          HOSTED_TOKEN,
          '--hosted-harness-capability-digest',
          HOSTED_DIGEST,
          '--workspace',
          this.root,
          ...(options.extraArgs ?? []),
        ],
        {
          cwd: this.root,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...env,
            HOME: this.root,
            USERPROFILE: this.root,
            QWEN_HOME: config,
            QWEN_CODE_MODELS_DEV_REFRESH: 'off',
            QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
              this.root,
              'system-settings.json',
            ),
            QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
              this.root,
              'system-defaults.json',
            ),
            QWEN_RUNTIME_DIR: path.join(this.root, 'runtime'),
            OPENAI_API_KEY: 'local-fixture-key',
            OPENAI_BASE_URL: modelUrl,
            OPENAI_MODEL: 'hosted-fixture',
            QWEN_MODEL: 'hosted-fixture',
            QWEN_SANDBOX: 'false',
            NO_COLOR: '1',
            ...options.env,
          },
        },
      );
      // 【補足】出力は末尾 16 KiB だけを保持する（メモリーを無制限に使わないため。エラーメッセージにも使う）。
      const append = (data: Buffer) => {
        this.output = (this.output + data.toString()).slice(-16_384);
      };
      this.child.stdout!.on('data', append);
      this.child.stderr!.on('data', append);
      this.child.once('error', (error) => {
        this.spawnError = error;
      });
      await waitUntil(() => {
        if (this.spawnError) throw this.spawnError;
        if (this.child!.exitCode !== null || this.child!.signalCode !== null)
          throw new Error(`Hosted CLI exited: ${this.output}`);
        const port = this.output.match(LISTENING_LINE_RE)?.groups?.['port'];
        if (port) this.baseUrl = `http://127.0.0.1:${port}`;
        return !!port;
      }, options.startupTimeout);
      await waitUntil(async () => {
        const capabilities = await this.request('/capabilities');
        const text = await capabilities.text();
        if (capabilities.status === 503) return false;
        if (!capabilities.ok)
          throw new Error(
            `Capabilities returned ${capabilities.status}: ${text}`,
          );
        const body = JSON.parse(text) as { hostedHarness: { bootId: string } };
        this.bootId = body.hostedHarness.bootId;
        return true;
      }, options.startupTimeout);
    } catch (error) {
      await this.close();
      throw error;
    }
    return this;
  }

  // 【補足】Hosted Harness の API に必要なヘッダー: Bearer トークン、プロトコルバージョン、bootId
  // （デーモン再起動を検出するため）、任意でクライアント ID。
  headers(clientId?: string): Record<string, string> {
    return {
      Authorization: `Bearer ${HOSTED_TOKEN}`,
      'X-Qwen-Harness-Protocol-Version': '1',
      'X-Qwen-Harness-Boot-Id': this.bootId,
      ...(clientId ? { 'X-Qwen-Client-Id': clientId } : {}),
    };
  }

  // 【補足】既定ヘッダーと 10 秒のタイムアウトを付けてデーモンへ fetch する。
  request(route: string, init: RequestInit = {}) {
    return fetch(this.baseUrl + route, {
      ...init,
      headers: init.headers ?? this.headers(),
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
  }

  // 【補足】デーモンを停止（SIGTERM → 猶予後 SIGKILL）し、一時ホームを削除する（再試行付き）。
  async close() {
    if (this.child) await stopDaemon(this.child);
    if (this.root)
      await rm(this.root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
  }
}
