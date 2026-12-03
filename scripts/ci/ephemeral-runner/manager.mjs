// 【補足】このファイルの役割: 自前ホスト上で GitHub Actions の「使い捨て（ephemeral）ランナー」を
// 管理する常駐プロセス（systemd サービス qwen-ephemeral-runner.service から起動）。
// 設定 JSON（config.example.json 参照）の slots 数だけ「スロット」を持ち、各スロットで次を繰り返す:
//  1. 前回の残骸（Docker コンテナ・ネットワーク・GitHub のランナー登録）を cleanup() で片付ける
//  2. GitHub API で JIT（just-in-time）ランナー設定を発行してもらう（1 ジョブ限りの登録）
//  3. 専用の Docker ブリッジネットワークとコンテナを作成して起動し、ジョブ終了・期限切れ・停止要求まで監視する
//  4. コンテナとランナー登録を削除し、1 に戻る
// 状態は stateDir/slot-<n>.json に保存し、マネージャーが落ちても次回起動時に残骸を突き合わせ（reconcile）できる。
// フォーク PR など信頼できないジョブを動かす前提なので、トークンをコンテナに渡さない・プロキシ URL に
// 認証情報を含めない・曖昧な状態では推測で削除せず「手動での突き合わせが必要」として止まる、という方針で書かれている。
// 詳細: scripts/ci/ephemeral-runner/README.md、テスト: manager.test.mjs（依存を注入してモックする）。
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】指定ミリ秒だけ待つ Promise（Java の Thread.sleep の非同期版）。
const sleep = (ms) =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

// 【補足】外部コマンド（docker / gh）を子プロセスとして実行し、標準出力を返す Promise ラッパー。
// - timeout ミリ秒を超えたら SIGKILL（0 なら無制限。`docker wait` のような長時間待ち用）
// - 標準出力 4 MiB・標準エラー 1 MiB を超えたら強制終了（暴走した出力でメモリを食い潰さないため）
// - 終了コード 0 以外なら reject。stderr に "HTTP 403" などがあれば error.status に入れ、
//   呼び出し側がレート制限（403/429）や 404 を判別できるようにする
// - binary: true なら Buffer のまま返す（docker cp の tar アーカイブ用）
// - signal（AbortSignal）で外から中断できる
export function command(
  program,
  args,
  { env = process.env, input, timeout = 30000, binary = false, signal } = {},
) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(program, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
    });
    const output = [];
    let outputSize = 0;
    let stderr = '';
    const timer =
      timeout > 0
        ? setTimeout(() => child.kill('SIGKILL'), timeout)
        : undefined;
    child.stdout.on('data', (chunk) => {
      outputSize += chunk.length;
      if (outputSize > 4 * 1024 * 1024) child.kill('SIGKILL');
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 1024 * 1024) child.kill('SIGKILL');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && outputSize <= 4 * 1024 * 1024)
        resolveCommand(
          binary ? Buffer.concat(output) : Buffer.concat(output).toString(),
        );
      else {
        const status = Number(stderr.match(/HTTP (\d{3})/)?.[1] || 0);
        const error = new Error(
          `${program} failed (exit ${code}${status ? `, HTTP ${status}` : ''})`,
        );
        error.status = status;
        error.exitCode = code;
        error.stderr = stderr.slice(0, 8192);
        reject(error);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// 【補足】設定値を検証する。不正なら起動しない（スロット数 1〜64、イメージは sha256 ダイジェスト固定、
// パスは絶対パス、メモリは "4g" のような形式、など）。イメージをダイジェストで固定するのは、
// タグの差し替えで意図しないイメージが動くのを防ぐため。
function validate(c) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(c.repo || '') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/.test(c.poolId || '') ||
    !/^(?:[a-zA-Z0-9][a-zA-Z0-9._:/-]*@)?sha256:[a-f0-9]{64}$/.test(
      c.image || '',
    ) ||
    !Number.isInteger(c.slots) ||
    c.slots < 1 ||
    c.slots > 64 ||
    !Number.isInteger(c.runnerGroupId) ||
    c.runnerGroupId < 1 ||
    !Array.isArray(c.labels) ||
    !c.labels.length ||
    !c.labels.every(
      (label) =>
        typeof label === 'string' && /^[a-zA-Z0-9_-]{1,63}$/.test(label),
    ) ||
    typeof c.stateDir !== 'string' ||
    !isAbsolute(c.stateDir) ||
    typeof c.logDir !== 'string' ||
    !isAbsolute(c.logDir) ||
    (c.dockerSocket !== undefined &&
      (typeof c.dockerSocket !== 'string' ||
        !isAbsolute(c.dockerSocket) ||
        c.dockerSocket.includes('\n'))) ||
    !Number.isFinite(c.cpus) ||
    !(c.cpus > 0) ||
    !/^[1-9]\d*[mMgG]$/.test(c.memory || '') ||
    !Number.isInteger(c.pidsLimit) ||
    c.pidsLimit < 1 ||
    !Number.isFinite(c.ttlSeconds) ||
    !(c.ttlSeconds > 0) ||
    !Number.isFinite(c.shutdownGraceSeconds) ||
    !(c.shutdownGraceSeconds >= 0) ||
    (c.drainTimeoutSeconds !== undefined &&
      (!Number.isFinite(c.drainTimeoutSeconds) || c.drainTimeoutSeconds < 0)) ||
    !Number.isSafeInteger(c.minDiskBytes) ||
    c.minDiskBytes < 0 ||
    (c.stallAlertSeconds !== undefined &&
      (!Number.isFinite(c.stallAlertSeconds) || c.stallAlertSeconds < 1))
  )
    throw new Error('Invalid manager configuration');
  if (c.proxy !== undefined) {
    if (
      typeof c.proxy !== 'object' ||
      c.proxy === null ||
      Array.isArray(c.proxy)
    )
      throw new Error('Invalid proxy configuration');
    const { http, https, noProxy } = c.proxy;
    // The proxy env reaches untrusted fork jobs, so a URL with embedded
    // credentials would leak them; reject userinfo outright.
    // （プロキシの環境変数は信頼できないフォークのジョブにも届くので、URL に認証情報が埋め込まれて
    // いると漏洩してしまう。ユーザー情報（userinfo）付きの URL は一律に拒否する。）
    const validProxyUrl = (value) => {
      if (typeof value !== 'string' || !value) return false;
      try {
        const url = new URL(value);
        return !url.username && !url.password;
      } catch {
        return false;
      }
    };
    if (http !== undefined && !validProxyUrl(http))
      throw new Error('Invalid proxy.http');
    if (https !== undefined && !validProxyUrl(https))
      throw new Error('Invalid proxy.https');
    if (noProxy !== undefined && (typeof noProxy !== 'string' || !noProxy))
      throw new Error('Invalid proxy.noProxy');
  }
}

// 【補足】連続失敗回数 failures に応じた再試行までの待ち時間（ミリ秒）を返す。
// 通常は 10 秒から倍々で最大 60 秒、レート制限（isRateLimited）時は 30 秒から最大 300 秒。
// 例: 通常で failures=1 → 10 秒、2 → 20 秒、3 → 40 秒、4 以上 → 60 秒（いずれもジッター前）。
export function backoffDelay(failures, isRateLimited) {
  const base = isRateLimited ? 30000 : 10000;
  const max = isRateLimited ? 300000 : 60000;
  const delay = Math.min(base * 2 ** Math.min(failures - 1, 5), max);
  // Equal jitter: without it every slot that entered the storm together
  // wakes together and keeps hammering the API at the same instant.
  // （イコールジッター（equal jitter）: これが無いと、同時に障害に巻き込まれたスロットが全部同時に
  // 目覚めて、同じ瞬間に API を叩き続けてしまう。）
  // 【補足】待ち時間の半分は固定、残り半分をランダムにする方式。
  return Math.round(delay / 2 + Math.random() * (delay / 2));
}

// 【補足】マネージャー本体を作るファクトリ関数。戻り値 { start, stop, cycle, cleanup }。
// dependencies にはテスト用に command（外部コマンド実行）・sleep・statfs を差し替えて渡せる
// （Java の DI でモックを注入するのと同じ考え方）。内部状態はクロージャの変数で保持する。
export function createManager(config, dependencies = {}) {
  validate(config);
  // 【補足】スロットの表示名（例: ecs-qwen-pool1-03）。
  const runnerName = (slot) =>
    `ecs-qwen-${config.poolId}-${String(slot).padStart(2, '0')}`;
  // The GitHub registration name must be unique per registration. Reusing the
  // bare display name would collide with any leftover registration that still
  // owns it, and GitHub rejects a duplicate name with HTTP 422 while the
  // leftover is busy, wedging the slot. A short suffix keeps every
  // registration distinct; the `ecs-qwen-` prefix still carries the pool caps.
  //
  // 日本語
  // GitHub の登録名は登録ごとに一意でなければならない。素の表示名を使い回すと、その名前をまだ
  // 持っている残骸の登録と衝突する。残骸がビジー状態の間、GitHub は重複名を HTTP 422 で拒否するため、
  // スロットが動かなくなる。短いサフィックスを付けて登録を毎回区別する。`ecs-qwen-` プレフィックスは
  // 引き続きプールの上限（caps）を担う。
  const uniqueRunnerName = (slot) =>
    `${runnerName(slot)}-${randomUUID().slice(0, 8)}`;
  const execute = dependencies.command || command;
  // 【補足】docker 実行時は環境変数を最小限（PATH 等）に絞り、GH_TOKEN などの秘密情報が docker CLI
  // 経由でコンテナに渡らないようにする。`docker create` のときだけ JIT 設定とプロキシ設定を足す
  // （コンテナ側には `--env 名前` で値を引き継がせるので、値がコマンドライン引数に出ない）。
  const run = (program, args, options = {}) => {
    if (program !== 'docker') return execute(program, args, options);
    const source = options.env || process.env;
    const env = {};
    for (const key of ['PATH', 'HOME', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR']) {
      if (source[key] !== undefined) env[key] = source[key];
    }
    env.DOCKER_HOST = `unix://${config.dockerSocket || '/var/run/docker.sock'}`;
    if (args[0] === 'create' && options.env?.RUNNER_JIT_CONFIG)
      env.RUNNER_JIT_CONFIG = options.env.RUNNER_JIT_CONFIG;
    if (args[0] === 'create' && config.proxy) {
      if (config.proxy.http) env.HTTP_PROXY = config.proxy.http;
      if (config.proxy.https) env.HTTPS_PROXY = config.proxy.https;
      if (config.proxy.noProxy) env.NO_PROXY = config.proxy.noProxy;
    }
    return execute(program, args, { ...options, env });
  };
  const wait = dependencies.sleep || sleep;
  const diskStats = dependencies.statfs || statfs;
  // 【補足】stopping: stop() が呼ばれたら true（新しいランナーを作らない）。
  // stopAt: 監視ループを打ち切る時刻（stop() 時に「今 + ドレイン時間 + 猶予」が入る）。
  let stopping = false;
  let stopAt = Infinity;
  const stateDir = resolve(config.stateDir);
  const logDir = resolve(config.logDir);
  const lockPath = join(stateDir, 'manager.lock');
  const slotPath = (slot) => join(stateDir, `slot-${slot}.json`);
  const log = (message) => console.log(`[${config.poolId}] ${message}`);
  // Time-based, not retry-count-based: with jittered exponential backoff a
  // retry count no longer maps to a fixed wall-clock delay. Half an hour is
  // long enough that a pool-wide rate-limit storm — every slot backing off on
  // the same 300 s ceiling — does not put one alert per slot in the journal at
  // once, and short enough that a genuinely wedged slot is still surfaced
  // within a shift.
  //
  // 日本語
  // 再試行回数ではなく時間で判定する: ジッター付き指数バックオフでは、再試行回数が一定の
  // 経過時間に対応しなくなるため。30 分なら、プール全体のレート制限の嵐（全スロットが同じ 300 秒の
  // 上限でバックオフしている状態）でもスロットごとの警告がジャーナルに一斉に出ないほど長く、
  // 本当に動かなくなったスロットをシフト中に表面化できるほど短い。
  const stallAlertMs = (config.stallAlertSeconds ?? 1800) * 1000;
  // A backoff sleep must stay interruptible: the service gives the manager
  // TimeoutStopSec to exit, and an unsliced five-minute sleep would have
  // systemd SIGKILL it mid-cycle. Wake at least once a second and cut the
  // sleep short once stop() sets the stopping flag. The flag alone bounds
  // the overshoot to one 1 s slice; a stopAt term here would also make the
  // loop skip every slice when shutdownGraceSeconds is 0.
  //
  // 日本語
  // バックオフ中のスリープは中断可能でなければならない: サービスはマネージャーに終了まで
  // TimeoutStopSec の猶予しか与えず、分割しない 5 分のスリープだと systemd がサイクルの途中で
  // SIGKILL してしまう。少なくとも 1 秒に 1 回起き、stop() が stopping フラグを立てたらスリープを
  // 打ち切る。このフラグだけで超過は 1 秒の 1 区切り分に収まる。ここに stopAt の条件も入れると、
  // shutdownGraceSeconds が 0 のときにループが全区切りを飛ばしてしまう。
  const interruptibleWait = async (ms) => {
    let remaining = ms;
    while (!stopping && remaining > 0) {
      const chunk = Math.min(1000, remaining);
      await wait(chunk);
      remaining -= chunk;
    }
  };
  // Draining is a shutdown-only cost, so a five-second poll per slot is
  // cheap. Two consecutive idle observations keep a runner that is about to
  // receive a queued job from being killed in the gap between the check and
  // the stop.
  //
  // 日本語
  // ドレイン（実行中ジョブの終了待ち）はシャットダウン時だけのコストなので、スロットごとに 5 秒間隔で
  // ポーリングしても安い。「アイドル」を 2 回連続で観測してから止めることで、確認と停止の間の隙間に
  // キュー済みジョブを受け取ろうとしているランナーを殺さないようにする。
  // 【補足】containerHasWorker(): `docker top` のプロセス一覧に Runner.Worker（ジョブ実行中にだけ
  // 存在するプロセス）があるかでジョブ実行中かを判定する。
  const drainPollMs = 5000;
  const containerHasWorker = async (id) => {
    try {
      return /\bRunner\.Worker\b/.test(await run('docker', ['top', id]));
    } catch {
      // An unreadable process table is not proof of an idle runner. Keep
      // waiting and let the drain deadline decide.
      // （プロセス表が読めないことはランナーがアイドルである証拠にならない。待ち続け、
      // ドレインの期限に判断を任せる。）
      return true;
    }
  };
  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON response from GitHub');
    }
  }

  // 【補足】`gh api` で GitHub REST API を呼ぶ。input があれば JSON 化して標準入力から渡す（--input -）。
  // 認証は環境変数 GH_TOKEN（起動時に必須チェック済み）を gh が使う。
  async function gh(args, input) {
    return run('gh', ['api', ...args, ...(input ? ['--input', '-'] : [])], {
      env: process.env,
      input: input && JSON.stringify(input),
    });
  }

  // 【補足】スロット状態を原子的に保存する: 一時ファイルに書いてから rename する（書き込み途中で
  // 落ちても壊れた JSON が残らない）。mode 0o600 で所有者だけが読めるようにする。
  async function save(slot, state) {
    const path = slotPath(slot);
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
    await rename(temp, path);
  }

  // 【補足】スロット状態を読み込んで検証する。ファイルが無ければ null（ENOENT）。
  // 形式が想定外なら推測せずに「手動での突き合わせが必要」として例外を投げる。
  // uncertain = JIT 発行リクエストの結果が不明（送った後に落ちた等）で runnerId が分からない状態。
  async function load(slot) {
    try {
      const raw = await readFile(slotPath(slot), 'utf8');
      let state;
      try {
        state = JSON.parse(raw);
      } catch {
        throw new Error('Invalid slot state; manual reconciliation required');
      }
      // Reconcile identities created before the ECS-compatible name prefix.
      // （ECS 互換の名前プレフィックス（ecs-）導入前に作られた識別子とも突き合わせられるようにする。）
      const name =
        typeof state?.name === 'string' ? state.name.replace(/^ecs-/, '') : '';
      const prefix = `qwen-${config.poolId}-${slot}-`;
      // Main wrote the bare display name before registrations gained a
      // unique suffix; accept that legacy shape so a deploy over a running
      // host loads (and then cleans up) its existing slots. The next start()
      // writes the suffixed name.
      //
      // This naming scheme is spelled out in three places: here, the
      // identity-less sweep's `owned` filter, and the label-recovery matcher
      // below. They must agree — a registration one of them accepts and
      // another rejects is either leaked or deleted by guesswork — so change
      // all three together (or lift them into one predicate) rather than one.
      //
      // 日本語
      // 登録に一意のサフィックスが付く前、main は素の表示名を書いていた。その旧形式も受け付けることで、
      // 稼働中のホストに上書きデプロイしても既存スロットを読み込める（そして片付けられる）。
      // 次の start() ではサフィックス付きの名前が書かれる。
      //
      // この命名規則は 3 か所に書かれている: ここ、識別子なし掃除の `owned` フィルタ、そして下の
      // ラベル復元用の照合処理。3 つは一致していなければならない —— どれかが受け入れて別のどれかが
      // 拒否する登録は、漏れる（残り続ける）か当て推量で削除されるかのどちらかになる —— ので、
      // 1 か所だけでなく 3 か所を一緒に変更すること（または 1 つの判定関数にまとめること）。
      const validRunnerName = (value) =>
        value === runnerName(slot) ||
        (value.startsWith(`${runnerName(slot)}-`) &&
          /^[0-9a-f]{8}$/.test(value.slice(runnerName(slot).length + 1)));
      if (
        !name.startsWith(prefix) ||
        !/^[0-9a-f-]{36}$/.test(name.slice(prefix.length)) ||
        (state.runnerName !== undefined &&
          !validRunnerName(state.runnerName)) ||
        typeof state.uncertain !== 'boolean' ||
        (!state.uncertain &&
          (!Number.isSafeInteger(state.runnerId) || state.runnerId < 1)) ||
        (state.runnerId !== undefined &&
          (!Number.isSafeInteger(state.runnerId) || state.runnerId < 1))
      )
        throw new Error('Invalid slot state; manual reconciliation required');
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // 【補足】このプール・スロットのラベルが付いた Docker コンテナ ID を（停止済みも含めて）列挙する。
  async function listContainers(slot) {
    const output = await run('docker', [
      'ps',
      '-aq',
      '--no-trunc',
      '--filter',
      `label=qwen.pool=${config.poolId}`,
      '--filter',
      `label=qwen.slot=${slot}`,
    ]);
    return output.trim().split('\n').filter(Boolean);
  }

  // 【補足】このプールの Docker ネットワーク ID を列挙する。slot 省略時はプール全体。
  async function listNetworks(slot) {
    const args = [
      'network',
      'ls',
      '-q',
      '--no-trunc',
      '--filter',
      `label=qwen.pool=${config.poolId}`,
    ];
    if (slot !== undefined) args.push('--filter', `label=qwen.slot=${slot}`);
    return (await run('docker', args)).trim().split('\n').filter(Boolean);
  }

  // The labels are the identity anchor label recovery reads back, so
  // provisioning and the refusal-path retry anchor must create identical
  // networks.
  // （これらのラベルは、ラベル復元が読み戻す「識別子の拠り所」なので、通常の作成処理と、拒否時に
  // 再試行の拠り所として作るネットワークとで、まったく同じネットワークを作らなければならない。）
  // 【補足】enable_icc=false でコンテナ間通信を禁止し、ジョブ同士が互いに通信できないようにする。
  async function createNetwork(slot, name) {
    return (
      await run('docker', [
        'network',
        'create',
        '--driver',
        'bridge',
        '--opt',
        'com.docker.network.bridge.enable_icc=false',
        '--label',
        `qwen.pool=${config.poolId}`,
        '--label',
        `qwen.slot=${slot}`,
        '--label',
        `qwen.instance=${name}`,
        name,
      ])
    ).trim();
  }

  // 【補足】各コンテナ・ネットワークの qwen.instance ラベル（インスタンス名）を集める。
  // inspect に失敗したものは空文字（=識別子なし）として扱う。
  async function collectIdentities(containers, networks) {
    const names = [];
    const inspect = async (args, id) => {
      try {
        return (await run('docker', [...args, id])).trim();
      } catch {
        return '';
      }
    };
    for (const id of containers)
      names.push(
        await inspect(
          ['inspect', '--format', '{{index .Config.Labels "qwen.instance"}}'],
          id,
        ),
      );
    for (const id of networks)
      names.push(
        await inspect(
          [
            'network',
            'inspect',
            '--format',
            '{{index .Labels "qwen.instance"}}',
          ],
          id,
        ),
      );
    return names;
  }

  // A killed `docker create` CLI can still leave a container behind after the
  // slot state is gone, so the instance label is the surviving identity.
  // （強制終了された `docker create` CLI は、スロット状態が消えた後でもコンテナを残すことがある。
  // そのため、生き残る識別子は instance ラベルである。）
  // 【補足】ラベルから得た識別子がちょうど 1 種類ならそれを採用し、0 種類・複数種類なら例外にする。
  async function recoverIdentity(slot, names) {
    const prefix = `qwen-${config.poolId}-${slot}-`;
    const identified = [...new Set(names)].filter((name) => {
      const bare = name.replace(/^ecs-/, '');
      return (
        bare.startsWith(prefix) &&
        /^[0-9a-f-]{36}$/.test(bare.slice(prefix.length))
      );
    });
    if (identified.length !== 1)
      throw new Error(
        identified.length === 0
          ? 'Container has no recorded runner identity; manual reconciliation required'
          : 'Container labels disagree about the runner identity; manual reconciliation required',
      );
    log(`slot ${slot}: recovered runner identity from resource labels`);
    // Resources carry only the instance label, not the registration's display
    // name: main registered under the bare name, this version under a
    // suffixed one. Cleanup matches either, so an orphaned registration is
    // deleted instead of being silently left in the pool.
    //
    // 日本語
    // リソースが持つのは instance ラベルだけで、登録の表示名は持っていない: main は素の名前で、
    // このバージョンはサフィックス付きの名前で登録した。片付け処理はどちらにもマッチするので、
    // 孤立した登録は黙ってプールに残されずに削除される。
    return {
      name: identified[0],
      uncertain: false,
    };
  }

  // 【補足】リポジトリに登録されている全セルフホストランナーを取得する（--paginate で全ページ）。
  // --jq で各ページを 1 行の JSON 配列にし、形式を検証してから平坦化して返す。
  async function listRunners() {
    const output = await gh([
      '--paginate',
      '--jq',
      '.runners | @json',
      `/repos/${config.repo}/actions/runners?per_page=100`,
    ]);
    const pages = output.trim().split('\n').map(parseJson);
    if (
      !pages.every(
        (runners) =>
          Array.isArray(runners) &&
          runners.every(
            (runner) =>
              typeof runner?.name === 'string' &&
              Number.isSafeInteger(runner.id) &&
              runner.id > 0,
          ),
      )
    )
      throw new Error('Invalid GitHub runner list');
    return pages.flat();
  }

  // 【補足】このプールのログ（.log / .tar）を新しい順に並べ、7 日より古いもの、または合計が
  // 100 MiB を超えた分を削除する（ディスクを使い切らないための上限）。
  async function pruneLogs() {
    const files = [];
    for (const entry of await readdir(logDir, { withFileTypes: true })) {
      if (
        !entry.isFile() ||
        !entry.name.replace(/^ecs-/, '').startsWith(`qwen-${config.poolId}-`) ||
        !/\.(log|tar)$/.test(entry.name)
      )
        continue;
      const path = join(logDir, entry.name);
      const info = await lstat(path);
      files.push({ path, size: info.size, time: info.mtimeMs });
    }
    files.sort((a, b) => b.time - a.time);
    let size = 0;
    for (const file of files) {
      size += file.size;
      if (file.time < Date.now() - 7 * 86400000 || size > 100 * 1024 * 1024)
        await rm(file.path, { force: true });
    }
  }

  // 【補足】スロットの後片付けの中心処理。概略:
  //  1. 残っているコンテナ・ネットワークを列挙。状態ファイルが無ければラベルから識別子を復元
  //  2. 復元もできない孤立リソースなら、GitHub で offline のランナー登録を名前で掃除
  //  3. 診断情報（コンテナのログと runner の _diag）をログディレクトリへ退避
  //  4. コンテナ削除 → ネットワーク削除 → GitHub のランナー登録削除（reconcileRegistration）
  //  5. 状態ファイルを削除
  // どこかで安全に判断できなければ例外を投げ、残ったリソースや状態ファイルを「次サイクルで
  // 再試行するための拠り所（anchor）」として残す。ここが失敗するとスロットは新しいランナーを作らない。
  async function cleanup(slot, state) {
    const containers = await listContainers(slot);
    const networks = await listNetworks(slot);
    let orphanLabels = null;
    if ((containers.length || networks.length) && !state?.name) {
      orphanLabels = await collectIdentities(containers, networks);
      try {
        state = await recoverIdentity(slot, orphanLabels);
      } catch (error) {
        // No slot state means no cycle of this manager is live for the
        // slot (cycles are serial per slot), so EVERY leftover resource
        // is an orphan — including the multi-identity pile a wedged
        // Docker left behind on hz4 (several `Created` containers per
        // slot after address-pool exhaustion). Refusing to pick one
        // identity there stalled 15/30 slots for 960 identical retries
        // each. Delete the resources without a GitHub identity instead;
        // any registrations they owned are swept by name below. A
        // partially-failed sweep throws and the next cycle retries.
        //
        // 日本語
        // スロット状態が無いということは、このスロットでこのマネージャーの稼働中のサイクルが無い
        // （サイクルはスロットごとに直列）ということなので、残っているリソースはすべて孤立している ——
        // 動かなくなった Docker が hz4 に残した、複数の識別子が混在する山（アドレスプール枯渇後に
        // スロットごとに複数の `Created` コンテナ）も含めて。そこで 1 つの識別子を選ぶことを拒否していたら、
        // 30 スロット中 15 スロットが同一の再試行を各 960 回繰り返して停止した。代わりに GitHub の識別子を
        // 持たないリソースを削除する。それらが持っていた登録は下で名前によって掃除される。
        // 掃除が部分的に失敗した場合は例外を投げ、次のサイクルで再試行する。
        log(
          `slot ${slot}: ${error.message}; sweeping orphaned resources without a recorded identity`,
        );
        state = null;
      }
    }
    let orphanSweepBlocked = false;
    if (!state?.name && orphanLabels) {
      // Sweep the registrations BEFORE removing the resources: a rejected
      // DELETE must stay reachable on the next cycle, and the leftover
      // pile is what keeps cleanup() running. After removal the slot has
      // neither state nor leftovers, so a post-removal sweep would never
      // retry a rejected deletion and would leak the registration.
      //
      // 日本語
      // リソースを削除する「前に」登録を掃除する: 拒否された DELETE は次のサイクルでも到達可能で
      // なければならず、残骸の山こそが cleanup() を走らせ続けるものだから。削除後はスロットに状態も
      // 残骸も無くなるので、削除後の掃除では拒否された削除を二度と再試行せず、登録が漏れてしまう。
      const prefix = `qwen-${config.poolId}-${slot}-`;
      const identifiable = (name) =>
        typeof name === 'string' &&
        name.replace(/^ecs-/, '').startsWith(prefix);
      // Only sweep when every leftover carried this slot's identity
      // prefix (the scheme assumes poolId is unique per host). A foreign
      // or missing instance label means the pile may belong to another
      // pool sharing the host; deleting our slot's registrations by name
      // would then be guesswork, so stay blocked until the pile is gone.
      //
      // 日本語
      // 残骸のすべてがこのスロットの識別子プレフィックスを持っていた場合だけ掃除する（この方式は
      // poolId がホスト内で一意であることを前提にしている）。他のものや instance ラベルの欠けたものが
      // あれば、その山はホストを共有する別プールのものかもしれない。その場合に自スロットの登録を
      // 名前で削除するのは当て推量になるので、山が無くなるまでブロックしたままにする。
      if (!orphanLabels.every(identifiable)) orphanSweepBlocked = true;
      else {
        // A registration not reported offline may belong to a live runner
        // outside this host's view; only sweep ones GitHub already reports
        // offline. The name test is the same naming scheme as
        // `validRunnerName` in the slot-state validation above (bare legacy
        // display name, or that name plus a `-<8 hex>` suffix); the three
        // copies change together.
        //
        // 日本語
        // offline と報告されていない登録は、このホストからは見えない稼働中のランナーのものかもしれない。
        // GitHub が既に offline と報告しているものだけを掃除する。名前の判定は、上のスロット状態検証の
        // `validRunnerName` と同じ命名規則（素の旧表示名、またはそれに `-<16 進 8 桁>` を付けた名前）で、
        // 3 つの複製は一緒に変更する。
        const owned = (await listRunners()).filter(
          (runner) =>
            typeof runner.name === 'string' &&
            runner.status === 'offline' &&
            (runner.name === runnerName(slot) ||
              (runner.name.startsWith(`${runnerName(slot)}-`) &&
                /^[0-9a-f]{8}$/.test(
                  runner.name.slice(runnerName(slot).length + 1),
                ))),
        );
        for (const runner of owned) {
          if (!Number.isSafeInteger(runner.id) || runner.id < 1)
            throw new Error(
              'Ambiguous runner identity; manual reconciliation required',
            );
          try {
            await gh([
              '-X',
              'DELETE',
              `/repos/${config.repo}/actions/runners/${runner.id}`,
            ]);
          } catch (error) {
            if (error.status === 404) continue;
            // Carry the status through the rewrap so a rate-limited sweep
            // picks the same backoff ladder as any other 403/429.
            // （ステータスを包み直した例外にも引き継ぐことで、レート制限された掃除が他の 403/429 と
            // 同じバックオフの段階を選ぶようにする。）
            const rejected = new Error(
              `Runner ${runner.id} deletion was rejected${
                error.status ? ` (HTTP ${error.status})` : ''
              }; retrying on the next cycle`,
              { cause: error },
            );
            rejected.status = error.status;
            throw rejected;
          }
        }
      }
    }
    // Reconcile the slot's GitHub registration. Both call sites below use
    // it; each site's comment explains its placement and what a thrown
    // refusal leaves behind to retry — see `resourceAnchoredIdentity`.
    // （スロットの GitHub 登録を突き合わせる。下の 2 つの呼び出し箇所の両方で使う。各箇所のコメントが、
    // その配置の理由と、拒否の例外が再試行のために何を残すかを説明している —— `resourceAnchoredIdentity` 参照。）
    // 【補足】一致するランナー登録を探し、識別子の矛盾（ID が違う・同名が複数）があれば手動対応として止め、
    // 問題なければ DELETE する。404（既に無い）は成功扱い。
    const reconcileRegistration = async () => {
      const all = await listRunners();
      // A recorded runnerName is exact. A label-recovered identity carries
      // only the instance name: main registered under the bare display name,
      // this version under a suffixed one, so match either form and let the
      // runnerId checks below reject anything ambiguous. This is the third
      // copy of the naming scheme (`validRunnerName` in the slot-state
      // validation is the reference); the three change together.
      //
      // 日本語
      // 記録された runnerName は正確な名前である。ラベルから復元した識別子はインスタンス名しか持たない:
      // main は素の表示名で、このバージョンはサフィックス付きの名前で登録したので、どちらの形にも
      // マッチさせ、曖昧なものは下の runnerId のチェックで拒否する。これが命名規則の 3 つ目の複製である
      // （基準はスロット状態検証の `validRunnerName`）。3 つは一緒に変更する。
      const matches = state.runnerName
        ? (runner) => runner.name === state.runnerName
        : (runner) =>
            runner.name === state.name ||
            runner.name === runnerName(slot) ||
            (typeof runner.name === 'string' &&
              runner.name.startsWith(`${runnerName(slot)}-`) &&
              /^[0-9a-f]{8}$/.test(
                runner.name.slice(runnerName(slot).length + 1),
              ));
      const runners = all.filter(matches);
      if (
        state.runnerId &&
        (runners.some((runner) => runner.id !== state.runnerId) ||
          all.some(
            (runner) => runner.id === state.runnerId && !matches(runner),
          ))
      )
        throw new Error(
          'Runner identity mismatch; manual reconciliation required',
        );
      if (
        runners.length > 1 ||
        runners.some(
          (runner) => !Number.isSafeInteger(runner.id) || runner.id < 1,
        )
      )
        throw new Error(
          'Ambiguous runner identity; manual reconciliation required',
        );
      if (state.uncertain && !runners.length)
        throw new Error(
          'JIT response was lost; runner not found, manual reconciliation required',
        );
      for (const runner of runners) {
        // A label-recovered identity (no recorded runnerName or runnerId) is
        // not state-anchored: an online match may belong to a live runner
        // outside this host's view, and a missing or unknown status must fail
        // closed. Nothing about this identity is persisted, so the check only
        // retries because the call below runs before the resources are
        // removed: the leftover pile is what brings the next cycle back here.
        // Identity checks above still see every match, so a mismatch stays
        // blocking.
        //
        // 日本語
        // ラベルから復元した識別子（runnerName も runnerId も記録されていない）は状態ファイルに
        // 裏付けられていない: online で一致したものは、このホストから見えない稼働中のランナーのものかも
        // しれず、ステータスが無い・不明な場合は安全側に倒して失敗させなければならない。この識別子は
        // 何も永続化されないので、このチェックが再試行されるのは、下の呼び出しがリソース削除の前に
        // 実行されるからにすぎない: 残骸の山が次のサイクルをここに連れ戻す。上の識別子チェックは
        // 引き続きすべての一致を見るので、不一致はブロックされたままになる。
        if (!state.runnerName && !state.runnerId && runner.status !== 'offline')
          throw new Error(
            `Runner ${runner.id} is not reported offline; keeping the recovered resources to retry`,
          );
        try {
          await gh([
            '-X',
            'DELETE',
            `/repos/${config.repo}/actions/runners/${runner.id}`,
          ]);
        } catch (error) {
          if (error.status === 404) continue;
          // GitHub rejects deletion while it still considers the runner busy.
          // Fail the cycle instead of dropping the identity: the retained slot
          // state — or, for a label-recovered identity, the retained resources
          // — comes back to this same check on the next cycle, instead of
          // orphaning a registration that blocks its own replacement. Carry
          // the status through the rewrap: the retry loop picks the
          // rate-limit ladder from it, and a 403/429 DELETE is exactly the
          // shape a rate-limit storm produces here.
          //
          // 日本語
          // GitHub は、ランナーがまだビジーだとみなしている間は削除を拒否する。識別子を捨てずに
          // サイクルを失敗させる: 保持したスロット状態 —— ラベル復元の識別子なら保持したリソース —— が
          // 次のサイクルでこの同じチェックに戻ってくるので、自分の後継をブロックする登録を孤立させずに済む。
          // ステータスを包み直した例外にも引き継ぐこと: 再試行ループはそこからレート制限用の段階を選び、
          // 403/429 の DELETE はまさにレート制限の嵐がここで生む形だから。
          const rejected = new Error(
            `Runner ${runner.id} deletion was rejected${
              error.status ? ` (HTTP ${error.status})` : ''
            }; retrying on the next cycle`,
            { cause: error },
          );
          rejected.status = error.status;
          throw rejected;
        }
      }
    };
    // A container whose storage layer is gone (dockerd restart left
    // `RWLayer ... is unexpectedly nil`) can never yield logs or a `_diag`
    // archive, and it may vanish from under us mid-cleanup. Detect that
    // from stderr instead of retrying every diagnostic call each cycle.
    //
    // 日本語
    // ストレージ層が失われたコンテナ（dockerd の再起動で `RWLayer ... is unexpectedly nil` になったもの）は
    // ログも `_diag` アーカイブも決して出せず、片付けの途中で消えることもある。診断の呼び出しを毎サイクル
    // 再試行するのではなく、stderr からその状態を検出する。
    const layerless = (error) =>
      /RWLayer of container .* is unexpectedly nil/.test(error?.stderr || '');
    const alreadyGone = (error) =>
      /No such container/i.test(error?.stderr || '');
    // Diagnostics run before any reconciliation refusal so a wedged slot
    // still exports the one container an operator must inspect.
    // （診断は、どの突き合わせ拒否よりも前に実行する。そうすれば動かなくなったスロットでも、
    // 運用者が調べるべき唯一のコンテナを書き出せる。）
    // 【補足】`docker logs` の末尾 1 万行（最大 1 MiB）と、ランナーの _diag ディレクトリの tar を
    // logDir に保存する。失敗しても片付け自体は続ける。
    const captureDiagnostics = async (id) => {
      try {
        const logs = await run('docker', ['logs', '--tail', '10000', id]);
        await writeFile(
          join(
            logDir,
            `${state?.name || `qwen-${config.poolId}-${slot}-orphan`}-${id.slice(0, 12)}.log`,
          ),
          logs.slice(-1024 * 1024),
          { mode: 0o600 },
        );
        await pruneLogs();
      } catch (error) {
        if (layerless(error) || alreadyGone(error)) {
          log(
            `slot ${slot}: container ${id.slice(0, 12)} lost its storage layer or is already gone; skipping diagnostics`,
          );
          return;
        } else log(`slot ${slot}: container logs unavailable`);
      }
      try {
        const archive = await run(
          'docker',
          ['cp', `${id}:/home/node/actions-runner/_diag`, '-'],
          { binary: true },
        );
        await writeFile(
          join(
            logDir,
            `${state?.name || `qwen-${config.poolId}-${slot}-orphan`}-${id.slice(0, 12)}.tar`,
          ),
          archive,
          { mode: 0o600 },
        );
        await pruneLogs();
      } catch (error) {
        if (layerless(error) || alreadyGone(error))
          log(
            `slot ${slot}: container ${id.slice(0, 12)} lost its storage layer or is already gone; skipping diagnostics`,
          );
        else
          log(
            `slot ${slot}: runner diagnostics unavailable or larger than 4 MiB`,
          );
      }
    };
    const removeContainer = async (id) => {
      try {
        await run('docker', ['rm', '-f', '-v', id]);
      } catch (error) {
        if (alreadyGone(error)) return;
        if (layerless(error))
          throw new Error(
            `container ${id.slice(0, 12)} has no storage layer; removal deferred until Docker drops the record`,
            { cause: error },
          );
        throw error;
      }
    };
    // A label-recovered identity lives only in the resource labels, never in a
    // slot state file. Once the container and network are gone the next cycle
    // finds nothing to clean up and just replenishes the slot, leaking the
    // registration for good. Reconcile it while the resources still exist, so
    // a refusal or a rejected deletion leaves an anchor that keeps this slot
    // re-entering cleanup(). A state-anchored identity stays on the later
    // call site: deleting its registration before the container is stopped
    // would hit GitHub's "runner is busy" rejection for every watchdog kill.
    //
    // 日本語
    // ラベルから復元した識別子はリソースのラベルにだけ存在し、スロット状態ファイルには決して存在しない。
    // コンテナとネットワークが消えると、次のサイクルは片付けるものを見つけられずにスロットを補充するだけに
    // なり、登録が永久に漏れる。リソースがまだ存在するうちに突き合わせることで、拒否や削除の拒絶が
    // このスロットを cleanup() に入り直させ続ける拠り所を残す。状態ファイルに裏付けられた識別子は後の
    // 呼び出し箇所のままにする: コンテナを止める前に登録を削除すると、ウォッチドッグによる強制終了の
    // たびに GitHub の「runner is busy」拒否に当たってしまう。
    const resourceAnchoredIdentity =
      Boolean(state?.name) && !state.runnerName && !state.runnerId;
    if (resourceAnchoredIdentity) {
      for (const id of containers) await captureDiagnostics(id);
      try {
        await reconcileRegistration();
      } catch (error) {
        // No refusal keeps the CONTAINER. An online match backed by this
        // slot's OWN leftover container would otherwise never clear: the
        // retained container keeps heartbeating, so every cycle throws the
        // same gate. Remove the containers and keep the labelled network
        // as the retry anchor — the runner can now actually reach offline,
        // and the network keeps the next cycle in cleanup(). A permanent
        // identity refusal pins no compute either: the same error
        // resurfaces from the network anchor until a human reconciles, and
        // the registration is never deleted.
        // Persist nothing: a label-recovered identity has no valid state
        // shape (load() requires a runnerId unless uncertain), so the
        // labelled network alone anchors the retry for both refusal kinds.
        // Secure the anchor BEFORE removing the containers: a killed
        // `docker create` leaves a container-only pile, and if the anchor
        // creation failed after removal the slot would replenish and leak
        // the registration. With this order a failed creation still leaves
        // the containers to bring the next cycle back.
        //
        // 日本語
        // どの拒否でもコンテナは残さない。このスロット「自身」の残骸コンテナに裏付けられた online の一致は、
        // そうしないと永遠に解消しない: 保持されたコンテナがハートビートを送り続けるので、毎サイクル同じ
        // ゲートで例外になる。コンテナを削除し、ラベル付きネットワークを再試行の拠り所として残す ——
        // これでランナーは実際に offline に到達でき、ネットワークが次のサイクルを cleanup() に留める。
        // 恒久的な識別子の拒否でも計算資源を占有しない: 人が突き合わせるまで同じエラーがネットワークの
        // 拠り所から再浮上し、登録は決して削除されない。
        // 何も永続化しない: ラベル復元の識別子には有効な状態の形が無い（load() は uncertain でない限り
        // runnerId を要求する）ので、どちらの種類の拒否でもラベル付きネットワークだけが再試行の拠り所になる。
        // コンテナを削除する「前に」拠り所を確保する: 強制終了された `docker create` はコンテナだけの山を
        // 残すので、削除後に拠り所の作成が失敗するとスロットが補充されて登録が漏れる。この順序なら、
        // 作成に失敗してもコンテナが残り、次のサイクルを呼び戻せる。
        if (!networks.length) {
          await createNetwork(slot, state.name);
        }
        for (const id of containers) await removeContainer(id);
        if ((await listContainers(slot)).length)
          throw new Error('Container cleanup failed');
        throw error;
      }
    }
    for (const id of containers) {
      if (!resourceAnchoredIdentity) await captureDiagnostics(id);
      await removeContainer(id);
    }
    if ((await listContainers(slot)).length)
      throw new Error('Container cleanup failed');
    for (const id of networks) await run('docker', ['network', 'rm', id]);
    if ((await listNetworks(slot)).length)
      throw new Error('Network cleanup failed');
    if (orphanSweepBlocked)
      throw new Error(
        'Orphaned resources carry no unambiguous slot identity; manual reconciliation required',
      );
    if (state?.name && !resourceAnchoredIdentity) await reconcileRegistration();
    await rm(slotPath(slot), { force: true });
    log(`slot ${slot}: cleaned`);
  }

  // 【補足】1 スロットの 1 サイクル（ランナー 1 個の一生）。手順:
  //  1. 状態ファイルか残骸があれば cleanup()
  //  2. Docker のデータディレクトリの空き容量が minDiskBytes 以上か確認
  //  3. 新しい識別子を uncertain: true で先に保存してから JIT 設定を要求（応答を失っても後で突き合わせ可能に）
  //  4. 応答の runnerId を保存 → ネットワーク作成 → コンテナ作成（GH_TOKEN は渡さない）→ 起動
  //  5. 監視ループ: コンテナ終了 / TTL ごとのヘルスチェック / 停止要求時のドレインを 1 秒ごとに確認
  //  6. finally で必ず cleanup()
  // 戻り値 { earlyExit }: ランナーが異常終了した場合 true（呼び出し元が次の JIT 要求を 60 秒遅らせる）。
  async function cycle(slot) {
    let earlyExit = false;
    let state = await load(slot);
    if (
      state ||
      (await listContainers(slot)).length ||
      (await listNetworks(slot)).length
    )
      await cleanup(slot, state);
    if (stopping) return;
    const dockerRoot = (
      await run('docker', ['info', '--format', '{{.DockerRootDir}}'])
    ).trim();
    if (!isAbsolute(dockerRoot) || dockerRoot.includes('\n'))
      throw new Error('Invalid Docker Root Dir');
    const disk = await diskStats(dockerRoot);
    if (disk.bavail * disk.bsize < config.minDiskBytes)
      throw new Error(
        `Insufficient disk capacity on Docker Root Dir ${dockerRoot}`,
      );
    state = {
      name: `ecs-qwen-${config.poolId}-${slot}-${randomUUID()}`,
      runnerName: uniqueRunnerName(slot),
      createdAt: new Date().toISOString(),
      uncertain: true,
    };
    await save(slot, state);
    let result;
    try {
      result = parseJson(
        await gh(
          [
            '-X',
            'POST',
            `/repos/${config.repo}/actions/runners/generate-jitconfig`,
          ],
          {
            name: state.runnerName,
            runner_group_id: config.runnerGroupId,
            labels: config.labels,
            work_folder: '_work',
          },
        ),
      );
    } catch (error) {
      // A rejected JIT request ends the cycle, but cleanup can fail as well —
      // during a rate-limit storm that is the expected second failure. The
      // escaped error is what the retry loop reads its backoff ladder from, so
      // a cleanup failure must not downgrade a rate-limited request to the
      // ordinary ladder.
      //
      // 日本語
      // JIT 要求が拒否されたらサイクルは終わるが、片付けも失敗し得る —— レート制限の嵐の最中なら、
      // それは予想される 2 つ目の失敗である。外に出る例外は再試行ループがバックオフの段階を読み取る元
      // なので、片付けの失敗によって、レート制限された要求を通常の段階に格下げしてはならない。
      const rateLimited = error.status === 403 || error.status === 429;
      try {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) {
          // The request was definitively rejected, so it created no runner, but a
          // registration left by an earlier failed cleanup still owns this display
          // name and would reject every retry. Reconcile it instead of dropping
          // the only state that can still delete it.
          //
          // 日本語
          // 要求は明確に拒否されたのでランナーは作られていないが、以前の片付け失敗で残った登録がまだこの
          // 表示名を持っていて、以後の再試行をすべて拒否させる。それを削除できる唯一の状態を捨てずに、
          // 突き合わせる。
          // 【補足】4xx（408 タイムアウトを除く）は「確実に作られていない」ので uncertain: false で片付ける。
          // 5xx やネットワークエラーは作られたかもしれないので uncertain のまま片付ける。
          await cleanup(slot, { ...state, uncertain: false });
        } else {
          await cleanup(slot, state);
        }
      } catch (cleanupError) {
        if (!rateLimited) throw cleanupError;
        log(
          `slot ${slot}: cleanup after a rate-limited JIT failure also failed (${cleanupError.message}); keeping the rate-limit backoff`,
        );
      }
      throw error;
    }
    try {
      if (
        result?.runner?.name !== state.runnerName ||
        !Number.isSafeInteger(result.runner.id) ||
        result.runner.id < 1
      )
        throw new Error('Invalid JIT runner identity');
      state.runnerId = result.runner.id;
      state.uncertain = false;
      await save(slot, state);
      if (!result.encoded_jit_config)
        throw new Error('GitHub returned no JIT configuration');
      const networkId = await createNetwork(slot, state.name);
      if (!networkId) throw new Error('Docker returned no network ID');
      state.networkId = networkId;
      await save(slot, state);
      // 【補足】JIT 設定（1 回限りの登録情報）だけをコンテナに渡し、GitHub のトークンは確実に除く。
      const env = {
        ...process.env,
        RUNNER_JIT_CONFIG: result.encoded_jit_config,
      };
      delete env.GH_TOKEN;
      delete env.GITHUB_TOKEN;
      const id = (
        await run(
          'docker',
          [
            'create',
            '--init',
            '--network',
            networkId,
            '--label',
            `qwen.pool=${config.poolId}`,
            '--label',
            `qwen.slot=${slot}`,
            '--label',
            `qwen.instance=${state.name}`,
            '--cpus',
            String(config.cpus),
            '--memory',
            config.memory,
            '--pids-limit',
            String(config.pidsLimit),
            '--log-driver',
            'json-file',
            '--log-opt',
            'max-size=10m',
            '--log-opt',
            'max-file=3',
            '--env',
            'RUNNER_JIT_CONFIG',
            ...(config.proxy?.http ? ['--env', 'HTTP_PROXY'] : []),
            ...(config.proxy?.https ? ['--env', 'HTTPS_PROXY'] : []),
            ...(config.proxy?.noProxy ? ['--env', 'NO_PROXY'] : []),
            config.image,
          ],
          { env },
        )
      ).trim();
      state.containerId = id;
      await save(slot, state);
      if (!id) throw new Error('Docker returned no container ID');
      if (!stopping) {
        await run('docker', ['start', id]);
        log(
          `slot ${slot}: started runner ${state.runnerName}, id ${state.runnerId}, container ${id}`,
        );
        // 【補足】監視ループ用の変数。nextHealthCheck: 最初の確認は TTL 経過後、以後 5 分ごと。
        // idleSince: ドレイン中にアイドルを最初に観測した時刻。stoppedIdle / stoppedByExit: ループを抜けた理由。
        let nextHealthCheck = Date.now() + config.ttlSeconds * 1000;
        let nextDrainCheck = 0;
        let idleSince;
        let retireRefusalLogged;
        let stoppedIdle = false;
        let stoppedByExit = false;
        let exitCode;
        let waitWarningLogged = false;
        // `docker top` observes processes, not the assignment queue, so an
        // idle probe alone cannot prove GitHub will not hand this online
        // runner a job in the gap before the container is removed. Deleting
        // the registration is the server-side gate: only an accepted DELETE
        // proves the runner is no longer assignable, and only then may the
        // container stop. Busy (422) means a job may have just been
        // assigned; 403/429 mean the answer is unknown. So does 404: GitHub
        // hides resources the credential cannot see, so a revoked repo
        // access looks exactly like a registration that is gone, and the
        // registration may still be online taking jobs. Unconfirmed answers
        // keep the container draining and retry, and the deadline still
        // forces the shutdown. Cleanup keeps tolerating 404 after the
        // container is stopped — that is a retry of a resource already given
        // up, not this gate. Returns the refusal error, or undefined when
        // GitHub accepted the deletion.
        //
        // 日本語
        // `docker top` が観測するのはプロセスであって割り当てキューではないので、アイドル検査だけでは、
        // コンテナを削除するまでの隙間に GitHub がこの online のランナーにジョブを渡さないことを証明できない。
        // 登録の削除がサーバー側のゲートになる: 受理された DELETE だけがランナーがもう割り当て対象でない
        // ことを証明し、そのときだけコンテナを止めてよい。ビジー（422）はジョブが今まさに割り当てられた
        // かもしれないことを意味し、403/429 は答えが分からないことを意味する。404 も同様: GitHub は認証情報
        // から見えないリソースを隠すので、リポジトリへのアクセスが取り消された状態は登録が消えた状態と
        // まったく同じに見え、登録はまだ online でジョブを受けているかもしれない。確認できない応答では
        // コンテナのドレインを続けて再試行し、それでも期限が来れば停止を強制する。片付け処理はコンテナ
        // 停止後は引き続き 404 を許容する —— それは既に手放したリソースの再試行であって、このゲートではない。
        // 拒否のエラーを返す。GitHub が削除を受理したときは undefined を返す。
        const retireRegistration = async () => {
          try {
            await gh([
              '-X',
              'DELETE',
              `/repos/${config.repo}/actions/runners/${state.runnerId}`,
            ]);
            return undefined;
          } catch (error) {
            return error;
          }
        };
        // 【補足】`docker wait`（コンテナ終了までブロックし終了コードを出力する）を AbortController で
        // 中断可能にして実行する。失敗時は {} を返し、下のループで本当に終了したかを別途確認する。
        const controller = new AbortController();
        const watch = () =>
          run('docker', ['wait', id], {
            timeout: 0,
            signal: controller.signal,
          }).then(
            (output) => {
              const status = output.trim();
              return /^\d+$/.test(status) && Number(status) <= 255
                ? { code: Number(status) }
                : {};
            },
            () => ({}),
          );
        let watching = watch();
        try {
          // 【補足】Promise.race で「コンテナ終了」と「1 秒経過」のどちらか早い方を待つ。
          // 1 秒ごとに目覚めることで、ヘルスチェックや停止要求（stopAt / stopping）に反応できる。
          while (Date.now() < stopAt) {
            const result = await Promise.race([
              watching,
              wait(1000).then(() => null),
            ]);
            if (result) {
              if (result.code !== undefined) {
                exitCode = result.code;
                stoppedByExit = true;
                break;
              }
              // A failed wait client is not proof that the container exited.
              // （wait クライアントの失敗はコンテナが終了した証拠にならない。）
              try {
                const status = parseJson(
                  await run('docker', [
                    'inspect',
                    '--format',
                    '{{json .State}}',
                    id,
                  ]),
                );
                if (status.Status === 'exited' || status.Status === 'dead') {
                  exitCode = Number.isInteger(status.ExitCode)
                    ? status.ExitCode
                    : null;
                  stoppedByExit = true;
                  break;
                }
              } catch {
                try {
                  if (!(await listContainers(slot)).includes(id)) {
                    exitCode = null;
                    stoppedByExit = true;
                    break;
                  }
                } catch {
                  // Docker being unavailable is not proof of container exit.
                  // （Docker が使えないことはコンテナが終了した証拠にならない。）
                }
              }
              if (!waitWarningLogged) {
                log(
                  `WATCHDOG ALERT slot ${slot}: container exit unconfirmed; keeping it and retrying`,
                );
                waitWarningLogged = true;
              }
              await wait(1000);
              watching = watch();
            }
            // 【補足】定期ヘルスチェック: GitHub 上のランナーが同じ ID・名前で online か確認する。
            // 確認できなくてもコンテナは止めず、調査用に残して警告だけ出す。
            if (Date.now() >= nextHealthCheck) {
              nextHealthCheck = Date.now() + 300000;
              try {
                const runner = parseJson(
                  await gh([
                    `/repos/${config.repo}/actions/runners/${state.runnerId}`,
                  ]),
                );
                if (
                  runner.id !== state.runnerId ||
                  runner.name !== state.runnerName ||
                  runner.status !== 'online'
                )
                  throw new Error(
                    'runner identity or online status unconfirmed',
                  );
              } catch {
                log(
                  `WATCHDOG ALERT slot ${slot}: runner health unconfirmed; container retained for inspection`,
                );
              }
            }
            // 【補足】停止要求中のドレイン: アイドル（Runner.Worker 無し）を 2 回連続で観測したら、
            // まず GitHub の登録削除を試み、受理されたときだけループを抜けて停止する。
            if (
              stopping &&
              config.drainTimeoutSeconds > 0 &&
              Date.now() >= nextDrainCheck
            ) {
              nextDrainCheck = Date.now() + drainPollMs;
              if (await containerHasWorker(id)) idleSince = undefined;
              else if (idleSince === undefined) idleSince = Date.now();
              else if (Date.now() - idleSince >= drainPollMs) {
                const refusal = await retireRegistration();
                if (!refusal) {
                  stoppedIdle = true;
                  log(`slot ${slot}: idle; stopping the runner for shutdown`);
                  break;
                }
                // A refused retirement is not proof the slot is free: a job
                // could have been assigned after the probe. Start the idle
                // window over so the next decision needs a fresh two-poll
                // observation, and keep draining until the deadline.
                //
                // 日本語
                // 登録の削除が拒否されたことは、スロットが空いている証拠にならない: 検査の後にジョブが
                // 割り当てられたかもしれない。アイドルの時間窓を最初からやり直して、次の判断には新たに
                // 2 回のポーリングでの観測を必要とし、期限までドレインを続ける。
                idleSince = undefined;
                const refusalKey = refusal.status ?? 'unknown';
                if (refusalKey !== retireRefusalLogged) {
                  retireRefusalLogged = refusalKey;
                  log(
                    `slot ${slot}: runner registration not retired${
                      refusal.status ? ` (HTTP ${refusal.status})` : ''
                    }; keeping the container and draining`,
                  );
                }
                // Do not hammer the API at the poll cadence when GitHub is
                // already rate-limiting this credential; reuse the same
                // backoff ladder as the rest of the manager.
                // （GitHub が既にこの認証情報をレート制限しているときに、ポーリング間隔で API を叩き
                // 続けない。マネージャーの他の部分と同じバックオフの段階を使う。）
                if (refusal.status === 403 || refusal.status === 429)
                  nextDrainCheck = Date.now() + backoffDelay(1, true);
              }
            }
          }
        } finally {
          controller.abort();
        }
        if (
          stopping &&
          config.drainTimeoutSeconds > 0 &&
          !stoppedIdle &&
          !stoppedByExit
        )
          log(
            `slot ${slot}: drain window elapsed; stopping a runner with a job in flight`,
          );
        if (exitCode !== undefined && exitCode !== 0) {
          earlyExit = true;
          log(
            `slot ${slot}: runner exit status ${exitCode ?? 'unknown'}; next JIT request is delayed`,
          );
        }
      }
    } finally {
      await cleanup(slot, state);
    }
    return { earlyExit };
  }

  // 【補足】`flock -n` で stateDir/manager.lock の排他ロックを取り、同じホストで同じ状態ディレクトリを
  // 使うマネージャーが 2 つ動かないようにする。flock は cat を子プロセスとして動かし続け、その間ロックを保持する。
  // cat が書いた文字列を読み返せたらロック取得成功。ロック取得に失敗すると flock がすぐ終了するので reject。
  // 解放は start() の finally で cat の標準入力を閉じる（cat が終了してロックが外れる）ことで行う。
  async function acquireLock() {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    const child = spawn('flock', ['-n', lockPath, 'cat'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    await new Promise((resolveLock, reject) => {
      child.once('error', reject);
      child.once('exit', () =>
        reject(new Error('Could not acquire manager lock')),
      );
      child.stdout.once('data', resolveLock);
      child.stdin.on('error', () => {});
      child.stdin.write('locked\n');
    });
    return child;
  }

  // 【補足】マネージャーの開始。ロック取得後、設定のスロット範囲外のリソース（コンテナ・状態ファイル・
  // ネットワーク）が無いか確認し（スロット数を減らした場合などは手動対応）、全スロットのループを並行実行する。
  // 各スロットは stop() されるまで cycle() を繰り返し、失敗時はバックオフして再試行する。
  async function start() {
    const lock = await acquireLock();
    try {
      const slots = (
        await run('docker', [
          'ps',
          '-a',
          '--filter',
          `label=qwen.pool=${config.poolId}`,
          '--format',
          '{{.Label "qwen.slot"}}',
        ])
      )
        .trim()
        .split('\n')
        .filter(Boolean);
      const states = (await readdir(stateDir))
        .map((name) => name.match(/^slot-(\d+)\.json$/)?.[1])
        .filter(Boolean);
      const networkSlots = await Promise.all(
        (await listNetworks()).map(async (id) =>
          (
            await run('docker', [
              'network',
              'inspect',
              '--format',
              '{{index .Labels "qwen.slot"}}',
              id,
            ])
          ).trim(),
        ),
      );
      if (
        [...slots, ...states, ...networkSlots].some(
          (slot) =>
            !/^\d+$/.test(slot) ||
            Number(slot) < 1 ||
            Number(slot) > config.slots,
        )
      ) {
        throw new Error(
          'Pool contains resources outside configured slots; reconcile before starting',
        );
      }
      await Promise.all(
        Array.from({ length: config.slots }, async (_, i) => {
          const slot = i + 1;
          let failures = 0;
          let lastMessage;
          let consecutiveFailures = 0;
          let stalledSince;
          let stallAlerted = false;
          while (!stopping) {
            try {
              const result = await cycle(slot);
              failures = 0;
              lastMessage = undefined;
              consecutiveFailures = 0;
              stalledSince = undefined;
              stallAlerted = false;
              if (result?.earlyExit && !stopping) {
                log(`slot ${slot}: backing off 60 s before replenishing`);
                await interruptibleWait(60000);
              }
            } catch (error) {
              failures = error.message === lastMessage ? failures + 1 : 1;
              if (failures === 1) {
                stalledSince = Date.now();
                stallAlerted = false;
              }
              lastMessage = error.message;
              // Two counters, two jobs: `failures` counts consecutive
              // identical messages and anchors the stall clock, while
              // `consecutiveFailures` counts every consecutive failure and
              // sizes the backoff, so a slot whose error text keeps changing
              // still escalates instead of restarting from the base delay.
              //
              // 日本語
              // 2 つのカウンタ、2 つの役割: `failures` は同一メッセージの連続回数を数えて停滞時計の起点を
              // 決め、`consecutiveFailures` はあらゆる連続失敗を数えてバックオフの大きさを決める。これにより、
              // エラーメッセージが変わり続けるスロットでも基本の待ち時間からやり直さずに段階が上がっていく。
              consecutiveFailures += 1;
              const isRateLimited =
                error.status === 403 || error.status === 429;
              const delay = backoffDelay(consecutiveFailures, isRateLimited);
              if (!stallAlerted && Date.now() - stalledSince >= stallAlertMs) {
                stallAlerted = true;
                log(
                  `STALL ALERT slot ${slot}: no runner replenished for ${Math.round((Date.now() - stalledSince) / 1000)}s across ${failures} consecutive identical failures ` +
                    `(${error.message}); this slot serves no jobs until it is reconciled`,
                );
              } else
                log(
                  `slot ${slot}: ${error.message}; retrying in ${Math.round(delay / 1000)}s without replenishing`,
                );
              await interruptibleWait(delay);
            }
          }
        }),
      );
    } finally {
      lock.stdin.end();
    }
  }
  // 【補足】停止要求（SIGTERM / SIGINT で呼ばれる）。新しいランナーは作らず、実行中のジョブには
  // 「ドレイン時間 + 猶予時間」まで終了を待ち、それを過ぎたら監視ループを打ち切って片付ける。
  function stop() {
    stopping = true;
    const drainMs = (config.drainTimeoutSeconds ?? 0) * 1000;
    if (drainMs > 0)
      log(
        `draining up to ${Math.round((drainMs + config.shutdownGraceSeconds * 1000) / 1000)}s for in-flight jobs`,
      );
    stopAt = Math.min(
      stopAt,
      Date.now() + drainMs + config.shutdownGraceSeconds * 1000,
    );
  }
  return { start, stop, cycle, cleanup };
}

// 【補足】`node manager.mjs <設定 JSON パス>` として直接実行されたときのエントリー。
// GH_TOKEN 必須。realpathSync を使うのは、シンボリックリンク経由での起動でも正しく判定するため。
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (!process.env.GH_TOKEN?.trim()) throw new Error('GH_TOKEN is required');
    const config = JSON.parse(
      await readFile(resolve(process.argv[2] || ''), 'utf8'),
    );
    const manager = createManager(config);
    process.on('SIGTERM', manager.stop);
    process.on('SIGINT', manager.stop);
    await manager.start();
  } catch (error) {
    console.error(`manager: ${error.message}`);
    process.exitCode = 1;
  }
}
