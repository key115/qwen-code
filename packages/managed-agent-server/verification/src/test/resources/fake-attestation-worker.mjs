import { Buffer } from 'node:buffer';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';

// 【補足】このファイルの役割: Broker のローカルプロセス・プロビジョナー
// （LocalProcessRuntimeProvisioner）の Java テストで、本物の Worker の代わりに起動される偽 Worker。
// 主な利用元: FakeAttestationWorkerTest.java、LocalProcessRuntimeProvisionerTest.java、
// RuntimeHarnessDrainTest.java、Issue13183AdversarialTest.java。
// 流れ:
//   1. stdin から boot JSON を読み、キー集合とバージョンを本物と同様に厳密に検査（不正なら exit 1）
//   2. HTTP サーバーを起動し、stdout に ready 行（接続先 URL 入り）を 1 行出力
//   3. attest（起動証明）/ context（コンテキストのインストール）要求に boot の値を返して応答
// コマンドライン引数で「壊れた Worker」を再現できる（Broker の防御が働くかのテスト用）:
//   --chatty（ready 後も stdout に書く）/ --foreign-url（ループバック以外の URL を名乗る）/
//   --big-ready（終わらない巨大な ready 行）/ --ready-v1・--ready-version=・--ready-epoch=・
//   --ready-cr（ready 行の改ざん）/ --ignore-term（SIGTERM を無視）/ --probe=（要求到達をファイルに記録）/
//   --port=（固定ポート）

const input = await new Promise((resolve, reject) => {
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () =>
    resolve(Buffer.concat(chunks).toString('utf8')),
  );
  process.stdin.on('error', reject);
});
let boot;
try {
  boot = JSON.parse(input);
} catch {
  // Refuse without echoing the document, which carries the token.
  // 文書にはトークンが含まれるので、内容を出力せずに拒否する。
  process.exit(1);
}

// The closed key sets of boot v1 and of boot v2 (managed-context/1), sorted.
// Like the real worker, anything else is refused before the ready line. Only
// the key sets, `type`, the version and the protocol token are checked, not
// the other values.
//
// 日本語
// boot v1 と boot v2（managed-context/1）の閉じたキー集合（ソート済み）。本物の Worker と同様に、
// それ以外は ready 行を出す前に拒否する。検査するのはキー集合、`type`、バージョン、プロトコル識別子だけで、
// その他の値は検査しない。
// 【補足】v2 は v1 から workspaceCwd を除き、managedContext・mountRoot・storageId を加えたもの。
// bootVersion は検査に通れば 1 か 2、通らなければ 0 になる（三項演算子 ? : で決定）。
const V1_KEYS = [
  'capabilityDigest',
  'epoch',
  'isolationClass',
  'leaseId',
  'provisionRequestId',
  'runtimeIncarnation',
  'runtimeInstanceId',
  'tenantId',
  'token',
  'type',
  'version',
  'workspaceCwd',
  'workspaceGeneration',
  'workspaceId',
];
const BOOT_KEYS = {
  1: V1_KEYS,
  2: [
    ...V1_KEYS.filter((key) => key !== 'workspaceCwd'),
    'managedContext',
    'mountRoot',
    'storageId',
  ].sort(),
};
const MANAGED_CONTEXT = 'managed-context/1';
const bootVersion =
  boot !== null &&
  typeof boot === 'object' &&
  !Array.isArray(boot) &&
  boot.type === 'boot' &&
  (boot.version === 1 ||
    (boot.version === 2 && boot.managedContext === MANAGED_CONTEXT)) &&
  JSON.stringify(Object.keys(boot).sort()) ===
    JSON.stringify(BOOT_KEYS[boot.version])
    ? boot.version
    : 0;
if (bootVersion === 0) {
  process.exit(1);
}

const args = process.argv.slice(2);
const chatty = args.includes('--chatty');
const foreignUrl = args.includes('--foreign-url');
const portArg = args.find((arg) => arg.startsWith('--port='));
const port = portArg ? Number(portArg.slice('--port='.length)) : 0;
const probeArg = args.find((arg) => arg.startsWith('--probe='));
const probePath = probeArg ? probeArg.slice('--probe='.length) : '';
if (args.includes('--big-ready')) {
  // Never finish the line: only the broker's 32 KiB bound can end the read
  // before its 30 s ready timeout. The broker kills this process on
  // rejection; the exit below only bounds an orphan.
  // 行を終わらせない（改行を出さない）。30 秒の ready タイムアウトより前に読み取りを終えられるのは、
  // Broker 側の 32 KiB 上限だけである。Broker は拒否時にこのプロセスを kill する。下の exit は
  // 孤児プロセスになった場合の寿命を区切るためだけのもの。
  // 【補足】await new Promise(() => {}) は決して解決しない Promise を待つことで、以降の処理に進ませない。
  process.stdout.write('a'.repeat(40 * 1024));
  setTimeout(() => process.exit(1), 60_000);
  await new Promise(() => {});
}
if (chatty) {
  // Mirror the real worker: a stdout write failure is fatal.
  // 本物の Worker と同じく、stdout への書き込み失敗は致命的とする。
  process.stdout.once('error', () => process.exit(1));
}

// 【補足】受け付けるルート（POST のみ）:
//   - boot v2: /internal/managed-runtime/v3/attest（起動証明）、/internal/managed-runtime/v3/context
//     （コンテキストのインストール。receipt() で受領書を返す）
//   - boot v1: /internal/managed-runtime/v2/attest（旧形式の起動証明）
//   それ以外は 404。認証ヘッダーは検査しない（Broker 側の振る舞いだけを見るための簡易版）。
const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    if (probePath) {
      appendFileSync(probePath, 'hit\n');
    }
    const path = request.url.split('?')[0];
    if (
      bootVersion === 2 &&
      request.method === 'POST' &&
      path === '/internal/managed-runtime/v3/attest'
    ) {
      respond(response, 200, {
        protocolVersion: 3,
        managedContext: MANAGED_CONTEXT,
        runtimeInstanceId: boot.runtimeInstanceId,
        runtimeIncarnation: boot.runtimeIncarnation,
        leaseId: boot.leaseId,
        epoch: boot.epoch,
        provisionRequestId: boot.provisionRequestId,
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        storageId: boot.storageId,
        mountRoot: boot.mountRoot,
        capabilityDigest: boot.capabilityDigest,
        isolationClass: boot.isolationClass,
      });
      return;
    }
    if (
      bootVersion === 2 &&
      request.method === 'POST' &&
      path === '/internal/managed-runtime/v3/context'
    ) {
      let installed;
      try {
        installed = receipt(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        respond(response, 400, {
          code: 'managed_runtime_attestation_invalid',
          error: 'Managed Runtime attestation request is invalid.',
        });
        return;
      }
      respond(response, 200, installed);
      return;
    }
    if (
      bootVersion === 1 &&
      request.method === 'POST' &&
      path === '/internal/managed-runtime/v2/attest'
    ) {
      const body = JSON.stringify({
        protocolVersion: 2,
        runtimeInstanceId: boot.runtimeInstanceId,
        runtimeIncarnation: boot.runtimeIncarnation,
        leaseId: boot.leaseId,
        epoch: boot.epoch,
        provisionRequestId: boot.provisionRequestId,
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        workspaceCwd: boot.workspaceCwd,
        capabilityDigest: boot.capabilityDigest,
        isolationClass: boot.isolationClass,
      });
      response.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': 'application/json',
      });
      response.end(body);
      if (chatty) {
        process.stdout.write('post-ready chatter\n');
      }
      return;
    }
    response.writeHead(404, {
      'cache-control': 'no-store',
      'content-type': 'application/json',
    });
    response.end('{}');
  });
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const host = foreignUrl ? '172.16.1.234' : '127.0.0.1';
  const ready = {
    type: 'ready',
    version: args.includes('--ready-v1') ? 1 : bootVersion,
    ...(bootVersion === 2 ? { managedContext: MANAGED_CONTEXT } : {}),
    runtimeInstanceId: boot.runtimeInstanceId,
    runtimeIncarnation: boot.runtimeIncarnation,
    leaseId: boot.leaseId,
    epoch: boot.epoch,
    url: `http://${host}:${address.port}`,
  };
  let encoded = JSON.stringify(ready);
  // Splice in a raw number literal, including non-JSON ones such as 65537S.
  // 生の数値リテラルを差し込む。65537S のような JSON として不正なものも含む。
  // 【補足】--ready-version= / --ready-epoch= で ready 行を改ざんし、Broker の厳密な解析を試すため。
  for (const field of ['version', 'epoch']) {
    const raw = args.find((arg) => arg.startsWith(`--ready-${field}=`));
    if (raw) {
      encoded = encoded.replace(
        new RegExp(`"${field}":\\d+`),
        `"${field}":${raw.slice(`--ready-${field}=`.length)}`,
      );
    }
  }
  process.stdout.write(
    `${args.includes('--ready-cr') ? encoded.replace('"runtimeInstanceId":"', '"runtimeInstanceId":"\r') : encoded}\n`,
  );
});

function respond(response, status, body) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json',
  });
  response.end(JSON.stringify(body));
}

/** Echoes an installation as its receipt; the real worker checks it. （インストール要求をそのまま受領書として返す。本物の Worker は内容を検査する） */
function receipt(installation) {
  return {
    protocolVersion: 3,
    managedContext: MANAGED_CONTEXT,
    operationId: installation.operationId,
    sessionId: installation.sessionId,
    runtimeInstanceId: boot.runtimeInstanceId,
    runtimeIncarnation: boot.runtimeIncarnation,
    epoch: boot.epoch,
    contextDigest: installation.contextDigest,
    contextRevision: installation.binding.contextRevision,
    workspaceGeneration: installation.binding.workspaceGeneration,
  };
}

const stop = () => server.close(() => process.exit(0));
if (args.includes('--ignore-term')) {
  // A wedged worker: SIGTERM lands but never stops it, so only the
  // broker's forcible fallback can reclaim it.
  // 詰まった Worker の再現。SIGTERM は届くが停止しないため、回収できるのは Broker の強制終了による
  // フォールバックだけになる。
  process.on('SIGTERM', () => {});
} else {
  process.once('SIGTERM', stop);
}
process.once('SIGINT', stop);
