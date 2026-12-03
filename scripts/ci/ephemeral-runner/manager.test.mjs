// 【補足】このファイルの役割: scripts/ci/ephemeral-runner/manager.mjs（使い捨て GitHub Actions
// セルフホストランナーの管理デーモン）の単体テスト。node:test（Node.js 標準のテストランナー）で動く。
// 実行例: node --test scripts/ci/ephemeral-runner/manager.test.mjs
// manager.mjs は「スロット」ごとに次のサイクルを繰り返す:
//   1. GitHub API で JIT（just-in-time、1 ジョブ限り）ランナーを登録し、登録情報（jit config）を得る
//   2. ジョブ専用の Docker ネットワークとコンテナを作り、jit config を渡して起動する
//   3. コンテナ（= 1 ジョブ）の終了を待つ
//   4. コンテナ・ネットワーク・ランナー登録を削除してから次のサイクルへ
//   途中でクラッシュしても、状態ファイル（stateDir/slot-N.json）や Docker のラベルから残骸を復旧（reconcile）する。
// このテストでは本物の docker / gh を呼ばず、fixture() が返す偽の command() 関数で
// Docker と GitHub API の振る舞いを模倣し、「残骸を漏らさない」「他人の資源を消さない」
// 「失敗時は安全側に止まる」「バックオフや警報が正しく動く」ことを検証する。
// 詳しい運用上の前提は同ディレクトリの README.md を参照。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backoffDelay,
  command as runCommand,
  createManager,
} from './manager.mjs';

// 【補足】fixture(t): テストごとの偽環境を作る。戻り値は
// - config: createManager() に渡す設定（1 スロット、TTL 2 秒など小さな値）
// - calls: 偽 command() が受けた全呼び出しの記録（{ program, args, options }）。各テストはこれを検査する
// - command: docker / gh を模倣する偽のコマンド実行関数（manager.mjs の command() と同じシグネチャ）
// - set〇〇: 失敗注入用のスイッチ（コンテナ削除失敗、JIT 応答の消失、API の HTTP エラー等）
// 内部では containers / networks の Map と runner 変数で「Docker 上の資源」と「GitHub 上の登録」を
// メモリ上に保持し、create/rm や登録/DELETE に応じて増減させる。
// t.after() でテスト終了時に一時ディレクトリを必ず削除する。
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-manager-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'state'));
  await mkdir(join(dir, 'logs'));
  const config = {
    repo: 'owner/repo',
    poolId: 'trial',
    image: `image@sha256:${'a'.repeat(64)}`,
    slots: 1,
    runnerGroupId: 1,
    labels: ['self-hosted', 'ecs-qwen-ephemeral'],
    cpus: 1,
    memory: '1g',
    pidsLimit: 100,
    ttlSeconds: 2,
    shutdownGraceSeconds: 0,
    minDiskBytes: 0,
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
  };
  // 【補足】以下の let 変数は、テスト側から set〇〇() で切り替える失敗注入フラグ。
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  let runner;
  let counter = 0;
  let foreignCounter = 0;
  let failRemove = false;
  let failNetworkRemove = false;
  let failNetworkCreate = false;
  let keepContainerAfterRemove = false;
  let loseJit = false;
  let failDelete = false;
  let deleteStatus = 422;
  let extraRunners = [];
  let rejectFirstDelete = false;
  let jitFailure = null;
  let listFailure = null;
  // 【補足】layerless = コンテナの書き込みレイヤー（RWLayer）が壊れた状態、gone = Docker デーモンが
  // 既にコンテナを忘れた状態を模倣する ID の集合。storageFailure() がそれぞれ本物と同じ文言のエラーを返す。
  const layerlessContainers = new Set();
  const goneContainers = new Set();
  const dockerError = (message, stderr) =>
    Object.assign(new Error(message), { exitCode: 1, status: 0, stderr });
  const storageFailure = (id) => {
    if (goneContainers.has(id))
      return dockerError(
        'docker failed (exit 1)',
        `Error response from daemon: No such container: ${id}`,
      );
    if (layerlessContainers.has(id))
      return dockerError(
        'docker failed (exit 1)',
        `Error response from daemon: RWLayer of container ${id} is unexpectedly nil`,
      );
    return null;
  };
  // 【補足】docker の引数列から `--label key=value` を拾ってオブジェクトにする（作成された資源のラベルを記録するため）。
  const labelsFromArgs = (args) => {
    const labels = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== '--label' || typeof args[i + 1] !== 'string') continue;
      const at = args[i + 1].indexOf('=');
      if (at > 0) labels[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1);
    }
    return labels;
  };
  // 【補足】`--filter label=key=value` を拾い、matchesFilters() で資源のラベルと照合する
  // （docker ps / network ls のラベル絞り込みを模倣）。
  const filtersFromArgs = (args) => {
    const filters = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--filter' && typeof args[i + 1] === 'string')
        filters.push(args[i + 1].replace(/^label=/, ''));
    }
    return filters;
  };
  const matchesFilters = (entry, args) =>
    filtersFromArgs(args).every((filter) => {
      const at = filter.indexOf('=');
      if (at < 0) return true;
      return entry.labels[filter.slice(0, at)] === filter.slice(at + 1);
    });
  // 【補足】偽のコマンド実行関数。program が gh なら GitHub API、docker ならサブコマンドごとに応答を返す。
  // - gh: generate-jitconfig（ランナー登録）、DELETE（登録削除）、それ以外は登録一覧の取得
  // - docker: inspect / ps / network ls|create|rm|inspect / info / create / logs / cp / rm / wait / start
  async function command(program, args, options = {}) {
    calls.push({ program, args, options });
    if (program === 'gh') {
      const path = args.find((v) => v.startsWith('/'));
      if (path.includes('generate-jitconfig')) {
        const body = JSON.parse(options.input);
        runner = { id: ++counter, name: body.name };
        // 【補足】登録自体は成立させたうえで応答だけ失敗させる。これで「GitHub 側には登録が残ったが
        // マネージャーは応答を受け取れなかった」状況を再現できる。
        if (jitFailure) throw jitFailure();
        if (loseJit) throw new Error('network failure');
        return JSON.stringify({ runner, encoded_jit_config: 'jit-secret' });
      }
      if (args.includes('DELETE')) {
        if (rejectFirstDelete) {
          rejectFirstDelete = false;
          const error = new Error(`gh failed (exit 1, HTTP ${deleteStatus})`);
          error.status = deleteStatus;
          throw error;
        }
        if (failDelete) {
          const error = new Error(`gh failed (exit 1, HTTP ${deleteStatus})`);
          error.status = deleteStatus;
          throw error;
        }
        const id = Number(path.split('/').pop());
        if (runner?.id === id) runner = undefined;
        extraRunners = extraRunners.filter((entry) => entry.id !== id);
        return '';
      }
      if (listFailure) throw listFailure();
      return JSON.stringify(runner ? [runner, ...extraRunners] : extraRunners);
    }
    if (args[0] === 'inspect') {
      if (args.includes('{{json .State}}'))
        return JSON.stringify({ Status: 'running', ExitCode: 0 });
      const entry = containers.get(args[args.length - 1]);
      return `${entry?.labels['qwen.instance'] ?? ''}\n`;
    }
    if (args[0] === 'ps') {
      const matched = [...containers.entries()].filter(([, entry]) =>
        matchesFilters(entry, args),
      );
      if (!matched.length) return '';
      if (args.includes('--format'))
        return `${matched.map(([, entry]) => entry.labels['qwen.slot'] ?? '').join('\n')}\n`;
      return `${matched.map(([id]) => id).join('\n')}\n`;
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      const matched = [...networks.entries()].filter(([, entry]) =>
        matchesFilters(entry, args),
      );
      return matched.length ? `${matched.map(([id]) => id).join('\n')}\n` : '';
    }
    if (args[0] === 'network' && args[1] === 'create') {
      if (failNetworkCreate) throw new Error('network creation failed');
      const id = `network-${counter}`;
      networks.set(id, { labels: labelsFromArgs(args) });
      return id;
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      if (failNetworkRemove) throw new Error('network removal failed');
      networks.delete(args[args.length - 1]);
      return '';
    }
    if (args[0] === 'network' && args[1] === 'inspect') {
      const entry = networks.get(args[args.length - 1]);
      if (args.some((value) => String(value).includes('qwen.instance')))
        return `${entry?.labels['qwen.instance'] ?? ''}\n`;
      return `${entry?.labels['qwen.slot'] ?? ''}\n`;
    }
    if (args[0] === 'info') return `${dir}\n`;
    if (args[0] === 'create') {
      const id = `container-${counter}`;
      containers.set(id, { labels: labelsFromArgs(args) });
      return id;
    }
    if (args[0] === 'logs') {
      const failure = storageFailure(args[args.length - 1]);
      if (failure) throw failure;
      return 'runner log';
    }
    if (args[0] === 'cp') {
      const failure = storageFailure(String(args[1]).split(':')[0]);
      if (failure) throw failure;
      return '';
    }
    if (args[0] === 'rm') {
      const failure = storageFailure(args[args.length - 1]);
      if (failure) {
        // A daemon-dropped container also disappears from later ps calls.
        //
        // 日本語
        // デーモンが破棄したコンテナは、以降の ps の結果からも消える。
        if (goneContainers.has(args[args.length - 1]))
          containers.delete(args[args.length - 1]);
        throw failure;
      }
      if (failRemove) throw new Error('docker unavailable');
      if (!keepContainerAfterRemove) containers.delete(args[args.length - 1]);
      return '';
    }
    // 【補足】wait はコンテナが即座に終了コード 0 で終わったことにする（ジョブがすぐ終わる想定）。
    if (args[0] === 'wait') return '0\n';
    if (args[0] === 'start') return '';
    return '';
  }
  return {
    config,
    calls,
    command,
    sleep: async () => {},
    addForeignNetwork(labels) {
      const id = `network-foreign-${++foreignCounter}`;
      networks.set(id, { labels });
      return id;
    },
    networkIds: () => [...networks.keys()],
    setFailRemove: (v) => {
      failRemove = v;
    },
    setLoseJit: (v) => {
      loseJit = v;
    },
    setFailNetworkRemove: (v) => {
      failNetworkRemove = v;
    },
    setFailNetworkCreate: (v) => {
      failNetworkCreate = v;
    },
    setKeepContainerAfterRemove: (v) => {
      keepContainerAfterRemove = v;
    },
    setFailDelete: (v, status = 422) => {
      failDelete = v;
      deleteStatus = status;
    },
    setJitStatus: (status) => {
      jitFailure = () =>
        Object.assign(new Error('gh failed (exit 1)'), {
          status,
        });
    },
    setListStatus: (status) => {
      listFailure = () =>
        Object.assign(new Error('gh failed (exit 1)'), {
          status,
        });
    },
    setRunner: (value) => {
      runner =
        'status' in value
          ? { busy: false, ...value }
          : { status: 'offline', busy: false, ...value };
    },
    setExtraRunners: (values) => {
      extraRunners = values.map((value) => ({
        status: 'offline',
        busy: false,
        ...value,
      }));
    },
    runnerList: () => [...(runner ? [runner] : []), ...extraRunners],
    setRejectFirstDelete: (status = 422) => {
      rejectFirstDelete = true;
      deleteStatus = status;
    },
    addOrphanContainer(labels) {
      const id = `container-orphan-${containers.size}`;
      containers.set(id, { labels });
      return id;
    },
    setLayerless: (id) => {
      layerlessContainers.add(id);
    },
    setGone: (id) => {
      goneContainers.add(id);
    },
    removeContainerRecord: (id) => {
      containers.delete(id);
    },
  };
}

// 【補足】基本動作: 1 サイクルごとに新しいランナー登録・ネットワーク・コンテナを作り、終わったら全部消すこと。
// 加えて、ホストの GH_TOKEN（強い権限の PAT）は gh 呼び出しには渡すが、docker（= ジョブのコンテナ）には
// 渡さず、コンテナには 1 回限りの RUNNER_JIT_CONFIG だけを渡すこと（ジョブから PAT を盗まれないため）。
// ランナー名はスロット番号 + ランダム 8 桁 16 進（ecs-qwen-trial-01-xxxxxxxx）で毎回異なり、
// ネットワークはコンテナ間通信（ICC）を無効にしたブリッジであることも確認する。
test('creates a new runner and container per job and keeps GitHub token out of Docker', async (t) => {
  const previousToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'host-only-pat';
  t.after(() => {
    if (previousToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previousToken;
  });
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  await manager.cycle(1);
  const creates = f.calls.filter(
    (c) => c.program === 'docker' && c.args[0] === 'create',
  );
  const requests = f.calls.filter(
    (c) =>
      c.program === 'gh' &&
      c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
  );
  assert.ok(
    requests.every((c) =>
      JSON.parse(c.options.input).name.startsWith('ecs-qwen-'),
    ),
  );
  assert.ok(requests.every((c) => c.options.env.GH_TOKEN === 'host-only-pat'));
  assert.equal(creates.length, 2);
  assert.deepEqual(
    f.calls
      .filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
      .map((c) => c.args.find((arg) => arg.startsWith('/'))),
    [
      '/repos/owner/repo/actions/runners/1',
      '/repos/owner/repo/actions/runners/2',
    ],
  );
  const registeredNames = requests.map((c) => JSON.parse(c.options.input).name);
  assert.ok(
    registeredNames.every((name) =>
      /^ecs-qwen-trial-01-[0-9a-f]{8}$/.test(name),
    ),
  );
  assert.notEqual(registeredNames[0], registeredNames[1]);
  assert.notEqual(
    creates[0].args.find((arg) => arg.startsWith('qwen.instance=')),
    creates[1].args.find((arg) => arg.startsWith('qwen.instance=')),
  );
  assert.deepEqual(
    JSON.parse(requests[0].options.input).labels,
    f.config.labels,
  );
  assert.ok(
    creates.every(
      (c) =>
        !c.options.env.GH_TOKEN &&
        c.options.env.RUNNER_JIT_CONFIG === 'jit-secret',
    ),
  );
  assert.deepEqual(
    creates.map((c) => c.args[c.args.indexOf('--network') + 1]),
    ['network-1', 'network-2'],
  );
  const networks = f.calls.filter(
    (c) =>
      c.program === 'docker' &&
      c.args[0] === 'network' &&
      c.args[1] === 'create',
  );
  assert.equal(networks.length, 2);
  assert.ok(
    networks.every((c) =>
      c.args.includes('com.docker.network.bridge.enable_icc=false'),
    ),
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
    2,
  );
});

// 【補足】プロキシ設定がコンテナの環境変数として渡ること。値は docker の引数（argv）ではなく
// `--env NAME`（名前だけ）+ 子プロセスの環境変数で渡し、ps コマンド等でプロセスの引数として見えないようにする。
test('passes proxy configuration to container environment', async (t) => {
  const f = await fixture(t);
  f.config.proxy = {
    http: 'http://172.27.32.1:7890',
    https: 'http://172.27.32.1:7890',
    noProxy: 'localhost,127.0.0.1,100.100.100.200',
  };
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  const creates = f.calls.filter(
    (c) => c.program === 'docker' && c.args[0] === 'create',
  );
  assert.equal(creates.length, 1);
  const args = creates[0].args;
  // Proxy values are passed via the docker CLI env whitelist, not argv,
  // so they do not appear in `ps` output.
  //
  // 日本語
  // プロキシの値は argv ではなく、docker CLI の環境変数許可リスト経由で渡すので、`ps` の出力には現れない。
  const envPairs = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '--env') envPairs.push(args[i + 1]);
  }
  assert.ok(envPairs.includes('HTTP_PROXY'));
  assert.ok(envPairs.includes('HTTPS_PROXY'));
  assert.ok(envPairs.includes('NO_PROXY'));
  assert.ok(!args.some((a) => a.includes('HTTP_PROXY=')));
  assert.equal(creates[0].options.env.HTTP_PROXY, 'http://172.27.32.1:7890');
  assert.equal(creates[0].options.env.HTTPS_PROXY, 'http://172.27.32.1:7890');
  assert.equal(
    creates[0].options.env.NO_PROXY,
    'localhost,127.0.0.1,100.100.100.200',
  );
});

// 【補足】プロキシ未設定ならプロキシ用の環境変数を一切渡さないこと。
test('omits proxy env when proxy is not configured', async (t) => {
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  const creates = f.calls.filter(
    (c) => c.program === 'docker' && c.args[0] === 'create',
  );
  assert.equal(creates.length, 1);
  assert.ok(!creates[0].args.includes('HTTP_PROXY'));
  assert.ok(!creates[0].options.env.HTTP_PROXY);
  assert.ok(!creates[0].options.env.HTTPS_PROXY);
  assert.ok(!creates[0].options.env.NO_PROXY);
});

// 【補足】不正なプロキシ設定（文字列以外、空文字、オブジェクトでない、認証情報入り URL）は
// createManager() の時点で拒否すること。URL に user:pass が含まれると、資格情報がジョブのコンテナに漏れるため。
test('rejects invalid proxy configuration', async (t) => {
  const f = await fixture(t);
  f.config.proxy = { http: 123 };
  assert.throws(
    () => createManager(f.config, { command: f.command }),
    /Invalid proxy\.http/,
  );
  f.config.proxy = 'not-an-object';
  assert.throws(
    () => createManager(f.config, { command: f.command }),
    /Invalid proxy configuration/,
  );
  f.config.proxy = ['not-an-object'];
  assert.throws(
    () => createManager(f.config, { command: f.command }),
    /Invalid proxy configuration/,
  );
  f.config.proxy = { http: '' };
  assert.throws(
    () => createManager(f.config, { command: f.command }),
    /Invalid proxy\.http/,
  );
  f.config.proxy = { http: 'http://user:pass@proxy.example:7890' };
  assert.throws(
    () => createManager(f.config, { command: f.command }),
    /Invalid proxy\.http/,
  );
  f.config.proxy = { https: 'http://user@proxy.example:7890' };
  assert.throws(
    () => createManager(f.config, { command: f.command }),
    /Invalid proxy\.https/,
  );
});

// 【補足】コンテナ削除に失敗したら、そのスロットでは新しいコンテナを作らない（残骸が積み重なるのを防ぐ）。
// 新しいマネージャー（再起動を模倣）がスタートアップ時の復旧で古いコンテナを片付けてから、次を作ること。
test('failed cleanup blocks replacement until recovery cleans the old container', async (t) => {
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  f.setFailRemove(true);
  await assert.rejects(manager.cycle(1), /docker unavailable/);
  await assert.rejects(manager.cycle(1), /docker unavailable/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
  );
  f.setFailRemove(false);
  await createManager(f.config, { command: f.command }).cycle(1);
  const ops = f.calls
    .filter((c) => c.program === 'docker')
    .map((c) => c.args[0]);
  assert.ok(ops.lastIndexOf('rm') > ops.lastIndexOf('create'));
  assert.equal(ops.filter((op) => op === 'create').length, 2);
});

// 【補足】JIT 登録の応答が失われた（登録は成立したかもしれない）場合、記録しておいたランナー名で
// 登録を探して削除してから次の登録を要求すること。状態ファイルは残さない（後始末が完了しているため）。
test('lost JIT response reconciles the recorded name before requesting another', async (t) => {
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  f.setLoseJit(true);
  await assert.rejects(manager.cycle(1), /network failure/);
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
  assert.ok(
    f.calls.some((c) => c.program === 'gh' && c.args.includes('DELETE')),
  );
  f.setLoseJit(false);
  await manager.cycle(1);
});

// 【補足】JIT 要求の結果が確認できず、登録も見つからない場合は「不確定（uncertain）」として状態ファイルに残し、
// 手動での確認（manual reconciliation）を求めてコンテナ作成に進まないこと。
// 登録されたかどうか分からないまま進むと、GitHub 側に管理外のランナー登録が残りうるため。
test('an unconfirmed JIT request blocks replacement when no runner can be found', async (t) => {
  const f = await fixture(t);
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
    ) {
      return Promise.reject(new Error('connection lost'));
    }
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), /manual reconciliation/);
  await assert.rejects(manager.cycle(1), /manual reconciliation/);
  const state = JSON.parse(
    await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'),
  );
  assert.equal(state.uncertain, true);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    0,
  );
});

// 【補足】コンテナの起動（docker start）に失敗したら、そのコンテナを削除してから次のサイクルに進めること。
test('a failed container start is cleaned up before another cycle', async (t) => {
  const f = await fixture(t);
  let fail = true;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start' && fail) {
      fail = false;
      return Promise.reject(new Error('start failed'));
    }
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), /start failed/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
    1,
  );
  await manager.cycle(1);
});

// 【補足】コンテナの寿命（TTL）を過ぎても、ランナーの健康状態（待機中・ジョブ実行中・オフライン・
// GitHub API に到達不可）にかかわらず、動いているコンテナを強制削除しないこと（実行中のジョブを壊さないため）。
// - 健康チェックは 1 回だけ（毎秒 API を叩かない）
// - オフライン/到達不可のときだけ WATCHDOG ALERT を 1 回ログに出す
// - コンテナが自然に終了した後で削除する
// Date.now と sleep を差し替えて仮想時間を進め、6 秒経過時点でコンテナが終了したことにしている。
// t.test() はサブテスト（Java の JUnit でいうパラメータ化テストに近い）。
test('age checks retain healthy idle, busy and unreachable runners until the container exits', async (t) => {
  for (const health of ['idle', 'busy', 'offline', 'unavailable']) {
    await t.test(health, async (t) => {
      const f = await fixture(t);
      let now = 0;
      let finish;
      let registration;
      let exited = false;
      let checks = 0;
      const alerts = [];
      t.mock.method(console, 'log', (message) => {
        if (message.includes('WATCHDOG ALERT')) alerts.push(message);
      });
      t.mock.method(Date, 'now', () => now);
      const command = async (program, args, options) => {
        if (program === 'docker' && args[0] === 'wait') {
          assert.equal(options.timeout, 0);
          return new Promise((resolve) => {
            finish = resolve;
          });
        }
        if (program === 'docker' && args[0] === 'rm')
          assert.ok(
            exited,
            'age or health must never force-remove a live container',
          );
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/1') &&
          !args.includes('DELETE')
        ) {
          checks += 1;
          if (health === 'unavailable') throw new Error('GitHub unavailable');
          return JSON.stringify({
            ...registration,
            status: health === 'offline' ? 'offline' : 'online',
            busy: health === 'busy',
          });
        }
        const result = await f.command(program, args, options);
        if (
          program === 'gh' &&
          args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
        )
          registration = JSON.parse(result).runner;
        return result;
      };
      await createManager(f.config, {
        command,
        sleep: async (ms) => {
          now += ms;
          if (now >= 6000) {
            exited = true;
            finish('0\n');
          }
        },
      }).cycle(1);
      assert.equal(
        checks,
        1,
        'health checks must be bounded, not run every second',
      );
      assert.equal(
        alerts.length,
        ['offline', 'unavailable'].includes(health) ? 1 : 0,
      );
      assert.equal(
        f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm')
          .length,
        1,
      );
    });
  }
});

// 【補足】manager.mjs の command() をタイムアウトなし（timeout: 0）で呼んでも、AbortSignal で
// キャンセルでき、子プロセスが残らないこと。永久に動き続ける node プロセスを 100ms 後に中断する。
test('an unbounded command can be cancelled without leaving its client running', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(
      runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        timeout: 0,
        signal: controller.signal,
      }),
      { name: 'AbortError' },
    );
  } finally {
    clearTimeout(timer);
  }
});

// 【補足】ディスク残量チェックは、状態ディレクトリではなく Docker のルートディレクトリ（docker info で取得）
// に対して行うこと。容量不足ならランナー登録（gh 呼び出し）より前に止まる。
// docker コマンドには DOCKER_HOST を明示し、ローカルのソケットを使うことも確認している。
test('checks Docker root disk rather than the state directory', async (t) => {
  const f = await fixture(t);
  let checked;
  const manager = createManager(f.config, {
    command: f.command,
    statfs: async (path) => {
      checked = path;
      return { bavail: 0, bsize: 4096 };
    },
  });
  f.config.minDiskBytes = 1;
  await assert.rejects(manager.cycle(1), /Insufficient disk capacity/);
  assert.equal(checked, join(f.config.stateDir, '..'));
  assert.equal(f.calls.filter((c) => c.program === 'gh').length, 0);
  const info = f.calls.find(
    (c) => c.program === 'docker' && c.args[0] === 'info',
  );
  assert.equal(info.options.env.DOCKER_HOST, 'unix:///var/run/docker.sock');
});

// 【補足】状態ファイルの名前と同名のランナーが、別の ID で登録されている場合は「同一性の不一致」として止まり、
// そのランナーを削除しないこと（他の誰かの登録を誤って消さないため）。
test('rejects same-name runner with a different ID without deleting it', async (t) => {
  const f = await fixture(t);
  const state = {
    name: 'qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    runnerName: 'ecs-qwen-trial-01-deadbeef',
    runnerId: 42,
    uncertain: false,
  };
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify(state),
  );
  const command = (program, args, options) => {
    if (program === 'gh' && args.includes('--paginate'))
      return Promise.resolve(
        JSON.stringify([{ name: state.runnerName, id: 43 }]),
      );
    return f.command(program, args, options);
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    /identity mismatch/,
  );
  assert.ok(
    !f.calls.some((c) => c.program === 'gh' && c.args.includes('DELETE')),
  );
  assert.equal(
    JSON.parse(await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'))
      .runnerId,
    42,
  );
});

// 【補足】旧形式（runnerName を持たない）状態ファイルのランナーが、一覧の 2 ページ目以降にあっても見つけて
// 削除し、その後で新しいランナーを登録すること。gh api --paginate は 1 ページごとに JSON を 1 行出力する
// （--jq '.runners | @json'）ので、それを全ページ分読む必要がある。
test('reconciles a legacy identity on a later page before registering its replacement', async (t) => {
  const f = await fixture(t);
  const name = 'qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      name,
      runnerId: 42,
      uncertain: false,
    }),
  );
  let deleted = false;
  const command = (program, args, options) => {
    if (program === 'gh' && args.includes('--paginate') && !deleted) {
      assert.ok(!args.includes('--slurp'));
      assert.equal(args[args.indexOf('--jq') + 1], '.runners | @json');
      return Promise.resolve('[]\n' + JSON.stringify([{ name, id: 42 }]));
    }
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/42')
    ) {
      deleted = true;
    }
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
    ) {
      assert.ok(
        deleted,
        'legacy registration must be removed before replacement',
      );
    }
    return f.command(program, args, options);
  };
  await createManager(f.config, { command }).cycle(1);
  assert.ok(deleted);
});

// 【補足】マネージャーがクラッシュした後の再起動（start()）では、前回から生きているコンテナを先に回収（削除）し、
// その後で新しいランナーを登録すること。登録が先だと、古いコンテナと新しいコンテナが同じスロットに同時に存在してしまう。
// start() は多重起動防止のため `flock` コマンドでロックを取るので、PATH の先頭に「cat を実行するだけの
// 偽 flock」を置いて、テスト環境でもロック取得が成功するようにしている。docker start が呼ばれた時点で
// manager.stop() を呼び、1 サイクルで止める。
test('startup reclaims a live container before replenishing after a crash', async (t) => {
  const f = await fixture(t);
  const previousPath = process.env.PATH;
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      name: 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerId: 42,
      uncertain: false,
    }),
  );
  let oldContainer = true;
  let manager;
  const command = async (program, args, options) => {
    if (program === 'docker' && args[0] === 'ps') {
      if (args.includes('--format')) {
        // Docker quiet mode overrides --format, as on the trial host.
        // Docker の quiet モード（-q）は --format より優先される（試験用ホストでの挙動と同じ）。
        // 【補足】そのため -aq 付きの呼び出しにはコンテナ ID を、そうでなければスロット番号を返している。
        return oldContainer
          ? args.includes('-aq')
            ? 'old-container'
            : '1'
          : '';
      }
      if (oldContainer) return 'old-container';
    }
    if (
      program === 'docker' &&
      args[0] === 'rm' &&
      args.includes('old-container')
    ) {
      oldContainer = false;
      return '';
    }
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
    ) {
      assert.equal(
        oldContainer,
        false,
        'remove old container before registration',
      );
    }
    if (program === 'docker' && args[0] === 'start') manager.stop();
    return f.command(program, args, options);
  };
  manager = createManager(f.config, { command });
  await manager.start();
  assert.equal(oldContainer, false);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
  );
});

test('multi-identity orphan pile without slot state self-heals instead of stalling', async (t) => {
  // hz4 incident: address-pool exhaustion left several `Created`
  // containers per slot, each with a different qwen.instance, and no
  // slot state. recoverIdentity refuses to pick one — but with no state
  // every leftover is an orphan, so the cycle must sweep them all and
  // replenish instead of failing identically forever.
  //
  // 日本語
  // hz4 での障害: アドレスプールの枯渇により、スロットごとに `Created` 状態のコンテナが複数残り、
  // それぞれ異なる qwen.instance ラベルを持ち、スロットの状態ファイルも無かった。recoverIdentity は
  // どれか 1 つを選ぶことを拒否する — しかし状態ファイルが無いなら残骸はすべて孤児（orphan）なので、
  // サイクルは同じ失敗を永遠に繰り返すのではなく、すべて掃除（sweep）してスロットを補充しなければならない。
  // 【補足】孤児のコンテナ 2 つ・ネットワーク 1 つ・スロットの命名規則に一致するオフラインの登録 1 つが
  // すべて削除され、同じサイクルで新しいコンテナが作られることを確認する。
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  const orphanA = f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  const orphanB = f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  const orphanNetwork = f.addForeignNetwork({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-cccccccc-cccc-4ccc-cccc-cccccccccccc',
  });
  // A registration orphaned by one of the swept containers, under this
  // slot's suffixed naming scheme.
  //
  // 日本語
  // 掃除されたコンテナのどれかが残した孤児の登録。このスロットの接尾辞付き命名規則に従った名前を持つ。
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef', busy: true });
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  const removedOrphans = f.calls.filter(
    (c) =>
      c.program === 'docker' &&
      c.args[0] === 'rm' &&
      (c.args.includes(orphanA) || c.args.includes(orphanB)),
  );
  assert.equal(removedOrphans.length, 2, 'both orphan containers removed');
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'network' &&
        c.args[1] === 'rm' &&
        c.args.includes(orphanNetwork),
    ),
    'orphan network removed',
  );
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'orphaned registration swept by the slot naming scheme',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'slot replenished in the same cycle',
  );
});

// 【補足】同一性（identity）が特定できない状態での掃除でも、オンライン状態の登録は削除しないこと。
// オンラインの登録は、どこか別の場所で生きているランナーのものかもしれないため。
test('the identity-less sweep never deletes an online registration', async (t) => {
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({
    id: 77,
    name: 'ecs-qwen-trial-01-deadbeef',
    status: 'online',
    busy: true,
  });
  await createManager(f.config, { command: f.command }).cycle(1);
  assert.ok(
    !f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'an online registration may belong to a live runner elsewhere',
  );
});

test('the identity-less sweep keeps the HTTP status of a rejected deletion', async (t) => {
  // A 403/429 on the sweep's DELETE must escape with .status intact so the
  // retry loop can pick the rate-limit backoff ladder; a bare rewrap would
  // classify a rate-limit storm as an ordinary failure.
  //
  // 日本語
  // 掃除の DELETE が 403/429 で拒否された場合、.status を保ったままエラーを外へ伝えなければならない。
  // そうすればリトライのループがレート制限用のバックオフ段階を選べる。単にエラーを包み直すと、
  // レート制限の嵐を普通の失敗として分類してしまう。
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef' });
  f.setFailDelete(true, 429);
  await assert.rejects(
    createManager(f.config, { command: f.command }).cycle(1),
    (error) =>
      error.status === 429 && /deletion was rejected/.test(error.message),
  );
});

test('a rejected sweep deletion is retried on the next cycle before the pile is gone', async (t) => {
  // The sweep runs while the leftovers still exist: a rejected DELETE
  // must stay reachable next cycle. Sweeping after removal leaked the
  // registration forever — no state and no leftovers means cleanup()
  // never runs again.
  //
  // 日本語
  // 掃除は残骸がまだ存在している間に実行する: 拒否された DELETE は、次のサイクルでも再び到達できる
  // 状態でなければならない。残骸を消した後に掃除していたときは、登録が永遠に漏れていた —
  // 状態ファイルも残骸も無ければ、cleanup() は二度と実行されないためである。
  // 【補足】1 サイクル目は DELETE が 422 で拒否されて補充もされず、2 サイクル目で同じ登録の削除が
  // 再試行されて成功し、補充されることを確認する。
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef', busy: true });
  f.setRejectFirstDelete(422);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /deletion was rejected/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    0,
    'no replacement while the rejected registration survives',
  );
  await manager.cycle(1);
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ).length,
    2,
    'the next cycle retries the same registration',
  );
  assert.deepEqual(
    f.runnerList().map((entry) => entry.id),
    [],
    'the rejected registration is gone after the retry',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'slot replenishes in the retry cycle',
  );
});

test('a 429-rejected sweep deletion promises the retry and the next cycle completes it', async (t) => {
  // Two-cycle probe. Cycle 1 has its DELETE refused while the orphan pile is
  // still on disk, so the error must name the retry and the registration must
  // survive; cycle 2 must actually delete it. Sweeping after the pile was
  // removed left the slot with neither state nor leftovers, so cleanup() never
  // ran again and the registration leaked.
  //
  // 日本語
  // 2 サイクルにわたる検証。1 サイクル目では、孤児の残骸がまだディスク上にある間に DELETE が拒否される
  // ので、エラーメッセージは再試行を予告し、登録は残っていなければならない。2 サイクル目では実際に
  // 削除しなければならない。残骸を消した後に掃除していたときは、スロットに状態ファイルも残骸も残らず、
  // cleanup() が二度と実行されないため登録が漏れていた。
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef' });
  f.setRejectFirstDelete(429);
  const manager = createManager(f.config, { command: f.command });
  const deletedIds = () =>
    f.calls
      .filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
      .map((c) =>
        c.args.find((v) => v.startsWith('/repos/owner/repo/actions/runners/')),
      )
      .filter(Boolean)
      .map((v) => Number(v.split('/').pop()));
  const creates = () =>
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length;

  await assert.rejects(
    manager.cycle(1),
    /Runner 77 deletion was rejected \(HTTP 429\); retrying on the next cycle/,
  );
  assert.deepEqual(deletedIds(), [77], 'cycle 1 attempted exactly this slot');
  assert.deepEqual(
    f.runnerList().map((entry) => entry.id),
    [77],
    'the rejected registration survives cycle 1',
  );
  assert.equal(creates(), 0, 'no replacement while the rejection stands');

  await manager.cycle(1);
  // Cycle 2 also deletes the runner it just created for the job, so count only
  // the registration under test.
  //
  // 日本語
  // 2 サイクル目ではジョブ用に作ったばかりのランナーも削除するので、テスト対象の登録だけを数える。
  assert.deepEqual(
    deletedIds().filter((id) => id === 77),
    [77, 77],
    'cycle 2 retries the same runner',
  );
  assert.deepEqual(
    f
      .runnerList()
      .map((entry) => entry.id)
      .filter((id) => id === 77),
    [],
    'the registration is gone after the retry',
  );
});

test('a foreign or missing identity blocks sweeping even this slot offline registration', async (t) => {
  // The naming scheme assumes poolId is unique per host, so a pile whose
  // instance labels are not all this slot's means the resources may belong to
  // another pool sharing the host. Nothing may be swept by name then — not
  // even this slot's own offline registration — and the slot must not be
  // replenished while the pile blocks it. Another slot's registration and an
  // online one are never candidates in any case.
  //
  // 日本語
  // 命名規則は poolId がホスト内で一意であることを前提としている。したがって、instance ラベルがすべて
  // このスロットのものとは限らない残骸は、同じホストを共有する別のプールの資源かもしれない。その場合は
  // 名前による掃除を一切してはならない — このスロット自身のオフライン登録さえも — し、残骸がスロットを
  // 塞いでいる間は補充もしてはならない。他のスロットの登録とオンラインの登録は、どんな場合でも削除候補にならない。
  // 【補足】ここでは「別プール名（ecs-qwen-other-…）のラベルを持つコンテナ」と「instance ラベルの無い
  // コンテナ」を置き、手動対応を求めるエラーで止まり、DELETE が 1 回も呼ばれないことを確認する。
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-other-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({ 'qwen.pool': 'trial', 'qwen.slot': '1' });
  f.setRunner({ id: 88, name: 'ecs-qwen-trial-01-cafe1234' });
  f.setExtraRunners([
    { id: 55, name: 'ecs-qwen-trial-02-abcdef12' },
    { id: 99, name: 'ecs-qwen-trial-01-beef9999', status: 'online' },
  ]);
  const manager = createManager(f.config, { command: f.command });

  await assert.rejects(
    manager.cycle(1),
    /Orphaned resources carry no unambiguous slot identity; manual reconciliation required/,
  );
  assert.deepEqual(
    f.calls.filter((c) => c.program === 'gh' && c.args.includes('DELETE')),
    [],
    'no registration DELETE at all on a foreign or missing identity',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    0,
    'the slot is not replenished while the pile blocks it',
  );
  assert.deepEqual(
    f.runnerList().map((entry) => entry.id),
    [88, 55, 99],
    'this slot offline, the other slot, and the online registration all survive',
  );
});

// 【補足】GitHub が status を返さなかった登録も削除しないこと。明示的に offline と報告されたものだけが掃除の対象。
test('the identity-less sweep never deletes a registration without a status', async (t) => {
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({
    id: 77,
    name: 'ecs-qwen-trial-01-deadbeef',
    status: undefined,
  });
  await createManager(f.config, { command: f.command }).cycle(1);
  assert.ok(
    !f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'only registrations GitHub explicitly reports offline may be swept',
  );
});

// 【補足】掃除で削除するのは、このスロットの命名規則（ecs-qwen-<pool>-<2 桁のスロット番号>-<8 桁の 16 進>）に
// 完全一致する登録だけ。接頭辞だけ一致するもの（…-01-scratch）、別スロット（…-02-…）、
// 無関係なランナー（shared-linux-runner）は削除しない。
test('the identity-less sweep only deletes registrations under the slot naming scheme', async (t) => {
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-deadbeef' });
  f.setExtraRunners([
    { id: 78, name: 'ecs-qwen-trial-01-scratch' },
    { id: 79, name: 'ecs-qwen-trial-02-abcdef12' },
    { id: 80, name: 'shared-linux-runner' },
  ]);
  await createManager(f.config, { command: f.command }).cycle(1);
  const deleted = f.calls
    .filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
    .map((c) =>
      c.args
        .find((v) => v.startsWith('/'))
        .split('/')
        .pop(),
    )
    .filter((id) => ['77', '78', '79', '80'].includes(id));
  assert.deepEqual(
    deleted,
    ['77'],
    'prefix siblings, other slots, and unrelated runners are never swept',
  );
  assert.deepEqual(
    f.runnerList().map((entry) => entry.id),
    [78, 79, 80],
  );
});

// 【補足】孤児コンテナを掃除したときに保存されるログ（ファイル名に -orphan- を含む）も、
// 通常のログと同じく古くなれば（ここでは 8 日前に日付を改変）ログの剪定（prune）処理で削除されること。
// ログが無限にたまってディスクを圧迫しないようにするため。
test('orphan log archives stay prunable by the log pruner', async (t) => {
  const f = await fixture(t);
  const pool = { 'qwen.pool': 'trial', 'qwen.slot': '1' };
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    ...pool,
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  const orphanLogs = (await readdir(f.config.logDir)).filter((name) =>
    name.includes('-orphan-'),
  );
  assert.ok(orphanLogs.length >= 1, 'orphan logs are archived');
  for (const name of orphanLogs) {
    const past = new Date(Date.now() - 8 * 86400000);
    await utimes(join(f.config.logDir, name), past, past);
  }
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '2',
    'qwen.instance': 'ecs-qwen-trial-2-cccccccc-cccc-4ccc-cccc-cccccccccccc',
  });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '2',
    'qwen.instance': 'ecs-qwen-trial-2-dddddddd-dddd-4ddd-dddd-dddddddddddd',
  });
  await manager.cycle(2);
  const remaining = await readdir(f.config.logDir);
  for (const name of orphanLogs)
    assert.ok(
      !remaining.includes(name),
      `aged orphan archive ${name} is recognized and pruned`,
    );
});

// 【補足】設定のバリデーション: イメージは sha256 ダイジェストで固定された不変（immutable）なものだけを許可し、
// image:latest のような可変タグは拒否する（タグが差し替えられると、知らないうちに別のイメージが動くため）。
// リモートの Docker ソケット（tcp://）、有限でない CPU 数、上限を超えるスロット数も拒否する。
test('accepts immutable local image IDs and rejects mutable tags and invalid configuration', async (t) => {
  const f = await fixture(t);
  assert.doesNotThrow(() =>
    createManager({ ...f.config, image: `sha256:${'b'.repeat(64)}` }),
  );
  assert.throws(
    () => createManager({ ...f.config, image: 'image:latest' }),
    /Invalid manager configuration/,
  );
  assert.throws(
    () =>
      createManager({ ...f.config, dockerSocket: 'tcp://example.com:2375' }),
    /Invalid manager configuration/,
  );
  assert.throws(
    () => createManager({ ...f.config, cpus: Infinity }),
    /Invalid manager configuration/,
  );
  assert.doesNotThrow(() => createManager({ ...f.config, slots: 30 }));
  assert.throws(
    () => createManager({ ...f.config, slots: 65 }),
    /Invalid manager configuration/,
  );
});

// 【補足】GitHub から不正な（JSON でない）応答が返っても、エラーメッセージに応答本文を含めないこと。
// JIT 登録の応答には秘密情報（jit config）が含まれうるので、ログに漏らさないため。
test('does not expose malformed GitHub responses in errors', async (t) => {
  const f = await fixture(t);
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.some((arg) => arg.includes('generate-jitconfig'))
    ) {
      return f
        .command(program, args, options)
        .then(() => 'malformed-secret-token');
    }
    return f.command(program, args, options);
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    (error) => {
      assert.match(error.message, /Invalid JSON response/);
      assert.doesNotMatch(error.message, /malformed-secret-token/);
      return true;
    },
  );
});

// 【補足】JIT 登録が HTTP 429（レート制限）で明確に拒否された場合は、「登録されたか不明」ではないので
// 不確定（uncertain）の状態ファイルを残さず、次のサイクルで普通に再試行できること。
// 本物の command()（runCommand）で、stderr に "HTTP 429" を出して失敗する偽 gh を実行し、
// エラーオブジェクトの status が 429 になる経路まで含めて確認している。
test('HTTP 429 rejection does not leave uncertain state and the next cycle can retry', async (t) => {
  const f = await fixture(t);
  const fakeGh = join(f.config.stateDir, 'gh');
  await writeFile(
    fakeGh,
    '#!/bin/sh\necho "gh: API rate limit exceeded (HTTP 429)" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  let rejected = false;
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig') &&
      !rejected
    ) {
      rejected = true;
      return runCommand(fakeGh, [], { env: {} });
    }
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), (error) => error.status === 429);
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
  );
});

// 【補足】ネットワーク削除に失敗したら新しいランナーを作らず、失敗が解消した次のサイクルで片付けてから補充すること。
test('network cleanup failure prevents new runner and is reconciled on the next cycle', async (t) => {
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  f.setFailNetworkRemove(true);
  await assert.rejects(manager.cycle(1), /network removal failed/);
  await assert.rejects(manager.cycle(1), /network removal failed/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
  );
  f.setFailNetworkRemove(false);
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    2,
  );
});

// 【補足】backoffDelay(failures, isRateLimited) の検証。失敗回数に応じて待ち時間を指数的に増やし（2 倍ずつ）、
// 上限で頭打ちにする。実際の値は「上限値の半分〜上限値」の範囲でランダムにばらつかせる（equal jitter）。
test('backoffDelay escalates exponentially within jittered bounds', (t) => {
  const assertBounds = (failures, isRateLimited, ceiling) => {
    const delay = backoffDelay(failures, isRateLimited);
    assert.ok(
      delay >= ceiling / 2 && delay <= ceiling,
      `${delay} outside [${ceiling / 2}, ${ceiling}]`,
    );
  };
  // Rate-limited: 30s base, 300s cap
  // レート制限時: 基本 30 秒、上限 300 秒
  assertBounds(1, true, 30000);
  assertBounds(2, true, 60000);
  assertBounds(3, true, 120000);
  assertBounds(4, true, 240000);
  assertBounds(5, true, 300000);
  assertBounds(6, true, 300000);
  assertBounds(100, true, 300000);
  // Non-rate-limited: 10s base, 60s cap
  // レート制限以外: 基本 10 秒、上限 60 秒
  assertBounds(1, false, 10000);
  assertBounds(2, false, 20000);
  assertBounds(3, false, 40000);
  assertBounds(4, false, 60000);
  assertBounds(5, false, 60000);
  // Jitter spreads simultaneous sleepers instead of waking them in lockstep.
  // ジッター（ランダムなばらつき）により、同時に待機に入ったものが一斉に起きるのではなく、起床時刻が分散される。
  // 【補足】Math.random をモックして最小値 0（→ 半分の 15 秒）と最大値付近（→ ほぼ 30 秒）を確認している。
  t.mock.method(Math, 'random', () => 0);
  assert.equal(backoffDelay(1, true), 15000);
  t.mock.method(Math, 'random', () => 0.999999);
  assert.ok(backoffDelay(1, true) > 29990);
});

// 【補足】docker network create は成功したのに応答（ネットワーク ID）が失われた場合でも、
// 作成時に付けたラベル（qwen.pool / qwen.slot）で探して削除できること。状態ファイルも残さない。
test('a lost network create response is recovered using labels', async (t) => {
  const f = await fixture(t);
  const command = async (program, args, options) => {
    const result = await f.command(program, args, options);
    if (program === 'docker' && args[0] === 'network' && args[1] === 'create')
      throw new Error('network create response lost');
    return result;
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    /network create response lost/,
  );
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'docker' && c.args[0] === 'network' && c.args[1] === 'rm',
    ).length,
    1,
  );
  await assert.rejects(readFile(join(f.config.stateDir, 'slot-1.json')), {
    code: 'ENOENT',
  });
});

// 【補足】docker network rm が成功を返しても、実際に消えたか（network ls で）確認し、
// 残っていれば失敗として扱って補充しないこと。偽の command は rm を成功扱いにするだけで実際には消さない。
test('network deletion is verified even when docker reports success', async (t) => {
  const f = await fixture(t);
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'network' && args[1] === 'rm')
      return Promise.resolve('');
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), /Network cleanup failed/);
  await assert.rejects(manager.cycle(1), /Network cleanup failed/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
  );
});

// 【補足】docker create に渡す環境変数は許可リスト（DOCKER_CONFIG, DOCKER_HOST, HOME, PATH,
// RUNNER_JIT_CONFIG, XDG_RUNTIME_DIR）のものだけで、ホストの秘密情報（AWS キー等）が紛れ込まないこと。
// JIT config は argv に値を書かず `--env RUNNER_JIT_CONFIG`（名前だけ）で渡す。ログは json-file ドライバー。
// 番兵（sentinel）値をホストの環境変数に入れ、それがどこにも出てこないことで漏洩がないことを確認している。
test('passes only the docker environment allowlist and the JIT config by name', async (t) => {
  const sentinels = {
    AWS_SECRET_ACCESS_KEY: 'sentinel-secret',
    SOME_DEPLOY_TOKEN: 'sentinel-token',
  };
  const previous = {};
  for (const key of Object.keys(sentinels)) {
    previous[key] = process.env[key];
    process.env[key] = sentinels[key];
  }
  t.after(() => {
    for (const key of Object.keys(sentinels)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const f = await fixture(t);
  await createManager(f.config, { command: f.command }).cycle(1);
  const create = f.calls.find(
    (c) => c.program === 'docker' && c.args[0] === 'create',
  );
  const allowed = [
    'DOCKER_CONFIG',
    'DOCKER_HOST',
    'HOME',
    'PATH',
    'RUNNER_JIT_CONFIG',
    'XDG_RUNTIME_DIR',
  ];
  assert.deepEqual(
    Object.keys(create.options.env).filter((key) => !allowed.includes(key)),
    [],
  );
  assert.ok(!JSON.stringify(create.options.env).includes('sentinel'));
  assert.ok(!JSON.stringify(create.args).includes('sentinel'));
  assert.equal(
    create.args[create.args.indexOf('--log-driver') + 1],
    'json-file',
  );
  const at = create.args.indexOf('--env');
  assert.equal(create.args[at + 1], 'RUNNER_JIT_CONFIG');
});

// 【補足】作成するネットワークに qwen.pool / qwen.slot ラベルを付けること、そして応答消失時の復旧では
// そのラベルで絞り込み、別プール（other）のネットワークには手を出さないこと。
test('labels pool and slot on create and honours recovery filters', async (t) => {
  const f = await fixture(t);
  const foreign = f.addForeignNetwork({
    'qwen.pool': 'other',
    'qwen.slot': '9',
  });
  const command = async (program, args, options) => {
    const result = await f.command(program, args, options);
    if (program === 'docker' && args[0] === 'network' && args[1] === 'create')
      throw new Error('network create response lost');
    return result;
  };
  await assert.rejects(
    createManager(f.config, { command }).cycle(1),
    /network create response lost/,
  );
  const created = f.calls.find(
    (c) =>
      c.program === 'docker' &&
      c.args[0] === 'network' &&
      c.args[1] === 'create',
  );
  assert.ok(created.args.includes('qwen.pool=trial'));
  assert.ok(created.args.includes('qwen.slot=1'));
  const removed = f.calls
    .filter(
      (c) =>
        c.program === 'docker' && c.args[0] === 'network' && c.args[1] === 'rm',
    )
    .map((c) => c.args[c.args.length - 1]);
  assert.deepEqual(removed, ['network-1']);
  assert.ok(f.networkIds().includes(foreign));
});

// 【補足】docker rm が成功を返してもコンテナが残っていれば失敗とし、状態ファイル（名前とランナー ID）を残すこと。
// 状態を残すことで、次のサイクルや再起動後に後始末を再試行できる。
test('container cleanup failure blocks replenishment even when docker reports success', async (t) => {
  const f = await fixture(t);
  f.setKeepContainerAfterRemove(true);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Container cleanup failed/);
  const state = JSON.parse(
    await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'),
  );
  assert.ok(state.name);
  assert.equal(state.runnerId, 1);
});

// 【補足】状態ファイルが壊れている/改ざんされている（別プールの接頭辞、UUID でない接尾辞、uncertain が
// 真偽値でない、別プールの表示名、不正な名前の接尾辞、ランナー ID が 0）場合は、
// 「Invalid slot state」で止まり、ランナー登録を一切削除しないこと（誤った ID で他人の登録を消さないため）。
test('rejects corrupted slot state without deleting a runner', async (t) => {
  const validName = 'qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const cases = [
    {
      label: 'foreign prefix',
      state: {
        name: 'qwen-other-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
        runnerId: 42,
        uncertain: false,
      },
    },
    {
      label: 'non-UUID suffix',
      state: {
        name: 'qwen-trial-1-not-a-uuid',
        runnerId: 42,
        uncertain: false,
      },
    },
    {
      label: 'non-boolean uncertain',
      state: { name: validName, runnerId: 42, uncertain: 'no' },
    },
    {
      label: 'foreign display name',
      state: {
        name: validName,
        runnerName: 'ecs-qwen-other-01',
        runnerId: 42,
        uncertain: false,
      },
    },
    {
      label: 'malformed name suffix',
      state: {
        name: validName,
        runnerName: 'ecs-qwen-trial-01-not-hex!',
        runnerId: 42,
        uncertain: false,
      },
    },
    {
      label: 'zero runner id',
      state: { name: validName, runnerId: 0, uncertain: false },
    },
  ];
  for (const item of cases) {
    const f = await fixture(t);
    await writeFile(
      join(f.config.stateDir, 'slot-1.json'),
      JSON.stringify(item.state),
    );
    await assert.rejects(
      createManager(f.config, { command: f.command }).cycle(1),
      /Invalid slot state/,
      item.label,
    );
    assert.ok(
      !f.calls.some((c) => c.program === 'gh' && c.args.includes('DELETE')),
      item.label,
    );
  }
});

// 【補足】接尾辞（-xxxxxxxx）導入前のバージョン（main ブランチの旧実装）が書いた、接尾辞なしの
// runnerName（ecs-qwen-trial-01）も正当な旧形式として読み込み、その登録を削除してから
// 接尾辞付きの新しい名前で登録し直すこと（バリデーションで詰まらせない）。
test('loads the bare runnerName that main wrote before the suffix', async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      name: 'qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: 'ecs-qwen-trial-01',
      runnerId: 42,
      uncertain: false,
    }),
  );
  f.setRunner({ id: 42, name: 'ecs-qwen-trial-01' });
  await createManager(f.config, { command: f.command }).cycle(1);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/42'),
    ),
    'the legacy registration is deleted, not wedged by validation',
  );
  const request = f.calls.find(
    (c) =>
      c.program === 'gh' &&
      c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
  );
  assert.match(
    JSON.parse(request.options.input).name,
    /^ecs-qwen-trial-01-[0-9a-f]{8}$/,
    'the replacement registers under a suffixed name',
  );
});

// 【補足】起動直後の時間帯（startup window）を過ぎてから失敗したコンテナ（終了コード 126）でも
// earlyExit = true を返すこと。これを受けて start() のループは次の補充まで 60 秒待つ
// （失敗し続けるイメージで JIT 登録を連打しないため）。
test('backs off on a failed container even after the startup window', async (t) => {
  const f = await fixture(t);
  f.config.ttlSeconds = 120;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'wait') {
      now += 31000;
      return Promise.resolve('126\n');
    }
    return f.command(program, args, options);
  };
  const result = await createManager(f.config, { command }).cycle(1);
  assert.equal(result.earlyExit, true);
});

// 【補足】失敗したコンテナ（終了コード 127）の後、次の JIT 要求の前にバックオフ（60 秒）が入ること。
// その待機は 60000ms の一括 sleep ではなく 1 秒 × 60 回に分割されていること（stop() で途中から中断できるように）。
test('backs off before the next JIT request after a failed container', async (t) => {
  const f = await fixture(t);
  const previousPath = process.env.PATH;
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const sleeps = [];
  let manager;
  let jitRequests = 0;
  const command = async (program, args, options) => {
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
    ) {
      jitRequests += 1;
      if (jitRequests > 1) manager.stop();
    }
    if (program === 'docker' && args[0] === 'wait') return '127\n';
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  await manager.start();
  // The 1 s poll that races `docker wait` also goes through the injected
  // sleep; the replenishment backoff is a run of sixty 1 s slices ending
  // the log, and it must stay sliced so stop() can interrupt it.
  //
  // 日本語
  // `docker wait` と競争する 1 秒ごとのポーリングも、注入した sleep を通る。補充前のバックオフは、
  // ログ末尾に並ぶ 1 秒刻み 60 回の sleep であり、stop() で中断できるよう分割されたままでなければならない。
  assert.equal(sleeps.filter((ms) => ms === 60000).length, 0);
  assert.deepEqual(sleeps.slice(-60), Array(60).fill(1000));
  assert.equal(jitRequests, 2);
});

// 【補足】すぐに正常終了（終了コード 0）したコンテナにはペナルティ（earlyExit）を課さないこと。
test('does not penalize a fast successful container', async (t) => {
  const f = await fixture(t);
  const result = await createManager(f.config, { command: f.command }).cycle(1);
  assert.equal(result.earlyExit, false);
});

// 【補足】docker wait のクライアントが切断されたり、inspect / ps が失敗したりしても、それを
// 「コンテナが終了した」証拠とみなして強制削除してはならないこと。wait が 2 回失敗した後、
// 3 回目で本当に終了したと確認できてから削除する。確認できないまま削除すると実行中のジョブを壊してしまう。
test('a failed wait client or unavailable Docker never proves that a container exited', async (t) => {
  const f = await fixture(t);
  let waits = 0;
  let exited = false;
  let inspectFailed = false;
  let listFailed = false;
  const command = async (program, args, options) => {
    if (program === 'docker' && args[0] === 'wait') {
      waits += 1;
      if (waits < 3) throw new Error('Docker disconnected');
      exited = true;
      return '0\n';
    }
    if (
      program === 'docker' &&
      args[0] === 'inspect' &&
      args.includes('{{json .State}}') &&
      !inspectFailed
    ) {
      inspectFailed = true;
      throw new Error('Docker disconnected');
    }
    if (
      program === 'docker' &&
      args[0] === 'ps' &&
      inspectFailed &&
      !listFailed
    ) {
      listFailed = true;
      throw new Error('Docker disconnected');
    }
    if (program === 'docker' && args[0] === 'rm')
      assert.ok(
        exited,
        'a wait/inspect/list failure must not force-remove the container',
      );
    return f.command(program, args, options);
  };
  const result = await createManager(f.config, {
    command,
    sleep: async () => {},
  }).cycle(1);
  assert.equal(result.earlyExit, false);
  assert.equal(waits, 3);
  assert.ok(inspectFailed && listFailed);
});

// 【補足】manager.mjs をシンボリックリンク経由で起動しても「直接実行された」と正しく判定して main 処理が動き、
// 存在しない設定ファイルを渡すと "manager: " で始まるエラーを出して exit 1 で終わること。
// （systemd などからリンク経由で起動される運用を想定。import.meta.url と argv[1] の比較で realpath を使う必要がある）
test('starts through a symlink and reports invalid configuration', async (t) => {
  const f = await fixture(t);
  const link = join(f.config.stateDir, 'manager.mjs');
  await symlink(new URL('./manager.mjs', import.meta.url), link);
  const result = spawnSync(
    process.execPath,
    [link, join(f.config.stateDir, 'missing.json')],
    {
      env: { ...process.env, GH_TOKEN: 'test-only' },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^manager: /);
});

// 【補足】状態ファイルが無くても、qwen.instance ラベルから身元が分かる孤児コンテナは回収（削除）して、
// スロットを詰まらせずに補充すること。
test('an orphaned container is reclaimed from its instance label', async (t) => {
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'replenishes instead of wedging on the orphan',
  );
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'rm' &&
        c.args.includes('container-orphan-0'),
    ),
  );
});

// 【補足】このスロットの名前空間（pool/slot ラベル）にあるが instance ラベルが別プールのものを指す孤児コンテナは、
// コンテナ自体は削除するが、ランナー登録の名前による掃除はしない（手動対応を要求）。
// コンテナが消えた次のサイクルでは通常どおり補充できること。
test('a foreign-labeled orphan is removed but registration sweeping stays blocked', async (t) => {
  const f = await fixture(t);
  const foreign = f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-other-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /manual reconciliation/);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'rm' &&
        c.args.includes(foreign),
    ),
    'the foreign-labeled resource in our slot namespace is still removed',
  );
  assert.ok(
    !f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'registrations are never swept by name on a foreign identity',
  );
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'replenishes on the next cycle once the foreign resource is gone',
  );
});

// 【補足】ラベルから復元した身元で、接尾辞付きの表示名（ecs-qwen-trial-01-cafe1234）を持つ孤児の登録も削除できること。
test('label recovery deletes the orphaned suffixed registration', async (t) => {
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  await createManager(f.config, { command: f.command }).cycle(1);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'the registration is deleted even though its display name is suffixed',
  );
});

test('a rejected label-recovered deletion retries from the retained resources', async (t) => {
  // Nothing about a label-recovered identity is persisted, so a rejected
  // DELETE can only be retried if a labelled resource survives the throw.
  // The CONTAINER is removed even on a retryable refusal — a
  // retained container keeps its own runner heartbeating and the offline
  // gate could then never clear — and the labelled network is the retry
  // anchor. Cycle 2 must retry the same registration from that anchor.
  //
  // 日本語
  // ラベルから復元した身元は何も永続化されないので、拒否された DELETE を再試行できるのは、ラベル付きの
  // 資源がエラー送出後も残っている場合だけ。コンテナは再試行可能な拒否であっても削除する — コンテナを
  // 残すとそのランナーがハートビートを送り続け、オフライン判定のゲートが永遠に解除されなくなる —
  // そしてラベル付きのネットワークを再試行の足がかり（anchor）にする。
  // 2 サイクル目は、その足がかりから同じ登録の削除を再試行しなければならない。
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  f.setFailDelete(true, 422);
  const manager = createManager(f.config, { command: f.command });
  const deletes = () =>
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ).length;
  await assert.rejects(
    manager.cycle(1),
    /Runner 77 deletion was rejected \(HTTP 422\)/,
    'cycle 1 reports the rejected deletion it cannot complete yet',
  );
  assert.equal(deletes(), 1, 'cycle 1 attempted this registration once');
  assert.equal(
    f.runnerList().length,
    1,
    'the rejected registration survives cycle 1',
  );
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'rm' &&
        c.args.includes('container-orphan-0'),
    ),
    'the container is removed so its runner can actually reach offline',
  );
  assert.ok(
    !f.calls.some(
      (c) =>
        c.program === 'docker' && c.args[0] === 'network' && c.args[1] === 'rm',
    ),
    'the labelled network anchor is retained so the next cycle still reaches the retry',
  );
  f.setFailDelete(false);
  await manager.cycle(1);
  assert.equal(deletes(), 2, 'cycle 2 retries the same registration');
  assert.deepEqual(
    f
      .runnerList()
      .map((entry) => entry.id)
      .filter((id) => id === 77),
    [],
    'the registration is gone once the retry succeeds',
  );
});

test('label recovery never deletes an online or unconfirmed registration', async (t) => {
  // A label-recovered identity is not state-recorded: an online match may
  // belong to a live runner outside this host's view, and a missing, null or
  // unknown status must fail closed. The gate runs before the registration
  // could be deleted; the container is removed so an online match backed by
  // this slot's own leftover runner can actually reach offline, and
  // the labelled network anchor — never a rebuilt pile and never a persisted
  // state file — keeps the next cycle reaching the gate.
  //
  // 日本語
  // ラベルから復元した身元は状態ファイルに記録されていない: オンラインで一致した登録は、このホストからは
  // 見えない生きたランナーのものかもしれないし、status が欠落/null/未知の値の場合はフェイルクローズしなければ
  // ならない。ゲートは登録を削除しうる処理より前に実行される。コンテナは削除するので、このスロット自身の
  // 残ったランナーがオンラインの原因なら、そのランナーは実際にオフラインになれる。そしてラベル付きの
  // ネットワークという足がかり — 再構築された残骸の山でも、永続化された状態ファイルでもない — によって、
  // 次のサイクルも再びゲートに到達する。
  // 【補足】status が online / 無し / null / busy（status としては未知の値）の 4 通りをループで検証する。
  for (const status of ['online', undefined, null, 'busy']) {
    const label = status === undefined ? 'status-less' : `status ${status}`;
    const f = await fixture(t);
    f.addOrphanContainer({
      'qwen.pool': 'trial',
      'qwen.slot': '1',
      'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    });
    f.setRunner({
      id: 77,
      name: 'ecs-qwen-trial-01-cafe1234',
      status,
    });
    const manager = createManager(f.config, { command: f.command });
    await assert.rejects(
      manager.cycle(1),
      /not reported offline/,
      `cycle 1 refuses to delete a ${label} registration`,
    );
    await assert.rejects(
      manager.cycle(1),
      /not reported offline/,
      `cycle 2 reaches the gate again with no pile rebuilt (${label})`,
    );
    assert.ok(
      !f.calls.some(
        (c) =>
          c.program === 'gh' &&
          c.args.includes('DELETE') &&
          c.args.includes('/repos/owner/repo/actions/runners/77'),
      ),
      `a ${label} registration is never deleted`,
    );
    assert.equal(
      f.calls.filter(
        (c) =>
          c.program === 'gh' &&
          c.args.includes(
            '/repos/owner/repo/actions/runners/generate-jitconfig',
          ),
      ).length,
      0,
      `no JIT request while a ${label} registration survives`,
    );
    assert.equal(
      f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
        .length,
      0,
      `no replacement while a ${label} registration survives`,
    );
    assert.ok(
      f.calls.some(
        (c) =>
          c.program === 'docker' &&
          c.args[0] === 'rm' &&
          c.args.includes('container-orphan-0'),
      ),
      `the orphan container is removed so its runner can reach offline (${label})`,
    );
    assert.ok(
      !f.calls.some(
        (c) =>
          c.program === 'docker' &&
          c.args[0] === 'network' &&
          c.args[1] === 'rm',
      ),
      `the labelled network anchor survives the refusal (${label})`,
    );
    // The refusing cycle still exports the container's diagnostics —
    // the one artefact an operator of a wedged slot must inspect.
    //
    // 日本語
    // 拒否したサイクルでも、コンテナの診断情報はエクスポートする — 詰まったスロットの運用者が調べるべき唯一の成果物だから。
    // 【補足】コンテナのログ（.log）と、ランナーの _diag ディレクトリのアーカイブ（.tar）がログディレクトリに保存されることを確認する。
    const exported = await readdir(f.config.logDir);
    assert.ok(
      exported.some(
        (name) => name.includes('container-or') && name.endsWith('.log'),
      ),
      `container logs are captured before the refusal (${label})`,
    );
    assert.ok(
      exported.some(
        (name) => name.includes('container-or') && name.endsWith('.tar'),
      ),
      `the _diag archive is captured before the refusal (${label})`,
    );
    await assert.rejects(
      readFile(join(f.config.stateDir, 'slot-1.json')),
      { code: 'ENOENT' },
      `no slot state is persisted to carry a ${label} identity`,
    );
  }
});

test('an online registration backed by the own orphan container self-heals', async (t) => {
  // A retained container kept its runner heartbeating, so the
  // offline gate threw identically every cycle and the slot never
  // recovered. Removing the container lets the runner reach offline; the
  // labelled network keeps the retry anchored, and the next cycle deletes
  // the registration and replenishes the slot.
  //
  // 日本語
  // 残されたコンテナがランナーのハートビートを送り続けていたため、オフライン判定のゲートは毎サイクル
  // 同じ例外を投げ、スロットは決して回復しなかった。コンテナを削除すればランナーはオフラインになれる。
  // ラベル付きのネットワークが再試行の足がかりを保ち、次のサイクルで登録を削除してスロットを補充する。
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({
    id: 77,
    name: 'ecs-qwen-trial-01-cafe1234',
    status: 'online',
  });
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /not reported offline/);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'rm' &&
        c.args.includes('container-orphan-0'),
    ),
    'cycle 1 removes the container whose heartbeat sustains the refusal',
  );
  // The container is gone, so the real runner stops heartbeating and GitHub
  // reports it offline.
  //
  // 日本語
  // コンテナが消えたので本物のランナーはハートビートを止め、GitHub はそれをオフラインと報告する。
  // 【補足】status を省略して setRunner すると fixture 側で 'offline' が補われる。
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  await manager.cycle(1);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'cycle 2 deletes the now-offline registration',
  );
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
    ),
    'cycle 2 replenishes the slot',
  );
});

test('a failed refusal-anchor creation keeps the containers and leaks nothing', async (t) => {
  // The refusal path removes the containers and relies on a labelled
  // network to bring the next cycle back. A container-only pile needs that
  // anchor created first: if the creation fails AFTER the removal, the slot
  // would find nothing to clean up, replenish, and leak the registration.
  //
  // 日本語
  // 拒否時の処理はコンテナを削除し、次のサイクルを呼び戻すためにラベル付きのネットワークに頼る。
  // コンテナだけの残骸の場合は、その足がかりを先に作成する必要がある: コンテナ削除の「後」で作成に
  // 失敗すると、スロットは片付けるものを何も見つけられずに補充へ進み、登録を漏らしてしまう。
  // 【補足】ネットワーク作成を失敗させ、その場合はコンテナを消さずに残す（コンテナ自体が足がかりになる）ことを確認する。
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234', status: 'online' });
  f.setFailNetworkCreate(true);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1));
  assert.ok(
    !f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'rm' &&
        c.args.includes('container-orphan-0'),
    ),
    'the container survives a failed anchor creation as the retry anchor',
  );
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
    ).length,
    0,
    'no replenishment while the registration is unreconciled',
  );
  f.setFailNetworkCreate(false);
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  await manager.cycle(1);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'the next cycle still reaches the registration and deletes it once offline',
  );
});

test('a permanent identity refusal reclaims the container and keeps blocking', async (t) => {
  // An ambiguous identity is permanent — no retry clears it — so the
  // container must not be pinned behind it. Cycle 1 removes the container
  // and keeps the labelled network anchor; cycle 2 still fails on the same
  // ambiguity, deletes neither registration, and a manual fix (one
  // registration left) lets the slot replenish.
  //
  // 日本語
  // 曖昧な身元（同じスロットの命名規則に一致する登録が複数ある）は恒久的なもので、再試行しても解消しない。
  // だからコンテナをその背後に塩漬けにしてはならない。1 サイクル目はコンテナを削除し、ラベル付きの
  // ネットワークという足がかりは残す。2 サイクル目も同じ曖昧さで失敗し、どちらの登録も削除しない。
  // 手動で修正（登録を 1 つだけ残す）すれば、スロットは補充される。
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  f.setExtraRunners([{ id: 78, name: 'ecs-qwen-trial-01-beef5678' }]);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /Ambiguous runner identity/);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'docker' &&
        c.args[0] === 'rm' &&
        c.args.includes('container-orphan-0'),
    ),
    'cycle 1 reclaims the container instead of pinning it',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
      .length,
    0,
    'the ambiguity deletes neither registration',
  );
  await assert.rejects(manager.cycle(1), /Ambiguous runner identity/);
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
    ).length,
    0,
    'the slot stays blocked on the persisted ambiguity',
  );
  // Manual reconciliation removes one registration; the slot recovers.
  // 手動での整合（manual reconciliation）で登録を 1 つ削除すると、スロットは回復する。
  f.setExtraRunners([]);
  await manager.cycle(1);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('/repos/owner/repo/actions/runners/generate-jitconfig'),
    ),
    'the slot replenishes once the ambiguity is resolved',
  );
});

test('the call-site split reconciles each identity exactly once, at its own point', async (t) => {
  // A label-recovered identity is reconciled BEFORE the container is
  // removed (its only anchor), a state-anchored one only AFTER — deleting a
  // still-connected runner's registration hits GitHub's "runner is busy"
  // rejection on every watchdog kill. Widening the early flag to
  // `Boolean(state?.name)` must turn the second half red.
  //
  // 日本語
  // ラベルから復元した身元は、コンテナ（唯一の足がかり）を削除する「前」に整合処理（登録削除）を行い、
  // 状態ファイルに記録された身元はコンテナ削除の「後」にだけ行う — まだ接続中のランナーの登録を削除すると、
  // ウォッチドッグがコンテナを止めるたびに GitHub の "runner is busy" 拒否に当たるからである。
  // 早期実行フラグの条件を `Boolean(state?.name)` に広げる変更をすると、このテストの後半が失敗しなければならない。
  // 【補足】f は孤児コンテナ（ラベル由来の身元）のケース、g は通常サイクル（状態ファイル由来の身元）のケースで、
  // gh DELETE と docker rm の呼び出し順序（calls 配列中の位置）を比べている。
  const f = await fixture(t);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setRunner({ id: 77, name: 'ecs-qwen-trial-01-cafe1234' });
  const manager = createManager(f.config, { command: f.command });
  await manager.cycle(1);
  const deleteAt = f.calls.findIndex(
    (c) =>
      c.program === 'gh' &&
      c.args.includes('DELETE') &&
      c.args.includes('/repos/owner/repo/actions/runners/77'),
  );
  const removeAt = f.calls.findIndex(
    (c) =>
      c.program === 'docker' &&
      c.args[0] === 'rm' &&
      c.args.includes('container-orphan-0'),
  );
  assert.ok(deleteAt !== -1 && removeAt !== -1);
  assert.equal(
    f.calls.filter(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ).length,
    1,
    'the label-recovered identity is reconciled exactly once',
  );
  assert.ok(
    deleteAt < removeAt,
    'a label-recovered identity is reconciled before its anchor is removed',
  );
  // A state-anchored identity: the DELETE must come AFTER the docker rm.
  // 状態ファイルに記録された身元の場合: DELETE は docker rm の「後」でなければならない。
  const g = await fixture(t);
  const anchored = createManager(g.config, { command: g.command });
  await anchored.cycle(1);
  const anchoredDeleteAt = g.calls.findIndex(
    (c) => c.program === 'gh' && c.args.includes('DELETE'),
  );
  const anchoredRemoveAt = g.calls.findIndex(
    (c) => c.program === 'docker' && c.args[0] === 'rm',
  );
  assert.ok(anchoredDeleteAt !== -1 && anchoredRemoveAt !== -1);
  assert.ok(
    anchoredRemoveAt < anchoredDeleteAt,
    'a state-anchored identity is reconciled only after the container is removed',
  );
  assert.equal(
    g.calls.filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
      .length,
    1,
    'the state-anchored identity is reconciled exactly once',
  );
});

test('disagreeing labels keep reporting while Docker refuses removals', async (t) => {
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  // While Docker refuses removals the pile cannot be swept, so an
  // ambiguous identity must delete nothing and keep reporting.
  //
  // 日本語
  // Docker が削除を拒否している間は残骸を掃除できないので、曖昧な身元は何も削除せず、報告（エラー）を続けなければならない。
  f.setFailRemove(true);
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  });
  await assert.rejects(manager.cycle(1), /docker unavailable/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    0,
    'no replacement while the ambiguous pile survives',
  );
});

// 【補足】ランナー登録の削除が拒否されたら状態ファイル（ランナー ID）を残し、次のサイクルで削除を再試行すること。
// 古い登録が残っている間は新しいランナーを登録しない。
test('a rejected runner deletion keeps slot state so the next cycle retries it', async (t) => {
  const f = await fixture(t);
  const manager = createManager(f.config, { command: f.command });
  f.setFailDelete(true);
  await assert.rejects(manager.cycle(1), /deletion was rejected/);
  const state = JSON.parse(
    await readFile(join(f.config.stateDir, 'slot-1.json'), 'utf8'),
  );
  assert.equal(state.runnerId, 1, 'retains the identity that must be deleted');
  await assert.rejects(manager.cycle(1), /deletion was rejected/);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'does not register a replacement while the old registration survives',
  );
  f.setFailDelete(false);
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    2,
  );
});

// 【補足】JIT 要求が 422 で拒否されたが、同名の登録が GitHub 側に残ってしまった場合、それを探して削除すること。
// 残したままだと、以降のすべての要求がその登録のせいで拒否され続けるため。
test('a rejected JIT request reconciles a leftover registration instead of orphaning it', async (t) => {
  const f = await fixture(t);
  let rejectedName;
  let rejected = false;
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig') &&
      !rejected
    ) {
      rejected = true;
      rejectedName = JSON.parse(options.input).name;
      f.setRunner({ id: 77, name: rejectedName });
      const error = new Error('gh failed (exit 1, HTTP 422)');
      error.status = 422;
      return Promise.reject(error);
    }
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), (error) => error.status === 422);
  assert.ok(
    f.calls.some(
      (c) =>
        c.program === 'gh' &&
        c.args.includes('DELETE') &&
        c.args.includes('/repos/owner/repo/actions/runners/77'),
    ),
    'deletes the registration that would reject every later request',
  );
  await manager.cycle(1);
});

// 【補足】登録の再試行では、前回とは別の新しいランダム名を使うこと（残骸が持っている名前を再利用すると衝突するため）。
test('a registration retry uses a fresh unique name untouched by a leftover', async (t) => {
  const f = await fixture(t);
  const names = [];
  let rejections = 0;
  const command = (program, args, options) => {
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
    ) {
      const name = JSON.parse(options.input).name;
      names.push(name);
      if (rejections === 0) {
        rejections += 1;
        // A leftover registration still owns the previous display name; the
        // rejected request cannot delete it, so it stays on GitHub.
        //
        // 日本語
        // 残った登録がまだ前回の表示名を所有している。拒否された要求ではそれを削除できないので、GitHub 上に残り続ける。
        f.setRunner({ id: 77, name });
        const error = new Error('gh failed (exit 1, HTTP 422)');
        error.status = 422;
        return Promise.reject(error);
      }
    }
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, { command });
  await assert.rejects(manager.cycle(1), (error) => error.status === 422);
  await manager.cycle(1);
  assert.equal(names.length, 2);
  assert.ok(
    names.every((name) => /^ecs-qwen-trial-01-[0-9a-f]{8}$/.test(name)),
  );
  assert.notEqual(
    names[0],
    names[1],
    'retry must not reuse the name a leftover registration still owns',
  );
});

// 【補足】スタール（stall = 同じ失敗が続いて進まない状態）警報の基本動作:
// 同一のエラーが閾値時間（ここでは 60 秒）以上続いたら STALL ALERT を 1 回だけログに出し、
// その後サイクルが成功したら計測をリセットすること。
test('identical failures past the time threshold raise one stall alert; recovery resets it', async (t) => {
  const { f, alerts, clock, messages } = await stallHarness(t);
  // The threshold is wall-clock, so drive the clock through the injected
  // sleep. Jitter is pinned to its floor: delays 5+10+20+40 s carry the
  // fifth identical failure past a 60 s threshold, and the alert fires
  // when that failure is observed.
  //
  // 日本語
  // 閾値は実時間（wall-clock）なので、注入した sleep を通して時計を進める。ジッターは下限に固定する:
  // 待ち時間 5+10+20+40 秒で、5 回目の同一失敗が 60 秒の閾値を超え、その失敗を観測した時点で警報が出る。
  let failures = 0;
  let recovered = false;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info' && failures < 5) {
      failures += 1;
      return Promise.reject(new Error('docker unavailable'));
    }
    // The recovery cycle's own 1 s polls also advance the mock clock; stop
    // once it is actually replenishing so the run cannot loop forever.
    //
    // 日本語
    // 回復したサイクル自身の 1 秒ごとのポーリングもモックの時計を進める。無限ループしないよう、
    // 実際に補充を始めた時点で止める。
    if (
      program === 'gh' &&
      args.includes('/repos/owner/repo/actions/runners/generate-jitconfig')
    ) {
      if (recovered) manager.stop();
      recovered = true;
    }
    return f.command(program, args, options);
  };
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 60 },
    {
      command,
      sleep: async (ms) => {
        clock.now += ms;
      },
    },
  );
  await manager.start();
  // The episode alerts once; the recovery cycle then resets the clock (a
  // later identical stall would be a new episode with its own alert).
  //
  // 日本語
  // 1 つのエピソード（連続した失敗の期間）につき警報は 1 回。その後の回復サイクルが時計をリセットする
  // （後で同じ失敗による停滞が起きれば、それは独自の警報を持つ新しいエピソードになる）。
  assert.equal(alerts().length, 1);
  assert.match(
    alerts()[0],
    /slot 1: .*for \d+s across 5 consecutive identical failures/,
  );
  assert.match(alerts()[0], /docker unavailable/);
  assert.ok(
    messages.some(
      (message) =>
        message.includes('started runner') &&
        messages.indexOf(message) >
          messages.findIndex((m) => m.includes('STALL ALERT')),
    ),
    'the slot recovers after the alert',
  );
});

// 【補足】エラーメッセージが毎回変わる場合は「同一の失敗」が続いていないので、スタールの計測を
// やり直し、早まって警報を出さないこと。
test('a changing error restarts the stall clock instead of alerting early', async (t) => {
  const { f, clock, messages } = await stallHarness(t, { random: 0.5 });
  let failures = 0;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info' && failures < 6) {
      failures += 1;
      return Promise.reject(new Error(`docker unavailable ${failures}`));
    }
    return f.command(program, args, options);
  };
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 25 },
    {
      command,
      sleep: async (ms) => {
        clock.now += ms;
        if (failures >= 6) manager.stop();
      },
    },
  );
  await manager.start();
  assert.equal(
    messages.filter((message) => message.includes('STALL ALERT')).length,
    0,
    'no identical failure ever reached the threshold',
  );
});

// Both threshold tests below drive the wall clock through the injected sleep
// (the manager reads Date.now()), pin Math.random to the jitter floor so the
// ladder is exact, and stop as soon as the alert lands.
// The stall tests all need the same harness: a fixture, the flock shim on
// PATH, captured logs, and a pinned clock they advance through the injected
// sleep. Per-test behaviour — which commands fail, when to stop — stays in the
// test itself.
//
// 日本語
// 下の 2 つの閾値テストは、注入した sleep を通して実時間を進め（マネージャーは Date.now() を読む）、
// 待ち時間の段階が正確になるよう Math.random をジッターの下限に固定し、警報が出た時点で止める。
// スタール関連のテストはすべて同じ準備（ハーネス）を必要とする: fixture、PATH 上の flock の代用品、
// ログの捕捉、そして注入した sleep で進める固定の時計。テストごとの振る舞い — どのコマンドを失敗させ、
// いつ止めるか — はテスト自身の中に書く。
// 【補足】stallHarness() はこの共通準備を行い、{ f, clock, messages, alerts } を返す。
// console.log を差し替えてログを messages に集め、alerts() で STALL ALERT の行だけを取り出す。
async function stallHarness(t, { random = 0 } = {}) {
  const f = await fixture(t);
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const messages = [];
  const previousLog = console.log;
  console.log = (message) => messages.push(String(message));
  t.after(() => {
    console.log = previousLog;
  });
  const clock = { now: 1_000_000 };
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(Math, 'random', () => random);
  return {
    f,
    clock,
    messages,
    alerts: () => messages.filter((message) => message.includes('STALL ALERT')),
  };
}

// 【補足】stallThresholdRun(): docker info を常に失敗させ（rateLimited なら HTTP 429 扱い）、
// STALL ALERT が出た時点で止めて、警報メッセージから「何秒間・何回連続の失敗か」を抜き出して返す。
async function stallThresholdRun(t, { rateLimited, config }) {
  const { f, alerts, clock, messages } = await stallHarness(t);
  let failures = 0;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info') {
      failures += 1;
      const error = new Error('docker unavailable');
      if (rateLimited) error.status = 429;
      return Promise.reject(error);
    }
    return f.command(program, args, options);
  };
  const manager = createManager(config ?? f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
      if (messages.some((message) => message.includes('STALL ALERT')))
        manager.stop();
    },
  });
  await manager.start();
  const found = alerts();
  assert.equal(found.length, 1, 'one alert per stall episode');
  return {
    alerts: found,
    failures,
    durationSeconds: Number(/for (\d+)s across/.exec(found[0])[1]),
    failureCount: Number(/across (\d+) consecutive/.exec(found[0])[1]),
  };
}

// 【補足】既定のスタール閾値は 30 分（1800 秒）の実時間であること。
test('the stall alert defaults to a thirty-minute wall-clock threshold', async (t) => {
  // Ordinary ladder at the jitter floor: 5 + 10 + 20 + 30 + 30 … s, so the
  // identical failures land at 0, 5, 15, 35, 65, 95 … and the 63rd is the
  // first one at or past the 1800 s default (1805 s).
  //
  // 日本語
  // 通常のバックオフ段階をジッター下限で進めると 5 + 10 + 20 + 30 + 30 … 秒なので、同一失敗は
  // 0, 5, 15, 35, 65, 95 … 秒の時点で起き、既定値 1800 秒以上に初めて達するのは 63 回目（1805 秒）。
  const result = await stallThresholdRun(t, { rateLimited: false });
  assert.equal(result.failureCount, 63);
  assert.equal(result.failures, 63);
  assert.ok(
    result.durationSeconds >= 1800 && result.durationSeconds <= 1830,
    `the default is a 1800 s wall clock, but the alert reported ${result.durationSeconds}s`,
  );
  assert.match(result.alerts[0], /docker unavailable/);
});

// 【補足】閾値は「再試行回数」ではなく「経過した実時間」で判定していること。
test('the stall threshold tracks wall clock, not the retry count', async (t) => {
  // Rate-limited ladder at the jitter floor: 15 + 30 + 60 + 120 + 150 … s, so
  // the identical failures land at 0, 15, 45, 105, 225, 375, 525 … and the
  // 16th is the first past 1800 s (1875 s). Same threshold as the ordinary
  // cadence, a quarter of the retries — that is what wall-clock buys.
  //
  // 日本語
  // レート制限時の段階をジッター下限で進めると 15 + 30 + 60 + 120 + 150 … 秒なので、同一失敗は
  // 0, 15, 45, 105, 225, 375, 525 … 秒の時点で起き、1800 秒を初めて超えるのは 16 回目（1875 秒）。
  // 通常の間隔と同じ閾値なのに再試行回数は 4 分の 1 — これが実時間で判定することの利点である。
  const result = await stallThresholdRun(t, { rateLimited: true });
  assert.equal(result.failureCount, 16);
  assert.ok(
    result.durationSeconds >= 1800 && result.durationSeconds <= 1950,
    `the alert must land on the first failure past 1800 s, got ${result.durationSeconds}s`,
  );
  assert.ok(
    result.failureCount < 20,
    `a count-based threshold would need the same retries at any cadence, got ${result.failureCount}`,
  );
});

// 【補足】stop() を呼んだら、長いバックオフ（HTTP 403 によるレート制限扱いの待機）を最後まで待たずに
// すぐ中断すること。待機は 1 秒以下の細切れ（slice）で行われ、最初の 1 切れで抜けることを確認する。
test('stop() interrupts a long backoff sleep instead of waiting it out', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  t.mock.method(Math, 'random', () => 0.999999);
  const sleeps = [];
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info') {
      const error = new Error('gh failed (exit 1, HTTP 403)');
      error.status = 403;
      return Promise.reject(error);
    }
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      sleeps.push(ms);
      manager.stop();
    },
  });
  await manager.start();
  // Exactly one slice: stop() fires inside the first 1 s chunk, and the
  // guard must cut the wait there. >= 1 would also pass on a vacuous
  // empty array if the loop never ran a slice at all.
  //
  // 日本語
  // ちょうど 1 切れ: stop() は最初の 1 秒の切れの中で呼ばれ、ガードはそこで待機を打ち切らなければならない。
  // >= 1 という検査だと、ループが 1 切れも実行しなかった場合の空配列でも（すべての要素について条件が
  // 成り立つため）合格してしまう。
  assert.equal(sleeps.length, 1);
  assert.ok(
    sleeps.every((ms) => ms <= 1000),
    `backoff slept in unsliced chunks: ${sleeps.join(', ')}`,
  );
});

// 【補足】スタール警報の閾値に不正な値（0、負数、文字列、1 秒未満）を指定したら設定エラーにすること。
test('rejects an invalid stall alert threshold', async (t) => {
  const f = await fixture(t);
  for (const stallAlertSeconds of [0, -1, '3', 0.5, 1e-9])
    assert.throws(
      () => createManager({ ...f.config, stallAlertSeconds }),
      /Invalid manager configuration/,
    );
});

// 【補足】ドレイン（drain = 停止時に実行中のジョブが終わるのを待つ猶予）時間に不正な値
// （負数、文字列、NaN、Infinity）を指定したら設定エラーにすること。
test('rejects an invalid drain window', async (t) => {
  const f = await fixture(t);
  for (const drainTimeoutSeconds of [-1, '60', Number.NaN, Infinity])
    assert.throws(
      () => createManager({ ...f.config, drainTimeoutSeconds }),
      /Invalid manager configuration/,
    );
});

// 【補足】drainHarness(): ドレイン関連テストの共通準備。fixture、PATH 上の偽 flock、固定の時計（clock.now）を用意する。
// ドレイン中のマネージャーは `docker top` でコンテナ内のプロセスを見て、Runner.Worker（ジョブ実行プロセス）が
// いるかどうかでジョブ実行中かを判定する。各テストは docker top の応答を変えて状況を作る。
async function drainHarness(t) {
  const f = await fixture(t);
  await writeFile(join(f.config.stateDir, 'flock'), '#!/bin/sh\nexec cat\n', {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.config.stateDir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const clock = { now: 1_000_000 };
  t.mock.method(Date, 'now', () => clock.now);
  return { f, clock };
}

// 【補足】ドレイン中でもランナーが待機中（ジョブなし）なら、ドレイン時間（600 秒）を待ち切らずに
// すぐ（数回のポーリングで）止めてコンテナを削除すること。
test('drain stops an idle runner instead of waiting out the window', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    // An idle ephemeral runner never exits on its own, so the drain has to
    // decide; the wait stays pending for the whole test.
    //
    // 日本語
    // 待機中の使い捨てランナーは自分からは決して終了しないので、ドレイン処理が判断しなければならない。
    // wait はテストの間ずっと未解決（pending）のままにしておく。
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return 'sh\n';
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
      if (clock.now > 1_060_000)
        throw new Error('an idle slot waited out the drain window');
    },
  });
  await manager.start();
  assert.ok(
    clock.now - 1_000_000 <= 15_000,
    `idle drain took ${clock.now - 1_000_000}ms`,
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
    1,
  );
});

// 【補足】ドレイン中にランナー登録の廃止（DELETE）を GitHub に拒否された場合（422 = busy、404 = 見えない）、
// コンテナを消さずにドレインを続け、既に割り当てられたジョブを最後まで実行させること。
// ジョブ終了後に、後始末でコンテナを 1 回だけ削除し、登録削除を再試行して完了させる。
test('drain keeps draining when GitHub refuses the registration retirement', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  // 422 (busy) and 404 (hidden resource) are the same decision: neither
  // confirms the gate, so the container must keep draining and the job that
  // may already be assigned must still run and exit on its own.
  //
  // 日本語
  // 422（busy）と 404（見えないリソース）は同じ判断になる: どちらもゲート（登録廃止の成功）を確認できないので、
  // コンテナはドレインを続け、既に割り当てられているかもしれないジョブはそのまま実行して自分で終了しなければならない。
  for (const status of [422, 404]) {
    f.setRejectFirstDelete(status);
    const callStart = f.calls.length;
    const jobStartsAt = clock.now + 10_000;
    const jobEndsAt = clock.now + 20_000;
    let workerSeen = false;
    let removedBeforeWorker = 0;
    let releaseWait;
    let manager;
    const command = (program, args, options) => {
      if (program === 'docker' && args[0] === 'start') manager.stop();
      if (program === 'docker' && args[0] === 'wait')
        return new Promise((resolveWait) => {
          releaseWait = () => resolveWait('0\n');
        });
      if (program === 'docker' && args[0] === 'top') {
        if (clock.now < jobStartsAt) return '';
        workerSeen = true;
        return 'Runner.Worker\n';
      }
      if (program === 'docker' && args[0] === 'rm' && !workerSeen)
        removedBeforeWorker += 1;
      return f.command(program, args, options);
    };
    manager = createManager(f.config, {
      command,
      sleep: async (ms) => {
        clock.now += ms;
        if (clock.now >= jobEndsAt) releaseWait?.();
      },
    });
    await manager.start();
    const calls = f.calls.slice(callStart);
    assert.equal(
      workerSeen,
      true,
      `the job assigned after a ${status} refusal must keep running`,
    );
    assert.equal(
      removedBeforeWorker,
      0,
      `a ${status} refusal must not remove the container before the job runs`,
    );
    assert.equal(
      calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
      1,
      `a ${status} refusal must still remove the container exactly once, after the job exits`,
    );
    assert.equal(
      calls.filter((c) => c.program === 'gh' && c.args.includes('DELETE'))
        .length,
      2,
      `a ${status} refusal must be retried by cleanup after the job exits`,
    );
    assert.deepEqual(
      f.runnerList(),
      [],
      `the registration must end up deleted after the ${status} episode`,
    );
  }
});

// 【補足】ドレインでは、コンテナを削除する前にランナー登録を廃止（DELETE）すること。
// 先に登録を消せば、GitHub がそのランナーに新しいジョブを割り当てることがなくなる。
// 後始末での 2 回目の DELETE が 404 になっても許容すること。
test('drain retires the registration before removing the container', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  const order = [];
  let deletes = 0;
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return 'sh\n';
    if (program === 'docker' && args[0] === 'rm') order.push('rm');
    if (program === 'gh' && args.includes('DELETE')) {
      deletes += 1;
      if (deletes === 1) {
        order.push('delete-gate');
        // The gate is accepted; the registration stays listed (GitHub's
        // listing lag), so cleanup's delete hits 404 and must be tolerated
        // rather than failing the cycle after the container is already gone.
        //
        // 日本語
        // ゲートは受理された。しかし登録は一覧に残ったまま（GitHub の一覧反映の遅れ）なので、後始末の削除は
        // 404 になる。コンテナが既に消えた後でサイクルを失敗させるのではなく、これを許容しなければならない。
        return '';
      }
      order.push('delete-cleanup');
      const error = Object.assign(new Error('gh failed (exit 1, HTTP 404)'), {
        status: 404,
      });
      return Promise.reject(error);
    }
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  await manager.start();
  assert.ok(
    order.indexOf('delete-gate') < order.indexOf('rm'),
    'the registration must be retired before the container is removed',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
    1,
    'the container must be removed exactly once',
  );
  assert.ok(
    order.includes('delete-gate') && order.includes('delete-cleanup'),
    'cleanup must retry the registration and tolerate its 404',
  );
});

// 【補足】登録廃止が 429（レート制限）で拒否されたら、5 秒ごとのポーリング間隔で連打せず、バックオフしてから再試行すること。
test('a rate-limited retirement backs off instead of polling every five seconds', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  f.setRejectFirstDelete(429);
  const deleteTimes = [];
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return '';
    if (program === 'gh' && args.includes('DELETE'))
      deleteTimes.push(clock.now);
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  await manager.start();
  assert.equal(deleteTimes.length, 2, 'the gate is retried after the refusal');
  // The 429 pushes the next drain decision onto the rate-limit ladder
  // (15-30 s), plus the fresh two-poll idle window, so it cannot come back at
  // the five-second poll cadence.
  //
  // 日本語
  // 429 により次のドレイン判断はレート制限用の段階（15〜30 秒）に乗り、さらに新たに 2 回分のポーリングの
  // 待機判定時間が加わるので、5 秒ごとのポーリング間隔で戻ってくることはありえない。
  const gap = deleteTimes[1] - deleteTimes[0];
  assert.ok(
    gap >= 20_000,
    `a rate-limited retirement must back off, but retried after ${gap}ms`,
  );
});

// 【補足】ドレイン中にジョブ（Runner.Worker）が実行中なら、ジョブが自然に終わる（120 秒後）まで待ってから
// 止めること。ドレイン時間内であれば、実行中のジョブを途中で止めてはならない。
test('drain lets an assigned job exit before stopping the runner', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 600;
  const jobEndsAt = clock.now + 120_000;
  let releaseWait;
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise((resolveWait) => {
        releaseWait = () => resolveWait('0\n');
      });
    if (program === 'docker' && args[0] === 'top')
      return clock.now < jobEndsAt ? 'Runner.Worker\n' : '';
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
      if (clock.now >= jobEndsAt) releaseWait?.();
    },
  });
  await manager.start();
  assert.ok(
    clock.now - 1_000_000 <= 125_000,
    `drain stopped a running job early at ${clock.now - 1_000_000}ms`,
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
    1,
  );
});

// 【補足】ドレイン時間（60 秒）+ 猶予（30 秒）を超えても終わらないジョブは強制的に止め、
// "drain window elapsed" をログ（journal）に残すこと。経過時間が 90〜95 秒であることを確認する。
test('drain deadline stops a job that outlives the window', async (t) => {
  const { f, clock } = await drainHarness(t);
  f.config.drainTimeoutSeconds = 60;
  f.config.shutdownGraceSeconds = 30;
  const messages = [];
  const previousLog = console.log;
  console.log = (message) => messages.push(String(message));
  t.after(() => {
    console.log = previousLog;
  });
  let manager;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'start') manager.stop();
    if (program === 'docker' && args[0] === 'wait')
      return new Promise(() => {});
    if (program === 'docker' && args[0] === 'top') return 'Runner.Worker\n';
    return f.command(program, args, options);
  };
  manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
      if (clock.now > 1_300_000)
        throw new Error('the drain window never expired');
    },
  });
  await manager.start();
  const elapsed = clock.now - 1_000_000;
  assert.ok(
    elapsed >= 90_000 && elapsed <= 95_000,
    `drain deadline fired at ${elapsed}ms`,
  );
  assert.ok(
    messages.some((message) => message.includes('drain window elapsed')),
    'the forced stop must be visible in the journal',
  );
});

// 【補足】同梱の systemd ユニット（qwen-ephemeral-runner.service）の TimeoutStopSec が、
// サンプル設定のドレイン時間 + 猶予より長いこと。短いと systemd がドレイン途中でプロセスを強制終了してしまう。
test('the shipped unit allows the example drain window to finish', async () => {
  const example = JSON.parse(
    await readFile(new URL('./config.example.json', import.meta.url), 'utf8'),
  );
  const unit = await readFile(
    new URL('./qwen-ephemeral-runner.service', import.meta.url),
    'utf8',
  );
  const timeout = Number(unit.match(/^TimeoutStopSec=(\d+)$/m)?.[1]);
  assert.ok(
    Number.isFinite(timeout),
    'the shipped unit must set a numeric TimeoutStopSec',
  );
  const budget = example.drainTimeoutSeconds + example.shutdownGraceSeconds;
  assert.ok(
    budget < timeout,
    `drain + grace (${budget}s) must finish before TimeoutStopSec (${timeout}s)`,
  );
});

// 【補足】ランナー登録の削除が 403（レート制限扱い）で拒否され続けたとき、再試行の間隔が
// レート制限用の段階（ジッター下限で 15, 30, 60 秒…最大 300 秒）になること。
test('a rate-limited runner deletion backs off on the 15-300 s ladder', async (t) => {
  const { f, clock } = await stallHarness(t);
  // A persisted slot makes the preflight cleanup the first and only failure:
  // no JIT request is issued before the DELETE is rejected, which is the shape
  // wenshao measured as 5, 10, 20 … s before the status was preserved.
  //
  // 日本語
  // 永続化されたスロットがあると、事前の後始末が最初で唯一の失敗になる: DELETE が拒否される前に
  // JIT 要求は発行されない。これは、ステータスが保持されるようになる前に wenshao が 5, 10, 20 … 秒と
  // 計測した状況と同じ形である。
  // 【補足】つまり以前は 403 のステータスが失われ、通常の失敗用の短い段階で再試行されていた。
  const persisted = `ecs-qwen-trial-01-${'a'.repeat(8)}`;
  await writeFile(
    join(f.config.stateDir, 'slot-1.json'),
    JSON.stringify({
      name: 'qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      runnerName: persisted,
      createdAt: new Date().toISOString(),
      runnerId: 7,
      uncertain: false,
    }),
  );
  f.setRunner({ id: 7, name: persisted });
  f.setFailDelete(true, 403);
  const deletions = [];
  const command = (program, args, options) => {
    if (program === 'gh' && args.includes('DELETE')) deletions.push(clock.now);
    return f.command(program, args, options);
  };
  const manager = createManager(f.config, {
    command,
    sleep: async (ms) => {
      clock.now += ms;
      if (deletions.length >= 4) manager.stop();
    },
  });
  await manager.start();
  const intervals = deletions
    .slice(1)
    .map((stamp, index) => (stamp - deletions[index]) / 1000);
  assert.deepEqual(
    intervals.slice(0, 3),
    [15, 30, 60],
    `a rate-limited deletion must back off on the 15-300 s ladder, got ${intervals.join(', ')}`,
  );
});

// 【補足】JIT 要求が 403 で失敗し、続く後始末（登録一覧の取得）も 500 で失敗したとき、
// 最終的なエラーは元の 403 を保つこと（レート制限のバックオフを選べるようにするため）。
test('a rate-limited JIT failure keeps its status when cleanup fails too', async (t) => {
  const f = await fixture(t);
  f.setJitStatus(403);
  // The cleanup that follows the rejected JIT fails for a different reason, so
  // its status must not replace the rate-limit signal of the original error.
  //
  // 日本語
  // 拒否された JIT の後に続く後始末は別の理由で失敗するので、その status が元のエラーのレート制限シグナルを上書きしてはならない。
  f.setListStatus(500);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), (error) => error.status === 403);
});

// 【補足】サンプル設定（config.example.json）のスタール閾値が、ドキュメントで約束した既定値 1800 秒と一致していること。
test('the shipped example config pins the documented stall threshold', async () => {
  // config.example.json is what an operator copies to
  // /etc/qwen-ephemeral-runner/config.json, and an explicit value there
  // overrides the code default — so a stale example quietly replaces the
  // threshold the docs promise. The default lives in manager.mjs as
  // `config.stallAlertSeconds ?? 1800`; change one, change both.
  //
  // 日本語
  // config.example.json は運用者が /etc/qwen-ephemeral-runner/config.json にコピーするもので、そこに明示された値は
  // コードの既定値を上書きする — そのためサンプルが古いと、ドキュメントが約束する閾値が黙って置き換わってしまう。
  // 既定値は manager.mjs に `config.stallAlertSeconds ?? 1800` として書かれている。片方を変えたら両方変えること。
  const example = JSON.parse(
    await readFile(new URL('./config.example.json', import.meta.url), 'utf8'),
  );
  assert.equal(example.stallAlertSeconds, 1800);
  // The example is also the only config most operators ever load, so it has to
  // keep passing the manager's own validation.
  //
  // 日本語
  // サンプルは、ほとんどの運用者が実際に読み込む唯一の設定でもあるので、マネージャー自身のバリデーションに通り続けなければならない。
  assert.doesNotThrow(() => createManager(example));
});

// 【補足】警報を出した後も停滞し続けるスロットは、二度と警報を出さないこと（サイクルごとに警報を出すと通知が洪水になる）。
test('a slot that keeps stalling after the alert never alerts again', async (t) => {
  const { f, alerts, clock } = await stallHarness(t);
  let cycles = 0;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info') {
      cycles += 1;
      return Promise.reject(new Error('docker unavailable'));
    }
    return f.command(program, args, options);
  };
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 20 },
    {
      command,
      sleep: async (ms) => {
        clock.now += ms;
        // Stay wedged for ten minutes: far past the alert, so a per-cycle
        // alert would fire many times before the slot is stopped.
        //
        // 日本語
        // 10 分間詰まったままにする: 警報のはるか後まで続くので、サイクルごとに警報を出す実装だと、
        // スロットが止まるまでに何度も警報が出てしまう。
        if (clock.now >= 1_000_000 + 600_000) manager.stop();
      },
    },
  );
  await manager.start();
  const found = alerts();
  assert.equal(
    found.length,
    1,
    `a slot that stays stalled alerted ${found.length} times instead of once`,
  );
  assert.ok(
    cycles >= 10,
    `only ${cycles} failing cycles ran; the scenario needs a sustained stall`,
  );
  assert.match(found[0], /across \d+ consecutive identical failures/);
});

// 【補足】一度回復したスロットが再び停滞した場合は、新しいエピソードとして 2 回目の警報を出すこと。
test('a recovered slot that stalls again raises a second alert', async (t) => {
  const { f, alerts, clock } = await stallHarness(t);
  // Six failing cycles carry the first episode past the alert, the seventh
  // completes so the slot recovers, and every later cycle fails again.
  //
  // 日本語
  // 6 回の失敗サイクルで最初のエピソードは警報の閾値を超え、7 回目は成功してスロットが回復し、
  // それ以降のサイクルはすべて再び失敗する。
  const RECOVER_AT = 7;
  let cycles = 0;
  let failing = true;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info') {
      cycles += 1;
      failing = cycles !== RECOVER_AT;
    }
    if (failing && program === 'docker' && args[0] === 'info') {
      return Promise.reject(new Error('docker unavailable'));
    }
    return f.command(program, args, options);
  };
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 20 },
    {
      command,
      sleep: async (ms) => {
        clock.now += ms;
        // Stop on the second alert, or after an hour of simulated time so a
        // missing re-arm fails the assertion instead of looping forever.
        //
        // 日本語
        // 2 回目の警報が出たら止める。あるいは模擬時間で 1 時間経ったら止め、再武装（re-arm）の欠落が
        // 無限ループではなくアサーションの失敗として現れるようにする。
        if (alerts().length >= 2 || clock.now >= 1_000_000 + 3_600_000)
          manager.stop();
      },
    },
  );
  await manager.start();
  const found = alerts();
  assert.equal(
    found.length,
    2,
    `a slot that recovered and stalled again raised ${found.length} alerts instead of 2`,
  );
  assert.ok(
    cycles >= RECOVER_AT + 4,
    `only ${cycles} cycles ran; the scenario needs a second stall past the threshold`,
  );
  // Both episodes alert from their own clock, so the recovered slot must not
  // inherit the failures counted before it recovered. Compare the two counts
  // rather than a literal: the number itself is backoff-ladder arithmetic, and
  // only their independence is the claim under test.
  //
  // 日本語
  // 両エピソードはそれぞれ自分の時計から警報を出すので、回復したスロットは回復前に数えた失敗を
  // 引き継いではならない。数値リテラルではなく 2 つの回数を比較する: 数値そのものはバックオフ段階の
  // 計算結果に過ぎず、テストで主張したいのは両者が独立していることだけだから。
  const countedFailures = (message) =>
    Number(/across (\d+) consecutive identical failures/.exec(message)[1]);
  assert.equal(
    countedFailures(found[0]),
    countedFailures(found[1]),
    'each episode counts its own failures instead of inheriting the previous run',
  );
});

// 【補足】スロットが回復しないままでも、失敗メッセージが変われば新しいエピソードとして警報を再武装し、
// 新しいメッセージについてもう一度警報を出すこと。
test('a changed failure message re-arms the stall alert for the new episode', async (t) => {
  const { f, alerts, clock } = await stallHarness(t);
  // The slot never recovers: it alerts on one failure message, the message
  // changes, and the new episode has to alert again on its own clock. Only the
  // new-episode reset clears the latch here, so this is the case that pins it.
  //
  // 日本語
  // スロットは決して回復しない: ある失敗メッセージで警報を出し、メッセージが変わり、新しいエピソードは
  // 自分の時計で再び警報を出さなければならない。ここでラッチ（警報済みフラグ）を解除するのは新エピソードの
  // リセットだけなので、これがその挙動を固定するケースになる。
  let switched = false;
  const command = (program, args, options) => {
    if (program === 'docker' && args[0] === 'info') {
      if (alerts().length >= 1) switched = true;
      return Promise.reject(
        new Error(switched ? 'network unreachable' : 'docker unavailable'),
      );
    }
    return f.command(program, args, options);
  };
  const manager = createManager(
    { ...f.config, stallAlertSeconds: 20 },
    {
      command,
      sleep: async (ms) => {
        clock.now += ms;
        if (alerts().length >= 2 || clock.now >= 1_000_000 + 3_600_000)
          manager.stop();
      },
    },
  );
  await manager.start();
  const found = alerts();
  assert.equal(
    found.length,
    2,
    `a changed failure message raised ${found.length} alerts instead of 2`,
  );
  assert.match(found[0], /docker unavailable/);
  assert.match(found[1], /network unreachable/);
});

// 【補足】書き込みレイヤー（RWLayer）を失ったコンテナに対しては、診断情報の取得（docker cp で _diag を
// 取り出す）を試みず、削除は毎サイクル 1 回試みつつ「ストレージレイヤーが無いので削除を延期」という
// 分かりやすい理由でエラーにすること。その間は新しいコンテナを作らない。
test('a layerless container skips diagnostics and defers removal with a clear reason', async (t) => {
  // hz4 incident: after a dockerd restart some containers lost their
  // RWLayer, so logs/cp/rm all failed with the same opaque `docker failed
  // (exit 1)` every cycle. Cleanup must not waste the diagnostic calls on
  // a container that can never yield them, and the retry message must
  // name the real condition instead of a bare exit code.
  //
  // 日本語
  // hz4 での障害: dockerd の再起動後に一部のコンテナが RWLayer を失い、logs/cp/rm がすべて毎サイクル
  // 同じ意味不明な `docker failed (exit 1)` で失敗していた。後始末は、決して診断情報を取り出せないコンテナに
  // 対して診断用の呼び出しを無駄にしてはならず、再試行のメッセージは単なる終了コードではなく本当の状態を示さなければならない。
  const f = await fixture(t);
  const orphan = f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setLayerless(orphan);
  await assert.rejects(
    createManager(f.config, { command: f.command }).cycle(1),
    /has no storage layer; removal deferred/,
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'cp').length,
    0,
    'the _diag archive is not attempted once the layer is known lost',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'rm').length,
    1,
    'removal is still attempted once per cycle',
  );
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    0,
    'no replacement while the wedged record remains',
  );
});

// 【補足】レイヤーを失ったコンテナも、Docker がその記録を消した後のサイクルでは自然に回復し、補充できること。
test('a layerless container self-heals once Docker drops the record', async (t) => {
  const f = await fixture(t);
  const orphan = f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  f.setLayerless(orphan);
  const manager = createManager(f.config, { command: f.command });
  await assert.rejects(manager.cycle(1), /has no storage layer/);
  // containerd finishes the task deletion and dockerd drops the record.
  // containerd がタスクの削除を終え、dockerd がその記録を破棄する。
  f.removeContainerRecord(orphan);
  await manager.cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'slot replenished once the wedged record is gone',
  );
});

// 【補足】ps の一覧には出たが、その後の呼び出しでは「No such container」になる（デーモンが既に破棄した）コンテナは、
// 削除済みとして扱い、失敗にせず同じサイクルで補充すること。
test('a container the daemon already dropped is treated as removed, not a failure', async (t) => {
  const f = await fixture(t);
  const orphan = f.addOrphanContainer({
    'qwen.pool': 'trial',
    'qwen.slot': '1',
    'qwen.instance': 'ecs-qwen-trial-1-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  });
  // A stale ps listing: every follow-up call reports the container gone.
  // 古い ps の一覧: 後続の呼び出しはすべて、そのコンテナが存在しないと報告する。
  f.setGone(orphan);
  await createManager(f.config, { command: f.command }).cycle(1);
  assert.equal(
    f.calls.filter((c) => c.program === 'docker' && c.args[0] === 'create')
      .length,
    1,
    'slot replenished in the same cycle',
  );
});
