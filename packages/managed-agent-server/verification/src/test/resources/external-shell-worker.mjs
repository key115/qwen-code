// A stand-in for the external foreground-Shell worker's own publication
// protocol (#15512 slice C). It holds a private capture per channel and exposes
// it read-only: it is never given a control-plane credential, so the Broker is
// the producer and this process only answers begin/read/renew/stop-drained.
//
// The wire shapes mirror the shipped worker in
// packages/cli/src/serve/managed-external-publication.ts. The three rules the
// Broker's copy chain depends on are enforced here rather than assumed:
//   - the EOF is its own empty sequence, so every earlier sequence has bytes;
//   - acknowledgedSequence may equal the sequence being read but never exceed
//     it, which is the only way the last one — the EOF included — is acked;
//   - the channel horizon only moves forward; an expired channel refuses its
//     own drain paths, but its owner revives it on begin/renew with a fresh
//     horizon and the identical captured input.
//
// 日本語
// 外部フォアグラウンド Shell ワーカーが持つ独自の公開（publication）プロトコルの代役（#15512 slice C）。
// チャネルごとに非公開のキャプチャ（コマンド出力）を保持し、読み取り専用で公開する。
// このプロセスには制御プレーン（control plane）の資格情報は渡されない。したがって生産者（producer）は
// Broker であり、このプロセスは begin / read / renew / stop-drained に応答するだけ。
//
// 通信形式は packages/cli/src/serve/managed-external-publication.ts の本番ワーカーと同じ。
// Broker 側のコピー処理が依存する 3 つの規則は、前提にせずここで強制する:
//   - EOF はそれ自体が空のシーケンス（sequence）なので、それより前のシーケンスは必ずバイトを持つ
//   - acknowledgedSequence は読み取り中のシーケンスと等しくてよいが、超えてはならない。
//     最後のシーケンス（EOF を含む）を確認済みにする方法はこれしかない
//   - チャネルの期限（horizon）は前進のみ。期限切れチャネルはドレイン系の操作を拒否するが、
//     所有者が begin / renew すれば新しい期限と同一のキャプチャ入力で復活する
//
// 【補足】このファイルの役割: Java の結合テスト用フィクスチャ（verification の
// ExternalShellWorkerFixture.java から node で起動される）。起動手順:
//   1. stdin で boot JSON（type=boot, version=2, トークン・リース ID 等）を受け取る
//   2. 127.0.0.1 のランダムポートで HTTP サーバーを起動し、stdout に ready JSON（URL 入り）を 1 行出力
//   3. Broker（テスト対象の Java 側）が /internal/managed-runtime/v2/publication:<操作> に POST してくる
// コマンド出力（stdout/stderr）は実際にコマンドを実行せず、引数（--stdout 等）で与えた固定値を返す。
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';

const PREFIX = '/internal/managed-runtime/v2/publication:';
const MANAGED_CONTEXT = 'managed-context/1';
const READ_BYTES = 32 * 1024;
const CLOSED = 'managed_runtime_publication_closed';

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
  process.exit(1);
}
if (
  boot?.type !== 'boot' ||
  boot.version !== 2 ||
  boot.managedContext !== MANAGED_CONTEXT
) {
  process.exit(1);
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
  const found = args.find((arg) => arg.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : undefined;
};
// Each stream's payload, so a case can drive a multi-block copy and an empty
// stderr without the stand-in inventing output of its own.
// 各ストリームの内容。テストケースが複数ブロックにまたがるコピーや空の stderr を再現できるようにし、
// 代役が独自の出力を作り出さないようにする。
// 【補足】--stdout-file / --stderr-file でファイルから（バイナリ可）、--stdout / --stderr で文字列として渡せる。
const stdoutFile = value('stdout-file');
const stdout =
  stdoutFile === undefined
    ? Buffer.from(value('stdout') ?? 'witness\n', 'utf8')
    : readFileSync(stdoutFile);
const stderrFile = value('stderr-file');
const stderr =
  stderrFile === undefined
    ? Buffer.from(value('stderr') ?? '', 'utf8')
    : readFileSync(stderrFile);
const exitCode = Number(value('exit-code') ?? '0');
// The storage revision this worker registered with. A request carrying any
// other revision is the closed-lane refusal, as on the shipped worker.
// このワーカーが登録時に使ったストレージのリビジョン。別のリビジョンを持つ要求は、本番ワーカーと同様に
// 「閉じたレーン」として拒否する。
const revision = Number(value('storage-revision') ?? '1');
// A wedged channel: read answers pending for ever, so only the Broker's own
// bounded wait can end the drain.
// 詰まったチャネルの再現（--never-ready）。read が永遠に pending を返すので、ドレインを終わらせられるのは
// Broker 自身の上限付き待機だけになる。
const neverReady = flag('never-ready');

// 【補足】channels: channelId → チャネル状態。requests: 受け取った全要求の記録（診断ルート requests で返す）。
// stopped: stop-drained 成功後は以降の操作をすべて closed で拒否するためのフラグ。
const channels = new Map();
const requests = [];
let stopped = false;

// 【補足】出力を READ_BYTES（32KiB）ごとのブロックに分割し、末尾に空の EOF ブロックを足す。
// 例: 40KiB の出力 → [32KiB, 8KiB, 空(EOF)] でシーケンス番号は 0,1,2。

function blocks(payload) {
  const parts = [];
  for (let offset = 0; offset < payload.length; offset += READ_BYTES) {
    parts.push(payload.subarray(offset, offset + READ_BYTES));
  }
  // The EOF always exists, even for an empty stream: it is the sequence that
  // bounds the stream, and it carries no bytes.
  // EOF は空のストリームでも必ず存在する。ストリームの終端を示すシーケンスで、バイトは持たない。
  parts.push(Buffer.alloc(0));
  return parts;
}

function closed(response, message = 'Managed Runtime publication is closed.') {
  respond(response, 409, { code: CLOSED, error: message });
}

function respond(response, status, body) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json',
  });
  response.end(JSON.stringify(body));
}

// The drained proof and per-channel receipts are manifest references in the
// shipped worker's resource store; the stand-in mints the same closed shape
// over its own payload so the transport's drain validation is exercised.
// ドレイン完了の証明とチャネルごとの受領書は、本番ワーカーではリソースストア内のマニフェスト参照である。
// 代役は自分のペイロードから同じ閉じた形式の参照を作り、トランスポート側のドレイン検証を実際に動かす。
function referenceOf(payload) {
  return {
    resourceId: randomUUID(),
    kind: 'external-publication',
    schemaVersion: 1,
    byteLength: Buffer.byteLength(payload),
    digest: createHash('sha256').update(payload).digest('hex'),
  };
}

// 【補足】Broker からの要求ヘッダーが boot で受け取った資格情報（Bearer トークン、リース ID・エポック、
// ランタイムの incarnation、ストレージリビジョン）と一致し、cache-control: no-store であるかを検査する。
function authenticated(request) {
  return (
    request.headers.authorization === `Bearer ${boot.token}` &&
    request.headers['x-qwen-managed-lease-id'] === boot.leaseId &&
    request.headers['x-qwen-managed-lease-epoch'] === String(boot.epoch) &&
    request.headers['x-qwen-managed-runtime-incarnation'] ===
      boot.runtimeIncarnation &&
    request.headers['x-qwen-managed-storage-revision'] === String(revision) &&
    request.headers['cache-control'] === 'no-store'
  );
}

// 【補足】HTTP のルーティング。POST のみ受け付け、次の順で処理する:
//   1. /internal/managed-runtime/v3/attest → boot の値をそのまま返す起動証明（認証なし）
//   2. publication: 接頭辞以外は 404、認証失敗は 401、JSON 不正や protocolVersion≠2 は 400
//   3. 要求を requests に記録し、begin / read / renew / stop-drained に振り分ける
//   各ハンドラーが throw した refusal() はここで catch して HTTP エラー応答に変換する。
const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const path = request.url.split('?')[0];
    if (request.method !== 'POST') {
      respond(response, 404, {});
      return;
    }
    if (path === '/internal/managed-runtime/v3/attest') {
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
    if (!path.startsWith(PREFIX)) {
      respond(response, 404, {});
      return;
    }
    if (!authenticated(request)) {
      respond(response, 401, {
        code: 'managed_runtime_unauthorized',
        error: 'Managed Runtime authorization failed.',
      });
      return;
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      respond(response, 400, {
        code: 'managed_runtime_publication_invalid',
        error: 'Managed Runtime publication request is invalid.',
      });
      return;
    }
    if (body.protocolVersion !== 2) {
      respond(response, 400, {
        code: 'managed_runtime_publication_invalid',
        error: 'Managed Runtime publication request is invalid.',
      });
      return;
    }
    requests.push({ route: path.slice(PREFIX.length), body });
    // The diagnostic route is not a publication operation: a case reads it
    // after the drained stop to see which exchanges actually arrived.
    // この診断用ルートは公開操作ではない。テストケースはドレイン停止の後にこれを読み、実際にどのやり取りが
    // 届いたかを確認する。
    if (path.slice(PREFIX.length) === 'requests') {
      respond(response, 200, { protocolVersion: 2, requests });
      return;
    }
    if (stopped) {
      closed(response);
      return;
    }
    try {
      switch (path.slice(PREFIX.length)) {
        case 'begin':
          begin(response, body);
          return;
        case 'read':
          read(response, body);
          return;
        case 'renew':
          renew(response, body);
          return;
        case 'stop-drained':
          stopDrained(response, body);
          return;
        default:
          respond(response, 404, {});
      }
    } catch (refused) {
      respond(response, refused.status ?? 409, {
        code: refused.code ?? CLOSED,
        error: refused.message,
      });
    }
  });
});

// 【補足】HTTP ステータスとエラーコードを持つ Error を作る。ハンドラーはこれを throw し、
// サーバー側の catch で応答に変換される。
function refusal(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

/** Idempotent per execution: a recovered dispatch gets the same channel. （実行単位で冪等: 回復したディスパッチは同じチャネルを受け取る） */
function begin(response, body) {
  const { reference, capture, expiresAt, captureId } = body;
  if (
    !reference ||
    !capture ||
    capture.capturePolicy !== 'complete_required' ||
    typeof captureId !== 'string' ||
    !/^[a-z0-9_-]{1,128}$/.test(captureId) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    throw refusal(
      'managed_runtime_publication_invalid',
      'Publication begin is invalid.',
      400,
    );
  }
  // The shipped worker keys the idempotent retry on the execution alone: the
  // request digest — which covers the binding generation — is the fence, so a
  // re-begin with a changed generation is the closed-lane refusal, not a
  // second channel whose cursors restart at zero.
  // 本番ワーカーは冪等な再試行のキーを実行（executionCallId）だけにしている。要求ダイジェスト
  // （バインディング世代を含む）がフェンスになるため、世代を変えた再 begin は「閉じたレーン」として拒否され、
  // カーソルが 0 から始まる 2 つ目のチャネルにはならない。
  const existing = [...channels.values()].find(
    (channel) => channel.executionCallId === capture.executionCallId,
  );
  if (existing) {
    // The captured input is fixed at begin; only the horizon may move.
    // キャプチャの入力は begin 時点で固定される。動かしてよいのは期限（horizon）だけ。
    if (
      existing.captureId !== captureId ||
      existing.requestDigest !== digestOf(reference, capture, captureId)
    ) {
      throw refusal(
        CLOSED,
        'Publication channel was opened for another capture.',
      );
    }
    // A lapsed horizon revives on its owner's re-begin: the fresh expiresAt
    // plus the identical request digest are the authorization.
    // 期限切れのチャネルも、所有者が再 begin すれば復活する。新しい expiresAt と同一の要求ダイジェストが
    // その認可の根拠になる。
    existing.horizon = Math.max(existing.horizon, expiresAt);
    respond(response, 200, {
      protocolVersion: 2,
      channelId: existing.channelId,
    });
    return;
  }
  const channelId = randomUUID();
  channels.set(channelId, {
    channelId,
    executionCallId: capture.executionCallId,
    captureId,
    requestDigest: digestOf(reference, capture, captureId),
    horizon: expiresAt,
    streams: { stdout: blocks(stdout), stderr: blocks(stderr) },
    delivered: { stdout: -1, stderr: -1 },
    acknowledged: { stdout: -1, stderr: -1 },
    finalReceipt: referenceOf(
      JSON.stringify({ type: 'final', channelId, captureId }),
    ),
  });
  respond(response, 200, { protocolVersion: 2, channelId });
}

// 【補足】要求の同一性を表すダイジェスト。参照（セッション・プロンプト・呼び出し ID・引数ダイジェスト）と
// キャプチャ情報（テナント・セッション・ターン・実行 ID・バインディング世代・ポリシー）と captureId を
// 配列にして JSON 化し SHA-256 を取る。どれか 1 つでも違えば別の要求とみなされる。
function digestOf(reference, capture, captureId) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        reference.sessionId,
        reference.promptId,
        reference.callId,
        reference.argsDigest,
        capture.tenantId,
        capture.sessionId,
        capture.turnId,
        capture.executionCallId,
        capture.bindingGeneration,
        capture.capturePolicy,
        captureId,
      ]),
    )
    .digest('hex');
}

function channelOf(body) {
  const channel = channels.get(body.channelId);
  if (!channel) {
    throw refusal(CLOSED, 'Managed Runtime publication is closed.');
  }
  return channel;
}

// 【補足】channelOf() に加えて期限切れでないことも要求する。read（ドレイン系操作）で使う。
function live(body) {
  const channel = channelOf(body);
  if (channel.horizon <= Date.now()) {
    throw refusal(CLOSED, 'Managed Runtime publication channel expired.');
  }
  return channel;
}

// 【補足】ストリーム（stdout/stderr）の指定シーケンスのブロックを返す。カーソルは 2 つ:
//   - delivered: これまでに渡した最大シーケンス
//   - acknowledged: Broker が「受け取り済み」と確認した最大シーケンス
// Broker は次に読むシーケンスと、直前までの確認済みシーケンスを同時に送ってくる（ack を相乗りさせる方式）。
function read(response, body) {
  const channel = live(body);
  const { streamId, sequence, acknowledgedSequence } = body;
  if (
    !(streamId === 'stdout' || streamId === 'stderr') ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    !Number.isSafeInteger(acknowledgedSequence) ||
    acknowledgedSequence < -1 ||
    // Mirror the shipped worker: an ack may not exceed the bytes already
    // delivered on this stream, and the next read may not skip past the
    // acknowledged cursor. (managed-external-publication.ts:354-358)
    // 本番ワーカーと同じ検査。確認応答はこのストリームで既に渡したシーケンスを超えてはならず、次の読み取りは
    // 確認済みカーソルの次（+1）より先へ飛ばしてはならない。
    acknowledgedSequence > channel.delivered[streamId] ||
    sequence >
      Math.max(channel.acknowledged[streamId], acknowledgedSequence) + 1
  ) {
    throw refusal(CLOSED, 'Managed Runtime publication is closed.');
  }
  const parts = channel.streams[streamId];
  if (sequence >= parts.length) {
    throw refusal(CLOSED, 'Managed Runtime publication is closed.');
  }
  if (neverReady) {
    // The shipped worker answers pending above both cursor writes, so a
    // pending read mutates no cursor state.
    // 本番ワーカーは両方のカーソル更新より前で pending を返すので、pending の読み取りはカーソル状態を
    // 一切変更しない。
    respond(response, 200, { protocolVersion: 2, state: 'pending' });
    return;
  }
  channel.acknowledged[streamId] = Math.max(
    channel.acknowledged[streamId],
    acknowledgedSequence,
  );
  if (sequence > channel.delivered[streamId]) {
    channel.delivered[streamId] = sequence;
  }
  const block = parts[sequence];
  respond(response, 200, {
    protocolVersion: 2,
    state: 'ready',
    bytes: block.toString('base64'),
    exitCode,
    signal: null,
    receipt: {
      channelId: channel.channelId,
      streamId,
      sequence,
      byteLength: block.length,
      digest: createHash('sha256').update(block).digest('hex'),
      eof: block.length === 0,
    },
  });
}

// 【補足】チャネルの期限（horizon）を延長する。期限切れでも存在するチャネルなら復活できる。
function renew(response, body) {
  const channel = channelOf(body);
  if (!Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now()) {
    throw refusal(CLOSED, 'Managed Runtime publication is closed.');
  }
  // A lapsed horizon revives on its owner's renewal, as on re-begin.
  // Only ever forward: a stale renewal must not shorten a live channel.
  // 期限切れのチャネルも、所有者が更新すれば再 begin と同様に復活する。期限は前進のみで、
  // 古い更新要求が生きているチャネルの期限を縮めてはならない。
  channel.horizon = Math.max(channel.horizon, body.expiresAt);
  respond(response, 200, { protocolVersion: 2, renewed: true });
}

/**
 * The lane's only retirement proof. Every stream's EOF must have been
 * acknowledged, or the captured bytes are still owed and the stop is undrained.
 *
 * 日本語
 * このレーンを退役させるための唯一の証明。すべてのストリームの EOF が確認済みでなければ、キャプチャした
 * バイトをまだ渡し切っていないので、停止は undrained（未ドレイン）となる。
 * 【補足】全チャネルがドレイン済みなら stopped=true にして、全チャネルの識別情報から作った proof と
 * チャネルごとの最終受領書（finalReceipt）を返す。未完了チャネルがあればその ID 一覧を返す（200 / undrained）。
 */
function stopDrained(response, body) {
  if (body.channel !== 'all') {
    throw refusal(
      'managed_runtime_publication_invalid',
      'Publication stop is invalid.',
      400,
    );
  }
  const undrained = [...channels.values()].filter(
    (channel) =>
      channel.acknowledged.stdout < channel.streams.stdout.length - 1 ||
      channel.acknowledged.stderr < channel.streams.stderr.length - 1,
  );
  if (undrained.length > 0) {
    respond(response, 200, {
      protocolVersion: 2,
      state: 'undrained',
      channels: undrained.map((channel) => channel.channelId),
    });
    return;
  }
  stopped = true;
  const payload = JSON.stringify(
    [...channels.values()]
      .map((channel) => [
        channel.channelId,
        channel.captureId,
        channel.requestDigest,
      ])
      .sort(),
  );
  respond(response, 200, {
    protocolVersion: 2,
    state: 'drained',
    proof: referenceOf(payload),
    receipts: [...channels.values()].map((channel) => ({
      channelId: channel.channelId,
      receipt: channel.finalReceipt,
    })),
  });
}

// 【補足】ポート 0（OS が空きポートを割り当て）で待ち受け、準備完了を ready JSON として stdout に 1 行で通知する。
// 起動側（Java のフィクスチャ）はこの行を読んで接続先 URL を知る。
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(
    `${JSON.stringify({
      type: 'ready',
      version: 2,
      managedContext: MANAGED_CONTEXT,
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
      url: `http://127.0.0.1:${server.address().port}`,
    })}\n`,
  );
});

// 【補足】SIGTERM / SIGINT で HTTP サーバーを閉じてから正常終了する。
const stop = () => server.close(() => process.exit(0));
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
