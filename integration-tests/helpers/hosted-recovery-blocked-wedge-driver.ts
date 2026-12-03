/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Issue #13533 finding A2 reproduction driver: replay the shape the A1
// chain left against a real managed agent server + MariaDB. Session α's
// admitted background Shell start reaches the server; the driver's relay
// then injects the reserve 400 once — that reserve never reaches the
// server — while cancel, close_not_started and the recovery-blocked turn
// all run production code. Then start session β's first turn on the SAME
// hosted harness daemon and record whether it wedges after the
// `hostedModelAttempt` journal commit with the model never called. The Java
// side (HostedRecoveryWedgeGate) owns server/DB evidence and clears
// session α's store rows; this driver then verifies β's turn completes.
//
// 日本語
// Issue #13533 の指摘 A2 の再現ドライバー: A1 の連鎖が残した形を、本物の managed agent server + MariaDB に対して
// 再生する。Session α の受理済みバックグラウンドシェルの開始はサーバーに届く。その後ドライバーのリレーが
// reserve（予約）に 400 を 1 回だけ注入する — その reserve はサーバーに届かない — 一方、cancel、close_not_started、
// recovery-blocked（回復待ち）のターンはすべて本番コードで動く。次に同じ Hosted Harness daemon 上で Session β の
// 最初のターンを開始し、`hostedModelAttempt` のジャーナルコミット後にモデルが呼ばれないまま停止（wedge）するかを
// 記録する。サーバー/DB 側の証拠は Java 側（HostedRecoveryWedgeGate）が担い、Session α のストア行を消去する。
// その後このドライバーが β のターンが完了することを検証する。
//
// 【補足】このファイルの役割: managed-agent-server の HostedRecoveryWedgeGate.java と HostedBackgroundPublicationGate.java
// が `node --import tsx ... hosted-recovery-blocked-wedge-driver.ts <config.json>` で起動する。config で動作（arm）を切り替える:
// - control=true（direct）: 障害無しの対照実験。α も β も正常に完了することを確認（HOSTED_WEDGE_CONTROL_OK）。
// - 既定（wedge arm）: α を回復待ちにしてから新規の β（必要なら γ）でプローブし、停止すれば証拠採取 → Java の消去後に回復を確認
//   （HOSTED_RECOVERY_WEDGE_OK）、停止しなければ HOSTED_WEDGE_ABSENT。
// - bPreloaded=true: β を先に作って健全なターンを 1 回済ませてから α を回復待ちにし、β の 2 回目をプローブする。
// - arm='publication': バックグラウンドシェル / Monitor / フォアグラウンドの v3 公開レーンでの reserve・close の状態と、
//   偽ダイジェストでの再送が拒否されることを固定する（HOSTED_BACKGROUND_PUBLICATION_OK）。
// Java 側との連携はファイル経由: phaseFile（現在の段階名）、clearedFile（Java が α を消去した合図）、
// wireFile（ストア通信の JSONL ログ）、evidenceDir / reportsDir（証拠ファイルと Node の診断レポート）。

import { createHash, randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  access,
} from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { LISTENING_LINE_RE, stopDaemon } from './daemon-process.js';
import { HOSTED_HOME_PREFIX } from '../scratch-dir.js';
import { relayUpstream } from './hosted-relay-headers.js';
import { waitUntil } from './hosted-harness-process.js';
import { parseWireRows, type WireRow } from './wire-rows.js';

const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  cliEntry: string;
  arm?: 'wedge' | 'publication';
  driveFault: boolean;
  control: boolean;
  bPreloaded?: boolean;
  bCaptureBytes?: number;
  bToolProfile?: string;
  holdAfterBlockMs?: number;
  injectReserveDenyForSessionId?: string;
  phaseFile: string;
  clearedFile: string;
  wireFile: string;
  evidenceDir: string;
  reportsDir: string;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    toolProfile: string;
    role?: 'background' | 'monitor' | 'foreground' | 'edge' | 'probe';
    shellCommand?: string;
  }>;
};

// 【補足】daemon への認証トークンとダミーのケイパビリティダイジェスト。各セッションのプロンプトには固有のマーカー
// （A_TURN_/B_TURN_/C_TURN_ + UUID）を入れ、フェイクモデルがどのセッションからの要求かを判別できるようにする。
// direct（control=true）は障害を注入しない対照実験モード。
const HOSTED_TOKEN = 'hosted-wedge-fixture-token';
const HOSTED_DIGEST = `sha256:${'a'.repeat(64)}`;
await mkdir(config.reportsDir, { recursive: true });
await mkdir(config.evidenceDir, { recursive: true });
await writeFile(config.wireFile, '');
const aMarker = `A_TURN_${randomUUID()}`;
const bMarker = `B_TURN_${randomUUID()}`;
const cMarker = `C_TURN_${randomUUID()}`;
const aSession = config.sessions[0];
const bSession = config.sessions[1];
const cSession = config.sessions[2];
const direct = config.control === true;

// 【補足】wire: ストア通信・モデル呼び出しを時刻付きで wireFile に 1 行 JSON で追記する（Java 側と事後解析で読む）。
// phase: 現在の段階名を phaseFile に書き、標準出力にも PHASE=... を出す（Java 側がこれを見て次の操作に進む）。
async function wire(entry: Record<string, unknown>) {
  await appendFile(
    config.wireFile,
    JSON.stringify({ t: Date.now(), ...entry }) + '\n',
  );
}

async function phase(name: string) {
  await writeFile(config.phaseFile, `${name}\n`);
  console.log(`PHASE=${name}`);
}

// 【補足】このドライバー専用の Hosted Harness daemon 管理クラス（hosted-harness-process.ts の HostedHarnessProcess と
// ほぼ同じだが、SIGUSR2 で Node の診断レポートを reportsDir に出せるよう --report-on-signal 付きで起動する点、
// 失敗時に root を残せる点（keepRoot）が異なる）。start() の手順:
// 1. 一時ホームに settings.json（フェイク OpenAI モデルを指す）を書く。
// 2. 環境変数は PATH/HOME 等の最小限だけ引き継ぎ、HOME・QWEN_HOME・QWEN_RUNTIME_DIR 等を一時ホームに向ける
//    （開発者の実環境の設定を読まないため）。
// 3. `qwen serve --profile hosted-harness --port 0` を起動し、出力の待ち受け行からポートを取得する。
// 4. /capabilities が 503 でなくなるまで待ち、bootId を取得する（以降のリクエストヘッダーに付ける）。
class WedgeDaemon {
  root = '';
  baseUrl = '';
  bootId = '';
  output = '';
  child?: ChildProcess;

  async start(modelUrl: string): Promise<this> {
    this.root = await mkdtemp(path.join(tmpdir(), HOSTED_HOME_PREFIX));
    const configDir = path.join(this.root, '.qwen');
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'hosted-wedge' },
        telemetry: { enabled: false },
        modelProviders: {
          openai: [
            {
              id: 'hosted-wedge',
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
        /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|HOME|USERPROFILE)$/i.test(
          key,
        )
      )
        env[key] = value;
    }
    this.child = spawn(
      process.execPath,
      [
        '--report-on-signal',
        '--report-signal',
        'SIGUSR2',
        '--report-directory',
        config.reportsDir,
        config.cliEntry,
        'serve',
        '--profile',
        'hosted-harness',
        '--http-bridge',
        '--no-web',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
        '--token',
        HOSTED_TOKEN,
        '--hosted-harness-capability-digest',
        HOSTED_DIGEST,
        '--workspace',
        this.root,
        '--managed-runtime-broker-url',
        config.brokerUrl,
        '--managed-runtime-broker-token',
        'hosted-tools-broker-token',
      ],
      {
        cwd: this.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...env,
          HOME: this.root,
          USERPROFILE: this.root,
          QWEN_HOME: configDir,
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
          OPENAI_API_KEY: 'local-wedge-key',
          OPENAI_BASE_URL: modelUrl,
          OPENAI_MODEL: 'hosted-wedge',
          QWEN_MODEL: 'hosted-wedge',
          QWEN_SANDBOX: 'false',
          NO_COLOR: '1',
        },
      },
    );
    const append = (data: Buffer) => {
      this.output = (this.output + data.toString()).slice(-32_768);
    };
    this.child.stdout!.on('data', append);
    this.child.stderr!.on('data', append);
    await waitUntil(() => {
      if (this.child!.exitCode !== null || this.child!.signalCode !== null)
        throw new Error(`Wedge harness daemon exited: ${this.output}`);
      const port = this.output.match(LISTENING_LINE_RE)?.groups?.['port'];
      if (port) this.baseUrl = `http://127.0.0.1:${port}`;
      return !!port;
    }, 60_000);
    await waitUntil(async () => {
      const capabilities = await this.request('/capabilities');
      if (capabilities.status === 503) return false;
      const text = await capabilities.text();
      if (!capabilities.ok)
        throw new Error(`Capabilities ${capabilities.status}: ${text}`);
      this.bootId = (
        JSON.parse(text) as { hostedHarness: { bootId: string } }
      ).hostedHarness.bootId;
      return true;
    }, 60_000);
    return this;
  }

  // 【補足】Harness API 用の共通ヘッダー（Bearer トークン、プロトコル版、bootId、任意でクライアント ID）。
  headers(clientId?: string): Record<string, string> {
    return {
      Authorization: `Bearer ${HOSTED_TOKEN}`,
      'X-Qwen-Harness-Protocol-Version': '1',
      'X-Qwen-Harness-Boot-Id': this.bootId,
      ...(clientId ? { 'X-Qwen-Client-Id': clientId } : {}),
    };
  }

  // 【補足】daemon を呼び、期待ステータス以外なら daemon 出力付きで例外を投げ、JSON を返す。
  async json(
    route: string,
    clientId: string,
    body?: unknown,
    expected = 200,
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const response = await fetch(this.baseUrl + route, {
      method,
      headers: {
        ...this.headers(clientId),
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (response.status !== expected)
      throw new Error(
        `${method} ${route} -> ${response.status}: ${text}\ndaemon: ${this.output}`,
      );
    return text ? JSON.parse(text) : undefined;
  }

  request(route: string, init: RequestInit = {}) {
    return fetch(this.baseUrl + route, {
      ...init,
      headers: init.headers ?? this.headers(),
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });
  }

  keepRoot = false;

  async close() {
    if (this.child) await stopDaemon(this.child);
    if (!this.keepRoot)
      await rm(this.root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
  }
}

async function bytes(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

// Transparent store relay that records the session-store / publication wire
// so the wedge can be localized by operation name. All request headers are
// forwarded wholesale; hop-by-hop response headers follow relayUpstream.
// In-flight store requests get a requestId with a begin/end pair so a server
// side that never answers still leaves a trace (a plain end-only log cannot
// see the commit that hung mid-flight).
//
// 日本語
// 透過的なストア中継。session-store / publication の通信を記録し、停止（wedge）箇所を操作名で特定できるようにする。
// 要求ヘッダーはすべてそのまま転送し、応答のホップバイホップヘッダーは relayUpstream の方針に従う。処理中のストア要求には
// requestId を振り、begin/end の対を記録するので、サーバー側が応答しない場合でも痕跡が残る（end だけのログでは、
// 途中で止まったコミットが見えない）。
// 【補足】operation は要求種別の要約（commit:<operation> / grants:<operation> / publish:<kind>）。grants:reserve の要求
// ボディとヘッダーはセッションごとに保存しておき、publication arm で偽ダイジェストの再送に使う。
let storeRequestCounter = 0;
let reserveDenyArmed = config.injectReserveDenyForSessionId !== undefined;
const reserveBodies = new Map<string, string>();
const reserveHeaders = new Map<string, Record<string, string>>();
const storeProxy = createServer(async (req, res) => {
  const at = Date.now();
  const requestId = ++storeRequestCounter;
  try {
    const payload = await bytes(req);
    let operation: string | undefined;
    try {
      const parsed = payload.length ? JSON.parse(payload.toString()) : {};
      if (req.url?.includes('/transactions:commit'))
        operation = `commit:${parsed.operation}`;
      else if (req.url?.includes('/grants'))
        operation = `grants:${parsed.operation}`;
      else if (req.url?.includes(':publish'))
        operation = `publish:${parsed.kind}`;
      else operation = undefined;
    } catch {
      operation = 'unparsed';
    }
    await wire({
      kind: 'store-begin',
      requestId,
      at,
      method: req.method,
      url: req.url,
      operation,
      requestSnippet: payload.toString().slice(0, 600),
    });
    if (operation === 'grants:reserve') {
      const sidMatch = req.url?.match(/\/sessions\/([^/]+)\/grants/);
      if (sidMatch) {
        reserveBodies.set(sidMatch[1], payload.toString());
        reserveHeaders.set(sidMatch[1], {
          'content-type': 'application/json',
          'x-qwen-tenant-id': String(req.headers['x-qwen-tenant-id']),
          'x-qwen-managed-writer-token': String(
            req.headers['x-qwen-managed-writer-token'],
          ),
          'x-qwen-managed-writer-id': String(
            req.headers['x-qwen-managed-writer-id'],
          ),
          'x-qwen-managed-writer-generation': String(
            req.headers['x-qwen-managed-writer-generation'],
          ),
          ...(req.headers['x-qwen-tool-publication-token']
            ? {
                'x-qwen-tool-publication-token': String(
                  req.headers['x-qwen-tool-publication-token'],
                ),
              }
            : {}),
        });
      }
    }
    // A2 wedge-arm substitute (post-A1-fix world): the A1 400-chain no longer
    // exists at the contract, so α's failed-start leftovers are reproduced by
    // injecting the same 400 invalid_request wire onto the admitted family's
    // first reserve — the turn then runs its real cancel/cleanup path and
    // lands the same recovery-blocked shape the A1 chain produced.
    //
    // 日本語
    // A2 の wedge arm の代替（A1 修正後の世界）: A1 の 400 連鎖は契約上もう存在しないので、α の開始失敗の残骸は、
    // 受理済みファミリーの最初の reserve に同じ 400 invalid_request の応答を注入することで再現する — するとターンは
    // 本物の cancel/後片付け経路を走り、A1 の連鎖が生んだのと同じ recovery-blocked の形に着地する。
    // 【補足】注入は injectReserveDenyForSessionId で指定したセッションに対して 1 回だけ（reserveDenyArmed を false にする）。
    if (
      reserveDenyArmed &&
      operation === 'grants:reserve' &&
      req.url?.includes(`/sessions/${config.injectReserveDenyForSessionId}/`)
    ) {
      reserveDenyArmed = false;
      const body = JSON.stringify({
        error: {
          code: 'invalid_request',
          message: 'The request body is invalid.',
          request_id: randomUUID(),
        },
      });
      await wire({
        kind: 'store-end',
        requestId,
        at,
        method: req.method,
        url: req.url,
        operation,
        status: 400,
        injected: true,
        responseSnippet: body,
      });
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    const headers = { ...req.headers } as Record<string, string>;
    delete headers['host'];
    delete headers['content-length'];
    delete headers['connection'];
    const response = await fetch(new URL(req.url!, config.storeUrl), {
      method: req.method,
      headers,
      ...(payload.length ? { body: payload } : {}),
      // A wedged server must not stall the relay indefinitely: 120 s is far
      // past every healthy response here and past the wedge threshold.
      // （停止したサーバーで中継が無期限に止まってはならない: 120 秒は、ここでの健全な応答時間も、wedge 判定の閾値も
      // はるかに超えている。）
      signal: AbortSignal.timeout(120_000),
    });
    const output = Buffer.from(await response.arrayBuffer());
    await wire({
      kind: 'store-end',
      requestId,
      at,
      method: req.method,
      url: req.url,
      operation,
      status: response.status,
      responseSnippet: output.toString().slice(0, 600),
    });
    relayUpstream(res, response, output);
  } catch (cause) {
    // 【補足】転送失敗（タイムアウト等）は独自のステータス 598 として記録・応答する（実在の HTTP 応答と区別するため）。
    await wire({
      kind: 'store-end',
      requestId,
      at,
      method: req.method,
      url: req.url,
      status: 598,
      responseSnippet: String(cause),
    });
    res.writeHead(598);
    res.end(String(cause));
  }
});
await new Promise<void>((resolve) =>
  storeProxy.listen(0, '127.0.0.1', resolve),
);
const proxyAddress = storeProxy.address();
if (!proxyAddress || typeof proxyAddress === 'string')
  throw new Error('store proxy did not bind');
const storeProxyUrl = `http://127.0.0.1:${proxyAddress.port}`;

let modelCallsA = 0;
let modelCallsB = 0;
let modelBAnsweredAt = 0;
const faultArmed = config.driveFault === true;
// Per-session role replies for the publication arm; wedge arms keep α's
// admitted background start plus plain-text probes.
// （publication arm 用のセッション別ロール応答。wedge arm は α の受理済みバックグラウンド開始と、テキストだけのプローブを使う。）
// 【補足】modelCallsA / modelCallsB は α と（プローブ用）その他セッションのモデル呼び出し回数、modelBAnsweredAt は
// プローブへの最後の応答時刻（ターンがモデル呼び出しまで進んだかの判定に使う）。issued はツール呼び出しを
// 既に返したセッション（各セッション 1 回だけ）。
const extraMarkers = [`D_TURN_${randomUUID()}`, `E_TURN_${randomUUID()}`];
const allMarkers = [aMarker, bMarker, cMarker, ...extraMarkers];
const sessionByMarker = new Map(
  config.sessions.map((session, index) => [allMarkers[index], session]),
);
const issued = new Set<string>();
// 【補足】フェイクモデル。要求に含まれるマーカーでセッションを特定し、ロール別に応答する:
// - background（α。障害 arm か publication arm のとき）: 初回は is_background: true の run_shell_command、以降はテキスト。
// - monitor: 初回は monitor ツール呼び出し、以降はテキスト。foreground: 初回は通常の run_shell_command、以降はテキスト。
// - それ以外（probe）: テキストだけで完了（PROBE_TURN_COMPLETE）し、modelBAnsweredAt を更新する。
// すべての呼び出しを wire に記録する。
const model = await startFakeOpenAIServer(({ body }) => {
  const text = JSON.stringify(body);
  const tools =
    (body['tools'] as Array<{ function: { name: string } }> | undefined) ?? [];
  const messages =
    (body['messages'] as
      | Array<{ role: string; content: unknown }>
      | undefined) ?? [];
  const entry = {
    kind: 'model',
    tools: tools.map((tool) => tool.function.name),
    roles: messages.map((message) => message.role),
  };
  if (text.includes(aMarker)) modelCallsA += 1;
  for (const [marker, session] of sessionByMarker) {
    if (!text.includes(marker)) continue;
    const role =
      session.role ?? (session === aSession ? 'background' : 'probe');
    // α owns the admitted-background reply only when a fault arm or the
    // publication arm asks for it; the control arm keeps α a plain-text
    // session so the healthy baseline stays healthy.
    // （α が受理済みバックグラウンドの応答を持つのは、障害 arm か publication arm が求めたときだけ。対照 arm では α を
    // テキストだけのセッションにして、健全なベースラインを健全なまま保つ。）
    const wantsFaultShell =
      role === 'background' && (faultArmed || config.arm === 'publication');
    if (wantsFaultShell) {
      if (!issued.has(session.sessionId)) {
        issued.add(session.sessionId);
        void wire({
          ...entry,
          replied: 'background-shell',
          session: session.sessionId,
        });
        return {
          toolCalls: [
            fakeToolCall(
              'run_shell_command',
              {
                command: session.shellCommand ?? 'sleep 25',
                timeout: 60_000,
                description: 'admitted background Shell start',
                is_background: true,
              },
              `bg-${session.sessionId.slice(0, 8)}`,
            ),
          ],
        };
      }
      const toolContent = messages
        .filter((message) => message.role === 'tool')
        .map((message) => JSON.stringify(message.content).slice(0, 500));
      void wire({ ...entry, replied: 'background-second', toolContent });
      return { content: 'BACKGROUND_SECOND_CALL' };
    }
    if (role === 'monitor') {
      if (!issued.has(session.sessionId)) {
        issued.add(session.sessionId);
        void wire({
          ...entry,
          replied: 'monitor-start',
          session: session.sessionId,
        });
        return {
          toolCalls: [
            fakeToolCall(
              'monitor',
              {
                command: session.shellCommand ?? 'printf MON_OK\\n; sleep 1',
                idle_timeout_ms: 2_000,
                max_events: 5,
                description: 'admitted Monitor start',
              },
              `mon-${session.sessionId.slice(0, 8)}`,
            ),
          ],
        };
      }
      const toolContent = messages
        .filter((message) => message.role === 'tool')
        .map((message) => JSON.stringify(message.content).slice(0, 500));
      void wire({ ...entry, replied: 'monitor-second', toolContent });
      return { content: 'MONITOR_SECOND_CALL' };
    }
    if (role === 'foreground') {
      if (!issued.has(session.sessionId)) {
        issued.add(session.sessionId);
        void wire({
          ...entry,
          replied: 'foreground-shell',
          session: session.sessionId,
        });
        return {
          toolCalls: [
            fakeToolCall(
              'run_shell_command',
              {
                command: session.shellCommand ?? 'printf FG_OK\\n',
                timeout: 60_000,
              },
              `fg-${session.sessionId.slice(0, 8)}`,
            ),
          ],
        };
      }
      const toolContent = messages
        .filter((message) => message.role === 'tool')
        .map((message) => JSON.stringify(message.content).slice(0, 500));
      void wire({ ...entry, replied: 'foreground-second', toolContent });
      return { content: 'FOREGROUND_COMPLETE' };
    }
    modelCallsB += 1;
    modelBAnsweredAt = Date.now();
    void wire({ ...entry, replied: 'probe-text' });
    return { content: 'PROBE_TURN_COMPLETE' };
  }
  void wire({ ...entry, replied: 'other-text' });
  return { content: 'UNEXPECTED' };
});

const daemon = await new WedgeDaemon().start(model.baseUrl);

// 【補足】wireFile を読んで行の配列にする（parseWireRows は wire-rows.ts）。ファイル未作成なら空配列。
async function readWire(): Promise<WireRow[]> {
  try {
    return parseWireRows(await readFile(config.wireFile, 'utf8'));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw cause;
  }
}

async function evidenceFile(name: string, content: string) {
  await writeFile(path.join(config.evidenceDir, name), content);
}

try {
  const connectionFor = (workspaceId: string) => ({
    baseUrl: storeProxyUrl,
    tenantId: config.tenantId,
    workspaceId,
    writerId: daemon.bootId,
    leaseDurationMs: 60_000,
  });

  // --- Session α: drive the A1 chain into recovery-blocked ----------------
  // The A1 reserve path lives in the v3 publication lane: a Shell-profile
  // Session only owns it when created with captureBytes. The publication arm
  // creates every session through the generic path below instead, so this
  // legacy attach runs only for wedge arms (a second POST /session for the
  // same id is exactly what the daemon's already_attached guard exists for).
  //
  // 日本語
  // --- Session α: A1 の連鎖を走らせて recovery-blocked にする ---
  // A1 の reserve 経路は v3 公開レーンにある: シェル系プロファイルの Session がそれを持つのは captureBytes 付きで
  // 作られたときだけ。publication arm は代わりに下の汎用経路ですべてのセッションを作るので、この旧来のアタッチは
  // wedge arm でのみ実行する（同じ ID に 2 回目の POST /session を送ることは、まさに daemon の already_attached
  // ガードが防ぐためにあるもの）。
  const createdA =
    config.arm === 'publication'
      ? { clientId: '' }
      : ((await daemon.json('/session', '', {
          sessionId: aSession.sessionId,
          sessionScope: 'thread',
          managedSessionStore: connectionFor(aSession.workspaceId),
          toolProfile: aSession.toolProfile,
          captureBytes: 64 * 1024 * 1024,
        })) as { clientId: string });
  const aClient = createdA.clientId;
  const promptA = async () => {
    const aBlocks = [{ type: 'text', text: `Session alpha prompt ${aMarker}` }];
    await daemon.json(
      `/session/${aSession.sessionId}/prompt`,
      aClient,
      {
        promptId: randomUUID(),
        prompt: aBlocks,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(aBlocks)).digest('hex')}`,
      },
      202,
    );
  };
  // 【補足】driveAFault: α にプロンプトを送り、recoveryBlocked になるまで待つ。wire 上で reserve の 400 注入と
  // close_not_started の 4xx 拒否が実際に起きたこと（A1 連鎖の再現）を確認し、証拠を書いて phase を A_BLOCKED にする。
  // holdAfterBlockMs が指定されていれば、その間ブロック状態を保ち、その間のリース更新（renew）を記録する。
  const driveAFault = async () => {
    await promptA();
    await waitUntil(async () => {
      const status = await daemon.json(
        `/session/${aSession.sessionId}/status`,
        aClient,
      );
      return status.recoveryBlocked === true;
    }, 180_000);
    const status = await daemon.json(
      `/session/${aSession.sessionId}/status`,
      aClient,
    );
    console.log(`A_BLOCKED_STATUS=${JSON.stringify(status)}`);
    const rows = await readWire();
    // The server answers contract refusals with a deliberately generic
    // 400 invalid_request envelope; the exception text stays server-side.
    // （サーバーは契約上の拒否に意図的に汎用的な 400 invalid_request の封筒で答える。例外の文面はサーバー側に留まる。）
    const reserveDenied = rows.find(
      (row) =>
        row.kind === 'store-end' &&
        row.operation === 'grants:reserve' &&
        row.status === 400 &&
        typeof row.responseSnippet === 'string' &&
        row.responseSnippet.includes('invalid_request'),
    );
    const closeDenied = rows.find(
      (row) =>
        row.kind === 'store-end' &&
        row.operation === 'grants:close_not_started' &&
        (row.status ?? 0) >= 400 &&
        (row.status ?? 0) < 500,
    );
    await evidenceFile(
      'a1-chain.txt',
      [
        `reserveDenied=${JSON.stringify(reserveDenied, null, 2)}`,
        `closeDenied=${JSON.stringify(closeDenied, null, 2)}`,
        `modelCallsA=${modelCallsA}`,
      ].join('\n'),
    );
    if (!reserveDenied || !closeDenied)
      throw new Error(
        `A1 chain did not materialize on the wire: reserve=${JSON.stringify(
          reserveDenied,
        )} close=${JSON.stringify(closeDenied)}`,
      );
    await phase('A_BLOCKED');
    if (config.holdAfterBlockMs) {
      console.log(`HOLDING_BLOCKED_STATE_MS=${config.holdAfterBlockMs}`);
      await new Promise((resolve) =>
        setTimeout(resolve, config.holdAfterBlockMs),
      );
      const heldRows = await readWire();
      const renewals = heldRows.filter(
        (row) =>
          row.kind === 'store-end' &&
          row.status === 200 &&
          (row.operation?.includes('renew') ?? false),
      );
      console.log(`A_RENEWALS_WHILE_BLOCKED=${renewals.length}`);
      await evidenceFile(
        'a-renewals.txt',
        renewals.map((row) => JSON.stringify(row)).join('\n'),
      );
    }
  };
  // 【補足】driveAControlTurn: 対照 arm 用。α のターンが普通に終わるのを待って A_COMPLETED にする。
  const driveAControlTurn = async () => {
    await promptA();
    await waitUntil(
      async () =>
        !(await daemon.json(`/session/${aSession.sessionId}/status`, aClient))
          .hasActivePrompt,
      120_000,
    );
    const status = await daemon.json(
      `/session/${aSession.sessionId}/status`,
      aClient,
    );
    console.log(`A_CONTROL_STATUS=${JSON.stringify(status)}`);
    await phase('A_COMPLETED');
  };

  // --- Probe turns for the non-blocked sessions on the same daemon ---------
  // A probe session's creation moment is part of the matrix (preloaded vs
  // fresh), so it is created where each arm decides, never earlier.
  //
  // 日本語
  // --- 同じ daemon 上の、ブロックされていないセッションのプローブターン ---
  // プローブセッションを作る時点はマトリクスの一部（事前ロード済み vs 新規）なので、各 arm が決めた場所で作り、
  // それより早くは作らない。
  // 【補足】ProbeTurn はプローブ 1 ターンの観測結果: outcome（完了/停止）、各時刻（プロンプト送信、
  // hostedModelAttempt のコミット、応答の無いストア要求の開始、commitMessage のコミット）、止まったストア要求など。
  // `interface` は Java のインターフェースに似ているが、TypeScript ではオブジェクトの形（型）の宣言にも使う。
  interface ProbeTurn {
    outcome: 'completed' | 'wedged';
    promptId: string;
    promptAt: number;
    attemptAt: number;
    attemptHangingAt: number;
    hangingCommit: unknown;
    commitMessageAt: number;
    sessionId: string;
    clientId: string;
  }
  // 【補足】セッションを作り clientId を返す。失敗時は要求と応答を証拠ファイルに残す。
  // `(typeof config.sessions)[number]` は「config.sessions 配列の要素の型」を取り出す型演算。
  const createSession = async (
    entry: (typeof config.sessions)[number],
    toolProfile: string,
    captureBytes: number,
  ): Promise<string> => {
    const body: Record<string, unknown> = {
      sessionId: entry.sessionId,
      sessionScope: 'thread',
      managedSessionStore: connectionFor(entry.workspaceId),
      toolProfile,
      ...(captureBytes ? { captureBytes } : {}),
    };
    const response = await fetch(daemon.baseUrl + '/session', {
      method: 'POST',
      headers: { ...daemon.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (response.status !== 200) {
      await evidenceFile(
        `create-session-${entry.sessionId.slice(0, 8)}.txt`,
        `body=${JSON.stringify(body, null, 2)}\nstatus=${response.status}\nresponse=${text}`,
      );
      throw new Error(
        `create session ${entry.sessionId} -> ${response.status}: ${text}`,
      );
    }
    return (JSON.parse(text) as { clientId: string }).clientId;
  };
  async function driveProbeTurn(
    entry: (typeof config.sessions)[number],
    clientId: string,
    marker: string,
  ): Promise<ProbeTurn> {
    const turn: ProbeTurn = {
      outcome: 'completed',
      promptId: randomUUID(),
      promptAt: Date.now(),
      attemptAt: 0,
      attemptHangingAt: 0,
      hangingCommit: undefined,
      commitMessageAt: 0,
      sessionId: entry.sessionId,
      clientId,
    };
    const bBlocks = [{ type: 'text', text: `Session probe prompt ${marker}` }];
    const modelBefore = modelBAnsweredAt;
    await daemon.json(
      `/session/${entry.sessionId}/prompt`,
      clientId,
      {
        promptId: turn.promptId,
        prompt: bBlocks,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(bBlocks)).digest('hex')}`,
      },
      202,
    );
    // 【補足】最大 120 秒、250ms ごとに wire ログを見て状態を判定するループ:
    // - hostedModelAttempt コミットの成功、commitMessage コミット、15 秒以上応答の無いストア要求（hanging）を記録する。
    // - モデルがこのターンの間に応答していれば完了経路へ抜ける。
    // - attempt から 30 秒、または hanging から 45 秒経ってもモデルが呼ばれず、ターンがまだ実行中なら「停止（wedged）」と
    //   判定して返す。ターンが既に終わっていればループを抜け、下のトランスクリプト判定に任せる。
    const deadline = turn.promptAt + 120_000;
    while (Date.now() < deadline) {
      const rows = await readWire();
      const session = (row: WireRow) =>
        (row.url ?? '').includes(`/sessions/${entry.sessionId}/`) &&
        (row.at ?? 0) >= turn.promptAt - 500;
      const attempt = rows.find(
        (row) =>
          row.kind === 'store-end' &&
          row.operation === 'commit:hostedModelAttempt' &&
          session(row) &&
          row.status === 200,
      );
      const commitMessage = rows.find(
        (row) =>
          row.kind === 'store-end' &&
          row.operation === 'commit:commitMessage' &&
          session(row) &&
          row.status === 200,
      );
      const committed = new Set(
        rows
          .filter((row) => row.kind === 'store-end')
          .map((row) => row.requestId),
      );
      const hanging = rows.find(
        (row) =>
          row.kind === 'store-begin' &&
          session(row) &&
          !committed.has(row.requestId ?? -1) &&
          Date.now() - (row.at ?? 0) > 15_000,
      );
      if (attempt && !turn.attemptAt) {
        turn.attemptAt = attempt.at ?? 0;
        console.log(
          `PROBE_ATTEMPT_COMMITTED_AT=${turn.attemptAt} session=${entry.sessionId}`,
        );
      }
      if (hanging && !turn.attemptHangingAt) {
        turn.attemptHangingAt = hanging.at ?? 0;
        turn.hangingCommit = hanging;
        console.log(`PROBE_HANGING_STORE_REQUEST_AT=${turn.attemptHangingAt}`);
      }
      if (commitMessage && !turn.commitMessageAt)
        turn.commitMessageAt = commitMessage.at ?? 0;
      if (modelBAnsweredAt > modelBefore) {
        console.log(
          `PROBE_MODEL_CALLED_AFTER=${modelBAnsweredAt - turn.promptAt}ms attempt=${turn.attemptAt}`,
        );
        break;
      }
      if (
        (turn.attemptAt && Date.now() - turn.attemptAt > 30_000) ||
        (turn.attemptHangingAt && Date.now() - turn.attemptHangingAt > 45_000)
      ) {
        const active = (
          await daemon.json(`/session/${entry.sessionId}/status`, clientId)
        ).hasActivePrompt;
        if (active) {
          turn.outcome = 'wedged';
          return turn;
        }
        // The turn ended (completed or failed) before the threshold — fall
        // through to the transcript gate instead of inventing a wedge that a
        // dead turn cannot have.
        // （ターンは閾値より前に終わった（完了または失敗）— 終わったターンにはあり得ない停止をでっち上げず、
        // トランスクリプトによる判定に進む。）
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (
      turn.attemptAt === 0 &&
      turn.attemptHangingAt === 0 &&
      modelBAnsweredAt <= modelBefore
    )
      throw new Error(
        `Probe session never reached hostedModelAttempt within 120 s; daemon: ${daemon.output}`,
      );
    // 【補足】完了経路: ターン終了を待ち、トランスクリプトにこの promptId の完了イベントがちょうど 1 つあることを要求する。
    // 失敗したターンを「停止していない」と誤って記録しないため（hosted-relay-headers.test.ts の R3-18 の固定対象）。
    await waitUntil(
      async () =>
        !(await daemon.json(`/session/${entry.sessionId}/status`, clientId))
          .hasActivePrompt,
      120_000,
    );
    const transcript = await daemon.json(
      `/session/${entry.sessionId}/transcript?cursor=0&limit=256`,
      clientId,
    );
    const events = (
      transcript as { events: Array<{ type: string; promptId?: string }> }
    ).events;
    const complete = events.filter(
      (event) =>
        event.promptId === turn.promptId && event.type === 'turn_complete',
    );
    if (complete.length !== 1)
      throw new Error(
        `Probe turn ${turn.sessionId} ended without exactly one turn_complete for its promptId — it failed instead of completing, so it can never be journaled as not-wedged: ${JSON.stringify(events.slice(-40))}`,
      );
    console.log(
      `PROBE_TURN_COMPLETED session=${entry.sessionId} attemptAt=+${turn.attemptAt - turn.promptAt}ms commitMessageAt=+${turn.commitMessageAt - turn.promptAt}ms modelAt=+${modelBAnsweredAt - turn.promptAt}ms`,
    );
    return turn;
  }

  // 【補足】停止を確認したときの証拠採取と回復確認:
  // 1. SIGUSR2 で daemon に Node の診断レポートを書かせ、プローブと α の状態・wire ログを証拠ファイルに保存して
  //    B_WEDGED_CONFIRMED を通知する。
  // 2. Java 側が α のストア行を消去して clearedFile を作るのを待つ（最大 5 分）。
  // 3. 消去後にプローブのモデル呼び出しが進み、ターンが完了（完了イベントが 1 つ）することを確認して
  //    B_COMPLETED_AFTER_CLEAR / HOSTED_RECOVERY_WEDGE_OK を出す。
  async function wedgeEvidence(marker: string, turn: ProbeTurn) {
    console.log(
      `PROBE_WEDGED attemptAt=${turn.attemptAt} hangingAt=${turn.attemptHangingAt} now=${Date.now()} modelCallsOther=${modelCallsB}`,
    );
    process.kill(daemon.child!.pid!, 'SIGUSR2');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const statusProbe = await daemon.json(
      `/session/${turn.sessionId}/status`,
      turn.clientId,
    );
    const statusA = await daemon.json(
      `/session/${aSession.sessionId}/status`,
      aClient,
    );
    const rows = await readWire();
    await evidenceFile(
      'probe-wedged.txt',
      [
        `marker=${marker} session=${turn.sessionId} attemptAt=${turn.attemptAt} attemptHangingAt=${turn.attemptHangingAt} modelCallsA=${modelCallsA} modelCallsOther=${modelCallsB}`,
        `hangingCommit=${JSON.stringify(turn.hangingCommit, null, 2)}`,
        `statusA=${JSON.stringify(statusA)}`,
        `statusProbe=${JSON.stringify(statusProbe)}`,
        `daemonOutputTail=${daemon.output.slice(-2000)}`,
      ].join('\n'),
    );
    await evidenceFile(
      'wire-through-wedge.jsonl',
      rows.map((row) => JSON.stringify(row)).join('\n'),
    );
    await phase('B_WEDGED_CONFIRMED');

    // The Java side clears session α's store rows now.
    // （ここで Java 側が Session α のストア行を消去する。）
    await waitUntil(
      () =>
        access(config.clearedFile).then(
          () => true,
          () => false,
        ),
      300_000,
    );
    const clearedAt = Date.now();
    console.log(`CLEARED_OBSERVED_AT=${clearedAt}`);
    await waitUntil(
      () => Promise.resolve(modelBAnsweredAt > clearedAt),
      240_000,
    );
    console.log(
      `PROBE_MODEL_CALLED_AFTER_CLEAR=${modelBAnsweredAt - clearedAt}ms`,
    );
    await waitUntil(
      async () =>
        !(await daemon.json(`/session/${turn.sessionId}/status`, turn.clientId))
          .hasActivePrompt,
      240_000,
    );
    const transcript = await daemon.json(
      `/session/${turn.sessionId}/transcript?cursor=0&limit=256`,
      turn.clientId,
    );
    const events = (
      transcript as { events: Array<{ type: string; promptId?: string }> }
    ).events;
    const complete = events.filter(
      (event) =>
        event.promptId === turn.promptId && event.type === 'turn_complete',
    );
    if (complete.length !== 1)
      throw new Error(
        `Probe turn did not complete after clearing: ${JSON.stringify(events)}`,
      );
    await evidenceFile(
      'probe-recovered.txt',
      `modelBAnsweredAt=${modelBAnsweredAt} clearedAt=${clearedAt}\ntranscript terminal=${JSON.stringify(complete)}`,
    );
    await phase('B_COMPLETED_AFTER_CLEAR');
    console.log('HOSTED_RECOVERY_WEDGE_OK');
  }

  // --- background-publication acceptance arm (post-A1-fix witness) ---------
  // Three shell-profile sessions (created with captureBytes, so they own the
  // v3 publication lane): α background, μ monitor, σ foreground regression;
  // the Arm-3 δ1/δ2 refusal edges are driver-posted forged-digest replays of
  // the captured α/μ reserves, not sessions.
  //
  // 日本語
  // --- バックグラウンド公開の受け入れ arm（A1 修正後の証人） ---
  // シェル系プロファイルの 3 セッション（captureBytes 付きで作るので v3 公開レーンを持つ）: α はバックグラウンド、
  // μ は Monitor、σ はフォアグラウンドの回帰確認。Arm 3 の δ1/δ2 拒否境界は、セッションではなく、捕捉した α/μ の
  // reserve をドライバーが偽ダイジェストで再送するもの。
  // 【補足】HostedBackgroundPublicationGate.java から arm='publication' で起動される。
  if (config.arm === 'publication') {
    const evidence: string[] = [];
    const clients = new Map<string, string>();
    for (const session of config.sessions) {
      clients.set(
        session.sessionId,
        await createSession(session, session.toolProfile, 64 * 1024 * 1024),
      );
    }
    const promptFor = async (
      entry: (typeof config.sessions)[number],
      index: number,
    ) => {
      const blocks = [
        {
          type: 'text',
          text: `publication probe ${allMarkers[index]} ${randomUUID()}`,
        },
      ];
      await daemon.json(
        `/session/${entry.sessionId}/prompt`,
        clients.get(entry.sessionId)!,
        {
          promptId: randomUUID(),
          prompt: blocks,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(blocks)).digest('hex')}`,
        },
        202,
      );
    };
    // 【補足】reservesFor / closesFor: wire ログからそのセッションの grants:reserve / grants:close_not_started の応答を抽出。
    // statusOf: セッション状態の取得。waitTurnEndsBlocked: ターンが終わるまで待ってその状態を返す（期限切れは例外）。
    const reservesFor = (sessionId: string) =>
      readWire().then((rows) =>
        rows.filter(
          (row) =>
            row.kind === 'store-end' &&
            row.operation === 'grants:reserve' &&
            (row.url ?? '').includes(`/sessions/${sessionId}/`),
        ),
      );
    const closesFor = (sessionId: string) =>
      readWire().then((rows) =>
        rows.filter(
          (row) =>
            row.kind === 'store-end' &&
            row.operation === 'grants:close_not_started' &&
            (row.url ?? '').includes(`/sessions/${sessionId}/`),
        ),
      );
    const statusOf = (entry: (typeof config.sessions)[number]) =>
      daemon.json(
        `/session/${entry.sessionId}/status`,
        clients.get(entry.sessionId)!,
      );
    const waitTurnEndsBlocked = async (
      entry: (typeof config.sessions)[number],
      timeoutMs: number,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const status = await statusOf(entry);
        if (!status.hasActivePrompt) return status;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      throw new Error(
        `${entry.sessionId} turn still active after ${timeoutMs}ms: ${JSON.stringify(await statusOf(entry))}`,
      );
    };
    // Detached-family arm state at this slice, observed off-Linux (ephemeral
    // lane): the admitted family reserves (OPEN), dispatches, the worker
    // declines the start for lack of a cgroup v2 root (not_started), the
    // grant closes NOT_STARTED, and the recoverable sibling records commit
    // before the turn blocks. Pin exactly that; do not wait for a file the
    // never-started process cannot write.
    //
    // 日本語
    // この段階での detached ファミリー arm の状態（Linux 以外の ephemeral レーンで観測）: 受理済みファミリーが reserve し
    // （OPEN）、ディスパッチされ、ワーカーは cgroup v2 のルートが無いため開始を辞退し（not_started）、grant は NOT_STARTED で
    // close され、回復可能な兄弟レコードがコミットされてからターンがブロックする。まさにその状態を固定する。
    // 開始されなかったプロセスが書けるはずのないファイルを待ってはいけない。
    // 【補足】detachedArmOf() の手順: プロンプト送信 → reserve が OPEN で応答されるのを待つ → (forge 指定時) 捕捉した
    // reserve の argsDigest/requestDigest だけを偽造して同じ publicationId で再送し、400「reservation replay conflicts」で
    // 拒否されることを確認 → ターン終了を待ち、OPEN の reserve・200 の close・recovery-blocked を確認して証拠に追記する。
    const detachedArmOf = async (
      entry: (typeof config.sessions)[number],
      index: number,
      label: string,
      forge?: { family: string; argsDigest: string; requestDigest: string },
    ) => {
      await promptFor(entry, index);
      await waitUntil(async () => {
        const reserves = await reservesFor(entry.sessionId);
        return reserves.some(
          (row) =>
            row.status === 200 &&
            (row.responseSnippet ?? '').includes('"OPEN"'),
        );
      }, 120_000);
      if (forge) {
        // Arm 3 (refusal-edges-live) fires here: the turn's own reserve is
        // captured OPEN and not yet settled, so replaying the very same
        // publicationId with only its digests forged is refused at the
        // placement check — the store compares the replayed binding digest
        // against the persisted row before identity or payload validation.
        // （Arm 3（refusal-edges-live）はここで発火する: ターン自身の reserve は OPEN のまま捕捉され未確定なので、
        // 同じ publicationId のままダイジェストだけを偽造して再送すると、配置チェック（placement check）で拒否される —
        // ストアは、識別や内容の検証より前に、再送された binding ダイジェストを永続化済みの行と比較する。）
        const source = reserveBodies.get(entry.sessionId);
        const headers = reserveHeaders.get(entry.sessionId);
        if (!source || !headers)
          throw new Error(`No captured reserve for ${forge.family} forging`);
        const body = JSON.parse(source);
        body.binding.reference.argsDigest = forge.argsDigest;
        body.binding.requestDigest = forge.requestDigest;
        const response = await fetch(
          `${storeProxyUrl}/internal/managed-tool-publications/v1/sessions/${entry.sessionId}/grants?workspaceId=${entry.workspaceId}`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
          },
        );
        const text = await response.text();
        evidence.push(
          `edge ${forge.family} forged-digest replay on captured reserve -> ${response.status} ${text.slice(0, 240)}`,
        );
        if (
          response.status !== 400 ||
          !/reservation replay conflicts/i.test(text)
        )
          throw new Error(
            `${forge.family} forged-digest replay must refuse with 400 naming the reservation replay conflict, got ${response.status}: ${text.slice(0, 240)}`,
          );
      }
      const status = await waitTurnEndsBlocked(entry, 120_000);
      const reserves = await reservesFor(entry.sessionId);
      const closes = await closesFor(entry.sessionId);
      const mutations = (await readWire()).filter(
        (row) =>
          row.operation === 'commit:commitChildRunRecord' ||
          row.operation === 'commit:commitMonitorRecord',
      );
      const open = reserves.find(
        (row) =>
          row.status === 200 && (row.responseSnippet ?? '').includes('"OPEN"'),
      );
      const closure = closes.find((row) => row.status === 200);
      if (!open)
        throw new Error(
          `${label} reserve did not answer OPEN: ${JSON.stringify(reserves)}`,
        );
      if (!closure)
        throw new Error(
          `${label} grants close did not answer 200: ${JSON.stringify(closes)}`,
        );
      if (!status.hasActivePrompt && status.recoveryBlocked !== true)
        throw new Error(
          `${label} turn ended without the recovery-blocked state the not_started path reports at this slice: ${JSON.stringify(status)}`,
        );
      const stderr = daemon.output.match(/is recovery blocked: [^\n]*/g);
      evidence.push(
        `${label} reserve OPEN + close ${closure.status} + turn recovery-blocked=${status.recoveryBlocked} + childRecords=${mutations.length}`,
        `${label} blockCause=${JSON.stringify(stderr?.slice(-1) ?? [])}`,
        `${label} reserves=${JSON.stringify(reserves.map((row) => ({ status: row.status, snippet: (row.responseSnippet ?? '').slice(0, 160) })))}`,
        `${label} closes=${JSON.stringify(closes.map((row) => ({ status: row.status, snippet: (row.responseSnippet ?? '').slice(0, 160) })))}`,
      );
      return { status, reserves, closes };
    };

    // Arm 1 — background-reserve: admitted; off-Linux the ephemeral lane has
    // no cgroup root, so the start is declined not_started and the turn goes
    // recovery-blocked. Full detached-handle settlement after turn
    // completion stays the unlanded B1 arm — this arm pins OPEN + close +
    // the blocked state and names that dependency.
    // （Arm 1 — background-reserve: 受理される。Linux 以外では ephemeral レーンに cgroup ルートが無いので開始は
    // not_started で辞退され、ターンは recovery-blocked になる。ターン完了後の detached ハンドルの完全な確定は、
    // 未着手の B1 arm のまま — この arm は OPEN + close + ブロック状態を固定し、その依存関係を明記する。）
    const alpha = config.sessions[0];
    await detachedArmOf(alpha, 0, 'background', {
      family: 'shell',
      argsDigest: `sha256:${'f'.repeat(64)}`,
      requestDigest: `sha256:${'e'.repeat(64)}`,
    });
    evidence.push(
      'background settlement target after turn completion is the unlanded B1 arm; intermediate state pinned (OPEN + close NOT_STARTED + turn recovery-blocked, blockCause recorded above)',
    );

    // Arm 2 — monitor-reserve: admitted, same detached-family chain as the
    // background arm, pinned strict like its siblings. A refused admitted
    // Monitor reserve is a regression of the admission layers this witness
    // exists to pin, never a passing outcome the witness may journal green.
    // （Arm 2 — monitor-reserve: 受理される。background arm と同じ detached ファミリーの連鎖で、兄弟と同様に厳密に固定する。
    // 受理済み Monitor の reserve が拒否されたら、それはこの証人が固定するために存在する受理レイヤーの退行であり、
    // 証人が緑として記録してよい合格結果では決してない。）
    const mu = config.sessions[1];
    await detachedArmOf(mu, 1, 'monitor', {
      family: 'monitor',
      argsDigest: `sha256:${'d'.repeat(64)}`,
      requestDigest: `sha256:${'c'.repeat(64)}`,
    });

    // Arm 3 — refusal-edges-live: folded into the two detached arms above.
    // Pure shape-level negatives can't be emitted by the turn (it
    // normalizes them away) and the digest-bound protocol refuses forged
    // bytes at identification, so each family replays its captured OPEN
    // reserve with the same publicationId and only its
    // requestDigest/argsDigest forged, fired before the blocked settlement;
    // the 400 refusal reason must name the reservation replay conflict —
    // the placement check stops a mismatched binding digest before
    // identity or payload validation (unit fixtures cover the field-shape
    // refusals).
    // （Arm 3 — refusal-edges-live: 上の 2 つの detached arm に組み込まれている。形状レベルの純粋な否定例はターンが
    // 出せない（正規化で取り除かれる）し、ダイジェストに束縛されたプロトコルは偽造バイトを識別の段階で拒否する。
    // そこで各ファミリーは捕捉した OPEN の reserve を、同じ publicationId で requestDigest/argsDigest だけ偽造して、
    // ブロック確定の前に再送する。400 の拒否理由は reservation replay conflict を名指ししなければならない —
    // 配置チェックが、識別や内容の検証より前に、不一致の binding ダイジェストを止める（フィールド形状の拒否は単体テストの
    // fixture が担う）。）

    // Arm 4 — foreground reserve on the same v3 lane: off-Linux the worker
    // declines it just like the detached families (no cgroup root, no
    // capture publisher), so the turn closes NOT_STARTED and blocks; the
    // byte-level foreground regression is HostedWorkspaceToolTurnIT (v2
    // lane, G5), which runs the same harness against the foreground chain
    // unchanged.
    // （Arm 4 — 同じ v3 レーンでのフォアグラウンド reserve: Linux 以外ではワーカーが detached ファミリーと同様に辞退する
    // （cgroup ルートもキャプチャのパブリッシャーも無い）ので、ターンは NOT_STARTED で close されてブロックする。
    // バイト単位のフォアグラウンド回帰は HostedWorkspaceToolTurnIT（v2 レーン、G5）が担い、同じ harness を
    // 変更なしのフォアグラウンド連鎖に対して実行する。）
    const sigma = config.sessions[2];
    await detachedArmOf(sigma, 2, 'foreground-v3');
    evidence.push(
      'foreground reserve OPEN + close NOT_STARTED + turn recovery-blocked (ephemeral-lane decline, all shell-typed tools); end-to-end foreground regression held by HostedWorkspaceToolTurnIT (G5)',
    );

    await evidenceFile('publication-arms.txt', evidence.join('\n'));
    await phase('PUBLICATION_DONE');
    console.log('HOSTED_BACKGROUND_PUBLICATION_OK');
    console.log(evidence.join('\n'));
    // 【補足】以下は publication 以外の arm: direct（対照）/ bPreloaded（β 事前ロード）/ 既定（新規 β、必要なら γ）。
  } else if (direct) {
    await driveAControlTurn();
    const bClient = await createSession(
      bSession,
      config.bToolProfile || bSession.toolProfile,
      config.bCaptureBytes ?? 0,
    );
    const turn = await driveProbeTurn(bSession, bClient, bMarker);
    if (turn.outcome !== 'completed')
      throw new Error('Control session β did not complete.');
    await phase('CONTROL_B_COMPLETED');
    console.log('HOSTED_WEDGE_CONTROL_OK');
  } else if (config.bPreloaded) {
    // Overlap variant: β already lives on the daemon with a healthy first
    // turn when α goes recovery-blocked; its next turn is the A2 probe.
    // （重なり（overlap）版: α が recovery-blocked になる時点で、β は既に健全な最初のターンを済ませて daemon 上にいる。
    // β の次のターンが A2 のプローブになる。）
    console.log('B_PRELOADED_HEALTHY_TURN_FIRST');
    const bClient = await createSession(
      bSession,
      config.bToolProfile || bSession.toolProfile,
      config.bCaptureBytes ?? 0,
    );
    const before = await driveProbeTurn(bSession, bClient, bMarker);
    if (before.outcome !== 'completed')
      throw new Error('Preloaded session β first turn did not complete.');
    await driveAFault();
    const marker2 = `${bMarker}_SECOND`;
    const turn = await driveProbeTurn(bSession, bClient, marker2);
    if (turn.outcome === 'completed') {
      await evidenceFile(
        'b-not-wedged.txt',
        `preloaded B second turn completed: attemptAt=${turn.attemptAt} modelBAnsweredAt=${modelBAnsweredAt} commitMessageAt=${turn.commitMessageAt}`,
      );
      await phase('B_NOT_WEDGED');
      console.log('HOSTED_WEDGE_ABSENT');
    } else {
      await wedgeEvidence(marker2, turn);
    }
  } else {
    await driveAFault();
    const bClient = await createSession(
      bSession,
      config.bToolProfile || bSession.toolProfile,
      config.bCaptureBytes ?? 0,
    );
    const turnB = await driveProbeTurn(bSession, bClient, bMarker);
    if (turnB.outcome === 'wedged') {
      await wedgeEvidence(bMarker, turnB);
    } else {
      // The rig reproduced twice in fresh sessions; probe a second fresh
      // session on the same daemon as well.
      // （このリグは新規セッションで 2 回再現した。同じ daemon 上でもう 1 つ新規セッションをプローブする。）
      const cClient = await createSession(
        cSession,
        config.bToolProfile || cSession.toolProfile,
        config.bCaptureBytes ?? 0,
      );
      const turnC = await driveProbeTurn(cSession, cClient, cMarker);
      if (turnC.outcome === 'wedged') {
        await wedgeEvidence(cMarker, turnC);
      } else {
        await evidenceFile(
          'b-not-wedged.txt',
          [
            `fresh B first turn completed: attemptAt=+${turnB.attemptAt - turnB.promptAt}ms commitMessageAt=+${turnB.commitMessageAt - turnB.promptAt}ms modelBAnsweredAt=${modelBAnsweredAt}`,
            `fresh C first turn completed: attemptAt=+${turnC.attemptAt - turnC.promptAt}ms commitMessageAt=+${turnC.commitMessageAt - turnC.promptAt}ms`,
          ].join('\n'),
        );
        await phase('B_NOT_WEDGED');
        console.log('HOSTED_WEDGE_ABSENT');
      }
    }
  }
} catch (cause) {
  // 【補足】失敗時: daemon の出力末尾と一時ルートを調査用に残し、証拠ファイルと DRIVER_FAILURE の段階を書き、
  // 終了コードを 1 にする（例外を投げ直さず、finally で後片付けを確実に行う）。
  console.error('WEDGE_DRIVER_FAILURE', cause);
  console.error('daemon output tail:', daemon.output.slice(-4000));
  daemon.keepRoot = true;
  console.error(`daemon root kept for inspection: ${daemon.root}`);
  try {
    await evidenceFile(
      'driver-failure.txt',
      `${String(cause)}\n${daemon.output.slice(-4000)}\ndaemonRoot=${daemon.root}`,
    );
  } catch {
    // best effort
    // （ベストエフォート）
  }
  try {
    await phase('DRIVER_FAILURE');
  } catch {
    // best effort
    // （ベストエフォート）
  }
  process.exitCode = 1;
} finally {
  await daemon.close().catch(() => undefined);
  storeProxy.close();
  await model.close();
}
