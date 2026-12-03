/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real-environment gate for the managed channel attribution: real daemon
// processes booted from source through tsx, real public HTTP routes, real
// spawned `qwen --acp` children, and a real local model-fixture socket. The
// prompt turn's own committed transcript feeds the real export route.
//
// Three observations per cell:
//  - the prompt turn really drives the local model fixture socket (request
//    count), so the session is a live end-to-end round, not a stub;
//  - /proc/<child>/environ proves what the spawned child inherited (exec
//    snapshot — valid for children, which exec after the daemon's stamp/drop);
//    the child's marker-to-channel resolution is pinned by the parseArguments
//    and loadCliConfig unit cases on the same env shapes;
//  - the real export route labels the committed transcript with the channel
//    resolved once at daemon boot from the frozen launch env (hosted profile
//    managed, desktop launcher marker desktop, otherwise daemon), so a
//    co-resident daemon cannot relabel it; the daemon's own in-process
//    stamp/drop is NOT visible in /proc/<daemon>/environ (exec-time snapshot),
//    which is why the export label and the child env carry this observation.
// The generic OpenAI provider used against a loopback fixture sends no
// metadata.channel (DashScope provider only binds official hosts/oauth), so
// the wire channel is not observable here; the hosted in-process channel is
// covered by the verify round's real createRumPayload cell.
//
// The hosted-harness profile gates its public API behind the private managed
// contract (CSI store + protocol headers); its in-process turn channel is
// pinned by the loadCliConfig unit cases and by the verify round's real
// createRumPayload cell, and is disclosed as not covered by this rig.
//
// DEV=true keeps the tsx loader in the frozen child base env (the daemon
// scrubs loader vars otherwise), mirroring scripts/dev.js.
//
// 日本語
// managed チャネル帰属（channel attribution: このセッションが daemon / desktop / managed のどの経路から
// 使われたかのラベル付け）を本物の環境で確認するテスト: tsx 経由でソースから起動した本物のデーモンプロセス、
// 本物の公開 HTTP ルート、本物の `qwen --acp` 子プロセス、本物のローカル「モデル役」ソケットを使う。
// プロンプトのターンで実際にコミットされたトランスクリプトを、本物のエクスポートルートに通す。
//
// 1 ケースごとに 3 つを観測する:
//  - プロンプトのターンが実際にローカルのモデル役ソケットを叩いている（リクエスト数）。つまりセッションは
//    スタブではなく、生きたエンドツーエンドの往復である。
//  - /proc/<子>/environ で、起動された子プロセスが何を引き継いだかを証明する（exec 時点のスナップショット —
//    子プロセスはデーモンが印の付与/削除をした後に exec するので有効）。子側での「印 → チャネル」の解決は、
//    同じ環境変数の組み合わせに対する parseArguments と loadCliConfig の単体テストで固定している。
//  - 本物のエクスポートルートは、デーモン起動時に凍結された起動環境から 1 回だけ解決したチャネル
//    （hosted プロファイルなら managed、デスクトップ起動の印があれば desktop、それ以外は daemon）で
//    トランスクリプトにラベルを付ける。だから同居する別のデーモンがラベルを書き換えることはできない。
//    デーモン自身のプロセス内での印の付与/削除は /proc/<デーモン>/environ には見えない（exec 時の
//    スナップショットのため）。それがエクスポートのラベルと子の環境変数でこの観測を行う理由である。
// ループバックのモデル役に対して使う汎用 OpenAI プロバイダーは metadata.channel を送らない（DashScope
// プロバイダーは公式ホスト/OAuth にしか付けない）ので、通信上のチャネルはここでは観測できない。hosted の
// プロセス内チャネルは、検証ラウンドの本物の createRumPayload ケースでカバーしている。
//
// hosted-harness プロファイルは、公開 API を非公開の managed 契約（CSI ストア + プロトコルヘッダー）の後ろに
// 置いている。そのプロセス内のターンのチャネルは loadCliConfig の単体テストと検証ラウンドの createRumPayload
// ケースで固定しており、このテスト環境ではカバーしないことを明記しておく。
//
// DEV=true にすると、凍結された子プロセス用の基本環境に tsx ローダーが残る（そうしないとデーモンはローダー関連の
// 変数を消す）。scripts/dev.js と同じ。
//
// 【補足】このファイルの役割（まとめ）: `qwen serve` デーモンを実プロセスとして起動し、起動時の環境変数
// （QWEN_CODE_MANAGED_RUNTIME / QWEN_CODE_DESKTOP）に応じて、ACP 子プロセスへ渡る環境変数と、
// セッションのエクスポート結果の metadata.channel が正しくなるかを確認する。/proc を読むので Linux 専用で、
// 起動とモデル往復を伴うため各テストのタイムアウトは 180 秒と長い。

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】CLI_ENTRY: ソースの CLI エントリー（packages/cli/src/cli.ts）。ビルド済み dist ではなく tsx で直接実行する。
// TSX_LOADER: Node の `--import` に渡す tsx の ESM ローダーの URL（TypeScript をその場で変換して読み込む）。
// MARKER: managed ランタイム経由で起動されたことを示す環境変数名。
// ATTRIBUTION_KEYS: チャネル判定に影響する環境変数。テスト実行環境の値が混ざらないよう子に渡す前に除去する。
const CLI_ENTRY = fileURLToPath(new URL('../cli.ts', import.meta.url));
const CLI_TSCONFIG = fileURLToPath(
  new URL('../../tsconfig.json', import.meta.url),
);
const TSX_LOADER = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm'),
).href;
const TOKEN = 'rig-token';
const MARKER = 'QWEN_CODE_MANAGED_RUNTIME';
const MODEL = 'qwen-rig';
const ATTRIBUTION_KEYS: readonly string[] = [
  MARKER,
  'QWEN_CODE_DESKTOP',
  'QWEN_CODE_SERVE',
];
// The test process itself runs under a serve session; its session bindings
// and tokens must not leak into the daemons under test.
// このテストのプロセス自体が serve セッション配下で動いていることがあるので、そのセッションの紐付けや
// トークンをテスト対象のデーモンへ漏らしてはならない。
const SESSION_BINDING_KEYS: readonly string[] = [
  'QWEN_CODE_SESSION_ID',
  'QWEN_CODE_PROMPT_ID',
  'QWEN_CODE_PROJECT_DIR',
  'QWEN_CODE_AGENT_ID',
  'QWEN_CODE_CLI',
  'QWEN_DAEMON_TOKEN',
  'QWEN_SERVER_TOKEN',
  'QWEN_CODE_MESSAGING_TOKEN',
  'QWEN_CODE_MESSAGING_SOCKET',
];

// 【補足】起動したデーモン 1 つ分のハンドル（子プロセス、PID、接続先 URL、停止関数）。
interface Daemon {
  child: ChildProcess;
  pid: number;
  baseUrl: string;
  stop: () => Promise<void>;
}

// 【補足】Linux の /proc/<pid>/environ（NUL 区切りの KEY=VALUE 列）を読み、プロセスの環境変数を連想配列にする。
// exec 時点の値なので、起動後にプロセス内で変更した値は反映されない。
function readProcEnv(pid: number): Record<string, string> {
  const raw = readFileSync(`/proc/${pid}/environ`);
  const env: Record<string, string> = {};
  for (const entry of raw.toString('utf8').split('\0')) {
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

// 【補足】/proc を走査し、親 PID がデーモンで、コマンドラインに `--acp` を含むプロセス（ACP 子プロセス）を探す。
// /proc/<pid>/stat の「)」以降の 2 番目の項目が親 PID（コマンド名に空白や括弧が含まれうるので最後の「)」で区切る）。
function findAcpChild(daemonPid: number): number | undefined {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (ppid !== daemonPid) continue;
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
        .split('\0')
        .join(' ');
      if (cmdline.includes('--acp')) return pid;
    } catch {
      // process exited between readdir and read
      // readdir と read の間にプロセスが終了した
    }
  }
  return undefined;
}

// 【補足】probe が undefined 以外を返すまで 250ms 間隔で繰り返し、期限を過ぎたら例外を投げる汎用ポーリング。
async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// 【補足】/proc に依存するため Linux 以外ではスキップする。
describe.skipIf(process.platform !== 'linux')(
  'managed channel attribution (real processes)',
  () => {
    let root: string;
    let workspace: string;
    let qwenHome: string;
    let runtimeDir: string;
    let modelServer: Server;
    let modelRequests: number;
    let daemons: Daemon[];

    // 【補足】各テストの準備: 一時ディレクトリにワークスペース・設定（QWEN_HOME）を作り、OpenAI 互換の
    // ストリーミング応答（SSE: `data: {...}` を 2 チャンク + `[DONE]`）を返す偽モデルサーバーを 127.0.0.1 で起動する。
    // settings.json でモデルプロバイダーの baseUrl をこの偽サーバーに向け、テレメトリーは無効化する。
    beforeEach(async () => {
      root = await realpath(await mkdtemp(path.join(tmpdir(), 'qwen-attr-')));
      workspace = path.join(root, 'workspace');
      qwenHome = path.join(root, 'config');
      runtimeDir = path.join(root, 'runtime');
      await mkdir(workspace);
      await mkdir(qwenHome);
      daemons = [];
      modelRequests = 0;
      modelServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          modelRequests += 1;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (const [delta, finishReason] of [
            [{ role: 'assistant', content: 'ATTR_REPLY' }, null],
            [{}, 'stop'],
          ] as const) {
            res.write(
              `data: ${JSON.stringify({
                id: 'fixture',
                object: 'chat.completion.chunk',
                created: 0,
                model: MODEL,
                choices: [{ index: 0, delta, finish_reason: finishReason }],
              })}\n\n`,
            );
          }
          res.end('data: [DONE]\n\n');
        });
      });
      await new Promise<void>((resolve) =>
        modelServer.listen(0, '127.0.0.1', resolve),
      );
      const address = modelServer.address();
      if (!address || typeof address === 'string') throw new Error('no addr');
      await writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          security: { auth: { selectedType: 'openai' } },
          model: { name: MODEL },
          telemetry: { enabled: false },
          privacy: { usageStatisticsEnabled: false },
          modelProviders: {
            openai: [
              {
                id: MODEL,
                envKey: 'OPENAI_API_KEY',
                baseUrl: `http://127.0.0.1:${address.port}/v1`,
              },
            ],
          },
        }),
      );
    }, 60_000);

    afterEach(async () => {
      for (const daemon of daemons) await daemon.stop();
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }, 60_000);

    // 【補足】デーモンを実プロセスとして起動するヘルパー。手順:
    // 1. 一時的に listen して空きポート番号を得る（すぐ閉じてデーモンに使わせる）。
    // 2. 現在の環境変数から VITEST 系・チャネル判定用・セッション紐付け用の変数を除き、テスト用の値と
    //    ambient（ケースごとの起動環境: managed 印や desktop 印）を足す。
    // 3. `node --import tsx cli.ts serve ...` で起動し、/health が 500 未満を返すまで最大 90 秒待つ。
    // stop() は SIGTERM → 15 秒で SIGKILL。
    async function bootDaemon(
      ambient: Record<string, string>,
    ): Promise<Daemon> {
      const port = await new Promise<number>((resolve) => {
        const probe = createServer();
        probe.listen(0, '127.0.0.1', () => {
          const a = probe.address();
          if (!a || typeof a === 'string') throw new Error('no addr');
          const p = a.port;
          probe.close(() => resolve(p));
        });
      });
      const sourceEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !key.startsWith('VITEST') &&
            !ATTRIBUTION_KEYS.includes(key) &&
            !SESSION_BINDING_KEYS.includes(key),
        ),
      );
      Object.assign(sourceEnv, {
        HOME: root,
        QWEN_HOME: qwenHome,
        QWEN_RUNTIME_DIR: runtimeDir,
        QWEN_CLI_ENTRY: CLI_ENTRY,
        NODE_OPTIONS: `--import ${TSX_LOADER}`,
        TSX_TSCONFIG_PATH: CLI_TSCONFIG,
        OPENAI_API_KEY: 'fixture-key',
        DEV: 'true',
        ...ambient,
      });
      const child = spawn(
        process.execPath,
        [
          '--import',
          TSX_LOADER,
          CLI_ENTRY,
          'serve',
          '--hostname',
          '127.0.0.1',
          '--port',
          String(port),
          '--token',
          TOKEN,
          '--no-web',
          '--workspace',
          workspace,
          // tsx source children need more than the default initialize budget
          // on a cold compile cache.
          // コンパイルキャッシュが空の状態では、tsx でソース実行する子プロセスの初期化には既定の時間枠では足りない。
          '--initialize-timeout-ms',
          '60000',
        ],
        { env: sourceEnv, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const pid = child.pid;
      if (!pid) throw new Error('daemon spawn failed');
      const stderrChunks: Buffer[] = [];
      child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      // Drain stdout so a chatty daemon cannot stall on a full pipe buffer.
      // stdout を読み捨て、出力の多いデーモンがパイプバッファ満杯で止まらないようにする。
      child.stdout?.resume();
      child.once('exit', () => {
        // Keep the full boot log outside the per-test tmp root so boot
        // failures stay diagnosable after cleanup.
        // 起動ログ全体をテストごとの一時ルートの外に保存し、後片付け後も起動失敗を調査できるようにする。
        try {
          writeFileSync(
            `/tmp/rig-stderr-${pid}.log`,
            Buffer.concat(stderrChunks).toString('utf8'),
          );
        } catch {
          // best effort diagnostics only
          // 診断用のベストエフォートにすぎない（失敗しても無視）
        }
        if (child.exitCode !== 0 && child.exitCode !== null) {
          process.stderr.write(
            `[rig daemon ${pid} exit ${child.exitCode}] see /tmp/rig-stderr-${pid}.log\n`,
          );
        }
      });
      const baseUrl = `http://127.0.0.1:${port}`;
      const daemon: Daemon = {
        child,
        pid,
        baseUrl,
        stop: () =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            child.once('exit', () => resolve());
            child.kill('SIGTERM');
            setTimeout(() => {
              child.kill('SIGKILL');
              resolve();
            }, 15_000).unref();
          }),
      };
      daemons.push(daemon);
      await waitFor(async () => {
        try {
          const res = await fetch(`${baseUrl}/health`, {
            headers: { authorization: `Bearer ${TOKEN}` },
          });
          return res.status < 500 ? true : undefined;
        } catch {
          return undefined;
        }
      }, 90_000);
      return daemon;
    }

    // 【補足】HTTP API でセッションを作成し（POST /session）、プロンプトを送信（POST /session/:id/prompt、202 で受理）、
    // 偽モデルサーバーに実際にリクエストが届くまで待つ。作成したセッション ID を返す。
    async function promptRound(daemon: Daemon): Promise<string> {
      // The first create can race the tsx child's initialize budget (504
      // init_timeout with retry-after); the bridge re-attaches on retry.
      // 最初の作成は tsx 子プロセスの初期化時間枠と競合することがある（retry-after 付きの 504
      // init_timeout）。再試行時にブリッジが再接続する。
      let created: Response | undefined;
      for (let attempt = 0; attempt < 6; attempt++) {
        created = await fetch(`${daemon.baseUrl}/session`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${TOKEN}`,
          },
          body: JSON.stringify({ cwd: workspace }),
        });
        // 504 = child initialize budget; 503 = runtime still starting.
        // 504 = 子プロセスの初期化時間切れ、503 = ランタイムがまだ起動中。
        if (created.status !== 504 && created.status !== 503) break;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      expect([200, 201]).toContain(created?.status);
      const body = (await created!.json()) as Record<string, unknown>;
      const sessionId = (body['sessionId'] ?? body['id']) as string;
      expect(typeof sessionId).toBe('string');
      const clientId = body['clientId'] as string | undefined;
      const prompt = [{ type: 'text', text: 'hello attribution' }];
      const prompted = await fetch(
        `${daemon.baseUrl}/session/${sessionId}/prompt`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${TOKEN}`,
            ...(clientId ? { 'X-Qwen-Client-Id': clientId } : {}),
          },
          body: JSON.stringify({ prompt }),
        },
      );
      expect(prompted.status).toBe(202);
      // The turn must really drive the model socket end to end.
      // ターンが本当にエンドツーエンドでモデルのソケットを叩いていなければならない。
      await waitFor(async () => (modelRequests > 0 ? true : undefined), 60_000);
      return sessionId;
    }

    // 【補足】GET /session/:id/export?format=json でセッションをエクスポートし、metadata.channel（帰属ラベル）を返す。
    async function exportChannel(
      daemon: Daemon,
      sessionId: string,
    ): Promise<string> {
      // The turn commits its transcript asynchronously after the model
      // round; retry until the exporter can load it.
      // ターンはモデルとの往復の後、非同期にトランスクリプトをコミットする。エクスポーターが読めるまで再試行する。
      const res = await waitFor(async () => {
        const r = await fetch(
          `${daemon.baseUrl}/session/${sessionId}/export?format=json`,
          { headers: { authorization: `Bearer ${TOKEN}` } },
        );
        return r.status === 200 ? r : undefined;
      }, 30_000);
      const body = (await res.json()) as {
        metadata?: { channel?: string };
      };
      return body.metadata?.channel as string;
    }

    // 【補足】印なしで起動した通常のデーモン: 子に managed 印は無く QWEN_CODE_SERVE=1 が付き、チャネルは 'daemon'。
    it('a plain daemon reports daemon in children and exports', async () => {
      const daemon = await bootDaemon({});
      const sessionId = await promptRound(daemon);
      const childPid = await waitFor(
        async () => findAcpChild(daemon.pid),
        30_000,
      );
      const childEnv = readProcEnv(childPid);
      expect(childEnv[MARKER]).toBeUndefined();
      expect(childEnv['QWEN_CODE_SERVE']).toBe('1');
      expect(await exportChannel(daemon, sessionId)).toBe('daemon');
    }, 180_000);

    // 【補足】親から managed 印（QWEN_CODE_MANAGED_RUNTIME=1）を引き継いで起動された独立デーモン:
    // 印は信用せず子からも削除し、チャネルは 'daemon' のまま（managed を詐称できない）。
    it('an independent daemon dropped an inherited managed marker everywhere', async () => {
      const daemon = await bootDaemon({ [MARKER]: '1' });
      const sessionId = await promptRound(daemon);
      const childPid = await waitFor(
        async () => findAcpChild(daemon.pid),
        30_000,
      );
      const childEnv = readProcEnv(childPid);
      expect(childEnv[MARKER]).toBeUndefined();
      expect(childEnv['QWEN_CODE_SERVE']).toBe('1');
      expect(await exportChannel(daemon, sessionId)).toBe('daemon');
    }, 180_000);

    // 【補足】デスクトップアプリから起動されたデーモン（QWEN_CODE_DESKTOP=1）: 子にも印が残り、チャネルは 'desktop'。
    it('a desktop-shell daemon keeps desktop in children and exports', async () => {
      const daemon = await bootDaemon({ QWEN_CODE_DESKTOP: '1' });
      const sessionId = await promptRound(daemon);
      const childPid = await waitFor(
        async () => findAcpChild(daemon.pid),
        30_000,
      );
      expect(readProcEnv(childPid)['QWEN_CODE_DESKTOP']).toBe('1');
      expect(await exportChannel(daemon, sessionId)).toBe('desktop');
    }, 180_000);
  },
);
