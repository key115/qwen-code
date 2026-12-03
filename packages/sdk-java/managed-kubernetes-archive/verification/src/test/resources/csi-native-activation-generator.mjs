/** Native producer bytes for the explicitly invoked Java SQL integration gate. （明示的に実行する Java の SQL 結合テストゲート用に、本物の TypeScript 実装が出力する「ネイティブ」なバイト列を生成する。） */
// 【補足】このファイルの役割:
// Java の WorkspaceCsiNativeActivationGateTest（verification/src/test/java/.../persistence/）が setUp で
// `node generator.mjs <input.json> <出力ディレクトリ>` として子プロセス実行するフィクスチャ生成スクリプト。
// 1. packages/core / packages/cli の dist（ビルド済み JS）から、管理セッションの本番実装
//    （LocalManagedSessionAuthority、HTTP セッションストアアダプター、Hosted ハーネス契約）を読み込む。
// 2. 127.0.0.1 に「セッションストア API」を模した HTTP コレクター（記録係）を立て、本番アダプターから届く
//    リクエストとコミット内容（ジャーナルのレコードバイト、リソース）をそのまま記録する。
// 3. アクティベーション（ワーカーがセッションの書き込み権を得ること）や入力投入を実行し、
//    記録結果を native-fixture.json / all-http-requests*.json に書き出す。
// Java 側はこのバイト列を実際の SQL ストアに流し込み、「本物の Node 実装が出すデータを Java が受理できるか」を検証する。
// input.conversation が true の場合は csi-native-text-turns.mjs に処理を委ね、会話ターンのフィクスチャを作る。
// 【補足】.mjs はファイル単位で ESM（import/export）として扱われる拡張子。トップレベル await が使える。
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { pathToFileURL, URL } from 'node:url';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
// 【補足】Java 側がリポジトリのルートを作業ディレクトリ（cwd）にして起動するので、dist のパスを cwd 基準で組み立てる。
// argv[2]: 入力 JSON のパス、argv[3]: 生成物を書き出すディレクトリ。
const root = process.cwd();
const evidence = pathToFileURL(process.argv[3] + '/');
const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
const authorityModule = pathToFileURL(
  root + '/packages/core/dist/src/managed-runtime/managed-session-authority.js',
);
const adapterModule = pathToFileURL(
  root +
    '/packages/core/dist/src/managed-runtime/http-managed-session-store.js',
);
const hostedModule = pathToFileURL(
  root + '/packages/cli/dist/src/serve/hosted-harness-contract.js',
);
const { LocalManagedSessionAuthority } = await import(authorityModule.href);
const { createHttpManagedSessionStores } = await import(adapterModule.href);
const { createHostedHarnessContract } = await import(hostedModule.href);
const { createManagedHarnessHandle } = await import(
  pathToFileURL(
    root + '/packages/core/dist/src/managed-runtime/managed-harness-factory.js',
  ).href
);
// 【補足】Hosted ハーネスの契約情報（bootId などを含む）。bootId をライター ID・ワーカー ID として使う。
const contract = createHostedHarnessContract(input.capabilityDigest);
const writerId = contract.bootId;
const token = randomBytes(32).toString('base64url');
// 【補足】HTTP コレクターが保持する状態（本物のセッションストアの最小限の模倣）:
//   requests: 受信した全リクエスト、commits: コミット要求の詳細、resources: 保存されたリソース（ID → 内容）
//   state / writerGeneration / leaseUntil: ライター（書き込み権）の状態・世代・リース期限
//   sequence / lastDigest / activationEpoch: ジャーナルのコミット済み位置・最後のダイジェスト・アクティベーション世代
const requests = [],
  commits = [],
  resources = new Map();
let leaseUntil = 0,
  state = 'SEALED',
  writerGeneration = 0,
  sequence = 0,
  activationEpoch = 0,
  latestCheckpointResourceId = null,
  lastDigest = null;
const transactions = [];
// 【補足】決定的な時計。呼ばれるたびに 1ms ずつ進む。実時計を使うとタイムスタンプが実行ごとに揺れて
// フィクスチャを比較しにくくなるため、LocalManagedSessionAuthority には now() としてこれを渡す。
const initialClock = Date.now();
let nativeClock = initialClock,
  clockCalls = 0;
const now = () => {
  clockCalls++;
  return nativeClock++;
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
// 【補足】writers:acquire / writers:renew に返す「書き込み権の付与情報」を現在の状態から作る。
// lastDigest が null のときはプロパティ自体を省く（`...(条件 ? {} : {...})` はオブジェクトの条件付き展開）。
const grant = () => ({
  writerGeneration,
  leaseUntil,
  journalRevision: transactions.length,
  committedSequence: sequence,
  ...(lastDigest === null ? {} : { lastCommitDigest: lastDigest }),
  activationEpoch,
  replayed: false,
});
// 【補足】セッションストア API を模した HTTP コレクター。
// 対応ルート（/internal/managed-session-store/v1/sessions/{sessionId} 配下）:
//   POST /writers:acquire（書き込み権取得）、POST /writers:renew（リース延長）、POST /writers:seal（封印）、
//   GET /restore（現在状態）、GET /transactions（トランザクション一覧）、POST /transactions:commit（コミット）、
//   GET /resources/{id}（リソース本体）
// 想定外のセッション・パス・メソッドは 500 を返して異常を表面化させる。
const server = http.createServer(async (req, res) => {
  try {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = raw ? JSON.parse(raw) : null;
    requests.push({
      method: req.method,
      path: req.url,
      headers: req.headers,
      rawBody: raw,
      body,
      rawBodySha256: hash(Buffer.from(raw)),
    });
    const prefix =
      '/internal/managed-session-store/v1/sessions/' +
      encodeURIComponent(input.sessionKey.sessionId);
    if (!url.pathname.startsWith(prefix + '/'))
      throw new Error('Foreign Session path');
    const suffix = url.pathname.slice(prefix.length);
    const method = suffix.startsWith('/resources/')
      ? 'GET'
      : {
          '/writers:acquire': 'POST',
          '/writers:renew': 'POST',
          '/writers:seal': 'POST',
          '/restore': 'GET',
          '/transactions': 'GET',
          '/transactions:commit': 'POST',
        }[suffix];
    if (!method || req.method !== method)
      throw new Error('Unsupported collector route');
    let answer;
    if (suffix === '/writers:acquire') {
      writerGeneration++;
      state = 'ACTIVE';
      leaseUntil = Date.now() + 300000;
      answer = grant();
    } else if (suffix === '/writers:renew') {
      leaseUntil = Date.now() + 300000;
      answer = grant();
    } else if (suffix === '/writers:seal') {
      state = 'SEALED';
      answer = { writerGeneration, state, replayed: false };
    } else if (suffix === '/restore') {
      // 【補足】診断リソース（managed-execution-diagnostics）が保存済みなら storageVersion 4、無ければ 1 を返す。
      answer = {
        state,
        storageVersion: [...resources.values()].some(
          (value) => value.resource.kind === 'managed-execution-diagnostics',
        )
          ? 4
          : 1,
        writerGeneration,
        journalRevision: transactions.length,
        committedSequence: sequence,
        ...(lastDigest === null ? {} : { lastCommitDigest: lastDigest }),
        activationEpoch,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
        ...(latestCheckpointResourceId === null
          ? {}
          : { latestCheckpointResourceId }),
      };
    } else if (suffix === '/transactions') {
      let after = Number(url.searchParams.get('afterRevision') ?? 0),
        limit = Number(url.searchParams.get('limit') ?? 100);
      const rows = transactions.slice(after, after + limit);
      answer = {
        transactions: rows,
        nextRevision: after + rows.length,
        hasMore: after + rows.length < transactions.length,
      };
    } else if (suffix === '/transactions:commit') {
      // 【補足】コミット要求の検証と記録:
      // 1. レコードバイト（base64）の SHA-256 が recordDigest と一致するか確認
      // 2. 同梱リソースはバイト長・ダイジェストを確認して保存。本体なし（参照のみ）のリソースは既存であることを確認
      // 3. 生の要求と、改行区切り JSON（NDJSON）のレコードを解析した結果を commits に残す
      // 4. トランザクションを追加し、コミット済みシーケンス等の状態を進める
      const bytes = Buffer.from(body.recordBytesBase64, 'base64');
      if (hash(bytes) !== body.recordDigest)
        throw new Error('Actual adapter record digest mismatch');
      for (const r of body.resources) {
        if (r.bytesBase64 !== null && r.bytesBase64 !== undefined) {
          const rb = Buffer.from(r.bytesBase64, 'base64');
          if (hash(rb) !== r.digest || rb.byteLength !== r.byteLength)
            throw new Error('Actual adapter resource bytes mismatch');
          resources.set(r.resourceId, {
            ref: {
              resourceId: r.resourceId,
              kind: r.kind,
              schemaVersion: r.schemaVersion,
              byteLength: r.byteLength,
              digest: r.digest,
            },
            bytesBase64: r.bytesBase64,
            rawUtf8: rb.toString('utf8'),
          });
        } else if (!resources.has(r.resourceId))
          throw new Error('Actual native referenced resource missing');
      }
      commits.push({
        request: body,
        rawBody: raw,
        rawBodySha256: hash(Buffer.from(raw)),
        recordBytesBase64: body.recordBytesBase64,
        recordUtf8: bytes.toString('utf8'),
        parsedRecords: bytes
          .toString('utf8')
          .trimEnd()
          .split('\n')
          .map((v) => JSON.parse(v)),
      });
      let revision = transactions.length + 1;
      transactions.push({
        ...body,
        journalRevision: revision,
        recordEncoding: 'identity',
        byteLength: bytes.byteLength,
      });
      sequence = body.lastSequence;
      lastDigest = body.commitDigest;
      activationEpoch = body.activationEpoch;
      if (body.latestCheckpointResourceId !== null)
        latestCheckpointResourceId = body.latestCheckpointResourceId;
      answer = {
        journalRevision: revision,
        transactionId: body.transactionId,
        commandId: body.commandId,
        operation: body.operation,
        firstSequence: body.firstSequence,
        lastSequence: body.lastSequence,
        committedSequence: body.lastSequence,
        commitDigest: body.commitDigest,
        replayed: false,
      };
    } else if (suffix.startsWith('/resources/')) {
      const r = resources.get(
        decodeURIComponent(suffix.slice('/resources/'.length)),
      );
      if (!r) throw new Error('Unknown native resource');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Qwen-Resource-Kind': r.ref.kind,
        'X-Qwen-Resource-Schema-Version': String(r.ref.schemaVersion),
        'X-Qwen-Resource-Digest': r.ref.digest,
      });
      res.end(Buffer.from(r.bytesBase64, 'base64'));
      return;
    } else throw new Error('Unsupported collector path ' + suffix);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(answer));
  } catch (error) {
    res.writeHead(500, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({
        error: { code: 'owned_collector_failure', message: String(error) },
      }),
    );
  }
});
// 【補足】ポート 0 で空きポートを自動選択し、本番の HTTP ストアアダプターをそこへ向ける。
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
let stores;
try {
  stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:' + address.port,
    sessionKey: input.sessionKey,
    writerId,
    writerToken: token,
    leaseDurationMs: 300000,
    requestTimeoutMs: 10000,
  });
  // 【補足】会話モード: 実際の会話ターン（LLM 応答込み）を csi-native-text-turns.mjs で生成する。
  if (input.conversation) {
    const { generateNativeTextTurns } = await import(
      './csi-native-text-turns.mjs'
    );
    const observations = await generateNativeTextTurns(
      stores,
      input,
      contract,
      evidence,
      root,
    );
    await writeFile(
      new URL('native-fixture.json', evidence),
      JSON.stringify(
        {
          input,
          writerId,
          workerId: contract.bootId,
          writerToken: token,
          commits,
          resources: [...resources.values()],
          observations,
          provenance: {
            backend:
              'owned HTTP collector; actual SQL admission is in the Java gate',
            manufacturedNativeEvents: false,
            privateExecuteHostedTurn: false,
            sharedHostedTurn: input.streamed === true,
            privateHttpAttachment: false,
          },
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    // 【補足】アクティベーションモード:
    // 1. ジャーナルを開き、セッション定義（managed-definition）とルートスナップショット（managed-root）を保存
    // 2. LocalManagedSessionAuthority を作成（ジャーナルに genesis を書く）
    // 3. アクティベーションをインストール → 延長 → 初回チェックポイント作成 → 再延長
    // 4. 入力を 2 件投入（5000 文字の長文を含むもの、未処理のまま残すもの）
    // 各ステップでコレクターに届いたコミット要求が、Java 側テストの入力データになる。
    const journal = await stores.journalStore.open({
      sessionKey: input.sessionKey,
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-definition',
      Buffer.from(
        JSON.stringify({
          engine: 'managed',
          sessionId: input.sessionKey.sessionId,
          toolProfile: input.toolProfile,
        }),
      ),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-root',
      Buffer.from(JSON.stringify({ cwd: input.cwd })),
    );
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      resources: stores.resourceStore,
      sessionKey: input.sessionKey,
      cwd: input.cwd,
      version: 'hosted-harness/1',
      now,
      create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
    });
    const first = await authority.installActivation({
      activationId: randomUUID(),
      workerId: contract.bootId,
      leaseDurationMs: 60000,
    });
    const renewed = await authority.renewActivation({ leaseDurationMs: 90000 });
    const initialCheckpoint = await createManagedHarnessHandle({
      authority,
      activation: first,
    }).ensureCheckpoint();
    const afterCheckpointRenewal = await authority.renewActivation({
      leaseDurationMs: 90000,
    });
    // 【補足】入力投入のヘルパー。入力本文（managed-input）と受付情報（managed-admission）をリソースとして保存し、
    // authority.submitInput() でジャーナルに入力イベントをコミットする。
    async function submitInput(prompt) {
      const promptId = randomUUID();
      const bytes = Buffer.from(JSON.stringify(prompt));
      const digest = hash(bytes);
      const contentRef = await stores.resourceStore.publish(
        'managed-input',
        bytes,
      );
      const admissionRef = await stores.resourceStore.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId, digest: 'sha256:' + digest })),
      );
      return authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey: input.sessionKey,
          contentDigest: digest,
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: 'hosted-harness',
          contentRef,
          admissionRef,
          deadline: null,
          wakeReason: 'input',
        },
      );
    }
    await submitInput([
      { type: 'text', text: '原始输入\n' + '文'.repeat(5000) },
      { type: 'text', text: 'second block' },
    ]);
    await authority.renewActivation({ leaseDurationMs: 90000 });
    await submitInput([{ type: 'text', text: 'unsettled second input' }]);
    const fixture = {
      format: 'csi-native-activation-test-generator/1',
      generatedAt: new Date().toISOString(),
      input,
      hostedContract: contract,
      writerId,
      workerId: contract.bootId,
      writerToken: token,
      first,
      renewed,
      initialCheckpoint,
      afterCheckpointRenewal,
      clock: {
        initialClock,
        finalClock: nativeClock,
        clockCalls,
        incrementMs: 1,
      },
      genesisDefinitionRef: definitionRef,
      rootSnapshotRef,
      commits,
      resources: [...resources.values()],
      rawRequestsBeforeCollectorCleanup: requests.slice(),
      provenance: {
        authorityModule: authorityModule.href,
        httpAdapterModule: adapterModule.href,
        hostedContractModule: hostedModule.href,
        usesDefaultFetch: true,
        usesRealOwnedLoopbackHttp: true,
        backend: 'owned response collector only; not Java or SQL acceptance',
        manufacturedJournalMarkerOrPositiveBody: false,
      },
    };
    await writeFile(
      new URL('native-fixture.json', evidence),
      JSON.stringify(fixture, null, 2) + '\n',
    );
  }
  await stores.close();
  await writeFile(
    new URL('all-http-requests.json', evidence),
    JSON.stringify(requests, null, 2) + '\n',
  );
  console.log(
    JSON.stringify({
      status: 'generated',
      fixture: new URL('native-fixture.json', evidence).pathname,
      operations: commits.map((x) => x.request.operation),
      writerId,
      workerId: contract.bootId,
      serverPort: address.port,
      serverOwned: true,
    }),
  );
} finally {
  await writeFile(
    new URL('all-http-requests-final.json', evidence),
    JSON.stringify(requests, null, 2) + '\n',
  );
  if (stores)
    try {
      await stores.close();
    } catch {
      // Collector shutdown must still run when store cleanup fails.
      // ストアの後始末が失敗しても、コレクター（HTTP サーバー）の停止は必ず実行する。
    }
  const collectorClosed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await collectorClosed;
}
