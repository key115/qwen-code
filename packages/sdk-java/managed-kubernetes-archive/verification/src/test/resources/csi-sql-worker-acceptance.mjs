/** Real SQL/HTTP/file acceptance with explicitly mapped placement and mount provenance. （本物の SQL・HTTP・ファイル操作をつないだ受け入れ試験。配置とマウントの出所はテスト側で明示的に対応付ける。） */
// 【補足】このファイルの役割:
// Java の WorkspaceCsiSqlWorkerMySqlIT（verification/src/test/java/.../persistence/）が
// `node producer.mjs <input.json> <出力ディレクトリ>` として子プロセス起動する Node 側の試験本体。
// 本物の TypeScript CSI ファイルワーカー（packages/cli/dist の managed-csi-file-worker.js）を起動し、
// Java 側の Runtime Broker（input.broker）と、Java の SQL ストアへ中継するテスト用アダプター（input.adapter）を使って、
// 「ファイルを書き換える 2 ターンの会話」を最後まで実行する。結果は result.json に書き、Java 側が検証する。
// 大まかな流れ:
//   1. 一時ワークスペースを作り、Kubernetes の CSI マウントに見えるよう一部の関数を差し替える（下記「プラットフォーム偽装」）
//   2. ワーカーを起動し、管理セッションを作成、ファイル履歴（file history）を Broker に bind
//   3. ターン 1: write_file で marker.txt を beta に、ターン 2: edit で gamma に変更
//      （input.hostedProducer なら csi-hosted-file-turns.mjs の本物の Hosted プロデューサーで、
//        そうでなければこのファイル内で手順を 1 つずつ組み立てて実行）
//   4. 各段階で、不正なトークン・リース・所有者・コンテキストの要求が拒否されファイルが変わらないことを確認
//   5. 任意で退役（retirement）やコールドリカバリ（元ワーカーの停止後に別ワーカーが引き継ぐ）も検証
//   6. 後始末で差し替えた関数を全部元に戻す
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（managed-kubernetes-archive/README.md 参照）。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

// 【補足】Java 側はリポジトリルートを cwd にして起動する。QWEN_HOME / QWEN_RUNTIME_DIR を出力ディレクトリ配下に
// 隔離し、開発者のマシンの設定や実行時データに影響されないようにする。
const root = process.cwd();
const input = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const output = process.argv[3];
process.env.QWEN_HOME = path.join(output, 'home');
process.env.QWEN_RUNTIME_DIR = path.join(output, 'runtime');
const key = input.sessionKey;
// 【補足】core / cli のビルド済みモジュール（dist）を読むためのパスヘルパー。以下で本番実装を動的 import する。
const core = (name) =>
  pathToFileURL(`${root}/packages/core/dist/src/${name}.js`).href;
const cli = (name) =>
  pathToFileURL(`${root}/packages/cli/dist/src/serve/${name}.js`).href;
const { createHttpManagedSessionStores } = await import(
  core('managed-runtime/http-managed-session-store')
);
const { openManagedSession } = await import(
  core('managed-runtime/managed-session-assembly')
);
const { enableManagedSessionDiagnostics } = await import(
  core('managed-runtime/managed-session-diagnostics')
);
const { enableManagedExecutionDiagnostics } = await import(
  core('managed-runtime/managed-execution-diagnostics')
);
const { createManagedHarnessHandle } = await import(
  core('managed-runtime/managed-harness-factory')
);
const { ManagedHookActivationController } = await import(
  core('managed-runtime/managed-hook-activation')
);
const { TurnBudget } = await import(core('core/turn-budget'));
const { managedToolDigest, managedToolResponseParts } = await import(
  core('tools/managed-tool-protocol')
);
const { convertToFunctionResponse } = await import(
  core('core/coreToolScheduler')
);
const { ManagedCsiMount } = await import(cli('managed-csi-mount'));
const { ManagedCsiRootDirectory } = await import(
  cli('managed-csi-root-directory')
);
const { startManagedCsiFileWorker } = await import(
  cli('managed-csi-file-worker')
);
const { computeManagedContextDigest } = await import(
  cli('managed-workspace-binding')
);

const headers = {
  authorization: `Bearer ${input.operatorToken}`,
  'content-type': 'application/json',
  'cache-control': 'no-store',
};
// 【補足】checks: 「不正な要求が拒否された」ことを確認できた項目名の一覧（最後に件数を result.json に出す）。
const checks = [];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
// 【補足】JSON を POST し、期待した HTTP ステータスかを確認して応答 JSON を返すヘルパー。
// supplied でヘッダーを、expected で期待ステータス（拒否の確認では 401 / 409 など）を変えられる。
async function post(
  origin,
  route,
  body,
  supplied = headers,
  expected = 200,
  label = route,
) {
  const response = await fetch(new URL(route, origin), {
    method: 'POST',
    headers: supplied,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const answer = await response.json();
  assert.equal(
    response.status,
    expected,
    `${label} (${route}): ${JSON.stringify(answer)}`,
  );
  return answer;
}
// 【補足】fixture(): Java 側アダプターのテスト専用ルート（/fixture:setup、/fixture:inspect など）を呼ぶ。
// DB の状態確認や、Pod 情報の用意、リースの状態確認などに使う。
// broker(): Runtime Broker の内部 API を呼ぶ。共通項目（プロトコル版、リクエスト ID、セッション ID）を自動で付ける。
const fixture = (route, body = {}) => post(input.adapter, route, body);
const broker = (route, body = {}) =>
  post(input.broker, `/internal/runtime-broker/v1${route}`, {
    protocolVersion: 1,
    requestId: randomUUID(),
    harnessSessionId: key.sessionId,
    runtimeSessionId: key.sessionId,
    ...body,
  });

// This platform facade delegates all file operations to real handles/inodes.
// It does not intercept authentication, SQL native fetch, composition, tools or results.
//
// 日本語
// このプラットフォームの見せかけ（facade）は、すべてのファイル操作を本物のファイルハンドル/inode に委譲する。
// 認証、SQL のネイティブ取得、組み立て、ツール、結果には割り込まない。
// 【補足】プラットフォーム偽装の目的:
// 本番の CSI ワーカーは「Linux 上で Kubernetes の CSI ボリュームがマウントされている」ことを前提に、
// /proc/self/fd/<番号> 経由でファイルを開いたり、マウント情報（デバイス番号・マウント ID）を照合したりする。
// テスト環境にはその実マウントがないので、次の最小限だけを差し替えて、実際のファイル I/O は一時ディレクトリで本当に行う:
//   - fs.open / lstat / mkdir / readdir / unlink: /proc/self/fd/N のパスを、そのハンドルが指す実パスに変換してから実行
//   - process.platform: 'linux' に見せる
//   - ManagedCsiMount.kernelObservation / rootDirectory、ManagedCsiRootDirectory.open: マウント情報とルートを一時ディレクトリに対応付け
//   - Server.prototype.listen: ワーカーの待ち受けを 127.0.0.1 の空きポートに固定
// native には差し替え前の本物の fs 関数を退避しておき、finally で元に戻す。
const native = Object.fromEntries(
  ['open', 'lstat', 'mkdir', 'readdir', 'unlink'].map((name) => [
    name,
    fs[name],
  ]),
);
const actualPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const workspace = await fs.realpath(
  await fs.mkdtemp(path.join(output, 'workspace-')),
);
const rootHandle = await native.open(
  workspace,
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
);
// 【補足】ワークスペースのデバイス番号（dev）から Linux の major:minor 番号を計算し、偽のマウント情報を作る。
// ビット演算は glibc の major()/minor() マクロと同じ計算（BigInt なので末尾に n が付く）。
const stats = await rootHandle.stat({ bigint: true });
const dev = stats.dev;
const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
const mount = {
  mountId: '9',
  device: `${major}:${minor}`,
  source: '/dev/nvme1n1',
  diskSerial: 'owned-serial',
  rootDevice: dev.toString(),
  rootInode: stats.ino.toString(),
};
// 【補足】handles: ファイルディスクリプタ番号 → 実パス の対応表。opened: このテスト中に開いたままのハンドル
// （退役後に全部閉じられたかの確認と、後始末に使う）。
const handles = new Map([[rootHandle.fd, workspace]]);
const opened = new Set();
// Translate unconditionally, as managed-csi-mount.test.ts does: this fixture
// fakes the mount, so the owned descriptors are the ones in `handles` whether
// or not the host really exposes /proc/self/fd.
//
// 日本語
// managed-csi-mount.test.ts と同様に、常に変換する。このフィクスチャはマウントを偽装しているので、
// ホストが本当に /proc/self/fd を提供しているかどうかに関係なく、管理対象のディスクリプタは `handles` にあるものとなる。
// 【補足】例: handles に 12 → /tmp/x/workspace-abc があれば、'/proc/self/fd/12/marker.txt' は
// '/tmp/x/workspace-abc/marker.txt' に変換される。未知の番号はテストの誤りなので assert で止める。
const mappedAddress = (file) => {
  if (process.platform !== 'linux' || typeof file !== 'string') return file;
  const matched = /^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/.exec(file);
  if (!matched) return file;
  const address = handles.get(Number(matched[1]));
  assert.ok(address, 'Unknown owned proc-fd address');
  return matched[2] ? path.join(address, matched[2]) : address;
};
// 【補足】差し替え前のメソッド定義を退避（finally で Object.defineProperty により復元する）。
const originalMount = Object.getOwnPropertyDescriptors(
  ManagedCsiMount.prototype,
);
const originalRootDirectoryOpen = Object.getOwnPropertyDescriptor(
  ManagedCsiRootDirectory,
  'open',
);
const nativeRootDirectory = ManagedCsiMount.prototype.rootDirectory;
const nativeListen = Server.prototype.listen;
let retirementJoined = false;
let worker, stores, session;
try {
  await fs.writeFile(path.join(workspace, 'marker.txt'), 'alpha\n', {
    mode: 0o640,
  });
  // 【補足】Java 側にマウント情報を渡し、ワーカー起動用の情報（boot: トークン・リース・識別情報など）と
  // Pod の情報（UID・名前空間・ノード名）を受け取る。
  const { boot, pod } = await fixture('/fixture:setup', { mount });
  Object.defineProperty(process, 'platform', {
    value: 'linux',
    configurable: true,
  });
  // 【補足】fs 関数の差し替え。open の場合は返ったハンドルを handles / opened に登録し、
  // close したら登録から外れるように close もラップする。
  for (const name of ['open', 'lstat', 'mkdir', 'readdir', 'unlink']) {
    fs[name] = async (file, ...args) => {
      const address = mappedAddress(file);
      const result = await native[name](address, ...args);
      if (name === 'open') {
        handles.set(result.fd, String(address));
        opened.add(result);
        const close = result.close.bind(result);
        const fd = result.fd;
        result.close = async () => {
          await close();
          handles.delete(fd);
          opened.delete(result);
        };
      }
      return result;
    };
  }
  ManagedCsiMount.prototype.kernelObservation = async () => ({
    mountId: mount.mountId,
    device: mount.device,
    source: mount.source,
  });
  ManagedCsiRootDirectory.open = async (mountRoot, device) => {
    assert.equal(mountRoot, boot.context.mountRoot);
    return originalRootDirectoryOpen.value.call(
      ManagedCsiRootDirectory,
      workspace,
      device,
    );
  };
  ManagedCsiMount.prototype.rootDirectory = async function () {
    const directory = await nativeRootDirectory.call(this);
    if (directory === undefined) return undefined;
    assert.equal(directory, boot.context.mountRoot);
    return workspace;
  };
  Server.prototype.listen = function () {
    return Reflect.apply(nativeListen, this, [0, '127.0.0.1']);
  };
  process.env.QWEN_POD_UID = pod.uid;
  process.env.QWEN_POD_NAMESPACE = pod.namespace;
  process.env.QWEN_NODE_NAME = pod.nodeName;
  // 【補足】本物の CSI ファイルワーカーを起動。起動後すぐ listen の差し替えを戻し、ワーカーの URL を Java 側に通知、
  // Broker でツールセッションを確保（bootstrap）する。
  worker = await startManagedCsiFileWorker(boot);
  Server.prototype.listen = nativeListen;
  await fixture('/fixture:worker', { url: worker.ready.context.url });
  await broker('/tool-sessions:acquire', { turnKind: 'bootstrap' });
  // 【補足】セッションストアへの書き込み者（writer）の ID とトークン。
  // coldRecovery では、後で「元の書き込み者の古い要求を再送しても拒否される」ことを確かめるため、
  // fetch をラップして最初に成功した recordToolResult（ツール結果記録）のコミット要求を originalReceiptRequest に保存する。
  // また、リースを 10 秒と短くして自然に期限切れさせる。
  const writerId = randomUUID();
  const writerToken = randomBytes(32).toString('base64url');
  let originalReceiptRequest;
  let coldRefusalChecks = 0;
  stores = createHttpManagedSessionStores({
    baseUrl: input.adapter,
    sessionKey: key,
    writerId,
    writerToken,
    leaseDurationMs: input.coldRecovery ? 10000 : 300000,
    requestTimeoutMs: 20000,
    ...(input.coldRecovery
      ? {
          fetchFn: async (url, options) => {
            const response = await fetch(url, options);
            if (
              response.ok &&
              /\/transactions:commit(?:-v2)?$/u.test(new URL(url).pathname) &&
              JSON.parse(options.body).operation === 'recordToolResult'
            )
              originalReceiptRequest = { url, options };
            return response;
          },
        }
      : {}),
  });
  const definitionRef = await stores.resourceStore.publish(
    'managed-definition',
    Buffer.from(
      JSON.stringify({
        engine: 'managed',
        sessionId: key.sessionId,
        toolProfile: boot.identity.profile,
      }),
    ),
  );
  const rootSnapshotRef = await stores.resourceStore.publish(
    'managed-root',
    Buffer.from(JSON.stringify({ cwd: '/workspace' })),
  );
  // 【補足】管理セッションを新規作成。プロファイルが csi-files-retirement/2 以上なら診断機能も有効化する。
  session = await openManagedSession({
    runtimeBaseDir: output,
    transcriptPath: '',
    sessionId: key.sessionId,
    sessionKey: key,
    cwd: '/workspace',
    version: 'hosted-harness/1',
    workerId: writerId,
    activationLeaseDurationMs: input.coldRecovery ? 10000 : 300000,
    journalStore: stores.journalStore,
    resourceStore: stores.resourceStore,
    requireNew: true,
    create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
  });
  if (
    ['csi-files-retirement/2', 'csi-files-retirement/3'].includes(
      boot.identity.profile,
    )
  ) {
    await enableManagedSessionDiagnostics(session);
    if (boot.identity.profile === 'csi-files-retirement/3')
      await enableManagedExecutionDiagnostics(session);
  }
  const initialActivation = { ...session.activation };
  let expectedActivation = initialActivation;
  // 【補足】control(): Broker 経由でワーカーのファイル履歴機能（csi-file-history）を操作し、観測結果（observation）を得る。
  // action は bind（開始）/ prepare（変更前の準備・バックアップ）/ snapshot（現状の記録）など。
  const control = async (action, extra = {}) =>
    (
      await broker(`/tool-sessions/${key.sessionId}/control`, {
        operation: { kind: 'csi-file-history', version: 1, action, ...extra },
      })
    ).result.observation;
  let observation = await control('bind');
  let parent = null;
  const record = (type, fields = {}) => ({
    uuid: randomUUID(),
    parentUuid: parent,
    sessionId: key.sessionId,
    timestamp: new Date().toISOString(),
    type,
    cwd: '/workspace',
    version: 'hosted-harness/1',
    ...fields,
  });
  const actor = { class: 'harness', activation: session.activation };
  // 【補足】history(): ファイル履歴の観測結果をジャーナルにドメインレコード（commitFileHistory）としてコミットする。
  // ダイジェストは record（会話記録用の file_history_snapshot）を除いた内容で計算する。
  // trusted_entry クラス（信頼された入口）の操作として書く点に注意。
  async function history(commandId, preparation, value) {
    const digestContent = {
      schemaVersion: 2,
      profile: boot.identity.profile,
      runtimeSessionId: key.sessionId,
      ...value,
      preparation,
    };
    const content = {
      ...digestContent,
      record: record('system', {
        subtype: 'file_history_snapshot',
        systemPayload: { snapshots: value.state.snapshots },
      }),
    };
    return session.authority.commitDomainRecord(
      {
        operation: 'commitFileHistory',
        commandId,
        sessionKey: key,
        contentDigest: managedToolDigest(digestContent),
      },
      { domain: 'file_history', content },
      { class: 'trusted_entry' },
    );
  }
  const bound = await history(
    `csi-file-history:bind:${key.sessionId}`,
    null,
    observation,
  );
  // 【補足】bind で保存されたレコードのリソースを、書き込み者トークン付きで直接取得し、
  // キャッシュ禁止ヘッダーとダイジェストが正しいことを確認する（アダプター経由のリソース読み出しの検証）。
  const resourceUrl = new URL(
    `/internal/managed-session-store/v1/sessions/${key.sessionId}/resources/${bound.recordRef.resourceId}`,
    input.adapter,
  );
  resourceUrl.searchParams.set('workspaceId', key.workspaceId);
  const resourceResponse = await fetch(resourceUrl, {
    headers: { 'X-Qwen-Managed-Writer-Token': writerToken },
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(resourceResponse.status, 200);
  assert.equal(resourceResponse.headers.get('cache-control'), 'no-store');
  assert.equal(
    hash(Buffer.from(await resourceResponse.arrayBuffer())),
    bound.recordRef.digest,
  );
  await createManagedHarnessHandle(session).ensureCheckpoint();
  const declarations = JSON.parse(
    await fs.readFile(path.join(output, 'declarations.json'), 'utf8'),
  );
  const usage = [
    {
      promptTokenCount: 1,
      candidatesTokenCount: 1,
      thoughtsTokenCount: 0,
      totalTokenCount: 2,
      cachedContentTokenCount: 0,
    },
  ];
  // 【補足】ターンのループ（2 ターン）。mutation は各ターンでファイルを変更するツール呼び出し:
  //   ターン 1: write_file で marker.txt を 'beta\n' に、ターン 2: edit で 'beta' → 'gamma'
  // invocations: 実行したツールの記録、firstPins: ターン 1 時点の保持バックアップ（ターン 2 後も変わらないことを確認する）。
  const invocations = [];
  let firstPins;
  let completedTurns = 0;
  for (const [index, mutation] of [
    {
      name: 'write_file',
      args: { file_path: 'marker.txt', content: 'beta\n' },
    },
    {
      name: 'edit',
      args: {
        file_path: 'marker.txt',
        old_string: 'beta',
        new_string: 'gamma',
      },
    },
  ].entries()) {
    const promptId = randomUUID();
    const prompt = `owned file turn ${index + 1}`;
    const bytes = Buffer.from(JSON.stringify([{ type: 'text', text: prompt }]));
    const digest = hash(bytes);
    const contentRef = await session.resources.publish('managed-input', bytes);
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId, digest: `sha256:${digest}` })),
    );
    await session.authority.submitInput(
      {
        operation: 'submitInput',
        commandId: promptId,
        sessionKey: key,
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
    // 【補足】hostedProducer モード: 本物の Hosted プロデューサー（csi-hosted-file-turns.mjs 経由）でターンを実行する。
    // coldRecovery かつ 1 ターン目なら、途中で切断して recover() で別の書き込み者に引き継ぐシナリオを渡す。
    if (input.hostedProducer) {
      const { runHostedFileTurn } = await import('./csi-hosted-file-turns.mjs');
      const actual = await runHostedFileTurn({
        root,
        output,
        session,
        promptId,
        prompt,
        index,
        mutation,
        recoveryCut: input.recoveryCut,
        files: {
          broker: { baseUrl: input.broker, token: input.operatorToken },
          runtime: input.runtime,
        },
        ...(input.coldRecovery && index === 0
          ? {
              // 【補足】コールドリカバリの手順:
              // 1. 元セッションを閉じようとすると「最終処理が必要」等で拒否される（変更途中のため）→ ローカル停止
              // 2. 元の書き込み者のリースが生きている間は、別の書き込み者の acquire が 409 で拒否されることを確認
              // 3. リースが自然に期限切れになるまで待ち、各種の不正要求（/fixture:cold-refusals）が拒否されることを確認
              // 4. 一度 acquire しただけの「放棄された」書き込み者（世代 2）は publish できないことを確認
              // 5. input.isolation 指定時は 2 つの書き込み者を同時に acquire させ、片方だけ勝つ（200 と 409）ことを確認
              // 6. 勝った書き込み者（世代 3）でセッションを開き直し、元の書き込み者の古いコミット再送・renew・publish が
              //    すべて 409 になることを確認
              // 7. recoverHostedCsiReceipts() で、ツールを再実行せずに既存の実行結果からレシートを復元する
              //    （DB の実行記録とファイル内容が変わっていないことで「再実行していない」ことを確かめる）
              recover: async () => {
                assert.ok(
                  originalReceiptRequest,
                  'Capture an actual old-writer receipt transaction',
                );
                const originalExecutions = (await fixture('/fixture:inspect'))
                  .executions;
                const working = await fs.readFile(
                  path.join(workspace, 'marker.txt'),
                );
                await assert.rejects(
                  session.close({ releaseActivation: false }),
                  (error) =>
                    [
                      'csi_finalize_required',
                      'csi_managed_mutation_unavailable',
                    ].includes(error.remoteCode),
                );
                await stores.stopLocal();
                session = undefined;
                stores = undefined;
                const storeHeaders = {
                  ...headers,
                  'X-Qwen-Managed-Writer-Token': writerToken,
                  'X-Qwen-Tenant-Id': key.tenantId,
                };
                const prefix = `/internal/managed-session-store/v1/sessions/${key.sessionId}`;
                const beforeLive = await fixture('/fixture:image');
                await post(
                  input.adapter,
                  `${prefix}/writers:acquire`,
                  {
                    workspaceId: key.workspaceId,
                    writerId: randomUUID(),
                    leaseMillis: 1000,
                  },
                  storeHeaders,
                  409,
                  'Live original writer must refuse replacement',
                );
                assert.deepEqual(await fixture('/fixture:image'), beforeLive);
                coldRefusalChecks++;
                const waitForExpiry = async () => {
                  const deadline = Date.now() + 30000;
                  for (;;) {
                    const lease = await fixture('/fixture:leases');
                    if (
                      lease.databaseNow >=
                      Math.max(
                        lease.writerLeaseUntil,
                        lease.activationExpiresAt,
                      )
                    )
                      break;
                    assert.ok(
                      Date.now() < deadline,
                      'Original leases must expire naturally',
                    );
                    await new Promise((resolve) => setTimeout(resolve, 100));
                  }
                };
                await waitForExpiry();
                const refused = await fixture('/fixture:cold-refusals', {
                  writerToken,
                });
                assert.equal(refused.refusals, 4);
                coldRefusalChecks += refused.refusals;
                const abandonedWriter = randomUUID();
                const abandoned = await post(
                  input.adapter,
                  `${prefix}/writers:acquire`,
                  {
                    workspaceId: key.workspaceId,
                    writerId: abandonedWriter,
                    leaseMillis: 1000,
                  },
                  storeHeaders,
                );
                assert.equal(abandoned.writerGeneration, 2);
                assert.equal(abandoned.activationEpoch, 1);
                const beforeUninstalled = await fixture('/fixture:image');
                await post(
                  input.adapter,
                  '/fixture:publication',
                  {
                    writerId: abandonedWriter,
                    writerGeneration: 2,
                    writerToken,
                  },
                  storeHeaders,
                  409,
                  'Uninstalled writer cannot publish',
                );
                assert.deepEqual(
                  await fixture('/fixture:image'),
                  beforeUninstalled,
                );
                coldRefusalChecks++;
                await waitForExpiry();
                let successorWriter = randomUUID();
                if (input.isolation) {
                  const writers = [successorWriter, randomUUID()];
                  await fixture('/fixture:cold-arm', { writers });
                  const pending = writers.map(async (candidate) => {
                    const response = await fetch(
                      `${input.adapter}${prefix}/writers:acquire`,
                      {
                        method: 'POST',
                        headers: storeHeaders,
                        signal: AbortSignal.timeout(20000),
                        body: JSON.stringify({
                          workspaceId: key.workspaceId,
                          writerId: candidate,
                          leaseMillis: 300000,
                        }),
                      },
                    );
                    return {
                      writerId: candidate,
                      status: response.status,
                      body: await response.json(),
                    };
                  });
                  const contention = await fixture('/fixture:cold-release');
                  const responses = await Promise.all(pending);
                  assert.deepEqual(
                    responses.map((response) => response.status).sort(),
                    [200, 409],
                  );
                  const winner = responses.find(
                    (response) => response.status === 200,
                  );
                  successorWriter = winner.writerId;
                  assert.equal(winner.body.writerGeneration, 3);
                  assert.equal(winner.body.activationEpoch, 1);
                  const warmed = Object.values(contention.warmed);
                  assert.equal(warmed.length, 2);
                  assert.ok(
                    warmed.every(
                      (entry) =>
                        entry.isolation === input.isolation &&
                        entry.autoCommit === false &&
                        entry.writerGeneration === 2,
                    ),
                  );
                  await fs.writeFile(
                    path.join(output, 'cold-contention.json'),
                    JSON.stringify({ contention, responses }, null, 2),
                  );
                }
                stores = createHttpManagedSessionStores({
                  baseUrl: input.adapter,
                  sessionKey: key,
                  writerId: successorWriter,
                  writerToken,
                  leaseDurationMs: 300000,
                  requestTimeoutMs: 20000,
                });
                session = await openManagedSession({
                  runtimeBaseDir: output,
                  transcriptPath: '',
                  sessionId: key.sessionId,
                  sessionKey: key,
                  cwd: '/workspace',
                  version: 'hosted-harness/1',
                  workerId: successorWriter,
                  activationLeaseDurationMs: 300000,
                  journalStore: stores.journalStore,
                  resourceStore: stores.resourceStore,
                });
                if (
                  ['csi-files-retirement/2', 'csi-files-retirement/3'].includes(
                    boot.identity.profile,
                  )
                ) {
                  await enableManagedSessionDiagnostics(session);
                  if (boot.identity.profile === 'csi-files-retirement/3')
                    await enableManagedExecutionDiagnostics(session);
                }
                assert.equal(
                  (await stores.publication.owner()).writerGeneration,
                  3,
                );
                assert.equal(session.activation.epoch, 2);
                expectedActivation = { ...session.activation };
                const beforeStale = await fixture('/fixture:image');
                const replay = await fetch(originalReceiptRequest.url, {
                  ...originalReceiptRequest.options,
                  signal: AbortSignal.timeout(20000),
                });
                assert.equal(replay.status, 409);
                await replay.arrayBuffer();
                await post(
                  input.adapter,
                  `${prefix}/writers:renew`,
                  {
                    workspaceId: key.workspaceId,
                    writerId,
                    writerGeneration: 1,
                    leaseMillis: 10000,
                  },
                  storeHeaders,
                  409,
                  'Original writer cannot renew after takeover',
                );
                await post(
                  input.adapter,
                  '/fixture:publication',
                  {
                    writerId,
                    writerGeneration: 1,
                    writerToken,
                  },
                  storeHeaders,
                  409,
                  'Original writer cannot publish after takeover',
                );
                assert.deepEqual(await fixture('/fixture:image'), beforeStale);
                coldRefusalChecks += 3;
                const { recoverHostedCsiReceipts } = await import(
                  cli('hosted-csi-cold-recovery')
                );
                const recovered = await recoverHostedCsiReceipts(
                  session,
                  { baseUrl: input.broker, token: input.operatorToken },
                  promptId,
                  prompt,
                  {
                    ...input.runtime,
                    ...(await stores.publication.owner()),
                    activationId: session.activation.activationId,
                    activationEpoch: session.activation.epoch,
                  },
                );
                assert.deepEqual(
                  (await fixture('/fixture:inspect')).executions,
                  originalExecutions,
                );
                assert.deepEqual(
                  await fs.readFile(path.join(workspace, 'marker.txt')),
                  working,
                );
                return { session, ...recovered };
              },
            }
          : {}),
      });
      // 【補足】Hosted ターン後の確認: アクティベーションが想定どおり、保持バックアップがターン間で不変、
      // SQL がネイティブ実行の許可（grant）を発行していること、そしてワーカーへの直接実行要求が
      // 不正なトークン（401）や不正なリース世代（409）では拒否され、ファイルも DB も変わらないこと。
      invocations.push(...actual);
      observation = await control('snapshot');
      assert.deepEqual(session.activation, expectedActivation);
      if (index === 0) firstPins = structuredClone(observation.retainedBackups);
      else
        for (const pin of firstPins)
          assert.deepEqual(
            observation.retainedBackups.find(
              (current) => current.name === pin.name,
            ),
            pin,
          );
      const issued = await fixture('/fixture:inspect');
      const grant = issued.executions
        .filter((row) => row.native_authorization_json)
        .map((row) => JSON.parse(row.native_authorization_json))
        .at(-1);
      assert.ok(grant, 'Hosted execution must mint a native SQL grant');
      const request = {
        protocolVersion: 1,
        requestId: randomUUID(),
        action: 'execute',
        subject: grant.executionCallId,
        identity: grant.identity,
        context: grant.context,
        installedContext: grant.installedContext,
      };
      const workerHeaders = {
        ...headers,
        authorization: `Bearer ${boot.context.token}`,
        'x-qwen-managed-lease-id': boot.context.leaseId,
        'x-qwen-managed-lease-epoch': String(boot.context.epoch),
      };
      const workingBefore = await fs.readFile(
        path.join(workspace, 'marker.txt'),
      );
      for (const [name, override, code] of [
        ['Hosted wrong token', { authorization: 'Bearer foreign' }, 401],
        ['Hosted wrong lease', { 'x-qwen-managed-lease-epoch': '99' }, 409],
      ]) {
        await post(
          worker.ready.context.url,
          '/internal/managed-runtime/csi/v2/execute',
          request,
          { ...workerHeaders, ...override },
          code,
          name,
        );
        assert.deepEqual(
          await fs.readFile(path.join(workspace, 'marker.txt')),
          workingBefore,
          name,
        );
        assert.deepEqual(await fixture('/fixture:inspect'), issued, name);
        checks.push(name);
      }
      completedTurns++;
      continue;
    }
    // 【補足】非 Hosted モード: 本番のプロデューサーが行う処理を、ここで手順を明示して再現する。
    // 1. user 記録を書き、ターン予算を結び付け、1 回目のモデル試行を確定（LLM は呼ばず usage だけ記録）
    // 2. read_file と mutation の 2 つのツール呼び出しを含む assistant 記録を書く
    // 3. 各ツールについて入力・定義をリソース化し、Broker の executions:prepare で実行を準備（2 回呼んで冪等性も確認）
    // 4. ファイル履歴に intent → prepare → prepared を記録し、各ツールの tool.intent イベントを追記
    // 5. ハーネスに「ランタイムの実行結果待ち」バッチを登録
    // 6. 各ツールを Broker 経由で実行・完了待ち → 不正要求の拒否確認 → 結果を tool.receipt として記録
    // 7. スナップショットを記録し、2 回目のモデル試行（継続）→ 結果消費 → 最終回答 → turn_result を書く
    const harness = createManagedHarnessHandle(session);
    await new ManagedHookActivationController(session).runTurn(
      promptId,
      async (scope) =>
        harness.run(async () => {
          const user = record('user', {
            daemonPromptId: promptId,
            message: { role: 'user', parts: [{ text: prompt }] },
          });
          await session.sink.write(user);
          parent = user.uuid;
          await scope.bindBudget(new TurnBudget(), prompt);
          const complete = await scope.beginMainAttempt('owned-model');
          await complete(true, usage);
          const functions = [
            {
              id: `owned-read-${index}`,
              name: 'read_file',
              args: { file_path: 'marker.txt' },
            },
            { id: `owned-mutate-${index}`, ...mutation },
          ];
          const assistant = record('assistant', {
            daemonPromptId: promptId,
            model: 'owned-model',
            message: {
              role: 'model',
              parts: [
                { text: 'owned tool batch' },
                ...functions.map((functionCall) => ({ functionCall })),
              ],
            },
          });
          await session.sink.write(assistant);
          parent = assistant.uuid;
          const batchId = assistant.uuid;
          const members = [];
          for (const [ordinal, fc] of functions.entries()) {
            const payloadJson = JSON.stringify({
              toolName: fc.name,
              input: fc.args,
            });
            const inputBytes = Buffer.from(
              JSON.stringify({
                harnessSessionId: key.sessionId,
                runtimeSessionId: key.sessionId,
                payloadJson,
              }),
            );
            const definitionBytes = Buffer.from(
              JSON.stringify(
                declarations.find((value) => value.name === fc.name),
              ),
            );
            const inputRef = await session.resources.publish(
              'managed-tool-input',
              inputBytes,
            );
            const toolDefinitionRef = await session.resources.publish(
              'managed-tool-definition',
              definitionBytes,
            );
            const reference = {
              sessionId: key.sessionId,
              promptId,
              callId: randomUUID(),
              argsDigest: `sha256:${hash(payloadJson)}`,
              batchId,
              functionCallId: fc.id,
              ordinal,
              partIndex: ordinal + 1,
              inputRef,
              toolDefinitionRef,
            };
            const request = {
              idempotencyKey: `${key.sessionId}:${reference.callId}`,
              turnId: promptId,
              toolCallId: reference.callId,
              requestDigest: reference.argsDigest,
              reference,
              inputBytesBase64: inputBytes.toString('base64'),
              toolDefinitionBytesBase64: definitionBytes.toString('base64'),
            };
            const prepared = await broker('/executions:prepare', request);
            const repeated = await broker('/executions:prepare', request);
            assert.equal(repeated.executionCallId, prepared.executionCallId);
            members.push({
              executionCallId: prepared.executionCallId,
              reference,
              fc,
              payloadJson,
            });
          }
          const preparation = {
            stage: 'intent',
            turnId: promptId,
            promptId,
            batchId,
            invocations: members.map(({ executionCallId, reference, fc }) => ({
              executionCallId,
              callId: reference.callId,
              functionCallId: fc.id,
              toolName: fc.name,
              partIndex: reference.partIndex,
              ordinal: reference.ordinal,
              requestDigest: reference.argsDigest,
              inputRef: reference.inputRef,
              toolDefinitionRef: reference.toolDefinitionRef,
            })),
            paths: ['marker.txt'],
          };
          const intent = await history(
            `csi-file-history:intent:${batchId}`,
            preparation,
            observation,
          );
          observation = await control('prepare', {
            preparationRef: intent.recordRef,
          });
          await history(
            `csi-file-history:prepared:${batchId}`,
            { ...preparation, stage: 'prepared', intentRef: intent.recordRef },
            observation,
          );
          for (const member of members) {
            const { executionCallId, reference } = member;
            await session.authority.appendExecutionEvent(
              {
                operation: 'toolIntent',
                commandId: `tool-intent:${executionCallId}`,
                sessionKey: key,
                contentDigest: reference.inputRef.digest,
              },
              (sequence) => ({
                v: 1,
                sequence,
                eventId: `tool-intent:${executionCallId}`,
                sessionKey: key,
                kind: 'tool.intent',
                occurredAt: Date.now(),
                subject: {
                  type: 'activation',
                  scopeId: session.activation.activationId,
                  ...session.activation,
                },
                payload: {
                  executionCallId,
                  batchId,
                  ordinal: reference.ordinal,
                  toolDefinitionRef: reference.toolDefinitionRef,
                  argsRef: reference.inputRef,
                  outcomeSource: 'runtime',
                },
              }),
              actor,
            );
          }
          await harness.commitAwaitRuntimeBatch(
            members.map(({ executionCallId, reference, fc }) => ({
              executionCallId,
              functionCallId: fc.id,
              toolName: fc.name,
              invocationBindingId: executionCallId,
              capabilityVersion: boot.identity.capabilityDigest,
              policyVersion: 'csi-files-retirement-policy/1',
              mediaVersion: null,
              modelMessageId: batchId,
              partIndex: reference.partIndex,
              ordinal: reference.ordinal,
              inputDigest: reference.argsDigest.slice(7),
              progressCursor: null,
              attemptId: batchId,
              routeRef: members[0].reference.inputRef,
            })),
            { turnId: promptId, promptId },
          );
          for (const member of members) {
            const { executionCallId, payloadJson, fc } = member;
            // Use the production native request returned by SQL grant for all post-dispatch comparisons.
            // 実行開始（ディスパッチ）後の比較には、すべて SQL の grant が返す本番のネイティブ要求を使う。
            const before = await fixture('/fixture:inspect');
            assert.ok(
              before.executions.every(
                (row) =>
                  row.native_authorization_json === null ||
                  typeof row.native_authorization_json === 'string',
              ),
            );
            // 【補足】Broker に実行開始を依頼し、settled（完了）になるまで 30ms 間隔でポーリングする（最大 20 秒）。
            const started = await broker(
              `/executions/${executionCallId}:start`,
              { payloadJson },
            );
            let status = started.status;
            const deadline = Date.now() + 20000;
            while (status.state !== 'settled' && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 30));
              const url = new URL(
                `/internal/runtime-broker/v1/executions/${executionCallId}`,
                input.broker,
              );
              for (const [name, value] of Object.entries({
                requestId: randomUUID(),
                harnessSessionId: key.sessionId,
                runtimeSessionId: key.sessionId,
              }))
                url.searchParams.set(name, value);
              const response = await fetch(url, {
                headers,
                signal: AbortSignal.timeout(20000),
              });
              assert.equal(response.status, 200);
              status = (await response.json()).status;
            }
            assert.equal(status.state, 'settled', JSON.stringify(status));
            assert.equal(
              status.result.executionStatus,
              'success',
              JSON.stringify(status.result),
            );
            // 【補足】SQL がこの実行用のネイティブ許可（grant）を 1 件ずつ発行していることを確認し、
            // その grant を使って「正しい形の要求」を作る。以降、これを少しずつ壊して拒否されることを確かめる。
            const issued = await fixture('/fixture:inspect');
            const grants = issued.executions.filter(
              (row) => row.native_authorization_json !== null,
            );
            assert.equal(grants.length, invocations.length + 1);
            const grant = grants
              .map((row) => JSON.parse(row.native_authorization_json))
              .find((value) => value.executionCallId === executionCallId);
            assert.ok(grant, 'SQL dispatch must mint the grant');
            const workerHeaders = {
              ...headers,
              authorization: `Bearer ${boot.context.token}`,
              'x-qwen-managed-lease-id': boot.context.leaseId,
              'x-qwen-managed-lease-epoch': String(boot.context.epoch),
            };
            const request = {
              protocolVersion: 1,
              requestId: randomUUID(),
              action: 'execute',
              subject: executionCallId,
              identity: grant.identity,
              context: grant.context,
              installedContext: grant.installedContext,
            };
            const workingBefore = await fs.readFile(
              path.join(workspace, 'marker.txt'),
            );
            // 【補足】同じ実行をもう一度 start しても、結果は同じで DB もファイルも変わらない（二重実行しない）ことを確認。
            const repeated = await broker(
              `/executions/${executionCallId}:start`,
              { payloadJson },
            );
            assert.deepEqual(repeated.status.result, status.result);
            assert.deepEqual(await fixture('/fixture:inspect'), issued);
            assert.deepEqual(
              await fs.readFile(path.join(workspace, 'marker.txt')),
              workingBefore,
            );
            // 【補足】Broker の native:read（SQL ネイティブ読み出し）への不正要求の拒否確認:
            // 不正トークン（401）、別セッションの所有者（409）、別ワークスペースのコンテキスト（409）。
            const bindRequest = { ...request, action: 'bind', subject: null };
            const nativeRoute = '/internal/runtime-broker/csi/v1/native:read';
            await post(input.broker, nativeRoute, bindRequest, workerHeaders);
            const foreignBinding = {
              ...bindRequest.installedContext.binding,
              workspaceId: 'foreign-workspace',
            };
            for (const [name, changed, override, code] of [
              [
                'SQL wrong token',
                bindRequest,
                { authorization: 'Bearer foreign' },
                401,
              ],
              [
                'SQL wrong owner',
                {
                  ...bindRequest,
                  identity: {
                    ...bindRequest.identity,
                    sessionId: input.foreignOwnerSessionId,
                  },
                  installedContext: {
                    ...bindRequest.installedContext,
                    sessionId: input.foreignOwnerSessionId,
                    operationId: input.foreignOwnerOperationId,
                  },
                },
                {},
                409,
              ],
              [
                'SQL wrong context',
                {
                  ...bindRequest,
                  context: {
                    ...bindRequest.context,
                    workspaceId: foreignBinding.workspaceId,
                  },
                  installedContext: {
                    ...bindRequest.installedContext,
                    binding: foreignBinding,
                    contextDigest: computeManagedContextDigest(foreignBinding),
                  },
                },
                {},
                409,
              ],
            ]) {
              await post(
                input.broker,
                nativeRoute,
                changed,
                { ...workerHeaders, ...override },
                code,
                name,
              );
              assert.deepEqual(
                await fs.readFile(path.join(workspace, 'marker.txt')),
                workingBefore,
                name,
              );
              checks.push(name);
            }
            // 【補足】ワーカーの execute エンドポイントへの不正要求の拒否確認:
            // 不正トークン、不正リース世代、別の所有者、コンテキストのリビジョン違い、許可されていない実行 ID。
            // いずれもファイル内容が変わらないこと（＝不正要求でファイルが書き換わらない）まで確認する。
            for (const [name, changed, override, code] of [
              [
                'wrong token',
                request,
                { authorization: 'Bearer foreign' },
                401,
              ],
              [
                'wrong lease',
                request,
                { 'x-qwen-managed-lease-epoch': '99' },
                409,
              ],
              [
                'wrong owner',
                {
                  ...request,
                  identity: { ...request.identity, sessionId: randomUUID() },
                },
                {},
                409,
              ],
              [
                'wrong context',
                {
                  ...request,
                  installedContext: {
                    ...request.installedContext,
                    binding: {
                      ...request.installedContext.binding,
                      contextRevision: 99,
                    },
                  },
                },
                {},
                409,
              ],
              [
                'ungranted execution',
                { ...request, subject: randomUUID() },
                {},
                409,
              ],
            ]) {
              await post(
                worker.ready.context.url,
                '/internal/managed-runtime/csi/v2/execute',
                changed,
                { ...workerHeaders, ...override },
                code,
                name,
              );
              assert.deepEqual(
                await fs.readFile(path.join(workspace, 'marker.txt')),
                workingBefore,
                name,
              );
              checks.push(name);
            }
            // 【補足】実行結果を会話記録用の functionResponse に変換し、
            // 実行結果（managed-tool-outcome）をリソースとして保存 → tool.receipt イベントを追記 → tool_result を書く
            // → ハーネスの結果待ちを解決、の順で記録する。
            const parts = convertToFunctionResponse(
              fc.name,
              fc.id,
              managedToolResponseParts(status.result.responseParts),
            );
            for (const part of parts)
              if (part.functionResponse)
                part.functionResponse.response.executionStatus =
                  status.result.executionStatus;
            const tool = record('tool_result', {
              daemonPromptId: promptId,
              model: 'owned-model',
              message: { role: 'user', parts },
            });
            const outcomeRef = await session.resources.publish(
              'managed-tool-outcome',
              Buffer.from(
                JSON.stringify({
                  schemaVersion: 1,
                  executionCallId,
                  envelope: status.result,
                  history: {
                    messageId: tool.uuid,
                    timestamp: tool.timestamp,
                    model: 'owned-model',
                    parts,
                  },
                }),
              ),
            );
            await session.authority.appendExecutionEvent(
              {
                operation: 'recordToolResult',
                commandId: executionCallId,
                sessionKey: key,
                contentDigest: outcomeRef.digest,
              },
              (sequence) => ({
                v: 1,
                sequence,
                eventId: `tool-receipt:${executionCallId}`,
                sessionKey: key,
                kind: 'tool.receipt',
                occurredAt: Date.now(),
                payload: {
                  executionCallId,
                  toolOutcomeRef: outcomeRef,
                  resultRef: null,
                  resources: [],
                  historyRevision: sequence,
                },
              }),
              { class: 'trusted_entry' },
            );
            await session.sink.write(tool);
            parent = tool.uuid;
            await harness.resolveAwaitRuntime(executionCallId, outcomeRef);
            invocations.push({
              tool: fc.name,
              executionCallId,
              grantDigest: hash(JSON.stringify(grant)),
              responseParts: status.result.responseParts,
            });
          }
          observation = await control('snapshot');
          await history(
            `csi-file-history:result:${batchId}`,
            null,
            observation,
          );
          const continued = await scope.beginMainAttempt('owned-model');
          await continued(true, usage);
          await harness.consumeRuntimeResults();
          const final = record('assistant', {
            daemonPromptId: promptId,
            model: 'owned-model',
            message: {
              role: 'model',
              parts: [{ text: 'owned continuation complete' }],
            },
          });
          await session.sink.write(final);
          parent = final.uuid;
          await harness.settleConsumedRuntimeContinuation();
          await session.sink.write(
            record('system', {
              parentUuid: null,
              subtype: 'turn_result',
              systemPayload: {
                promptId,
                state: 'completed',
                stopReason: 'end_turn',
                endedAt: Date.now(),
              },
            }),
          );
        }),
    );
    // 【補足】ターン 1 で保持されたバックアップ（pin）が、ターン 2 の後も同じ内容で残っていることを確認する。
    // structuredClone は深いコピー（Java の deep copy に相当）。
    assert.deepEqual(session.activation, expectedActivation);
    if (index === 0) firstPins = structuredClone(observation.retainedBackups);
    else
      for (const pin of firstPins)
        assert.deepEqual(
          observation.retainedBackups.find(
            (current) => current.name === pin.name,
          ),
          pin,
        );
    completedTurns++;
  }
  // 【補足】最終確認: ファイル履歴のバックアップ（.qwen-csi-file-history/<セッション ID>/ 配下）に
  // 変更前の内容 'alpha\n' と 'beta\n' が正しいダイジェスト・パーミッションで残り、最終内容が 'gamma\n' であること。
  const retained = [];
  for (const pin of observation.retainedBackups) {
    const bytes = await fs.readFile(
      path.join(workspace, '.qwen-csi-file-history', key.sessionId, pin.name),
    );
    assert.equal(hash(bytes), pin.digest);
    assert.equal(pin.mode, 0o640);
    retained.push(bytes.toString());
  }
  assert.deepEqual(retained.sort(), ['alpha\n', 'beta\n']);
  const finalBytes = await fs.readFile(
    path.join(workspace, 'marker.txt'),
    'utf8',
  );
  assert.equal(finalBytes, 'gamma\n');
  assert.equal(observation.state.snapshots.length, 2);
  const finalWriterGeneration = (await stores.publication.owner())
    .writerGeneration;
  let retirementResult;
  // 【補足】退役（retirement）シナリオ: 書き込み者を退役処理に参加させ、元の CSI のリリース記録を準備し、
  // 退役を完了（DRAINED）させる。完了時にワーカーが開いていたファイルハンドルがすべて閉じられ（EBADF）、
  // 同じ退役をもう一度 complete しても結果と DB が変わらない（冪等）ことを確認する。
  if (input.retirement) {
    await stores.csiRetirement.joinWriter();
    const records = await session.authority.prepareOriginalCsiRelease();
    await stores.csiRetirement.prepare(records);
    // The generic assembly stops its activation timer and refuses the private final boundary.
    // 汎用のセッション組み立て側はアクティベーションのタイマーを止め、非公開の最終境界（final boundary）の処理は拒否する。
    // 【補足】つまり最終処理は退役処理（csiRetirement）の担当なので、通常の close は失敗するのが正しい。
    await assert.rejects(
      session.close({ releaseActivation: false }),
      /original CSI retirement owns the final boundary/,
    );
    retirementJoined = true;
    const intent = await fixture('/fixture:retire');
    const retirementDescriptors = [...opened];
    assert.ok(retirementDescriptors.length > 0);
    retirementResult = await stores.csiRetirement.complete(intent.retirementId);
    assert.equal(retirementResult.stage, 'DRAINED');
    assert.equal(retirementResult.progressVersion, 4);
    assert.equal(opened.size, 0);
    for (const handle of retirementDescriptors)
      await assert.rejects(handle.stat(), { code: 'EBADF' });
    const closedImage = await fixture('/fixture:image');
    assert.deepEqual(
      await stores.csiRetirement.complete(intent.retirementId),
      retirementResult,
    );
    assert.deepEqual(await fixture('/fixture:image'), closedImage);
    await stores.stopLocal();
  }
  // 【補足】ワーカーを停止し、その URL に接続できなくなったこと（fetch が TypeError）を確認してから結果を書き出す。
  const workerUrl = worker.ready.context.url;
  await worker.close();
  worker = undefined;
  await assert.rejects(
    fetch(workerUrl, { signal: AbortSignal.timeout(2000) }),
    TypeError,
  );
  await fs.writeFile(
    path.join(output, 'result.json'),
    JSON.stringify(
      {
        completedTurns,
        hostedProducer: input.hostedProducer === true,
        nativeSqlGrant: true,
        workerClosed: true,
        finalBytes,
        retained,
        invocations,
        refusalChecks: checks.length,
        writerGeneration: finalWriterGeneration,
        ...(retirementResult ? { retirement: retirementResult } : {}),
        coldRecovery: input.coldRecovery === true,
        coldRefusalChecks,
        recoveryCut: input.recoveryCut,
        originalActivation: initialActivation,
        platformFixture: `${actualPlatform.value} real inodes; explicit mount/proc-fd and placement mapping`,
        nativeCsiDeployment: false,
        nativeGrantInsertedByFixture: false,
        workerRepliesStubbed: false,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(error);
  throw error;
} finally {
  // 【補足】後始末: セッションとストアを閉じる（変更途中で閉じられないことを示す既知のエラーコードは無視）、
  // ワーカー停止、差し替えた関数・process.platform・fs をすべて元に戻し、開いたハンドルを閉じ、一時ワークスペースを削除。
  // 想定外の後始末エラーがあれば最後に失敗させる。
  const cleanupErrors = [];
  for (const close of [
    () =>
      retirementJoined
        ? stores?.stopLocal()
        : session?.close({ releaseActivation: false }),
    () => (retirementJoined ? stores?.stopLocal() : stores?.close()),
  ]) {
    try {
      await close();
    } catch (error) {
      if (
        !['csi_finalize_required', 'csi_managed_mutation_unavailable'].includes(
          error.remoteCode,
        )
      )
        cleanupErrors.push(error);
    }
  }
  await worker?.close();
  Server.prototype.listen = nativeListen;
  Object.defineProperties(ManagedCsiMount.prototype, originalMount);
  Object.defineProperty(
    ManagedCsiRootDirectory,
    'open',
    originalRootDirectoryOpen,
  );
  Object.defineProperty(process, 'platform', actualPlatform);
  Object.assign(fs, native);
  for (const handle of opened) await handle.close();
  await rootHandle.close();
  await fs.rm(workspace, { recursive: true, force: true });
  assert.deepEqual(cleanupErrors, [], 'Unexpected private cleanup refusal');
}
