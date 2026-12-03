// 【補足】このファイルの役割: channel-worker-supervisor.ts の単体テスト。
// `qwen serve` デーモンは、Telegram/Feishu 等のチャットボット連携（チャネル）を
// 「チャネルワーカー」という子プロセスで動かし、createChannelWorkerSupervisor() がその起動・監視・
// 再起動・停止を担う（呼び出し元は packages/cli/src/serve/run-qwen-serve.ts）。
// ここでは実プロセスを起動せず、FakeChild（EventEmitter ベースの偽子プロセス）を spawnWorker に注入し、
// child.emit('message', {...}) でワーカーからの IPC メッセージを、child.emit('exit', ...) で終了を再現する。
// 主な検証範囲:
//   1. 起動引数・環境変数（トークンを argv に載せない、秘密情報の除外、プロンプト認可トークン）
//   2. TLS 用 CA バンドル（NODE_EXTRA_CA_CERTS）のマージと不正 PEM 時のフォールバック
//   3. ready / heartbeat / 起動失敗レポート / 再起動ポリシー / 停止処理
//   4. webhook タスク・チャネル配信（delivery）・channel-loop MCP の IPC 中継
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import yargs from 'yargs/yargs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelWebhookTask } from '@qwen-code/channel-base';
import {
  ChannelWorkerStartupError,
  cleanupMintedWorkerCaBundleDirs,
  createChannelWorkerSupervisor,
  resolveWorkerCaCertPath,
  type ChannelWorkerChild,
} from './channel-worker-supervisor.js';
import * as pemCertificateBlocks from './pem-certificate-blocks.js';
import { isChannelWorkerPromptAuthorized } from './channel-worker-prompt-authorization.js';
import { CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS } from './channel-worker-env.js';
import { MAX_CHANNEL_STARTUP_FAILURES } from './channel-worker-startup-ipc.js';
import {
  CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
  MAX_CHANNEL_DELIVERIES_IN_FLIGHT,
  type ChannelDeliveryRequest,
} from '../runtime/channel-delivery-ipc.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// `tls.getCACertificates` arrives in Node 22.15, while engines still allow
// 22.0: there the loader oracle answers `legacy` and the inspection throws,
// so merge tests that drive the real oracle skip instead of failing.
// 日本語
// `tls.getCACertificates` は Node 22.15 で追加されたが、engines 指定は 22.0 も許容している。
// 22.0 ではローダー判定（loader oracle）が `legacy` を返し検査が例外になるため、
// 実際の判定を使うマージ系テストは失敗させずにスキップする。
// 【補足】it.skipIf(条件) は条件が true のときそのテストをスキップする vitest の API。
const loaderOracleTest = it.skipIf(typeof tls.getCACertificates !== 'function');

// 【補足】heartbeat（ワーカーの生存通知）タイムアウトをテスト用に「通知間隔 + 5ms」と極小にした値。
// フェイクタイマーで時間を進め、heartbeat 途絶による強制終了を短時間で検証するために使う。
const TEST_HEARTBEAT_TIMEOUT_MS = CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS + 5;

// 【補足】子プロセス（ChildProcess）の代役。EventEmitter を継承しているので
// emit('message' | 'exit' | 'error') でワーカー側の振る舞いを自由に再現できる。
// - kill(): 呼ばれたら killed=true にし、emitExitOnKill が true なら即座に 'exit' を発火する
//   （false にすると「kill しても終了しない（固まった）子プロセス」を再現できる）。
// - send(): デーモン → ワーカーへの IPC 送信。vi.fn() なので送信内容を後から検査できる。
// `implements ChannelWorkerChild` は Java と同様にインターフェースへの適合をコンパイル時に保証する。
class FakeChild extends EventEmitter implements ChannelWorkerChild {
  pid: number | undefined = 12345;
  killed = false;
  stdout?: EventEmitter;
  stderr?: EventEmitter;
  constructor(private readonly emitExitOnKill = true) {
    super();
  }

  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.killed = true;
    if (this.emitExitOnKill) {
      this.emit('exit', null, signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
    }
    return true;
  });
  send = vi.fn(
    (_message: unknown, _callback?: (err: Error | null) => void) => true,
  );
}

// 【補足】外部サービス（例: GitHub CI）からの webhook をチャネルへ流すタスクのサンプル。
const webhookTask: ChannelWebhookTask = {
  channelName: 'telegram',
  source: 'github-ci',
  eventType: 'check_failed',
  targetRef: 'default',
  title: 'CI failed',
  payload: { runId: 123 },
};

// 【補足】デーモンからワーカーへ依頼する「チャネルへのメッセージ配信」リクエストのサンプル。
const deliveryRequest: ChannelDeliveryRequest = {
  deliveryId: 'delivery-1',
  channelName: 'telegram',
  target: { type: 'chat', id: 'group-1' },
  text: 'inspection result',
};

/**
 * Real PEM material: the merge now validates its inputs the way Node's
 * certificate loader does, so placeholder text like `OP-CERT` no longer
 * exercises the merge path at all.
 *
 * 日本語
 * 実物の PEM 証明書データ。マージ処理が Node の証明書ローダーと同じ方法で入力を検証するようになったため、
 * `OP-CERT` のようなプレースホルダー文字列では、もはやマージ処理の経路そのものを通らない。
 * 【補足】OPERATOR_CA_PEM は運用者（operator）が NODE_EXTRA_CA_CERTS に設定した CA の想定。
 */
const OPERATOR_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDHjCCAgagAwIBAgIUMfJwZrF6DjLX1ypLgu2A4v/SwKEwDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRcXdlbiB0ZXN0IHJvb3QgQ0EwIBcNMjYwODE4MDk0NzE4
WhgPMjEyNjA3MjUwOTQ3MThaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDCCASIwDQYJ
KoZIhvcNAQEBBQADggEPADCCAQoCggEBAOff38zsoMq+oe2koKyZJ7aoGJC8CuAc
oYoLcJaWdp6yJaj5BpYeHAnQt8QCQZB86Fj1f3yuK6KwmGm3p49NrVJMl/T39CnK
ZAcIWATBw8mCWLFWlWhRgqrIQ5ka935m+z63gVhSQiCq2mNkAzm9I4UcbeAucSXn
Plk0Bc/CBUh5knrjxPEebicbCUaKteWnG3SBe5PjgP6DKZojd0VakmbrDhTW+yD4
9LRqURfzvQZghA7stqErp+WJREKAaJbNNUEhGvRSwucIsah6u7OAbYP1IRaYBGDm
nlxaYBETRg0/3Kzx4SnPUuyx3uR6YP9MNuSzK5udCf39+iWSFCC+AnMCAwEAAaNe
MFwwGgYDVR0RBBMwEYcEfwAAAYIJbG9jYWxob3N0MB0GA1UdDgQWBBSItY/bpVFx
QRATvUzvo+JRFVpuyjAfBgNVHSMEGDAWgBRfCBabaBn4orvntHRiDcBU8W3vEzAN
BgkqhkiG9w0BAQsFAAOCAQEAjIiKztoj9JtpKfP2qSYsTe+4nvCZ1ZT4PtmXQMVp
lyHI02iH+NSSY92/ZdvGn2jBMzAFpVgJFlI6aZOne/qHI5qMf1RW7BfHBXza7wF6
mdILIKRUYzm96o6IEuObE+QkSjRuA5OpLkObzGZLWfem0+fxnz0djbzeEBhHpP+b
VUUcl7r2wFb3+ClobIYS24Y+tWCl53XF+2YFNebECkA+19TivHPYgyywljyFNmzk
jCELOKOvOESV6kWBGUcrj8rcXoaF3BABInxZURGMRqWuivfYSjkGj65Trf2sVCXS
9mkiDfB/mYPvq3ODVYLvOjcxqPFsKaRA0Gw5Nm7WKGiOhg==
-----END CERTIFICATE-----
`;

// 【補足】デーモン自身が TLS で使う自己署名証明書（DAEMON_CERT_PEM）と秘密鍵（DAEMON_KEY_PEM）。
// ワーカーがデーモンへ https 接続するとき、この証明書を信頼させる必要がある。
const DAEMON_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUfuVC8Ulq3HIg+1tf36JrjAa6dr4wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MDYzMDAyMjIxOVoYDzIxMjYw
NjA2MDIyMjE5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCnEk5caJsr2ShJwi4bkAMr1/IzzueiUFbnnqs3XpaB
ANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2MVHoDMH3zx4V36VcXUaeR+/wZbFRN
94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATGJZkzmGT8+M5CqDCW4isHlpGvbn0T
SdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wTAOIM8e8HC1VTMw1OhXDAus6ro7z+
u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7kmYwT9J1Gyw9cQQj8vcipyLq6q3Hz
iMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIYshAYRsKNAgMBAAGjbzBtMB0GA1Ud
DgQWBBSM8bvfq77vXg5fsuhYGXsLuKjqxzAfBgNVHSMEGDAWgBSM8bvfq77vXg5f
suhYGXsLuKjqxzAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAGUBgaBYEO119e28j61PTijfhw7mV
Q8AxlUjlv+HHx+IAPR+E8w7jiS97oxvFSIkmbV+FAQOWwTE+oNvrL5qSFlG7cI60
wj+Jxwxr+/SShV5Jm7JlynAGxOvOZ1mfxzyGrlm5cg4hoRvcoWAtB/qtiIyFIz/s
fDAdZiFXRoTaZnpyPWA6iydf3mc0ZOastHib+mlFb+aedKz9by/f2Z1CY6RfckEj
20c9Mar85RYkVtVTIWNSwItASmQVBaoXsXK33y4C0P1NmPoYBzyPSXsOlmIZXui5
WYj2mrPe2DL5gCeNUxMhmzgv0bgoYiksHmdyNjRmO5AQlcdjX/7CHg0zEQ==
-----END CERTIFICATE-----
`;

const DAEMON_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCnEk5caJsr2ShJ
wi4bkAMr1/IzzueiUFbnnqs3XpaBANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2M
VHoDMH3zx4V36VcXUaeR+/wZbFRN94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATG
JZkzmGT8+M5CqDCW4isHlpGvbn0TSdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wT
AOIM8e8HC1VTMw1OhXDAus6ro7z+u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7k
mYwT9J1Gyw9cQQj8vcipyLq6q3HziMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIY
shAYRsKNAgMBAAECggEAQW/tG0qphEog+orAznDgnRqOtfYTScLX1w6RlzVIE60H
p3HPs/1B7HOHNyWxZtCPbxVI47NAAwfCbyVjSL6EhqgeQbI2N173GDmvKzH/7y3D
3GraM+L4tZOSw80KVTdpzqSObInk6IMuu4FceRX2cBLvjrIbne1l1yoFU8Yd3SCM
t8J46vMys7Rh4yR0iOl1hFeLYj8KolTdp6uNYTxaHMt363G7/TcJYRqjrLkpBpXJ
dJiP58a3WulvVKVHBjZYVmHLlkvla7LQ9tPRsk0gUQfzNpLzl6oBacrNrRv1F7Oe
keYqt+Kpy9HhZIHt57ahwKmjhjrfIUpyQadF/me0rQKBgQDVbLV6VngGjMSCPQOQ
VZcAMFZ+y1fgaHeVZwuFeRlCEHBDDmw5eWdUdUQNIRckpqf0IlU39aP/cLgjNZ0W
nmxfUwhdgEMam2aHZ/8eqrOl0HTa+F5PWz8NPLKsQ970vPb1XCsoEtDVXEsMqK+s
4h+zjRzy6lLy2cWvYZrDr/KwywKBgQDIZmitKO0MIJOWeqwI3MQvbBXCz9aEIG+3
0ISQreD/7Z/IEcwrMpDD+z1sOj9OUO2GFflECdhtqo416cv3uo8LLABxuzsYOgug
ZPgW9oPKVRLfqc43/n0JMtIvS+Na/7C/nCNwcZZZU91V+VG4+1rexINQybnCRbQw
cBZLcX8nBwKBgQDMdZhl2vChVbnsCwee/l/qjmROk/9bvLjTKCSheaH46Eaj9u03
IlcbUjwfV9QUCJReDYYWVf0GebXuBS64vIyVxbX93SJsGvPeRILjniT8dPd9zvKK
k5+TztJctaiiTWVJKUMu4NevjvtW5UNnHDnCiS1yiYltnbMEkTzyu1yEgQKBgAYk
pYbRX1rk0MFnJ0jqQ5VUkeIz7taEDAiterLYsbIGvcQrT3/vf+KSHBLqQjCLaIyY
tdhxGNJbzRo3/YmtjV8BTU4vOCOI+/xBvB0wF2AndXmnweuTgI+8oBbVE7YhanCl
P6zdvocke/97shailemISqI6XNhovJpThUtwwj4XAoGATwSvzX0VLRpoWwDl30oi
hxyfpb0iCzGik49j/oL+ZB5C8F8AdBpza8eTXJAeAVP7L5nvWffMgvcXs5sGMF7e
ARaOwZHpfsTw4Aq74yAWUKXumVGFXQpZMRj/QWgQEItTYF7rJVARIssv5miDbHvW
1Qm2tDpPnmCd1BedIYWCnHA=
-----END PRIVATE KEY-----
`;

// 【補足】createChannelWorkerSupervisor のメインのテスト群。
// 各テスト後にフェイクタイマーと vi.stubEnv で差し替えた環境変数を元に戻し、テスト間の干渉を防ぐ。
describe('createChannelWorkerSupervisor', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // `--insecure` のようなフラグ形式のチャネル名が、実際のワーカー側 CLI パーサー（yargs）で
  // オプションではなく「値」として解釈されることを確認する。
  // 【補足】`--channel=--insecure` の形で渡さないと、ワーカーが TLS 検証無効化フラグと誤解釈する恐れがある（引数インジェクション対策）。
  // spawnWorker に渡された argv の先頭 3 要素（エントリパス, 'channel', 'daemon-worker'）を除いて本物の daemonWorkerCommand で解析している。
  it('passes flag-shaped channel names through the real worker parser as values', async () => {
    const { daemonWorkerCommand } = await import(
      '../commands/channel/daemon-worker.js'
    );
    const child = new FakeChild();
    const spawnWorker = vi.fn((_execPath: string, _argv: string[]) => child);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      daemonToken: 'secret-token',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['--insecure'] },
      spawnWorker,
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: child.pid,
      channels: ['--insecure'],
    });
    await started;
    try {
      const handler = vi.fn();
      const parsed = await yargs(spawnWorker.mock.calls[0]![1].slice(3))
        .exitProcess(false)
        .command({ ...daemonWorkerCommand, command: '$0', handler })
        .parseAsync();
      expect(handler).toHaveBeenCalledOnce();
      expect(parsed['channel']).toEqual(['--insecure']);
      expect(parsed).not.toHaveProperty('insecure');
    } finally {
      await supervisor.stop();
    }
  });

  // ワーカーが ready を送る前でも、channel-loop MCP（チャネルセッション用の MCP サーバー）の登録要求を受け付ける。
  // 【補足】ワーカーは起動途中にセッションを作り MCP 登録を要求しうるため、ready 待ちで拒否すると取りこぼす。
  // 登録成功時はワーカーへ channel_loop_mcp_control_result（ok: true）が返信されることも確認する。
  it('accepts loop MCP registration before the worker ready signal', async () => {
    const child = new FakeChild();
    const registerChannelLoopMcp = vi.fn(async () => {});
    const unregisterChannelLoopMcp = vi.fn(async () => {});
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      registerChannelLoopMcp,
      unregisterChannelLoopMcp,
    });
    const started = supervisor.start();

    child.emit('message', {
      type: 'channel_loop_mcp_register',
      id: 'register-before-ready',
      sessionId: 'session-early',
    });

    await vi.waitFor(() =>
      expect(registerChannelLoopMcp).toHaveBeenCalledWith({
        sessionId: 'session-early',
        ownerId: expect.stringMatching(/^channel-worker:/),
        sendMessage: expect.any(Function),
      }),
    );
    await vi.waitFor(() =>
      expect(child.send).toHaveBeenCalledWith({
        type: 'channel_loop_mcp_control_result',
        id: 'register-before-ready',
        ok: true,
      }),
    );

    child.emit('message', {
      type: 'ready',
      channels: ['telegram'],
    });
    await started;
    await supervisor.stop();
  });

  // channel-loop MCP の通信が正しいセッション ID と対応付けられ、ワーカー終了時に登録解除されることを確認する。
  // 【補足】流れ: 1) ワーカーが register を送る → 2) デーモン側 registerChannelLoopMcp に sendMessage（逆方向送信関数）が渡る
  // → 3) それで JSON-RPC（tools/list）を送ると channel_loop_mcp_message としてワーカーへ転送される
  // → 4) ワーカーの channel_loop_mcp_result が同じ id で応答 Promise を解決する → 5) stop 時に unregister される。
  it('correlates exact-session loop MCP traffic and unregisters on exit', async () => {
    const child = new FakeChild();
    let reverseSender: ((payload: unknown) => Promise<unknown>) | undefined;
    let ownerId: string | undefined;
    const registerChannelLoopMcp = vi.fn(
      async (request: {
        sessionId: string;
        ownerId: string;
        sendMessage: (payload: unknown) => Promise<unknown>;
      }) => {
        ownerId = request.ownerId;
        reverseSender = request.sendMessage;
      },
    );
    const unregisterChannelLoopMcp = vi.fn(async () => {});
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      registerChannelLoopMcp,
      unregisterChannelLoopMcp,
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      channels: ['telegram'],
    });
    await started;

    child.emit('message', {
      type: 'channel_loop_mcp_register',
      id: 'register-1',
      sessionId: 'session-1',
    });
    await vi.waitFor(() => expect(registerChannelLoopMcp).toHaveBeenCalled());
    expect(registerChannelLoopMcp).toHaveBeenCalledWith({
      sessionId: 'session-1',
      ownerId: expect.stringMatching(/^channel-worker:/),
      sendMessage: expect.any(Function),
    });
    await vi.waitFor(() =>
      expect(child.send).toHaveBeenCalledWith({
        type: 'channel_loop_mcp_control_result',
        id: 'register-1',
        ok: true,
      }),
    );

    const response = reverseSender?.({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const request = child.send.mock.calls
      .map(([message]) => message)
      .find(
        (message) =>
          (message as { type?: string }).type === 'channel_loop_mcp_message',
      ) as { id: string; sessionId: string };
    expect(request.sessionId).toBe('session-1');
    child.emit('message', {
      type: 'channel_loop_mcp_result',
      id: request.id,
      ok: true,
      payload: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
    });
    await expect(response).resolves.toMatchObject({
      result: { tools: [] },
    });

    await supervisor.stop();
    await vi.waitFor(() =>
      expect(unregisterChannelLoopMcp).toHaveBeenCalledWith(
        'session-1',
        ownerId,
      ),
    );
  });

  // デーモン接続情報は環境変数で渡し、トークンを argv（ps コマンドで他ユーザーにも見える）に載せないことを確認する。
  // 【補足】あわせて次を検証している:
  //   - QWEN_SERVER_TOKEN やツールガード/ブローカー用トークンなどデーモン内部の秘密はワーカーに渡さない。
  //   - 一方、LLM の API キーやチャネルのボットトークン、プロキシ設定は、ワーカーが動くのに必要なので引き継ぐ。
  //   - 古い QWEN_DAEMON_TOKEN は上書きされ、正しい daemonToken が入る。
  //   - QWEN_CHANNEL_DAEMON_WORKER は単なる '1' ではなく、ワークスペースに紐づくプロンプト認可トークン。
  //     killAllSync() 後はその認可が失効する（終了したワーカーのトークンを使い回せない）。
  it('passes daemon connection details through env without putting token in argv', async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', 'serve-token');
    vi.stubEnv('QWEN_DAEMON_TOKEN', 'stale-daemon-token');
    vi.stubEnv('QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN', 'guard-secret');
    vi.stubEnv('QWEN_MANAGED_RUNTIME_BROKER_TOKEN', 'broker-secret');
    vi.stubEnv('OPENAI_API_KEY', 'openai-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-secret');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-secret');
    vi.stubEnv('GITHUB_TOKEN', 'github-secret');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'telegram-secret');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.com:8080');
    const child = new FakeChild();
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) => child,
    );
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      daemonToken: 'secret-token',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      workerBaseEnv: { ...process.env, CUSTOM: 'value' },
      spawnWorker,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 54321,
      channels: ['telegram', 'feishu'],
      requestedChannels: ['telegram', 'feishu'],
    });
    await started;

    expect(spawnWorker).toHaveBeenCalledWith(
      process.execPath,
      [
        '/repo/dist/index.js',
        'channel',
        'daemon-worker',
        '--channel=telegram',
        '--channel=feishu',
      ],
      expect.objectContaining({
        env: expect.objectContaining({
          QWEN_DAEMON_URL: 'http://127.0.0.1:4170',
          QWEN_DAEMON_TOKEN: 'secret-token',
          QWEN_DAEMON_WORKSPACE: '/workspace',
          QWEN_CODE_NO_RELAUNCH: 'true',
          QWEN_CODE_SERVE: '1',
          QWEN_CHANNEL_DAEMON_WORKER: expect.any(String),
        }),
        cwd: '/workspace',
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    const env = (spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv })
      .env;
    expect(env).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(env).not.toHaveProperty('QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN');
    expect(env).not.toHaveProperty('QWEN_MANAGED_RUNTIME_BROKER_TOKEN');
    expect(env).toHaveProperty('CUSTOM', 'value');
    expect(env).toHaveProperty('QWEN_DAEMON_TOKEN', 'secret-token');
    expect(env).toHaveProperty('OPENAI_API_KEY', 'openai-secret');
    expect(env).toHaveProperty('ANTHROPIC_API_KEY', 'anthropic-secret');
    expect(env).toHaveProperty('AWS_SECRET_ACCESS_KEY', 'aws-secret');
    expect(env).toHaveProperty('GITHUB_TOKEN', 'github-secret');
    expect(env).toHaveProperty('TELEGRAM_BOT_TOKEN', 'telegram-secret');
    expect(env).toHaveProperty('HTTPS_PROXY', 'http://proxy.example.com:8080');
    expect(env['QWEN_CHANNEL_DAEMON_WORKER']).not.toBe('1');
    const promptAuthorization = env['QWEN_CHANNEL_DAEMON_WORKER']!;
    expect(
      isChannelWorkerPromptAuthorized(promptAuthorization, '/workspace'),
    ).toBe(true);
    expect(isChannelWorkerPromptAuthorized(promptAuthorization, '/other')).toBe(
      false,
    );
    const argv = spawnWorker.mock.calls[0]![1];
    expect(argv).not.toContain('secret-token');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 54321,
      channels: ['telegram', 'feishu'],
      requestedChannels: ['telegram', 'feishu'],
    });
    supervisor.killAllSync();
    expect(
      isChannelWorkerPromptAuthorized(promptAuthorization, '/workspace'),
    ).toBe(false);
  });

  // デーモンが TLS（https）で待ち受けるとき、ワーカーにデーモン証明書を NODE_EXTRA_CA_CERTS として渡す。
  // 【補足】NODE_EXTRA_CA_CERTS は Node.js が標準の信頼済み CA に追加で読み込む証明書ファイルのパス。
  it('injects NODE_EXTRA_CA_CERTS when the daemon serves TLS', async () => {
    const child = new FakeChild();
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) => child,
    );
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'https://127.0.0.1:4170',
      tlsCaCertPath: '/certs/daemon.pem',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      workerBaseEnv: {},
      spawnWorker,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 54321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const env = (spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv })
      .env;
    expect(env['NODE_EXTRA_CA_CERTS']).toBe('/certs/daemon.pem');
  });

  // 運用者が既に NODE_EXTRA_CA_CERTS を設定している場合、上書きせず運用者 CA とデーモン証明書を
  // 1 つのバンドルファイルにマージして渡すことを確認する（上書きすると社内プロキシ等の CA が失われるため）。
  loaderOracleTest(
    'merges an operator-set NODE_EXTRA_CA_CERTS with the daemon cert',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-merge-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
      const child = new FakeChild();
      const spawnWorker = vi.fn(
        (_execPath: string, _argv: string[], _options: unknown) => child,
      );
      const supervisor = createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'https://127.0.0.1:4170',
        tlsCaCertPath: daemonCa,
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        workerBaseEnv: { NODE_EXTRA_CA_CERTS: operatorCa },
        spawnWorker,
      });

      const started = supervisor.start();
      child.emit('message', {
        type: 'ready',
        pid: 54321,
        channels: ['telegram'],
        requestedChannels: ['telegram'],
      });
      await started;

      const env = (spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv })
        .env;
      const combined = fs.readFileSync(env['NODE_EXTRA_CA_CERTS']!, 'utf8');
      // R2-5: exact text, not two `toContain`s — those survive a mutated
      // separator, and with real PEM inputs that mutant fuses
      // `-----END CERTIFICATE-----` onto the next `-----BEGIN CERTIFICATE-----`
      // and makes the whole bundle unparseable.
      // 日本語
      // R2-5: `toContain` を 2 回使うのではなく完全一致で比較する。`toContain` だと区切り文字を壊した
      // 変異（mutant）でも通ってしまい、実物の PEM ではその変異が `-----END CERTIFICATE-----` を
      // 次の `-----BEGIN CERTIFICATE-----` にくっつけてバンドル全体を解析不能にしてしまう。
      // 【補足】R2-5 等はレビュー指摘の番号と思われる【推測】。
      expect(combined).toBe(
        `${OPERATOR_CA_PEM.trimEnd()}\n${DAEMON_CERT_PEM.trimEnd()}\n`,
      );
      fs.rmSync(path.dirname(env['NODE_EXTRA_CA_CERTS']!), {
        recursive: true,
        force: true,
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 複数回ワーカーを起動しても、マージ済みバンドルは 1 つを使い回すことを確認する。
  it('reuses one merged bundle across worker spawns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-reuse-'));
    const operatorCa = path.join(dir, 'operator.pem');
    const daemonCa = path.join(dir, 'daemon.pem');
    fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) =>
        new FakeChild(),
    );
    const makeSupervisor = () =>
      createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'https://127.0.0.1:4170',
        tlsCaCertPath: daemonCa,
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        workerBaseEnv: { NODE_EXTRA_CA_CERTS: operatorCa },
        spawnWorker,
      });

    for (const supervisor of [makeSupervisor(), makeSupervisor()]) {
      const started = supervisor.start();
      const child = spawnWorker.mock.results.at(-1)!.value as FakeChild;
      child.emit('message', {
        type: 'ready',
        pid: 54321,
        channels: ['telegram'],
        requestedChannels: ['telegram'],
      });
      await started;
    }

    // Workers respawn on every restart; minting a fresh bundle directory per
    // spawn would leak one per restart for the daemon's whole lifetime.
    // 日本語
    // ワーカーは再起動のたびに起動し直される。起動ごとに新しいバンドル用ディレクトリを作ると、
    // デーモンが動いている間ずっと再起動 1 回につき 1 個ずつディレクトリがリーク（残留）してしまう。
    const paths = spawnWorker.mock.calls.map(
      (call) =>
        (call[2] as { env: NodeJS.ProcessEnv }).env['NODE_EXTRA_CA_CERTS'],
    );
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe(paths[1]);
    fs.rmSync(path.dirname(paths[0]!), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 運用者 CA ファイルが読めない（存在しない）場合は、マージせずデーモン証明書だけを使い、
  // process の 'warning' イベントで警告を出すことを確認する（ワーカーの接続自体は壊さない）。
  // 【補足】警告は process.emitWarning で非同期に発火するため、setImmediate で 1 ティック待ってから検査する。
  it('keeps the daemon cert when the operator CA cannot be merged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-fallback-'));
    const daemonCa = path.join(dir, 'daemon.pem');
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on('warning', onWarning);
    const child = new FakeChild();
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) => child,
    );
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'https://127.0.0.1:4170',
      tlsCaCertPath: daemonCa,
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      workerBaseEnv: {
        NODE_EXTRA_CA_CERTS: path.join(dir, 'missing-operator.pem'),
      },
      spawnWorker,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 54321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const env = (spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv })
      .env;
    expect(env['NODE_EXTRA_CA_CERTS']).toBe(daemonCa);
    await new Promise((resolve) => setImmediate(resolve));
    process.off('warning', onWarning);
    expect(
      warnings.some((message) => message.includes('missing-operator.pem')),
    ).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】運用者 CA とデーモン証明書のパスを指定してワーカーを 1 回起動し、spawn 時のオプション（env）を返すヘルパー。
  // 以降の「不正な運用者 CA」系テストで、最終的に NODE_EXTRA_CA_CERTS がどうなったかを調べるのに使う。
  async function startWorkerWithCaPaths(
    daemonCa: string,
    operatorCa: string,
  ): Promise<{ env: NodeJS.ProcessEnv }> {
    const child = new FakeChild();
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) => child,
    );
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'https://127.0.0.1:4170',
      tlsCaCertPath: daemonCa,
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      workerBaseEnv: { NODE_EXTRA_CA_CERTS: operatorCa },
      spawnWorker,
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 54321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    return spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
  }

  // 運用者 CA ファイルは読めるが、Node が読み込めない形（証明書が連結されて 1 行に融合）のとき、
  // デーモン証明書だけにフォールバックし、原因を示す警告を出す。
  loaderOracleTest(
    'keeps the daemon cert when the operator CA is readable but unloadable',
    async () => {
      // R2-11: `cat a.pem b.pem` with no trailing newline in a.pem fuses
      // `-----END CERTIFICATE----------BEGIN CERTIFICATE-----` onto one line.
      // Node's loader is all-or-nothing on that shape — it drops the WHOLE
      // bundle with `bad end line`, taking the daemon cert appended after it
      // down too, so every worker handshake fails while /health stays green.
      // The read succeeds, so the ENOENT fallback above never sees this.
      // 日本語
      // R2-11: 末尾に改行の無い a.pem を `cat a.pem b.pem` で連結すると、
      // `-----END CERTIFICATE----------BEGIN CERTIFICATE-----` が 1 行に融合する。
      // Node のローダーはこの形に対して全か無か（all-or-nothing）で、`bad end line` としてバンドル全体を捨てる。
      // そのため後ろに追加したデーモン証明書まで巻き添えになり、/health は正常なのにワーカーの
      // ハンドシェイクがすべて失敗する。読み込み自体は成功するので、上の ENOENT フォールバックでは検出できない。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-fused-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(
        operatorCa,
        `${OPERATOR_CA_PEM.trimEnd()}${OPERATOR_CA_PEM}`,
      );
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
      expect(fs.readFileSync(operatorCa, 'utf8')).toContain(
        '-----END CERTIFICATE----------BEGIN CERTIFICATE-----',
      );
      const warnings: string[] = [];
      const onWarning = (warning: Error) => warnings.push(warning.message);
      process.on('warning', onWarning);

      const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

      expect(env['NODE_EXTRA_CA_CERTS']).toBe(daemonCa);
      await new Promise((resolve) => setImmediate(resolve));
      process.off('warning', onWarning);
      expect(
        warnings.some(
          (message) =>
            message.includes(operatorCa) &&
            message.includes('no PEM certificate block Node can load'),
        ),
      ).toBe(true);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 運用者 CA のブロックが base64 としてデコードできない場合も、デーモン証明書だけにフォールバックする。
  it('keeps the daemon cert when an operator CA block does not decode', async () => {
    // R3-1(lax arm): the marker check validates block SHAPE only. A body made
    // of base64 *characters* that does not decode (one misplaced `=` in a
    // truncated or hand-edited cert) passed it, was merged ahead of the daemon
    // cert, and Node's loader then discarded the WHOLE bundle with `bad base64
    // decode` — measured on Node 22: the worker ends up trusting NEITHER the
    // operator CA nor the daemon cert, while /health stays green.
    // 日本語
    // R3-1（緩い側）: マーカー検査はブロックの「形」しか見ない。base64 の「文字」だけで構成されていても
    // デコードできない本文（切り詰めや手編集で `=` が 1 つ紛れ込んだ証明書）はその検査を通過し、
    // デーモン証明書の前にマージされ、Node のローダーが `bad base64 decode` でバンドル全体を捨てていた。
    // Node 22 で実測: ワーカーは運用者 CA もデーモン証明書も信頼できなくなり、しかも /health は正常のまま。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-badb64-'));
    const operatorCa = path.join(dir, 'operator.pem');
    const daemonCa = path.join(dir, 'daemon.pem');
    const lines = OPERATOR_CA_PEM.trimEnd().split('\n');
    const body = Math.floor(lines.length / 2);
    lines[body] = `${lines[body]!.slice(0, 10)}=${lines[body]!.slice(11)}`;
    const corrupted = `${lines.join('\n')}\n`;
    // Still matches the marker/alphabet shape — only decoding tells them apart.
    // 日本語: マーカー/文字種の形にはまだ一致している — 区別できるのはデコードしたときだけ。
    expect(corrupted).toMatch(
      /^-----BEGIN CERTIFICATE-----\n(?:[A-Za-z0-9+/=]+\n)+-----END CERTIFICATE-----\n$/,
    );
    fs.writeFileSync(operatorCa, corrupted);
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

    const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

    expect(env['NODE_EXTRA_CA_CERTS']).toBe(daemonCa);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 証明書の検査処理自体が失敗した場合も、デーモン証明書を使い続け、毎回警告を出し直すことを確認する。
  it('keeps the daemon cert and re-warns when certificate inspection fails', async () => {
    // R22-2: an oracle failure (spawn error, killed child, truncated answer)
    // used to collapse into "the loader takes nothing", so the merge stripped
    // the operator file while blaming its PEM format. The inspection failure
    // now carries its own fallback family — a read error that already warned
    // for the pair cannot silence it — and its warning blames no contents.
    // 日本語
    // R22-2: 判定処理（oracle）の失敗（子プロセス起動エラー、強制終了、応答の途切れ）は、以前は
    // 「ローダーは何も読み込まない」に集約されていたため、マージは運用者ファイルを除外しつつ
    // その PEM 形式のせいにしていた。現在は検査失敗が独自のフォールバック種別を持ち、
    // 同じペアについて既に警告済みの読み込みエラーがそれを黙らせることはない。また警告は内容のせいにしない。
    // 【補足】vi.spyOn で extractCertificateBlocks を差し替え、検査失敗（ExtraCaInspectionError）を強制的に発生させている。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-inspect-'));
    const operatorCa = path.join(dir, 'operator.pem');
    const daemonCa = path.join(dir, 'daemon.pem');
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on('warning', onWarning);
    const inspection = vi
      .spyOn(pemCertificateBlocks, 'extractCertificateBlocks')
      .mockImplementation(() => {
        throw new pemCertificateBlocks.ExtraCaInspectionError(
          'Inspecting NODE_EXTRA_CA_CERTS failed before its contents could be judged.',
        );
      });
    try {
      // The pair warns under the read-error family before the file exists...
      // 日本語: このペアは、ファイルが存在しない段階でまず読み込みエラー種別として警告される……
      expect(resolveWorkerCaCertPath(daemonCa, operatorCa)).toBe(daemonCa);
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      // ...and a later inspection failure still emits its own warning.
      // 日本語: ……その後の検査失敗でも、独自の警告がきちんと出る。
      expect(resolveWorkerCaCertPath(daemonCa, operatorCa)).toBe(daemonCa);
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        warnings.some(
          (message) =>
            message.includes(operatorCa) &&
            message.includes('failed before its contents could be judged'),
        ),
      ).toBe(true);
      // 【補足】検査失敗を「PEM 形式が悪い」という警告と取り違えていないこと（内容のせいにしない）も確認する。
      expect(
        warnings.some(
          (message) =>
            message.includes(operatorCa) &&
            message.includes('no PEM certificate block Node can load'),
        ),
      ).toBe(false);
    } finally {
      inspection.mockRestore();
      process.off('warning', onWarning);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // CRLF 改行（Windows 形式）の運用者 CA ファイルもマージされることを確認する。
  loaderOracleTest('merges a CRLF-terminated operator CA file', async () => {
    // R3-4: the CRLF normalization is the only thing keeping Windows-edited
    // and vendor-exported bundles out of the daemon-cert-only fallback —
    // Node's loader accepts CRLF PEM (measured: NODE_EXTRA_CA_CERTS with a
    // CRLF root handshakes authorized=true), so rejecting it would drop an
    // operator CA the loader would have taken.
    // 日本語
    // R3-4: CRLF の正規化こそが、Windows で編集されたりベンダーが出力したりしたバンドルを
    // 「デーモン証明書のみ」へのフォールバックから救っている唯一の処理である。Node のローダーは CRLF の PEM を
    // 受け付ける（実測: CRLF のルート証明書を NODE_EXTRA_CA_CERTS に入れてもハンドシェイクは authorized=true）ので、
    // これを拒否するとローダーなら受け入れたはずの運用者 CA を捨ててしまう。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-crlf-'));
    const operatorCa = path.join(dir, 'operator.pem');
    const daemonCa = path.join(dir, 'daemon.pem');
    fs.writeFileSync(operatorCa, OPERATOR_CA_PEM.replace(/\n/g, '\r\n'));
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

    const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

    const bundlePath = env['NODE_EXTRA_CA_CERTS']!;
    expect(bundlePath).not.toBe(daemonCa);
    // Normalized to LF on the way in, so the bundle is canonical PEM.
    // 日本語: 取り込み時に LF へ正規化されるので、バンドルは標準形（canonical）の PEM になる。
    expect(fs.readFileSync(bundlePath, 'utf8')).toBe(
      `${OPERATOR_CA_PEM.trimEnd()}\n${DAEMON_CERT_PEM.trimEnd()}\n`,
    );
    fs.rmSync(path.dirname(bundlePath), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 先頭に UTF-8 BOM（﻿）が付いた運用者 CA ファイルもマージされることを確認する。
  loaderOracleTest(
    'merges an operator CA file behind a UTF-8 BOM',
    async () => {
      // R3-1(strict arm): a corporate bundle saved by Windows tooling carries a
      // BOM. Node's loader reads it fine (measured), so rejecting it sent the
      // operator to edit a file that was never the problem.
      // 日本語
      // R3-1（厳しい側）: Windows のツールで保存された社内バンドルには BOM が付く。Node のローダーは
      // 問題なく読める（実測）ので、これを拒否すると、運用者に「そもそも問題ではなかったファイル」を編集させることになっていた。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-bom-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, `\uFEFF${OPERATOR_CA_PEM}`);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

      const bundlePath = env['NODE_EXTRA_CA_CERTS']!;
      expect(bundlePath).not.toBe(daemonCa);
      expect(fs.readFileSync(bundlePath, 'utf8')).toBe(
        `${OPERATOR_CA_PEM.trimEnd()}\n${DAEMON_CERT_PEM.trimEnd()}\n`,
      );
      fs.rmSync(path.dirname(bundlePath), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // マーカー行の末尾や本文行の先頭に空白がある運用者 CA ファイルもマージされることを確認する。
  loaderOracleTest(
    'merges an operator CA file with marker and body whitespace',
    async () => {
      // R3-1(strict arm): Node's loader also accepts trailing whitespace after a
      // marker line and leading whitespace on body lines (measured through a
      // real NODE_EXTRA_CA_CERTS handshake), so the line-anchored match must not
      // send either shape to the daemon-cert-only fallback.
      // 日本語
      // R3-1（厳しい側）: Node のローダーはマーカー行の後ろの空白や本文行の先頭の空白も受け付ける
      // （実際の NODE_EXTRA_CA_CERTS ハンドシェイクで実測）。そのため行頭/行末に固定したマッチで、
      // どちらの形も「デーモン証明書のみ」のフォールバックに送ってはならない。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-ws-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      const padded = OPERATOR_CA_PEM.split('\n')
        .map((line) =>
          line.startsWith('-----')
            ? `${line}  `
            : line === ''
              ? line
              : `  ${line}`,
        )
        .join('\n');
      fs.writeFileSync(operatorCa, padded);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

      const bundlePath = env['NODE_EXTRA_CA_CERTS']!;
      expect(bundlePath).not.toBe(daemonCa);
      expect(fs.readFileSync(bundlePath, 'utf8')).toBe(
        `${OPERATOR_CA_PEM.trimEnd()}\n${DAEMON_CERT_PEM.trimEnd()}\n`,
      );
      fs.rmSync(path.dirname(bundlePath), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 同じパスの組（デーモン証明書, 運用者 CA）については、ワーカー起動のたびではなく 1 回だけ警告する。
  it('warns once per path pair, not once per spawn', async () => {
    // R3-5: every fallback branch returns without caching and `launch()`
    // rebuilds the env on each 'initial'/'restart' spawn, while
    // `process.emitWarning` does not dedup identical text — so a crash-looping
    // worker appended one identical multi-line warning per restart, burying
    // the log stream the operator reads to diagnose the loop.
    // 日本語
    // R3-5: どのフォールバック分岐もキャッシュせずに return し、`launch()` は 'initial'/'restart' の起動ごとに
    // env を作り直す。一方 `process.emitWarning` は同一テキストの重複排除をしない。そのため
    // クラッシュループするワーカーは再起動ごとに同じ複数行の警告を追記し、運用者がループの原因を
    // 調べるために読むログを埋め尽くしていた。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-dedup-'));
    const operatorCa = path.join(dir, 'operator.pem');
    const daemonCa = path.join(dir, 'daemon.pem');
    fs.writeFileSync(
      operatorCa,
      `${OPERATOR_CA_PEM.trimEnd()}${OPERATOR_CA_PEM}`,
    );
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on('warning', onWarning);

    await startWorkerWithCaPaths(daemonCa, operatorCa);
    await startWorkerWithCaPaths(daemonCa, operatorCa);
    await startWorkerWithCaPaths(daemonCa, operatorCa);

    await new Promise((resolve) => setImmediate(resolve));
    process.off('warning', onWarning);
    expect(
      warnings.filter((message) => message.includes(operatorCa)),
    ).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // バンドルを何度作り直しても、process の 'exit' フック（終了時の後片付け）は 1 つしか登録しない。
  loaderOracleTest(
    'registers one exit hook however many times the bundle is rebuilt',
    async () => {
      // R4-1: a `process.once('exit')` per mint accumulated a listener, a
      // closure and an orphaned directory per rebuild — and the cache is
      // rebuilt on purpose (in-place rotation, tmp-cleaner aging), so a
      // long-lived daemon crossed Node's threshold and printed
      // `MaxListenersExceededWarning: Possible EventEmitter memory leak
      // detected` into the very log stream the fallback dedup keeps readable.
      // 日本語
      // R4-1: バンドル作成（mint）ごとに `process.once('exit')` を登録すると、作り直すたびにリスナー・クロージャ・
      // 孤立ディレクトリが 1 つずつ溜まっていた。しかもキャッシュは意図的に作り直される（その場でのローテーション、
      // tmp クリーナーによる削除）ので、長時間動くデーモンは Node の閾値を超え、
      // `MaxListenersExceededWarning: Possible EventEmitter memory leak detected` を、
      // フォールバックの重複排除で読みやすく保っているはずのログに出力してしまっていた。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-exit-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const before = process.listenerCount('exit');
      const bundlePaths: string[] = [];
      for (let round = 0; round < 5; round += 1) {
        // Rotate in place so every spawn misses the cache and rebuilds.
        // 日本語: その場で書き換え（ローテーション）て、毎回キャッシュを外して作り直させる。
        fs.writeFileSync(
          operatorCa,
          round % 2 === 0 ? DAEMON_CERT_PEM : OPERATOR_CA_PEM,
        );
        const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);
        bundlePaths.push(env['NODE_EXTRA_CA_CERTS']!);
      }

      expect(new Set(bundlePaths).size).toBe(5);
      expect(process.listenerCount('exit')).toBeLessThanOrEqual(before + 1);
      // Each rebuild also supersedes the previous bundle; holding those until
      // process exit leaks a directory per rotation.
      // 日本語
      // 作り直しのたびに前のバンドルは不要になる。それをプロセス終了まで残すと、ローテーション 1 回ごとに
      // ディレクトリが 1 つリークする。
      for (const superseded of bundlePaths.slice(0, -1)) {
        expect(fs.existsSync(path.dirname(superseded))).toBe(false);
      }

      fs.rmSync(path.dirname(bundlePaths.at(-1)!), {
        recursive: true,
        force: true,
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 同じパスの組でも、失敗の「種類」が変われば再度警告することを確認する。
  loaderOracleTest(
    'warns again when the SAME path pair fails a different way',
    async () => {
      // R4-5(a): keying the dedup on the paths alone meant the first reason was
      // the only one ever printed. An operator CA that is missing before a mount
      // appears and a DER export afterwards are different fixes, and the second
      // diagnosis was swallowed — sending the operator to fix mounts while the
      // real problem was the format.
      // 日本語
      // R4-5(a): パスだけをキーに重複排除すると、最初の理由しか表示されなかった。マウント前で運用者 CA が
      // 存在しない場合と、その後 DER 形式で出力されていた場合は直し方が違うのに、2 つ目の診断が握りつぶされ、
      // 本当の問題は形式なのに運用者にマウントを直させてしまっていた。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-family-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
      const warnings: string[] = [];
      const onWarning = (warning: Error) => warnings.push(warning.message);
      process.on('warning', onWarning);

      // (1) not there yet — read error.
      // 日本語: (1) まだ存在しない — 読み込みエラー。
      await startWorkerWithCaPaths(daemonCa, operatorCa);
      // (2) there, but nothing Node's loader can take from it.
      // 日本語: (2) 存在するが、Node のローダーが読み込めるものが何も無い。
      fs.writeFileSync(
        operatorCa,
        `${OPERATOR_CA_PEM.trimEnd()}${OPERATOR_CA_PEM}`,
      );
      await startWorkerWithCaPaths(daemonCa, operatorCa);
      // (3) same failure as (2): still deduped.
      // 日本語: (3) (2) と同じ失敗なので、引き続き重複排除される。
      await startWorkerWithCaPaths(daemonCa, operatorCa);

      await new Promise((resolve) => setImmediate(resolve));
      process.off('warning', onWarning);
      const mine = warnings.filter((message) => message.includes(operatorCa));
      expect(mine).toHaveLength(2);
      expect(mine[0]).toContain('ENOENT');
      expect(mine[1]).toContain('no PEM certificate block Node can load');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 一度マージに成功したペアが後で再び失敗したら、再度警告することを確認する。
  loaderOracleTest(
    'warns again when a pair that merged successfully fails later',
    async () => {
      // R4-5(b): the dedup Set was add-only, so a pair that once failed kept its
      // key forever. A genuinely NEW later failure of the same pair was then
      // swallowed and the workers restart-looped with no diagnostic at all.
      // 日本語
      // R4-5(b): 重複排除用の Set は追加のみ（削除しない）だったので、一度失敗したペアのキーが永遠に残っていた。
      // そのため同じペアの本当に「新しい」失敗が握りつぶされ、ワーカーは診断情報が一切無いまま再起動ループしていた。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-relapse-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
      const warnings: string[] = [];
      const onWarning = (warning: Error) => warnings.push(warning.message);
      process.on('warning', onWarning);

      fs.writeFileSync(
        operatorCa,
        `${OPERATOR_CA_PEM.trimEnd()}${OPERATOR_CA_PEM}`,
      );
      await startWorkerWithCaPaths(daemonCa, operatorCa);
      // Operator fixes the file; the merge works again.
      // 日本語: 運用者がファイルを直し、マージが再び成功する。
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      const merged = await startWorkerWithCaPaths(daemonCa, operatorCa);
      expect(merged.env['NODE_EXTRA_CA_CERTS']).not.toBe(daemonCa);
      // And breaks it again — new information, not a repeat.
      // 日本語: そしてまた壊す — これは繰り返しではなく新しい情報。
      fs.writeFileSync(
        operatorCa,
        `${OPERATOR_CA_PEM.trimEnd()}${OPERATOR_CA_PEM}`,
      );
      const relapsed = await startWorkerWithCaPaths(daemonCa, operatorCa);
      expect(relapsed.env['NODE_EXTRA_CA_CERTS']).toBe(daemonCa);

      await new Promise((resolve) => setImmediate(resolve));
      process.off('warning', onWarning);
      expect(
        warnings.filter((message) => message.includes(operatorCa)),
      ).toHaveLength(2);
      fs.rmSync(path.dirname(merged.env['NODE_EXTRA_CA_CERTS']!), {
        recursive: true,
        force: true,
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // フォールバック時の警告文が、マーカーだけでなく「デコードできること」や「DER は読まれない」ことにも言及するか確認する。
  loaderOracleTest(
    'names decoding and DER, not just markers, in the fallback warning',
    async () => {
      // R4-6: `extractCertificateBlocks` rejects for three reasons, and this
      // commit's X509 decode gate added the third without updating the message.
      // A CA corrupted by a misplaced `=` was told its markers must sit alone on
      // their lines — while they already did. After boot this is the ONLY
      // diagnostic the operator gets, so it has to name the same three the
      // boot-time check does.
      // 日本語
      // R4-6: `extractCertificateBlocks` が拒否する理由は 3 つあり、このコミットの X509 デコード検査で
      // 3 つ目が追加されたのに、メッセージは更新されていなかった。`=` の紛れ込みで壊れた CA に対し、
      // 「マーカーは単独の行に置くこと」と告げていた — すでにそうなっているのに。起動後はこれが運用者の得る
      // 唯一の診断なので、起動時チェックと同じ 3 つの理由を挙げなければならない。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-cause-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      const lines = OPERATOR_CA_PEM.trimEnd().split('\n');
      const body = Math.floor(lines.length / 2);
      lines[body] = `${lines[body]!.slice(0, 10)}=${lines[body]!.slice(11)}`;
      fs.writeFileSync(operatorCa, `${lines.join('\n')}\n`);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
      const warnings: string[] = [];
      const onWarning = (warning: Error) => warnings.push(warning.message);
      process.on('warning', onWarning);

      await startWorkerWithCaPaths(daemonCa, operatorCa);

      await new Promise((resolve) => setImmediate(resolve));
      process.off('warning', onWarning);
      const warning = warnings.find((message) => message.includes(operatorCa));
      expect(warning).toBeDefined();
      // Markers ARE already alone on their lines here, so blaming them alone
      // sends the operator to fix nothing.
      // 日本語
      // ここではマーカーはすでに単独の行にあるので、マーカーだけを原因に挙げると運用者は何も直せない。
      expect(warning).toContain('every block must decode');
      expect(warning).toContain('a DER file is never read at all');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 証明書と秘密鍵が 1 ファイルに入った運用者 PEM から、秘密鍵部分をバンドルにコピーしないことを確認する。
  loaderOracleTest(
    'leaves the private key of a combined operator PEM out of the bundle',
    async () => {
      // R2-13: boot validation parses the first block only, so a combined
      // cert+key PEM serves fine — and copying its key into a tmpdir bundle
      // NODE_EXTRA_CA_CERTS never reads leaves key material behind a SIGKILLed
      // daemon, where the `exit` cleanup cannot run.
      // 日本語
      // R2-13: 起動時の検証は最初のブロックしか解析しないので、証明書＋鍵を結合した PEM でも問題なく動く。
      // しかし NODE_EXTRA_CA_CERTS が決して読まない鍵を tmpdir のバンドルにコピーすると、
      // デーモンが SIGKILL された場合（`exit` の後片付けが動かない）に鍵素材がディスクに残ってしまう。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-combined-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, `${OPERATOR_CA_PEM}${DAEMON_KEY_PEM}`);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

      const bundlePath = env['NODE_EXTRA_CA_CERTS']!;
      expect(bundlePath).not.toBe(daemonCa);
      const bundle = fs.readFileSync(bundlePath, 'utf8');
      expect(bundle).not.toContain('PRIVATE KEY');
      expect(bundle).toBe(
        `${OPERATOR_CA_PEM.trimEnd()}\n${DAEMON_CERT_PEM.trimEnd()}\n`,
      );
      fs.rmSync(path.dirname(bundlePath), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 運用者 CA ファイルが同じパスのまま中身だけ差し替えられたら、バンドルを作り直すことを確認する。
  loaderOracleTest(
    'rebuilds the bundle after the operator CA is rotated in place',
    async () => {
      // R2-4(a): before this bundle existed a respawned worker read the
      // operator's file live, so a path-only cache turns an in-place rotation
      // into stale trust that lasts the daemon's whole lifetime.
      // 日本語
      // R2-4(a): このバンドルができる前は、再起動したワーカーは運用者のファイルをその場で読んでいた。
      // そのためパスだけでキャッシュすると、その場でのローテーションが、デーモンの寿命中ずっと続く
      // 「古い信頼情報」になってしまう。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-rotate-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const first = await startWorkerWithCaPaths(daemonCa, operatorCa);
      const firstPath = first.env['NODE_EXTRA_CA_CERTS']!;
      expect(fs.readFileSync(firstPath, 'utf8')).toContain(
        OPERATOR_CA_PEM.trimEnd(),
      );

      // Rotate to a different certificate under the same path.
      // 日本語: 同じパスのまま別の証明書に差し替える。
      fs.writeFileSync(operatorCa, DAEMON_CERT_PEM);
      const rotated = await startWorkerWithCaPaths(daemonCa, operatorCa);
      const rotatedPath = rotated.env['NODE_EXTRA_CA_CERTS']!;
      expect(fs.readFileSync(rotatedPath, 'utf8')).toBe(
        `${DAEMON_CERT_PEM.trimEnd()}\n${DAEMON_CERT_PEM.trimEnd()}\n`,
      );

      fs.rmSync(path.dirname(firstPath), { recursive: true, force: true });
      fs.rmSync(path.dirname(rotatedPath), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // デーモン証明書側に読み込めるブロックが無い場合も、デーモン証明書をそのまま使い、警告を出す。
  loaderOracleTest(
    'keeps the daemon cert when the DAEMON cert holds no loadable block',
    async () => {
      // R5-2: every other fallback test corrupts the OPERATOR CA, so the
      // `no-daemon-blocks` arm had no test at all — returning `existing`
      // instead of the daemon cert, dropping the warning, or filing it under
      // the `no-operator-blocks` family key (which also silently merges the
      // two families' dedup) all shipped green.
      //
      // R4-2: the arm is reachable, but NOT through the shape this test used to
      // use. `[block without its END line][complete block]` was measured again
      // on Node v22.23.0: the loader TAKES the truncated block (`authorized:
      // true`, no warning), so that file was never a `no-daemon-blocks` file —
      // the fixture was pinning this module's own divergence from the loader as
      // if it were the loader's behavior.
      //
      // A `TRUSTED CERTIFICATE` block is the real shape, and the same probe
      // settles both halves: `tls.createSecureContext` ACCEPTS it (the daemon
      // boots and serves), while the workers' `NODE_EXTRA_CA_CERTS` loader
      // takes nothing from it and says nothing — a handshake against a daemon
      // serving one fails DEPTH_ZERO_SELF_SIGNED_CERT with an empty stderr.
      // `openssl x509 -trustout` writes exactly this label.
      // 日本語
      // R5-2: 他のフォールバックのテストはすべて運用者 CA を壊すものなので、`no-daemon-blocks` の分岐には
      // テストが 1 つも無かった。`existing` をデーモン証明書の代わりに返す、警告を落とす、
      // `no-operator-blocks` のファミリーキーで記録する（2 つのファミリーの重複排除も黙って統合される）
      // — いずれの不具合もテストが通ったまま出荷されていた。
      //
      // R4-2: この分岐には到達可能だが、以前このテストが使っていた形では到達しない。
      // `[END 行の無いブロック][完全なブロック]` を Node v22.23.0 で再測定したところ、ローダーは切り詰められた
      // ブロックを受け入れる（`authorized: true`、警告なし）。つまりあのファイルは `no-daemon-blocks` ではなく、
      // フィクスチャはこのモジュール自身とローダーとのずれを、ローダーの挙動であるかのように固定していた。
      //
      // `TRUSTED CERTIFICATE` ブロックこそ本物の形で、同じ調査で両面が確定する: `tls.createSecureContext` は
      // それを受け入れる（デーモンは起動しサービスする）が、ワーカーの `NODE_EXTRA_CA_CERTS` ローダーは
      // そこから何も読み込まず何も言わない — それを提供するデーモンへのハンドシェイクは
      // DEPTH_ZERO_SELF_SIGNED_CERT で失敗し、stderr は空のまま。`openssl x509 -trustout` がまさにこのラベルを書き出す。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-nodaemon-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(
        daemonCa,
        DAEMON_CERT_PEM.replace(
          /CERTIFICATE-----/g,
          'TRUSTED CERTIFICATE-----',
        ),
      );
      const warnings: string[] = [];
      const onWarning = (warning: Error) => warnings.push(warning.message);
      process.on('warning', onWarning);

      const { env } = await startWorkerWithCaPaths(daemonCa, operatorCa);

      expect(env['NODE_EXTRA_CA_CERTS']).toBe(daemonCa);
      await new Promise((resolve) => setImmediate(resolve));
      process.off('warning', onWarning);
      expect(
        warnings.some((message) =>
          message.includes('no PEM certificate block to merge into'),
        ),
      ).toBe(true);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // 作成済みバンドルの登録簿（registry）が、ちょうど 1 つの process 'exit' フックから掃除されることを確認する。
  loaderOracleTest(
    'sweeps the minted registry from exactly one process exit hook',
    async () => {
      // R5-27/R5-5/R5-6: nothing in this suite observed process exit, so
      // deleting the whole `process.once('exit', …)` registration — a superset
      // of deleting the `clear()` inside it — left all 103 tests green while
      // every clean daemon exit orphaned a 0700 directory of cert material in
      // the shared tmpdir. The listener-count guard nearby bounds the hook from
      // ABOVE only, so it passes when the hook is gone entirely.
      // 日本語
      // R5-27/R5-5/R5-6: このスイートにはプロセス終了を観測するものが無かったため、
      // `process.once('exit', …)` の登録そのものを削除しても（その中の `clear()` の削除を包含する）103 件のテストが
      // すべて通り、デーモンが正常終了するたびに証明書素材の入った 0700 ディレクトリが共有 tmpdir に孤立していた。
      // 近くにあるリスナー数のガードは上限しか見ないので、フックが丸ごと無くなっても通ってしまう。
      // 【補足】ここでは process.listeners('exit') に cleanupMintedWorkerCaBundleDirs そのものが 1 つだけあることを下限も含めて検査している。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-exit-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const first = await startWorkerWithCaPaths(daemonCa, operatorCa);
      const firstBundle = first.env['NODE_EXTRA_CA_CERTS']!;
      expect(
        process
          .listeners('exit')
          .filter((listener) => listener === cleanupMintedWorkerCaBundleDirs),
      ).toHaveLength(1);

      // Rotate the operator CA in place so the next spawn rebuilds and
      // supersedes the first bundle. The registry must NOT grow: it held one
      // entry per rotation for the daemon's lifetime before the supersede
      // path deleted the old one.
      // 日本語
      // 運用者 CA をその場でローテーションし、次の起動で作り直して最初のバンドルを置き換えさせる。
      // 登録簿は増えてはならない: 置き換え時に古いものを削除するようになる前は、ローテーションごとに
      // 1 エントリずつ、デーモンの寿命中ずっと保持していた。
      fs.writeFileSync(operatorCa, DAEMON_CERT_PEM);
      const second = await startWorkerWithCaPaths(daemonCa, operatorCa);
      const secondBundle = second.env['NODE_EXTRA_CA_CERTS']!;
      expect(secondBundle).not.toBe(firstBundle);

      const swept = cleanupMintedWorkerCaBundleDirs();
      expect(swept).toContain(path.dirname(secondBundle));
      // The rebuild already dropped the superseded directory; leaving it here
      // is the once-per-rotation growth the delete exists to prevent.
      // 日本語
      // 作り直しの時点で置き換えられたディレクトリはすでに削除済み。ここに残っていたら、
      // その削除が防ぐべき「ローテーションごとの増加」そのものである。
      expect(swept).not.toContain(path.dirname(firstBundle));
      expect(fs.existsSync(path.dirname(secondBundle))).toBe(false);
      // The sweep resets the registry; without that, every later exit would
      // rmSync paths it already removed and the set would never shrink.
      // 日本語
      // 掃除は登録簿をリセットする。そうしないと以後の終了のたびに削除済みのパスを rmSync し続け、
      // 集合が永遠に縮まない。
      expect(cleanupMintedWorkerCaBundleDirs()).not.toContain(
        path.dirname(secondBundle),
      );

      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // バンドル作成（書き込み）に失敗しても、そのディレクトリが登録簿に残り、終了時の掃除で回収されることを確認する。
  loaderOracleTest(
    'keeps a failed mint in the registry, so the exit sweep still reclaims it',
    async () => {
      // R5-9's own regression test. The fix moved `mintedWorkerCaBundleDirs.add`
      // ahead of the bundle write so a throw there leaves a directory the exit
      // hook can still see; nothing pinned that, because forcing the write to
      // fail appeared to need `node:fs` mocked for the whole file, which would
      // change how the other tests here resolve fs.
      //
      // It does not. `vi.doMock` is NOT hoisted, so it binds only to the dynamic
      // import below: that one supervisor instance sees a throwing
      // `writeFileSync`, and every other test in this file keeps the real
      // `node:fs` it imported at module load. `vi.spyOn(fs, 'writeFileSync')` is
      // what cannot work — an ESM module namespace is not configurable.
      // 日本語
      // R5-9 自身の回帰テスト。修正では `mintedWorkerCaBundleDirs.add` をバンドル書き込みより前に移し、
      // そこで例外が出ても終了フックから見えるディレクトリが残るようにした。しかしそれを固定するテストは無かった。
      // 書き込みを失敗させるにはファイル全体で `node:fs` をモックする必要があるように見え、
      // それでは他のテストの fs の解決方法まで変わってしまうからだ。
      //
      // 実際はそうではない。`vi.doMock` は巻き上げ（hoist）されないので、下の動的 import にだけ効く:
      // その 1 つのスーパーバイザーインスタンスだけが例外を投げる `writeFileSync` を見て、このファイルの他のテストは
      // モジュール読み込み時に import した本物の `node:fs` を使い続ける。うまくいかないのは
      // `vi.spyOn(fs, 'writeFileSync')` の方で、ESM のモジュール名前空間は再定義不可（not configurable）だからだ。
      // 【補足】vi.resetModules() でモジュールキャッシュを捨ててから import し直すことで、モック版 fs を使う別インスタンスを得ている。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-enospc-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
      const mintedBefore = new Set(
        fs
          .readdirSync(os.tmpdir())
          .filter((e) => e.startsWith('qwen-worker-ca-')),
      );

      // 【補足】ENOSPC（ディスク容量不足）を ca-bundle.pem への書き込み時だけ発生させるモック版 node:fs を登録する。
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        const writeFileSync: typeof actual.writeFileSync = (file, ...rest) => {
          if (typeof file === 'string' && file.endsWith('ca-bundle.pem')) {
            const enospc: NodeJS.ErrnoException = new Error(
              'ENOSPC: no space left on device',
            );
            enospc.code = 'ENOSPC';
            throw enospc;
          }
          return actual.writeFileSync(file, ...rest);
        };
        return {
          ...actual,
          default: { ...actual, writeFileSync },
          writeFileSync,
        };
      });

      let sweep: () => string[];
      try {
        const module = await import('./channel-worker-supervisor.js');
        sweep = module.cleanupMintedWorkerCaBundleDirs;
        const child = new FakeChild();
        const spawnWorker = vi.fn(
          (_execPath: string, _argv: string[], _options: unknown) => child,
        );
        const supervisor = module.createChannelWorkerSupervisor({
          cliEntryPath: '/repo/dist/index.js',
          daemonUrl: 'https://127.0.0.1:4170',
          tlsCaCertPath: daemonCa,
          workspace: '/workspace',
          selection: { mode: 'names', names: ['telegram'] },
          workerBaseEnv: { NODE_EXTRA_CA_CERTS: operatorCa },
          spawnWorker,
        });
        const started = supervisor.start();
        child.emit('message', {
          type: 'ready',
          pid: 54321,
          channels: ['telegram'],
          requestedChannels: ['telegram'],
        });
        await started;

        // The merge threw, so workers fall back to the daemon cert alone —
        // degraded but serving, which is the existing read-error contract.
        // 日本語
        // マージが例外を投げたので、ワーカーはデーモン証明書のみにフォールバックする —
        // 機能は落ちるがサービスは続く。これは既存の「読み込みエラー時」の契約と同じ。
        const { env } = spawnWorker.mock.calls[0]![2] as {
          env: NodeJS.ProcessEnv;
        };
        expect(env['NODE_EXTRA_CA_CERTS']).toBe(daemonCa);
      } finally {
        vi.doUnmock('node:fs');
      }

      const minted = fs
        .readdirSync(os.tmpdir())
        .filter(
          (entry) =>
            entry.startsWith('qwen-worker-ca-') && !mintedBefore.has(entry),
        )
        .map((entry) => path.join(os.tmpdir(), entry));
      // The write failed after mkdtemp, so exactly one directory was minted and
      // it is still on disk — deliberately, per the fix: reclaiming it belongs
      // to the sweep, not to the failure path.
      // 日本語
      // 書き込みは mkdtemp の後で失敗したので、作成されたディレクトリはちょうど 1 つで、まだディスク上にある —
      // 修正の方針どおり意図的に。回収は失敗処理ではなく掃除（sweep）の役目。
      expect(minted).toHaveLength(1);

      // The assertion the fix is actually about. Registered AFTER the write, as
      // it was before, this directory is in no registry at all: the sweep below
      // returns without it and it survives on disk, one 0700 orphan per failing
      // respawn, holding nothing but reachable by nobody.
      // 日本語
      // 修正が本当に保証したいのはこのアサーション。以前のように書き込みの「後」に登録していたら、
      // このディレクトリはどの登録簿にも無く、下の掃除はそれを含まずに戻り、ディスクに残り続ける —
      // 失敗する再起動 1 回ごとに 0700 の孤立ディレクトリが 1 つ、中身は無いが誰も到達できない。
      const swept = sweep!();
      expect(swept).toContain(minted[0]);
      expect(fs.existsSync(minted[0]!)).toBe(false);

      vi.resetModules();
      fs.rmSync(minted[0]!, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // tmp クリーナーがバンドルを削除した後は、バンドルを作り直すことを確認する。
  loaderOracleTest(
    'rebuilds the bundle after a tmp cleaner removes it',
    async () => {
      // R2-4(b): systemd-tmpfiles-clean ages out /tmp. A path-only cache then
      // hands every future respawn a dead path — Node logs "Ignoring extra
      // certs … load failed" and the worker restart-loops until the daemon
      // itself restarts.
      // 日本語
      // R2-4(b): systemd-tmpfiles-clean は /tmp の古いファイルを削除する。パスだけでキャッシュしていると、
      // 以後のすべての再起動に存在しないパスを渡すことになり、Node は "Ignoring extra certs … load failed"
      // と出力し、デーモン自体が再起動するまでワーカーは再起動ループする。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-aged-'));
      const operatorCa = path.join(dir, 'operator.pem');
      const daemonCa = path.join(dir, 'daemon.pem');
      fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
      fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);

      const first = await startWorkerWithCaPaths(daemonCa, operatorCa);
      const firstPath = first.env['NODE_EXTRA_CA_CERTS']!;
      fs.rmSync(path.dirname(firstPath), { recursive: true, force: true });

      const respawned = await startWorkerWithCaPaths(daemonCa, operatorCa);
      const respawnedPath = respawned.env['NODE_EXTRA_CA_CERTS']!;
      expect(respawnedPath).not.toBe(firstPath);
      expect(fs.existsSync(respawnedPath)).toBe(true);

      fs.rmSync(path.dirname(respawnedPath), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  );

  // マージ済みバンドルは、予測可能な tmp パスではなく、ランダムな名前の非公開ディレクトリ（0700）に書き込む。
  // 【補足】予測可能なパスだと、他ユーザーが先にファイル/シンボリックリンクを置いて信頼する CA を差し替える攻撃が成り立つ。
  it('writes the merged bundle into a private directory, not a predictable tmp path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-private-'));
    const operatorCa = path.join(dir, 'operator.pem');
    const daemonCa = path.join(dir, 'daemon.pem');
    fs.writeFileSync(operatorCa, OPERATOR_CA_PEM);
    fs.writeFileSync(daemonCa, DAEMON_CERT_PEM);
    const child = new FakeChild();
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) => child,
    );
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'https://127.0.0.1:4170',
      tlsCaCertPath: daemonCa,
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      workerBaseEnv: { NODE_EXTRA_CA_CERTS: operatorCa },
      spawnWorker,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 54321,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const bundlePath = (
      spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }
    ).env['NODE_EXTRA_CA_CERTS']!;
    // A pre-planted path is only exploitable when it is predictable; the
    // bundle now lives in a 0700 mkdtemp directory with a random suffix.
    // 日本語
    // 事前に仕込まれたパスが悪用できるのは、そのパスが予測可能なときだけ。バンドルは現在、
    // ランダムな接尾辞を持つ 0700 の mkdtemp ディレクトリに置かれる。
    expect(bundlePath).not.toBe(
      path.join(os.tmpdir(), `qwen-worker-ca-${process.pid}.pem`),
    );
    const bundleDir = path.dirname(bundlePath);
    expect(path.dirname(bundleDir)).toBe(os.tmpdir());
    // Windows ignores mkdtempSync's mode and libuv synthesises st_mode from
    // file attributes (0o666 for a writable directory, structurally never
    // 0o700), so this POSIX assertion is guarded the way
    // observed-contact-store.test.ts guards the identical pair.
    // 日本語
    // Windows は mkdtempSync の mode を無視し、libuv はファイル属性から st_mode を合成する
    // （書き込み可能なディレクトリは 0o666 で、構造上 0o700 にはならない）。そのためこの POSIX 用アサーションは、
    // observed-contact-store.test.ts が同じ組を守っているのと同じ方法でガードしている。
    if (process.platform !== 'win32') {
      expect(fs.statSync(bundleDir).mode & 0o777).toBe(0o700);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  // ready より前に届いた ready 以外の IPC メッセージ（未知の type）は無視され、起動が妨げられないことを確認する。
  it('ignores non-ready IPC messages before the ready message', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', { type: 'not-ready' });
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      channels: ['telegram'],
    });
  });

  // ready より前に届いたチャネル起動失敗レポートを保存して ACK（受領確認）を返し、
  // 実行中のスナップショットには失敗チャネルを error として載せる。スナップショットはディープコピーで返ることも確認する。
  // 【補足】ディープコピーでないと、呼び出し側が返り値を書き換えたときにスーパーバイザー内部の状態まで壊れてしまう。
  it('stores and acknowledges startup failures before exposing a deep-copied running snapshot', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'telegram',
        phase: 'connect',
        code: 'ECONNREFUSED',
        message: 'connection refused',
      },
    });
    expect(child.send).toHaveBeenCalledWith(
      { type: 'channel_startup_report_ack' },
      expect.any(Function),
    );
    child.emit('message', {
      type: 'ready',
      channels: ['feishu'],
      requestedChannels: ['telegram', 'feishu'],
    });
    await started;

    const first = supervisor.snapshot();
    expect(first.adapters).toEqual([
      {
        name: 'telegram',
        state: 'error',
        error: 'connection refused',
      },
      { name: 'feishu', state: 'connected' },
    ]);
    expect(first.startupFailures).toEqual([
      {
        channel: 'telegram',
        phase: 'connect',
        code: 'ECONNREFUSED',
        message: 'connection refused',
      },
    ]);
    // 【補足】返されたスナップショットを書き換えても、次の snapshot() には影響しない（＝ディープコピー）ことを確かめている。
    first.startupFailures![0]!.message = 'mutated';
    expect(supervisor.snapshot().startupFailures![0]!.message).toBe(
      'connection refused',
    );
  });

  // ready 前にワーカーが終了しても、受け付け済みの起動失敗レポートを ChannelWorkerStartupError に保持し、
  // その中の秘密情報（デーモントークン・API キー・Bearer トークン）を <redacted> に伏せることを確認する。
  // 【補足】エラーは HTTP 応答やログに出るため、ワーカー由来の文字列をそのまま出すと秘密が漏れる。
  // エラー側には workspaceCwd が付き、snapshot 側にはそれを除いた同じ内容が入ることも検証している。
  it('retains accepted and redacted startup failures when the worker exits before ready', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      daemonToken: 'daemon-secret',
      workspace: '/trusted/workspace',
      workerBaseEnv: { PROVIDER_API_KEY: '\tprovider-secret' },
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'telegram-provider-secret',
        phase: 'connect',
        code: 'daemon-secret',
        message:
          'prefix \tprovider-secret Authorization: Bearer abcdef123456 failed',
      },
    });
    child.emit('exit', 1, null);

    const error = await started.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ChannelWorkerStartupError);
    expect(error).toMatchObject({
      startupFailures: [
        {
          workspaceCwd: '/trusted/workspace',
          channel: 'telegram-<redacted>',
          phase: 'connect',
          code: '<redacted>',
        },
      ],
    });
    expect(
      (error as ChannelWorkerStartupError).startupFailures[0]!.message,
    ).not.toContain('provider-secret');
    expect(
      (error as ChannelWorkerStartupError).startupFailures[0]!.message,
    ).not.toContain('abcdef123456');
    expect(supervisor.snapshot().startupFailures).toEqual(
      (error as ChannelWorkerStartupError).startupFailures.map(
        ({ workspaceCwd: _workspaceCwd, ...failure }) => failure,
      ),
    );
  });

  // 起動タイムアウト（startupTimeoutMs）で失敗した場合も、それまでに受け付けた起動失敗レポートを保持する。
  // 【補足】telegram が失敗した後 feishu がハングした、という状況の再現。失敗理由が消えると原因調査ができない。
  it('retains accepted startup failures across startup timeout', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      startupTimeoutMs: 1,
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'telegram',
        phase: 'connect',
        message: 'failed before feishu hung',
      },
    });

    const error = await started.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ChannelWorkerStartupError);
    expect(error).toMatchObject({
      startupFailures: [
        expect.objectContaining({ message: 'failed before feishu hung' }),
      ],
    });
    expect(supervisor.snapshot()).toMatchObject({
      state: 'failed',
      startupFailures: [
        expect.objectContaining({ message: 'failed before feishu hung' }),
      ],
    });
  });

  // 起動中の IPC プロトコル違反でワーカーを止めることを確認する。3 つのケースを順に検証:
  //   1. 不正な起動失敗レポート（channel が空文字）→ プロトコルエラーで reject し SIGTERM を送る。
  //   2. ACK の送信失敗（send のコールバックにエラー）→ 'acknowledgement failed' で reject、受付済みの失敗は保持。
  //   3. 失敗が 1 件も無いのに切り詰めマーカー（truncated）が来た → 'invalid truncation marker' で reject。
  // 【補足】ワーカーは信頼しきれない子プロセスなので、想定外のメッセージは黙って受け流さず起動失敗として扱う。
  it('terminates startup on malformed reports and acknowledgement failures', async () => {
    const malformedChild = new FakeChild();
    const malformedSupervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => malformedChild),
    });
    const malformedStart = malformedSupervisor.start();
    malformedChild.emit('message', {
      type: 'channel_startup_failure',
      failure: { channel: '', phase: 'connect', message: 'invalid' },
    });
    await expect(malformedStart).rejects.toThrow(
      'Channel worker startup IPC protocol error: invalid startup report.',
    );
    expect(malformedChild.kill).toHaveBeenCalledWith('SIGTERM');

    const ackChild = new FakeChild();
    // 【補足】mockImplementation で send の挙動を差し替え、IPC チャネルが閉じている状況を作る。
    ackChild.send.mockImplementation((_message, callback) => {
      callback?.(new Error('ipc closed'));
      return true;
    });
    const ackSupervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => ackChild),
    });
    const ackStart = ackSupervisor.start();
    ackChild.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'telegram',
        phase: 'connect',
        message: 'failed',
      },
    });
    const ackError = await ackStart.catch((value: unknown) => value);
    expect(ackError).toBeInstanceOf(ChannelWorkerStartupError);
    expect((ackError as Error).message).toContain('acknowledgement failed');
    expect(
      (ackError as ChannelWorkerStartupError).startupFailures,
    ).toHaveLength(1);

    const markerChild = new FakeChild();
    const markerSupervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => markerChild),
    });
    const markerStart = markerSupervisor.start();
    markerChild.emit('message', {
      type: 'channel_startup_failures_truncated',
    });
    await expect(markerStart).rejects.toThrow('invalid truncation marker');
  });

  // ready 前に子プロセスが 'error' イベントを出した場合も、受け付け済みの起動失敗を保持したまま reject する。
  it('retains an accepted failure when the child emits a pre-ready error', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'telegram',
        phase: 'connect',
        message: 'provider failed',
      },
    });
    child.emit('error', new Error('child IPC failed'));

    const error = await started.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ChannelWorkerStartupError);
    expect(error).toMatchObject({
      startupFailures: [
        expect.objectContaining({ message: 'provider failed' }),
      ],
    });
  });

  // 起動失敗レポートは上限（MAX_CHANNEL_STARTUP_FAILURES = 64 件）まで受け付け、その後の切り詰めマーカー 1 つも受け付ける。
  // 【補足】ワーカーが大量の失敗を送ってデーモンのメモリを圧迫しないよう件数を制限している。
  // send の呼び出し回数 = 64 件分の ACK + マーカー分の ACK 1 回。
  it('accepts exactly 64 failures followed by one truncation marker', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'all' },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    for (let index = 0; index < MAX_CHANNEL_STARTUP_FAILURES; index += 1) {
      child.emit('message', {
        type: 'channel_startup_failure',
        failure: {
          channel: `channel-${index}`,
          phase: 'connect',
          message: `failure-${index}`,
        },
      });
    }
    child.emit('message', { type: 'channel_startup_failures_truncated' });
    child.emit('message', {
      type: 'ready',
      channels: ['connected'],
    });
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      state: 'running',
      startupFailuresTruncated: true,
    });
    expect(supervisor.snapshot().startupFailures).toHaveLength(
      MAX_CHANNEL_STARTUP_FAILURES,
    );
    expect(child.send).toHaveBeenCalledTimes(MAX_CHANNEL_STARTUP_FAILURES + 1);
  });

  // 上限を超える 65 件目の失敗を、切り詰めマーカー無しで送ってきたらプロトコル違反として起動失敗にする。
  it('rejects a 65th startup failure without a truncation marker', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'all' },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    for (let index = 0; index < MAX_CHANNEL_STARTUP_FAILURES; index += 1) {
      child.emit('message', {
        type: 'channel_startup_failure',
        failure: {
          channel: `channel-${index}`,
          phase: 'connect',
          message: `failure-${index}`,
        },
      });
    }
    child.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'channel-overflow',
        phase: 'connect',
        message: 'overflow',
      },
    });

    const error = await started.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ChannelWorkerStartupError);
    expect((error as Error).message).toContain('too many startup failures.');
    expect((error as ChannelWorkerStartupError).startupFailures).toHaveLength(
      MAX_CHANNEL_STARTUP_FAILURES,
    );
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.send).toHaveBeenCalledTimes(MAX_CHANNEL_STARTUP_FAILURES);
  });

  // 新しい世代（stop 後の再 start）のワーカーが起動したら、前世代の起動失敗情報はスナップショットから消える。
  // 【補足】mockReturnValueOnce を連ねると、spawnWorker が 1 回目・2 回目で別の FakeChild を返す。
  it('clears startup failure details when a new generation starts', async () => {
    const firstChild = new FakeChild();
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      spawnWorker,
    });

    const firstStart = supervisor.start();
    firstChild.emit('message', {
      type: 'channel_startup_failure',
      failure: {
        channel: 'telegram',
        phase: 'connect',
        message: 'first generation failure',
      },
    });
    firstChild.emit('message', { type: 'ready', channels: ['feishu'] });
    await firstStart;
    await supervisor.stop();

    const secondStart = supervisor.start();
    secondChild.emit('message', {
      type: 'ready',
      channels: ['telegram', 'feishu'],
    });
    await secondStart;

    expect(supervisor.snapshot()).not.toHaveProperty('startupFailures');
    expect(supervisor.snapshot()).not.toHaveProperty(
      'startupFailuresTruncated',
    );
  });

  // ready 前にワーカーが終了したら start() は reject され、状態は failed、終了コードが記録される。
  it('rejects startup when the worker exits before ready', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('exit', 1, null);

    await expect(started).rejects.toThrow('Channel worker exited before ready');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      exitCode: 1,
    });
  });

  // spawnWorker（fork）自体が例外を投げた場合も failed 状態になり、再起動回数は 0 のまま。
  it('marks startup failed when spawning the worker throws', async () => {
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => {
        throw new Error('fork failed');
      }),
    });

    await expect(supervisor.start()).rejects.toThrow('fork failed');

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'fork failed',
      restartCount: 0,
    });
  });

  // heartbeat タイムアウトがワーカーの heartbeat 送信間隔以下だと、常にタイムアウトしてしまうので設定時点で拒否する。
  // 【補足】0 は heartbeat 監視の無効化を意味する（エラーメッセージ参照）。
  it('rejects heartbeat timeouts that cannot exceed the worker heartbeat interval', () => {
    expect(() =>
      createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        heartbeatTimeoutMs: CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS,
      }),
    ).toThrow(
      `heartbeatTimeoutMs (${CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS}) must exceed the worker heartbeat interval (${CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS}ms) or be 0 to disable.`,
    );
  });

  // 再起動の遅延（delaysMs）が空の再起動ポリシーは設定時点で拒否する。
  it('rejects restart policies without a restart delay', () => {
    expect(() =>
      createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [] },
      }),
    ).toThrow('restartPolicy.delaysMs must be non-empty.');
  });

  // ワーカーが期限内に ready にならなければ start() は reject され、ワーカーに SIGTERM を送る。
  it('rejects startup when the worker never becomes ready', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      startupTimeoutMs: 1,
      spawnWorker: vi.fn(() => child),
    });

    await expect(supervisor.start()).rejects.toThrow(
      'Channel worker did not become ready within 1ms.',
    );
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'Channel worker did not become ready within 1ms.',
      exitCode: null,
      signal: 'SIGTERM',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  // ready 前にすでに終了したワーカーに対して、stop() が改めてシグナルを送らないことを確認する。
  // 【補足】終了済みプロセスの PID は OS により別プロセスへ再利用されうるので、誤って無関係なプロセスを kill しないため。
  it('does not signal a worker that already failed before ready', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('exit', 1, null);
    await expect(started).rejects.toThrow('Channel worker exited before ready');

    await supervisor.stop();

    expect(child.kill).not.toHaveBeenCalled();
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
    });
  });

  // 'error' は出たが 'exit' がまだ観測されていないワーカーには、stop() で SIGTERM を送る（生きている可能性があるため）。
  it('still signals a worker that errors before an exit is observed', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('error', new Error('spawn error'));
    await expect(started).rejects.toThrow('spawn error');

    await supervisor.stop();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
    });
  });

  // ready 前のエラーメッセージを、スナップショットに保存する前に無害化（sanitize）することを確認する。
  // 【補足】改行・CR・ANSI エスケープ（\u001b）の除去（ログ偽装対策）、トークンや URL 内の認証情報の伏せ字化、
  // 512 文字への切り詰めを検証している。
  it('sanitizes the pre-ready error when the worker exits after an error', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'telegram-secret');
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      daemonToken: 'secret-token',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    const unsafeMessage =
      `spawn error secret-token https://proxy-user:telegram-secret@proxy.example:8080\n` +
      `fake log line\r${'\u001b'}[31m${'x'.repeat(600)}`;
    child.emit('error', new Error(unsafeMessage));
    child.emit('exit', 1, null);

    await expect(started).rejects.toThrow('spawn error');
    const snapshot = supervisor.snapshot();
    expect(snapshot).toMatchObject({
      enabled: true,
      state: 'failed',
      exitCode: null,
      signal: 'SIGTERM',
    });
    expect(snapshot.error).toContain('spawn error');
    expect(snapshot.error).not.toContain('\n');
    expect(snapshot.error).not.toContain('\r');
    expect(snapshot.error).not.toContain('\u001b');
    expect(snapshot.error).not.toContain('secret-token');
    expect(snapshot.error).not.toContain('telegram-secret');
    expect(snapshot.error).not.toContain('proxy-user');
    expect(snapshot.error).toContain('https://<redacted>@proxy.example:8080');
    expect(snapshot.error!.length).toBeLessThanOrEqual(512);
  });

  // pid が無い（spawn 失敗直後など）ワーカーでも、終了が観測されていなければ stop() で SIGTERM を送る。
  it('still signals a worker error without an observed exit when pid is absent', async () => {
    const child = new FakeChild();
    child.pid = undefined;
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('error', new Error('spawn ENOENT'));
    await expect(started).rejects.toThrow('spawn ENOENT');

    await supervisor.stop();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
    });
  });

  // 停止したワーカーが終了した後は、同じスーパーバイザーで新しいワーカーを起動できる。
  it('can start a new worker after a stopped worker exits', async () => {
    const firstChild = new FakeChild();
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
    });

    const firstStart = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
    });
    await firstStart;
    await supervisor.stop();

    const secondStart = supervisor.start();
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
    });
    await secondStart;

    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 22222,
    });
  });

  // stop() 時は SIGTERM を送ってから、ワーカーの webhook 処理を終わらせる猶予（drain window: 10 秒）を待ち、
  // それでも終了しなければ SIGKILL で強制終了することを確認する。
  // 【補足】vi.useFakeTimers() で時間を仮想化し、9,999ms 時点ではまだ SIGKILL されず、10,000ms で送られることを境界値で検証。
  // FakeChild(false) は kill されても 'exit' を出さない＝終了しないワーカー。
  it('waits for the worker webhook drain window before force killing on stop', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const stopped = supervisor.stop();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(9_999);
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');

    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    child.emit('exit', null, 'SIGKILL');
    await stopped;
  });

  // ready 後にワーカーが予期せず終了したら、onExit コールバックに exited 状態のスナップショットが通知される。
  it('notifies when a ready worker exits unexpectedly', async () => {
    const child = new FakeChild();
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onExit,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    child.emit('exit', 1, null);

    expect(onExit).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        state: 'exited',
        exitCode: 1,
        signal: null,
      }),
    );
  });

  // ワーカーが自然終了したら、そのワーカー用のプロンプト認可トークンは失効する。
  // 【補足】認可トークンはワーカーがデーモンにプロンプトを送る権限の証明。終了後も有効だと漏れたトークンが悪用されうる。
  it('revokes the worker prompt authorization when the worker exits naturally', async () => {
    const child = new FakeChild();
    const spawnWorker = vi.fn(
      (_execPath: string, _argv: string[], _options: unknown) => child,
    );
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
    });

    const started = supervisor.start();
    child.emit('message', { type: 'ready', channels: ['telegram'] });
    await started;

    const env = (spawnWorker.mock.calls[0]![2] as { env: NodeJS.ProcessEnv })
      .env;
    const promptAuthorization = env['QWEN_CHANNEL_DAEMON_WORKER']!;
    expect(
      isChannelWorkerPromptAuthorized(promptAuthorization, '/workspace'),
    ).toBe(true);

    child.emit('exit', 1, null);

    expect(
      isChannelWorkerPromptAuthorized(promptAuthorization, '/workspace'),
    ).toBe(false);
  });

  // spawn が例外を投げた場合も、発行済みのプロンプト認可トークンを失効させる。
  it('revokes the worker prompt authorization when spawn throws', async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(
        (_execPath: string, _argv: string[], options: unknown) => {
          capturedEnv = (options as { env: NodeJS.ProcessEnv }).env;
          throw new Error('spawn ENOENT');
        },
      ),
    });

    await expect(supervisor.start()).rejects.toThrow('spawn ENOENT');

    const promptAuthorization = capturedEnv?.['QWEN_CHANNEL_DAEMON_WORKER'];
    expect(promptAuthorization).toBeDefined();
    expect(
      isChannelWorkerPromptAuthorized(promptAuthorization!, '/workspace'),
    ).toBe(false);
  });

  // ready 後に予期せず終了したワーカーは、再起動ポリシーの範囲内（時間窓内で maxRestarts 回まで）なら自動で再起動される。
  // 【補足】流れ: 終了 → onExit に nextRestartAt（次の再起動予定時刻）付きで通知 → delaysMs[0]=10ms 後に再 spawn
  // → 新ワーカーの ready で onReady（restartCount: 1）。await Promise.resolve() はマイクロタスクを 1 回進めるため。
  it('restarts a ready worker after unexpected exit within budget', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const onReady = vi.fn();
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      onReady,
      onExit,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    firstChild.emit('exit', 1, null);

    expect(onExit).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'exited',
        pid: 11111,
        nextRestartAt: expect.any(String),
      }),
    );

    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(onReady).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'running',
        pid: 22222,
        restartCount: 1,
        requestedChannels: ['telegram'],
      }),
    );
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 22222,
      restartCount: 1,
      requestedChannels: ['telegram'],
    });
  });

  // 再起動のたびに遅延が delaysMs の順（10 → 50 → 100ms）に増えていく（段階的なバックオフ）ことを確認する。
  it('uses escalating restart delays from the restart policy', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild(false);
    const thirdChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild)
      .mockReturnValueOnce(thirdChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: {
        maxRestarts: 3,
        windowMs: 300_000,
        delaysMs: [10, 50, 100],
      },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);

    // 【補足】境界値の確認: 遅延 10ms の 1ms 手前（9ms）ではまだ再起動せず、10ms ちょうどで再 spawn される。
    await vi.advanceTimersByTimeAsync(9);
    expect(spawnWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawnWorker).toHaveBeenCalledTimes(2);
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();
    secondChild.emit('exit', 1, null);

    // 【補足】2 回目の再起動は delaysMs[1] = 50ms の遅延になる。
    await vi.advanceTimersByTimeAsync(49);
    expect(spawnWorker).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawnWorker).toHaveBeenCalledTimes(3);
    thirdChild.emit('message', {
      type: 'ready',
      pid: 33333,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 33333,
      restartCount: 2,
    });
  });

  // ready に到達する前の起動失敗は自動再起動しない（start() の呼び出し元にエラーとして返す）。
  // 【補足】設定ミス等で最初から起動できないワーカーを無限に再起動し続けないため。
  it('does not restart a pre-ready startup failure', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const spawnWorker = vi.fn(() => child);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    child.emit('exit', 1, null);

    await expect(started).rejects.toThrow('Channel worker exited before ready');
    await vi.advanceTimersByTimeAsync(100);

    expect(spawnWorker).toHaveBeenCalledTimes(1);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      restartCount: 0,
    });
  });

  // 再起動の予算（maxRestarts）を使い切ったら再起動をやめ、failed 状態と最後のエラーを記録する。
  it('stops restarting after restart budget is exhausted', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild(false);
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 1, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(100);

    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      restartCount: 1,
      error: expect.stringContaining(
        'Channel worker restart budget exhausted. Last error: Channel worker exited before ready',
      ),
    });
  });

  // 意図的な stop() → start() を行ったら、再起動予算はリセットされる。
  // 【補足】maxRestarts: 1 なので、リセットされなければ 2 回目の異常終了（thirdChild）後に再起動できず失敗するはず。
  it('resets restart budget after an intentional stop and start', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild();
    const thirdChild = new FakeChild(false);
    const fourthChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild)
      .mockReturnValueOnce(thirdChild)
      .mockReturnValueOnce(fourthChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 1, windowMs: 300_000, delaysMs: [10] },
    });

    const firstStart = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await firstStart;
    firstChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    await supervisor.stop();

    const secondStart = supervisor.start();
    thirdChild.emit('message', {
      type: 'ready',
      pid: 33333,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await secondStart;
    thirdChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);
    fourthChild.emit('message', {
      type: 'ready',
      pid: 44444,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(spawnWorker).toHaveBeenCalledTimes(4);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 44444,
    });
  });

  // 再起動で起動したワーカーが起動タイムアウトし、その後に exit した場合でも、onExit の二重通知や
  // 再起動の二重スケジュールが起きないことを確認する。
  // 【補足】タイムアウト処理と exit イベントの 2 経路が同じ終了を別々に処理すると、ワーカーが 2 つ起動する恐れがある。
  it('does not double-notify or reschedule when a restart launch times out then exits', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild(false);
    const thirdChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild)
      .mockReturnValueOnce(thirdChild);
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      startupTimeoutMs: 5,
      spawnWorker,
      onExit,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);

    await vi.advanceTimersByTimeAsync(5);
    expect(secondChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(onExit).toHaveBeenCalledTimes(1);

    secondChild.emit('exit', null, 'SIGTERM');
    expect(onExit).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10);
    thirdChild.emit('message', {
      type: 'ready',
      pid: 33333,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(onExit).toHaveBeenCalledTimes(2);
    expect(spawnWorker).toHaveBeenCalledTimes(3);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 33333,
      restartCount: 2,
    });
  });

  // 再起動中のワーカーが ready 前にエラーになり、SIGTERM → SIGKILL を送っても終了しない場合は、
  // 再起動せず failed のまま留まり、終了が確認できるまで start() も拒否する。
  // 【補足】終了が確認できないプロセスが残ったまま新しいワーカーを起動すると、同じボットが二重に動く恐れがあるため。
  it('does not restart when a pre-ready worker never exits after SIGKILL', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild(false);
    const thirdChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild)
      .mockReturnValueOnce(thirdChild);
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      onExit,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('error', new Error('ipc setup failed'));
    await Promise.resolve();

    expect(secondChild.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(secondChild.kill).toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onExit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'failed',
        error: 'ipc setup failed',
      }),
    );

    await vi.advanceTimersByTimeAsync(10);
    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'ipc setup failed',
    });
    await expect(supervisor.start()).rejects.toThrow(
      'Channel worker stop is not yet confirmed.',
    );
    expect(spawnWorker).toHaveBeenCalledTimes(2);
  });

  // 再起動時に spawn が例外を投げても、その失敗を状態に記録し、内部で次の再起動を予約する。
  // 【補足】mockImplementationOnce で 2 回目の spawn だけ例外を投げさせ、3 回目で回復させている。
  it('captures restart spawn failures and schedules the next restart internally', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const thirdChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockImplementationOnce(() => {
        throw new Error('fork failed');
      })
      .mockReturnValueOnce(thirdChild);
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      onExit,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);

    await vi.advanceTimersByTimeAsync(10);
    expect(onExit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'failed',
        error: 'fork failed',
        restartCount: 1,
        nextRestartAt: expect.any(String),
      }),
    );

    await vi.advanceTimersByTimeAsync(10);
    thirdChild.emit('message', {
      type: 'ready',
      pid: 33333,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(spawnWorker).toHaveBeenCalledTimes(3);
    expect(onExit).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 33333,
      restartCount: 2,
    });
  });

  // 再起動予算を使い切ったときのエラーメッセージに、最後の再起動失敗の理由（fork failed）が含まれる。
  it('keeps the last restart failure in the budget exhausted error', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const spawnWorker = vi.fn().mockReturnValueOnce(firstChild);
    spawnWorker.mockImplementationOnce(() => {
      throw new Error('fork failed');
    });
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      onExit,
      restartPolicy: { maxRestarts: 1, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);

    await vi.advanceTimersByTimeAsync(10);

    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(onExit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: 'failed',
        error:
          'Channel worker restart budget exhausted. Last error: fork failed',
        restartCount: 1,
      }),
    );
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'Channel worker restart budget exhausted. Last error: fork failed',
      restartCount: 1,
    });
  });

  // killAllSync()（デーモン終了時の同期的な強制停止）が、再起動 spawn 失敗で記録した状態を上書きしない。
  it('does not clobber restart spawn failure state on force shutdown', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const spawnWorker = vi.fn().mockReturnValueOnce(firstChild);
    spawnWorker.mockImplementationOnce(() => {
      throw new Error('fork failed');
    });
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);

    supervisor.killAllSync();

    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'fork failed',
    });
  });

  // 時間窓（windowMs）を過ぎた古い再起動は、再起動予算の数に入れない（スライディングウィンドウ方式）。
  // 【補足】windowMs: 50 / maxRestarts: 1。51ms 経過後の 2 回目の終了は「窓の外」なので再起動が許可される。
  it('does not count expired restart attempts against the restart budget', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild(false);
    const thirdChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild)
      .mockReturnValueOnce(thirdChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 1, windowMs: 50, delaysMs: [10] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(51);
    secondChild.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(10);
    thirdChild.emit('message', {
      type: 'ready',
      pid: 33333,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(spawnWorker).toHaveBeenCalledTimes(3);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 33333,
      restartCount: 2,
    });
  });

  // 再起動待ちの間に stop() されたら、予約済みの再起動はキャンセルされ、nextRestartAt も消える。
  it('cancels a pending restart when stopped', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [100] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);

    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(100);

    expect(spawnWorker).toHaveBeenCalledTimes(1);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
    });
    expect(supervisor.snapshot()).not.toHaveProperty('nextRestartAt');
  });

  // killAllSync() が再起動タイマーをキャンセルしたら、nextRestartAt（次回再起動予定時刻）もスナップショットから消える。
  it('clears a pending restart timestamp when force shutdown cancels the timer', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const spawnWorker = vi.fn().mockReturnValueOnce(firstChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [100] },
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('exit', 1, null);

    expect(supervisor.snapshot()).toHaveProperty('nextRestartAt');
    supervisor.killAllSync();

    expect(supervisor.snapshot()).not.toHaveProperty('nextRestartAt');
  });

  // ready 後に heartbeat が 1 回も届かなければ、ワーカーを SIGKILL して再起動する。
  // 【補足】プロセスは生きているがイベントループが固まった（ハングした）ワーカーを検出するための仕組み。
  // 終了時の onExit には staleHeartbeatAt が載り、再起動後のスナップショットからはそれらが消えることも確認する。
  it('restarts when no heartbeat arrives after ready', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      onExit,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
      heartbeatTimeoutMs: TEST_HEARTBEAT_TIMEOUT_MS,
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    await vi.advanceTimersByTimeAsync(TEST_HEARTBEAT_TIMEOUT_MS);
    firstChild.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(firstChild.kill).toHaveBeenCalledWith('SIGKILL');
    expect(onExit).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'exited',
        staleHeartbeatAt: expect.any(String),
      }),
    );
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 22222,
      restartCount: 1,
    });
    expect(supervisor.snapshot()).not.toHaveProperty('error');
    expect(supervisor.snapshot()).not.toHaveProperty('nextRestartAt');
    expect(supervisor.snapshot()).not.toHaveProperty('staleHeartbeatAt');
  });

  // 一度 heartbeat が届いても、その後途絶えて期限切れ（stale）になれば SIGKILL して再起動する。
  it('restarts when heartbeat becomes stale after ready', async () => {
    vi.useFakeTimers();
    const firstChild = new FakeChild(false);
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker,
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
      heartbeatTimeoutMs: TEST_HEARTBEAT_TIMEOUT_MS,
    });

    const started = supervisor.start();
    firstChild.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    firstChild.emit('message', {
      type: 'heartbeat',
      pid: 11111,
      at: new Date().toISOString(),
    });

    await vi.advanceTimersByTimeAsync(TEST_HEARTBEAT_TIMEOUT_MS);
    firstChild.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(10);
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await Promise.resolve();

    expect(firstChild.kill).toHaveBeenCalledWith('SIGKILL');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 22222,
      restartCount: 1,
    });
    expect(supervisor.snapshot()).not.toHaveProperty('lastHeartbeatAt');
  });

  // pid が一致しない heartbeat は無視し、期限切れ検出のタイマーも延長（再設定）しない。
  // 【補足】別プロセス（古いワーカー等）由来の heartbeat で、固まった現ワーカーが生きているように見えるのを防ぐ。
  it('ignores heartbeats from a mismatched pid without rearming stale detection', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      heartbeatTimeoutMs: TEST_HEARTBEAT_TIMEOUT_MS,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;
    await vi.advanceTimersByTimeAsync(TEST_HEARTBEAT_TIMEOUT_MS - 1);

    child.emit('message', {
      type: 'heartbeat',
      pid: 22222,
      at: '2026-07-01T00:00:00.000Z',
    });

    expect(supervisor.snapshot()).not.toHaveProperty('lastHeartbeatAt');
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  // onReady コールバックが例外を投げても、ワーカーは running のまま、heartbeat 監視も有効なまま動き続ける。
  // 【補足】呼び出し側の処理（例: pidfile の書き込み）の失敗で、正常なワーカーを巻き添えにしないため。
  it('keeps the worker running and heartbeat-armed when onReady throws', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onReady: () => {
        throw new Error('pidfile write failed');
      },
      heartbeatTimeoutMs: TEST_HEARTBEAT_TIMEOUT_MS,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 11111,
    });
    await vi.advanceTimersByTimeAsync(TEST_HEARTBEAT_TIMEOUT_MS);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  // 意図的に stop() したら、heartbeat の期限切れ検出をキャンセルする（停止中のワーカーを SIGKILL しない）。
  it('cancels stale heartbeat detection when stopped intentionally', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      restartPolicy: { maxRestarts: 3, windowMs: 300_000, delaysMs: [10] },
      heartbeatTimeoutMs: TEST_HEARTBEAT_TIMEOUT_MS,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 11111,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(TEST_HEARTBEAT_TIMEOUT_MS);

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
    });
  });

  // ワーカーの stdout/stderr を行単位でデーモンのログ（onLog）に転送する際、秘密情報を伏せ字にすることを確認する。
  // 【補足】検証している観点:
  //   - デーモントークン・環境変数中の秘密（*_TOKEN, *_PASSWORD, *_AUTH 等）の値を <redacted> に置換する。
  //   - ゼロ幅スペース（​）や ANSI エスケープで分割されたトークンも検出する（伏せ字回避への対策）。
  //   - 行がチャンク（data イベント）をまたいで届いても行として組み立ててから判定する。
  //   - AUTH_ENABLED=true や XDG_SESSION_TYPE=wayland のような秘密でない値は伏せない（誤検知の防止）。
  //   - プロキシ URL の user:password 部分を伏せる。
  it('forwards worker stdout and stderr lines with secrets redacted', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'telegram-secret');
    vi.stubEnv('REDIS_PASSWORD', 'redis-secret');
    vi.stubEnv('BASIC_AUTH', 'basic-auth-secret');
    vi.stubEnv('AUTH_ENABLED', 'true');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy-user:p@ssword@proxy.example:8080');
    const esc = String.fromCharCode(0x1b);
    const child = new FakeChild();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      daemonToken: 'secret-token',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.stderr.emit('data', Buffer.from('failed with secret-token\n'));
    child.stderr.emit('data', Buffer.from('split secret-to\u200bken\n'));
    child.stderr.emit('data', Buffer.from(`ansi secret-${esc}[31mtoken\n`));
    child.stdout.emit('data', Buffer.from('adapter token telegram-secret'));
    child.stdout.emit('data', Buffer.from('\nredis redis-secret\n'));
    child.stdout.emit('data', Buffer.from('auth basic-auth-secret\n'));
    child.stdout.emit(
      'data',
      Buffer.from('benign true wayland authenticated user\n'),
    );
    child.stdout.emit('end');
    child.stderr.emit(
      'data',
      Buffer.from('proxy http://proxy-user:p@ssword@proxy.example:8080/path\n'),
    );
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'failed with <redacted>',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'split <redacted>',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'ansi <redacted>',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stdout',
      line: 'adapter token <redacted>',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stdout',
      line: 'redis <redacted>',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stdout',
      line: 'auth <redacted>',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stdout',
      line: 'benign true wayland authenticated user',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'proxy http://<redacted>@proxy.example:8080/path',
    });
    expect(
      onLog.mock.calls.flatMap((call) => call[0].line).join('\n'),
    ).not.toContain('ssword');
  });

  // Buffer ではなく Uint8Array で届いたログチャンクもデコードし、行の区切りを保つ。
  // 【補足】タブ文字は空白に置換されることも期待値から分かる（ログ表示の崩れ防止）。
  it('decodes Uint8Array worker log chunks and preserves separation', async () => {
    const child = new FakeChild();
    child.stdout = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.stdout.emit(
      'data',
      new Uint8Array(Buffer.from('\tat stack frame\nmetric\tvalue\t42\n')),
    );
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(onLog).toHaveBeenCalledWith({
      stream: 'stdout',
      line: ' at stack frame',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stdout',
      line: 'metric value 42',
    });
  });

  // CRLF 区切りのログ行を、末尾の \r を取り除いて転送する。
  it('forwards CRLF-delimited worker log lines without trailing carriage returns', async () => {
    const child = new FakeChild();
    child.stderr = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.stderr.emit('data', Buffer.from('line one\r\nline two\r\n'));
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(onLog).toHaveBeenNthCalledWith(1, {
      stream: 'stderr',
      line: 'line one',
    });
    expect(onLog).toHaveBeenNthCalledWith(2, {
      stream: 'stderr',
      line: 'line two',
    });
  });

  // 改行が来ないまま巨大化したログバッファは、改行を待たず 4096 文字で切って出力し、残り（tail）は次の改行まで捨てる。
  // 【補足】改行を出さないワーカーがデーモンのメモリを食い尽くすのを防ぐための上限。
  it('flushes oversized worker log buffers without waiting for a newline', async () => {
    const child = new FakeChild();
    child.stderr = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.stderr.emit('data', Buffer.from('x'.repeat(70_000)));
    child.stderr.emit('data', Buffer.from('discarded oversized tail'));
    child.stderr.emit('data', Buffer.from('still oversized tail'));
    child.stderr.emit('data', Buffer.from('\nnext line\n'));
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const firstLog = onLog.mock.calls[0]?.[0];
    expect(firstLog).toMatchObject({ stream: 'stderr' });
    expect(firstLog?.line).toHaveLength(4096);
    expect(onLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ line: 'discarded oversized tail' }),
    );
    expect(onLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ line: 'still oversized tail' }),
    );
    expect(onLog).toHaveBeenCalledTimes(2);
    expect(onLog).toHaveBeenLastCalledWith({
      stream: 'stderr',
      line: 'next line',
    });
  });

  // 巨大な行の残りを捨てる処理は有限で、次の改行以降は通常どおりログ転送を再開する。
  it('resumes worker log forwarding after bounded oversized tail discard', async () => {
    const child = new FakeChild();
    child.stderr = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.stderr.emit('data', Buffer.from('x'.repeat(70_000)));
    child.stderr.emit('data', Buffer.from('discarded tail'.repeat(6000)));
    child.stderr.emit('data', Buffer.from('resumed line\n'));
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(onLog).toHaveBeenCalledTimes(2);
    expect(onLog).toHaveBeenLastCalledWith({
      stream: 'stderr',
      line: 'resumed line',
    });
  });

  // URL を含まない長いログ行でも、秘密情報の伏せ字処理（正規表現）が短時間で終わることを確認する。
  it('handles long non-url worker log lines while applying credential redaction', async () => {
    const child = new FakeChild();
    child.stderr = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    const startedAt = Date.now();
    child.stderr.emit('data', Buffer.from('a.'.repeat(33_000)));
    // The duration is the property: 66 KB of `a.` is an adversarial input for
    // the credential-redaction regex, and a backtracking regression shows up
    // as time, not as a wrong value — the other assertions in this case check
    // truncation and would stay green through one. Kept asserting on the pool
    // at 20x, which is well clear of the ~5x contention there and still far
    // under a quadratic blowup, and under the 60s lane timeout.
    // 日本語
    // このテストで検証したい性質は「処理時間」そのものだ。66 KB の `a.` は秘密情報伏せ字用の正規表現に対する
    // 意地悪な入力で、バックトラッキング（backtracking）の退行は誤った値ではなく時間として現れる —
    // このケースの他のアサーションは切り詰めを確認するだけなので、退行があっても通ってしまう。
    // 共有プール（pool）上でも 20 倍の係数で検査を続ける。これはそこでの約 5 倍の競合より十分大きく、
    // それでも 2 乗オーダーの爆発よりはるかに小さく、60 秒のレーンタイムアウトにも収まる。
    // 【補足】正規表現の壊滅的バックトラッキング（ReDoS）は、悪意あるログ 1 行でデーモンを止めうる。
    expectWithinLatencyBudget(Date.now() - startedAt, 1_000, {
      poolMultiplier: 20,
    });
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const firstLog = onLog.mock.calls[0]?.[0];
    expect(firstLog).toMatchObject({ stream: 'stderr' });
    expect(firstLog?.line).toHaveLength(4096);
  });

  // ログ転送側の処理（onLog）が例外を投げても、ワーカー監視は落ちず running になる。
  it('does not throw when worker log forwarding bookkeeping fails', async () => {
    const child = new FakeChild();
    child.stderr = new EventEmitter();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog: () => {
        throw new Error('log sink failed');
      },
    });

    const started = supervisor.start();
    expect(() =>
      child.stderr?.emit('data', Buffer.from('line\n')),
    ).not.toThrow();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 12345,
    });
  });

  // ログのパイプが 'error' を出しても例外にならず、途中までの部分行（partial line）は出力される。
  it('does not throw when a worker log pipe emits an error', async () => {
    const child = new FakeChild();
    child.stderr = new EventEmitter();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.stderr.emit('data', Buffer.from('partial line'));
    expect(() =>
      child.stderr?.emit('error', new Error('pipe failed')),
    ).not.toThrow();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 12345,
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'partial line',
    });
  });

  // onExit コールバックが例外を投げても、exit イベント処理は例外を外に漏らさず、状態は exited になる。
  it('does not throw when onExit bookkeeping fails', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onExit: () => {
        throw new Error('pidfile cleanup failed');
      },
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;

    expect(() => child.emit('exit', 1, null)).not.toThrow();
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'exited',
      exitCode: 1,
    });
  });

  // ready 後のワーカーを意図的に stop() した場合は、onExit（予期しない終了の通知）を呼ばない。
  it('does not notify onExit when stopping a ready worker intentionally', async () => {
    const child = new FakeChild();
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onExit,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    await supervisor.stop();

    expect(onExit).not.toHaveBeenCalled();
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
    });
  });

  // ready 後のワーカーが 'error' を出したら SIGTERM で終了させ、onExit を 1 回だけ通知する。
  it('terminates and notifies once when a ready worker emits error', async () => {
    const child = new FakeChild();
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onExit,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    child.emit('error', new Error('ipc failed'));

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'exited',
        exitCode: null,
        signal: 'SIGTERM',
        error: 'ipc failed',
      }),
    );
  });

  // 終了（exit）を記録済みのワーカーから遅れて届いた 'error' は無視する（onExit の二重通知や状態上書きをしない）。
  it('ignores a late error after a ready worker exit is already recorded', async () => {
    const child = new FakeChild();
    const onExit = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onExit,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    child.emit('exit', 7, null);
    child.emit('error', new Error('late ipc failed'));

    expect(onExit).toHaveBeenCalledTimes(1);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'exited',
      exitCode: 7,
      signal: null,
    });
  });

  // ready 後に 'error' が出て exit が来ないワーカーでも、stop() で SIGTERM → 10 秒後 SIGKILL と段階的に止められる。
  it('can still stop a ready worker after an error without exit', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onExit: vi.fn(),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    child.emit('error', new Error('ipc failed'));

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      channels: ['telegram'],
      error: 'ipc failed',
    });

    const stopped = supervisor.stop();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('exit', null, 'SIGKILL');
    await stopped;

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
      signal: 'SIGKILL',
    });
  });

  // ready 後の 'error' の後に killAllSync() した場合、SIGKILL で強制終了するが状態は failed ではなく stopped になる。
  it('force-kills a ready worker after a post-ready error without marking it failed', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    child.emit('error', new Error('ipc failed'));

    supervisor.killAllSync();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
      signal: 'SIGKILL',
      error: 'ipc failed',
    });
  });

  // killAllSync()（デーモンのプロセス終了時に使う同期版の強制停止）はワーカーを即座に SIGKILL する。
  // 【補足】process.on('exit') の中では非同期処理が動かないため、同期的に kill する API が別に用意されている。
  it('kills the worker synchronously on force shutdown', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'all' },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;

    supervisor.killAllSync();

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'stopped',
      signal: 'SIGKILL',
    });
  });

  // SIGTERM 送信済み（child.killed = true）でも、killAllSync() は SIGKILL を送る。
  // 【補足】Node の ChildProcess.killed は「シグナルを送った」だけで「終了した」意味ではないため、それを信じて省略しない。
  it('force-kills even after SIGTERM was already sent', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'all' },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;
    child.killed = true;

    supervisor.killAllSync();

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  // 起動失敗（ready 前に終了）した状態を、killAllSync() が stopped で上書きしない（失敗理由を残す）。
  it('does not clobber failed startup state on force shutdown', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('exit', 1, null);
    await expect(started).rejects.toThrow('Channel worker exited before ready');

    supervisor.killAllSync();

    expect(child.kill).not.toHaveBeenCalled();
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      exitCode: 1,
      error: expect.stringContaining('Channel worker exited before ready'),
    });
  });

  // ready 前に 'error' が出て exit がまだのワーカーに killAllSync() したら、SIGTERM と SIGKILL を送り、状態は failed のまま。
  it('does not clobber failed startup state before exit on force shutdown', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('error', new Error('ipc setup failed'));
    await expect(started).rejects.toThrow('ipc setup failed');

    supervisor.killAllSync();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'ipc setup failed',
    });
  });

  // ready 前の終了処理で SIGTERM を無視するワーカーには、2 秒後に SIGKILL へ格上げし、
  // それでも終了しなければ自動再起動を無効にした旨をログに出す。
  it('escalates pre-ready termination to SIGKILL when the worker ignores SIGTERM', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
      onLog,
    });

    const started = supervisor.start();
    child.emit('error', new Error('ipc setup failed'));
    await expect(started).rejects.toThrow('ipc setup failed');

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'ipc setup failed',
    });
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'Channel worker did not exit after SIGKILL; automatic restart is disabled.',
    });
  });

  // SIGKILL 後も終了が確認できないワーカーは解放（release）も再起動もせず、終了が確認されるまで start() を拒否する。
  // 【補足】手順: stop() → SIGTERM → 10 秒後 SIGKILL → さらに 2 秒待っても exit が来なければ stop() は reject。
  // その後の start() も、再度の stop() 後の start() も拒否され、exit を受けて初めて新しいワーカーを起動できる。
  // `void stopped.catch(() => {})` は、reject を後で検査するまでの「未処理の Promise 拒否」警告を防ぐため。
  it('does not release or restart a worker whose SIGKILL exit is unconfirmed', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const secondChild = new FakeChild();
    const spawnWorker = vi
      .fn()
      .mockReturnValueOnce(child)
      .mockReturnValueOnce(secondChild);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'all' },
      spawnWorker,
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;

    const stopped = supervisor.stop();
    void stopped.catch(() => {});
    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(stopped).rejects.toThrow(
      'Channel worker did not exit after SIGKILL.',
    );

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'failed',
      error: 'Channel worker did not exit after SIGKILL.',
    });
    expect(supervisor.snapshot()).not.toHaveProperty('signal');

    await expect(supervisor.start()).rejects.toThrow(
      'Channel worker stop is not yet confirmed.',
    );
    expect(spawnWorker).toHaveBeenCalledTimes(1);

    const retriedStop = supervisor.stop();
    void retriedStop.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(retriedStop).rejects.toThrow(
      'Channel worker did not exit after SIGKILL.',
    );
    await expect(supervisor.start()).rejects.toThrow(
      'Channel worker stop is not yet confirmed.',
    );
    expect(spawnWorker).toHaveBeenCalledTimes(1);

    // 【補足】ここで初めて exit が届き終了が確認されたので、以降の start() は新しいワーカーを起動できる。
    child.emit('exit', 0, null);

    const restarted = supervisor.start();
    secondChild.emit('message', {
      type: 'ready',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await restarted;

    expect(spawnWorker).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });

    expect(supervisor.snapshot()).toMatchObject({
      enabled: true,
      state: 'running',
      pid: 22222,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
  });

  // 実行中のワーカーを通じてチャネルへメッセージを配信（deliverChannelMessage）できることを確認する。
  // 【補足】デーモン → ワーカーへ channel_delivery（id・有効期限 expiresAt 付き）を送り、
  // ワーカーが同じ id で channel_delivery_result を返すと Promise が { delivered: true } で解決される。
  // `deliverChannelMessage!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション（実行時の効果はない）。
  it('delivers a channel message through a running worker', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const delivered = supervisor.deliverChannelMessage!(deliveryRequest);
    const sent = child.send.mock.calls[0]![0] as { id: string };
    expect(sent).toMatchObject({
      type: 'channel_delivery',
      id: expect.any(String),
      expiresAt: expect.any(Number),
      request: deliveryRequest,
    });
    child.emit('message', {
      type: 'channel_delivery_result',
      id: sent.id,
      ok: true,
    });

    await expect(delivered).resolves.toEqual({ delivered: true });
  });

  // 同時に処理中の配信が上限（MAX_CHANNEL_DELIVERIES_IN_FLIGHT）に達したら、新しい配信を queue_full で即座に拒否する。
  // 1 件完了すれば枠が空き、次の配信を送れるようになることも確認する。
  // 【補足】最後に exit させて残りを reject させ、allSettled で後片付けしている（未処理の Promise を残さない）。
  it('rejects channel delivery when the supervisor is full', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const pending = Array.from(
      { length: MAX_CHANNEL_DELIVERIES_IN_FLIGHT },
      () => supervisor.deliverChannelMessage!(deliveryRequest),
    );
    const overflow = supervisor.deliverChannelMessage!(deliveryRequest).catch(
      (error: unknown) => error,
    );

    expect(child.send).toHaveBeenCalledTimes(MAX_CHANNEL_DELIVERIES_IN_FLIGHT);
    await expect(overflow).resolves.toMatchObject({
      code: 'channel_delivery_queue_full',
      message: 'Channel delivery queue is full.',
    });

    const first = child.send.mock.calls[0]![0] as { id: string };
    child.emit('message', {
      type: 'channel_delivery_result',
      id: first.id,
      ok: true,
    });
    await expect(pending[0]).resolves.toEqual({ delivered: true });

    const replacement = supervisor.deliverChannelMessage!(deliveryRequest);
    expect(child.send).toHaveBeenCalledTimes(
      MAX_CHANNEL_DELIVERIES_IN_FLIGHT + 1,
    );
    child.emit('exit', 1, null);
    await Promise.allSettled([...pending.slice(1), replacement]);
  });

  // ワーカーが起動していないときの配信は channel_worker_unavailable で拒否する。
  it('rejects channel delivery when the worker is not running', async () => {
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => new FakeChild()),
    });

    await expect(
      supervisor.deliverChannelMessage!(deliveryRequest),
    ).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
      message: 'Channel worker is not running.',
    });
  });

  // ワーカーが型付きのエラー（code 付き）を返したら、その code とメッセージで reject する。
  it('rejects typed delivery errors reported by the worker', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;

    const delivered = supervisor.deliverChannelMessage!(deliveryRequest);
    const sent = child.send.mock.calls[0]![0] as { id: string };
    child.emit('message', {
      type: 'channel_delivery_result',
      id: sent.id,
      ok: false,
      code: 'channel_delivery_failed',
      error: 'Platform send failed.',
    });

    await expect(delivered).rejects.toMatchObject({
      code: 'channel_delivery_failed',
      message: 'Platform send failed.',
    });
  });

  // IPC の send が同期的に例外を投げたら、配信を channel_worker_unavailable で reject する。
  // 【補足】.then(成功→undefined, 失敗→error) で reject を値として受け取り、未処理拒否の警告を避けつつ後で検査している。
  it('rejects channel delivery when IPC send throws synchronously', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    child.send.mockImplementationOnce(() => {
      throw new Error('send boom');
    });
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const rejected = supervisor.deliverChannelMessage!(deliveryRequest).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Channel worker IPC send failed: send boom',
    );
    expect((error as { code?: string }).code).toBe(
      'channel_worker_unavailable',
    );
  });

  // IPC の send のコールバックがエラーを報告した場合も、配信を channel_worker_unavailable で reject する。
  it('rejects channel delivery when the IPC send callback reports an error', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    child.send.mockImplementationOnce((_message, callback) => {
      callback?.(new Error('callback boom'));
      return true;
    });
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const rejected = supervisor.deliverChannelMessage!(deliveryRequest).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Channel worker IPC send failed: callback boom',
    );
    expect((error as { code?: string }).code).toBe(
      'channel_worker_unavailable',
    );
  });

  // 応答が来ない配信は CHANNEL_DELIVERY_IPC_TIMEOUT_MS でタイムアウトし、処理中の配信はワーカー終了時に reject される。
  it('times out delivery and rejects pending work when the worker exits', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
    });
    await started;

    const timedOut = supervisor.deliverChannelMessage!(deliveryRequest).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(CHANNEL_DELIVERY_IPC_TIMEOUT_MS);
    await expect(timedOut).resolves.toMatchObject({
      code: 'channel_delivery_timeout',
    });

    const pending = supervisor.deliverChannelMessage!(deliveryRequest);
    child.emit('exit', 1, null);
    await expect(pending).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
      message: 'Channel worker exited.',
    });
  });

  // 実行中のワーカーへ webhook タスクを IPC で送れることを確認する（webhook_task → webhook_task_result）。
  it('sends a webhook task to a running worker over IPC', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const accepted = supervisor.enqueueWebhookTask(webhookTask);
    const sent = child.send.mock.calls[0]![0] as { id: string };
    expect(sent).toMatchObject({
      type: 'webhook_task',
      id: expect.any(String),
      expiresAt: expect.any(Number),
      task: webhookTask,
    });

    child.emit('message', {
      type: 'webhook_task_result',
      id: sent.id,
      ok: true,
    });

    await expect(accepted).resolves.toEqual({ accepted: true });
  });

  // ワーカーが起動していないときの webhook タスクは拒否する。
  it('rejects webhook tasks when the worker is not running', async () => {
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => new FakeChild()),
    });

    await expect(supervisor.enqueueWebhookTask(webhookTask)).rejects.toThrow(
      'Channel worker is not running.',
    );
  });

  // ワーカーが ok: false（エラー）を返したら、webhook タスクはそのエラーで reject される。
  it('rejects webhook tasks when the worker reports an IPC error', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const accepted = supervisor.enqueueWebhookTask(webhookTask);
    const sent = child.send.mock.calls[0]![0] as { id: string };
    child.emit('message', {
      type: 'webhook_task_result',
      id: sent.id,
      ok: false,
      error: 'boom',
    });

    await expect(accepted).rejects.toThrow('boom');
  });

  // send が false（バックプレッシャー: 送信バッファが詰まっている）を返しても失敗扱いにせず、応答を待ち続ける。
  // 【補足】Node の send() が false を返すのは「後で送られる」の意味で、メッセージは失われないため。
  it('keeps webhook tasks pending when IPC send reports backpressure', async () => {
    const child = new FakeChild(false);
    child.send.mockReturnValueOnce(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const accepted = supervisor.enqueueWebhookTask(webhookTask);
    const sent = child.send.mock.calls[0]![0] as { id: string };
    child.emit('message', {
      type: 'webhook_task_result',
      id: sent.id,
      ok: true,
    });

    await expect(accepted).resolves.toEqual({ accepted: true });
  });

  // IPC の send が同期的に例外を投げたら、webhook タスクを channel_worker_unavailable で reject する。
  it('rejects webhook tasks when IPC send throws synchronously', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    child.send.mockImplementationOnce(() => {
      throw new Error('send boom');
    });
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const rejected = supervisor.enqueueWebhookTask(webhookTask).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Channel worker IPC send failed: send boom',
    );
    expect((error as { code?: string }).code).toBe(
      'channel_worker_unavailable',
    );
  });

  // IPC の send のコールバックがエラーを報告した場合も、webhook タスクを reject する。
  it('rejects webhook tasks when the IPC send callback reports an error', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    child.send.mockImplementationOnce((_message, callback) => {
      callback?.(new Error('callback boom'));
      return true;
    });
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const rejected = supervisor.enqueueWebhookTask(webhookTask).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Channel worker IPC send failed: callback boom',
    );
    expect((error as { code?: string }).code).toBe(
      'channel_worker_unavailable',
    );
  });

  // webhook タスクの応答が 30 秒以内に来なければタイムアウトで reject する。
  it('rejects webhook tasks when IPC result times out', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const accepted = supervisor.enqueueWebhookTask(webhookTask).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await accepted;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Channel webhook task IPC timed out.',
    );
  });

  // 処理中の webhook タスクは、ワーカーが終了したら reject される（永遠に待ち続けない）。
  it('rejects pending webhook tasks when the worker exits', async () => {
    const child = new FakeChild(false);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const accepted = supervisor.enqueueWebhookTask(webhookTask);
    child.emit('exit', 1, null);

    await expect(accepted).rejects.toThrow('Channel worker exited.');
  });

  // 処理中の webhook タスクは、スーパーバイザーが stop() されたら reject される。
  it('rejects pending webhook tasks when the supervisor stops', async () => {
    const child = new FakeChild();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
      spawnWorker: vi.fn(() => child),
    });

    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: 12345,
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });
    await started;

    const accepted = supervisor.enqueueWebhookTask(webhookTask);
    await supervisor.stop();

    await expect(accepted).rejects.toThrow('Channel worker stopped.');
  });

  // 【補足】restart(): 設定の再読み込み（リロード）用に、実行中のワーカーを止めて起動し直す API の検証。
  describe('restart()', () => {
    // 【補足】非同期処理が進むまで最大 100 回イベントループを回し、spawnWorker の呼び出し回数が count に達するのを待つヘルパー。
    // restart() 内部の stop → start は複数の await を挟むため、ready を送るタイミングを合わせるのに使う。
    const waitForCalls = async (getCount: () => number, count: number) => {
      for (let i = 0; i < 100 && getCount() < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };

    // 実行中のワーカーを止めて起動し直し、新しいワーカーが設定を読み直す（pid が変わる）ことを確認する。
    it('stops the running worker and relaunches it so settings are re-read', async () => {
      const child1 = new FakeChild();
      const child2 = new FakeChild();
      const queue = [child1, child2];
      const spawnWorker = vi.fn(() => queue.shift()!);
      const supervisor = createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        spawnWorker,
      });

      const started = supervisor.start();
      child1.emit('message', {
        type: 'ready',
        pid: 111,
        channels: ['telegram'],
      });
      await started;
      expect(supervisor.snapshot()).toMatchObject({
        state: 'running',
        pid: 111,
      });

      const restarted = supervisor.restart();
      await waitForCalls(() => spawnWorker.mock.calls.length, 2);
      child2.emit('message', {
        type: 'ready',
        pid: 222,
        channels: ['telegram'],
      });
      const snapshot = await restarted;

      expect(child1.kill).toHaveBeenCalled();
      expect(spawnWorker).toHaveBeenCalledTimes(2);
      expect(snapshot).toMatchObject({ state: 'running', pid: 222 });
      expect(supervisor.snapshot()).toMatchObject({
        state: 'running',
        pid: 222,
      });
    });

    // 同時に呼ばれた restart() は 1 回の再起動にまとめられる（coalesce）ことを確認する。
    it('coalesces concurrent restarts onto a single relaunch', async () => {
      const child1 = new FakeChild();
      const child2 = new FakeChild();
      const queue = [child1, child2];
      const spawnWorker = vi.fn(() => queue.shift()!);
      const supervisor = createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        spawnWorker,
      });

      const started = supervisor.start();
      child1.emit('message', {
        type: 'ready',
        pid: 111,
        channels: ['telegram'],
      });
      await started;

      const first = supervisor.restart();
      const second = supervisor.restart();
      await waitForCalls(() => spawnWorker.mock.calls.length, 2);
      child2.emit('message', {
        type: 'ready',
        pid: 222,
        channels: ['telegram'],
      });
      const [a, b] = await Promise.all([first, second]);

      // Initial start + exactly one relaunch: concurrent restarts share the
      // same in-flight promise and never fork a second worker.
      // 日本語
      // 最初の起動 + ちょうど 1 回の再起動: 同時の restart は処理中の同じ Promise を共有し、
      // 2 つ目のワーカーを fork することは決してない。
      expect(spawnWorker).toHaveBeenCalledTimes(2);
      expect(a).toMatchObject({ state: 'running', pid: 222 });
      expect(b).toMatchObject({ state: 'running', pid: 222 });
    });

    // 再起動（relaunch）に失敗したら restart() は reject し、後の restart() で回復できることを確認する。
    it('rejects on relaunch failure, then recovers on a later restart', async () => {
      const child1 = new FakeChild();
      const child2 = new FakeChild();
      let call = 0;
      const spawnWorker = vi.fn(() => {
        call += 1;
        if (call === 2) {
          throw new Error('fork failed');
        }
        return call === 1 ? child1 : child2;
      });
      const supervisor = createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        spawnWorker,
      });

      const started = supervisor.start();
      child1.emit('message', {
        type: 'ready',
        pid: 111,
        channels: ['telegram'],
      });
      await started;

      // Second spawn throws — the relaunch fails and the worker parks in
      // `failed` (channels down), and restart() surfaces the error.
      // 日本語
      // 2 回目の spawn は例外を投げる — 再起動は失敗してワーカーは `failed` に留まり（チャネルは停止）、
      // restart() はそのエラーを呼び出し元に返す。
      await expect(supervisor.restart()).rejects.toThrow(/fork failed/);
      expect(supervisor.snapshot()).toMatchObject({ state: 'failed' });

      // A later restart resets the budget and recovers once spawning works.
      // 日本語: 後の restart は予算をリセットし、spawn が動くようになれば回復する。
      const recovered = supervisor.restart();
      await waitForCalls(() => spawnWorker.mock.calls.length, 3);
      child2.emit('message', {
        type: 'ready',
        pid: 333,
        channels: ['telegram'],
      });
      expect(await recovered).toMatchObject({ state: 'running', pid: 333 });
    });

    // killAllSync() で「破棄済み（disposed）」がラッチ（一度立ったら戻らないフラグ）された後は、restart() しても再起動しない。
    it('does not relaunch after killAllSync latches disposed', async () => {
      const child1 = new FakeChild();
      const spawnWorker = vi.fn(() => child1);
      const supervisor = createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        spawnWorker,
      });

      const started = supervisor.start();
      child1.emit('message', {
        type: 'ready',
        pid: 111,
        channels: ['telegram'],
      });
      await started;

      supervisor.killAllSync();
      expect(spawnWorker).toHaveBeenCalledTimes(1);

      // A reload after a hard shutdown must be a no-op, not a relaunch.
      // 日本語: 強制終了後のリロードは、再起動ではなく何もしない（no-op）でなければならない。
      const snapshot = await supervisor.restart();
      expect(spawnWorker).toHaveBeenCalledTimes(1);
      expect(snapshot.state).toBe('stopped');
    });

    // 処理中の restart() と killAllSync() が競合した場合も、新しいワーカーを fork しない。
    it('does not fork a new worker when killAllSync races an in-flight restart', async () => {
      const child1 = new FakeChild();
      const child2 = new FakeChild();
      const queue = [child1, child2];
      const spawnWorker = vi.fn(() => queue.shift()!);
      const supervisor = createChannelWorkerSupervisor({
        cliEntryPath: '/repo/dist/index.js',
        daemonUrl: 'http://127.0.0.1:4170',
        workspace: '/workspace',
        selection: { mode: 'names', names: ['telegram'] },
        spawnWorker,
      });

      const started = supervisor.start();
      child1.emit('message', {
        type: 'ready',
        pid: 111,
        channels: ['telegram'],
      });
      await started;

      // Begin a reload, then simulate a hard daemon shutdown before the
      // relaunch's start() runs. The disposed latch must prevent a new fork
      // (which would otherwise orphan a worker spawned during shutdown).
      // 日本語
      // リロードを開始し、その再起動の start() が動く前にデーモンの強制終了を模擬する。
      // 破棄済みラッチが新しい fork を防がなければならない（防がないと、終了処理中に起動したワーカーが孤立プロセスになる）。
      const restarted = supervisor.restart();
      supervisor.killAllSync();
      await restarted;

      expect(spawnWorker).toHaveBeenCalledTimes(1);
    });
  });
});
