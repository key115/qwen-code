/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { parse } from 'shell-quote';
import { Mutex } from 'async-mutex';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isShellResultDisplay } from '../utils/shell-result.js';
import { hasRootlessMarker } from '../utils/container-runtime.js';
import { resolveWorkspacePath } from '../utils/workspaceContext.js';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
  ToolResult,
  ToolResultDisplay,
} from '../tools/tools.js';
import type {
  ExecutionConfirmation,
  ExecutionEnvironment,
  ExecutionPreparation,
  ExecutionWorkerOptions,
  ExecutionWorkerReply,
  ExecutionWorkerRequest,
  PreparedExecution,
} from './execution-environment.js';
import { ExecutionCleanupError } from './execution-environment.js';

// 【補足】このファイルの役割: ツール（シェル・ファイル編集など）の実行を、ホストではなく
// Docker / Podman のコンテナ内で行う実行環境（ExecutionEnvironment の実装）。
// - packages/cli/src/config/agent-execution.ts の agentExecutionFactory() が動的 import して
//   ContainerExecutionEnvironment.create() を呼ぶ。インターフェース定義は execution-environment.ts。
// - コンテナ内では execution-worker.js（execution-worker-main.ts / execution-worker.ts）が動き、
//   ホスト側とは標準入出力上の「1 行 1 JSON」のプロトコル（JSON Lines）で通信する。
// - セキュリティ設計: 既定でネットワーク無効（--network none）、全 capability 削除、
//   no-new-privileges、.git を読み取り専用のダミー（git-mask）で覆う。パッケージインストール
//   （npm install 等）だけはネットワーク有効の使い捨てコンテナを別途起動して実行する。
// - 他の実装: local-execution-environment.ts（ホスト直接）、ssh-execution-environment.ts（SSH 先）。
const debugLogger = createDebugLogger('ContainerExecutionEnvironment');

// 【補足】コンテナ実行の設定値。runtime はユニオン型（'docker' | 'podman' のどちらかの文字列のみ許可。
// Java の enum に近いが実体はただの文字列）。bundleDirectory は CLI バンドル（execution-worker.js を含む）の
// 場所で、コンテナ内 /opt/qwen-executor に読み取り専用でマウントされる。trustedDirectories は
// ワークスペースと重なってはいけない信頼済み依存ディレクトリ。runtimeEnv は docker/podman コマンド自体に
// 渡す環境変数、environment はコンテナ内へ --env で渡す "KEY=VALUE" の一覧、containerHome はコンテナ内 HOME（tmpfs）。
export interface ContainerExecutionOptions {
  runtime: 'docker' | 'podman';
  image: string;
  bundleDirectory: string;
  trustedDirectories: readonly string[];
  runtimeEnv: NodeJS.ProcessEnv;
  environment: readonly string[];
  containerHome: string;
}

/** Only standalone package-manager installs receive network access. （単独のパッケージマネージャーによるインストールコマンドだけがネットワークアクセスを得る。） */
// 【補足】改行・$・バッククォート（コマンド置換や連結の手段）を含むコマンドは即 false。
// shell-quote の parse() で単語に分解し、全要素が素の文字列（演算子 && や ; などのオブジェクトを含まない）で、
// 先頭 2 語が npm install / npm ci / pnpm install / yarn install のいずれかのときだけ true。
// 「npm install && curl ...」のようにネットワークを悪用する連結コマンドを防ぐための厳格な判定。
export function isPackageInstallation(command: string): boolean {
  if (/[\n\r$`]/.test(command)) return false;
  try {
    const words = parse(command);
    if (!words.every((word) => typeof word === 'string')) return false;
    const [program, action] = words;
    return (
      (program === 'npm' && (action === 'install' || action === 'ci')) ||
      (program === 'pnpm' && action === 'install') ||
      (program === 'yarn' && action === 'install')
    );
  } catch {
    return false;
  }
}

// 【補足】docker/podman コマンドを 1 回実行し、標準出力を返すヘルパー。コールバック形式の execFile を
// Promise でラップしている（Java の CompletableFuture を手動で complete するのに近い）。
// cwd を一時ディレクトリにしているのは、ワークスペース内の設定ファイル等の影響を受けないようにするため【推測】。
// create 失敗時（中断以外）は、イメージ確認と pull を促すメッセージを付け足す。
function runtimeCommand(
  options: ContainerExecutionOptions,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolveResult, reject) => {
    execFile(
      options.runtime,
      args,
      {
        env: options.runtimeEnv,
        cwd: tmpdir(),
        // Creating a cold image can pull it first; the caller controls cancellation.
        // 未取得のイメージから作成する場合は先に pull が走ることがあるため（タイムアウトなし）、
        // 中断は呼び出し側の AbortSignal で制御する。
        timeout: args[0] === 'create' ? 0 : 30_000,
        signal,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              `${options.runtime} ${args[0]} failed: ${stderr || error.message}` +
                (args[0] === 'create' && !signal?.aborted
                  ? ` Check image ${options.image}; try ${options.runtime} pull ${options.image}.`
                  : ''),
            ),
          );
        else resolveResult(stdout);
      },
    );
  });
}

// 【補足】ワーカー用コンテナを作る `docker/podman create` の引数一覧を組み立てる（テストからも直接検証される）。
// 主な内容:
//   - --init: PID 1 にシグナル転送・ゾンビ回収用の init を置く
//   - --cap-drop ALL / no-new-privileges: 権限昇格を防ぐ
//   - ワークスペースをホストと同じパスでマウント（パス表記をホストと一致させるため）
//   - CLI バンドルを /opt/qwen-executor に読み取り専用マウント
//   - HOME は tmpfs（コンテナ破棄で消える）
//   - .git を git-mask（空ディレクトリ／空ファイル）で読み取り専用に上書きし、コンテナから git 内部を見せない
//   - network=false なら --network none
//   - rootful ランタイムではホストの uid:gid で実行し、作成ファイルの所有者をホストユーザーに揃える
//     （rootless ではユーザー名前空間のマッピングがあるため指定しない）
//   - エントリーポイントは node で execution-worker.js を起動し、worker 設定を JSON 引数で渡す
export function workerContainerArguments(
  options: ContainerExecutionOptions,
  worker: ExecutionWorkerOptions,
  name: string,
  rootless: boolean,
  gitMask: string,
  network = false,
): string[] {
  const args = [
    'create',
    '--init',
    '--interactive',
    '--name',
    name,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--volume',
    `${worker.workspace}:${worker.workspace}`,
    '--volume',
    `${options.bundleDirectory}:/opt/qwen-executor:ro`,
    '--workdir',
    worker.workspace,
    '--tmpfs',
    `${options.containerHome}:rw,mode=1777`,
  ];
  if (worker.outputDirectory)
    args.push(
      '--volume',
      `${worker.outputDirectory}:${worker.outputDirectory}`,
    );
  args.push('--volume', `${gitMask}:${join(worker.workspace, '.git')}:ro`);
  if (!network) args.push('--network', 'none');
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!rootless && uid !== undefined && gid !== undefined)
    args.push('--user', `${uid}:${gid}`);
  for (const value of options.environment) args.push('--env', value);
  args.push(
    '--entrypoint',
    'node',
    options.image,
    '/opt/qwen-executor/execution-worker.js',
    JSON.stringify(worker),
  );
  return args;
}

// 【補足】ワークスペース直下の .git エントリーを lstat（シンボリックリンクを辿らない stat）で調べる。
// 存在しなければ undefined。シンボリックリンクや特殊ファイルはマスク用マウントが安全にできないので例外にする。
async function readGitEntry(workspace: string) {
  const entry = await lstat(join(workspace, '.git')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    },
  );
  if (entry?.isSymbolicLink())
    throw new Error('A symlinked .git entry cannot be safely mounted.');
  if (entry && !entry.isDirectory() && !entry.isFile())
    throw new Error('The .git entry must be a regular file or directory.');
  return entry;
}

// 【補足】.git が存在しないワークスペースでは、git-mask をマウントする先として空の .git ディレクトリを
// 一時的に作る必要がある。同じプロセス内で複数の環境（兄弟エージェント等）が同じワークスペースを共有し得るため、
// パスごとに参照カウント（users）と作成時の dev/ino（同一性確認用）を記録し、Mutex（async-mutex）で
// 非同期処理の排他制御をしている。Node.js はシングルスレッドだが await を挟むと処理が交互に進むため、
// 「確認してから作成」の間に割り込まれないよう排他が必要。
const gitMountPointMutex = new Mutex();
const gitMountPoints = new Map<
  string,
  { users: number; dev: number; ino: number }
>();

// 【補足】.git マウントポイントを取得する。戻り値:
//   - directory: マスクをディレクトリにすべきか（.git が無いかディレクトリなら true、ファイル（worktree 等）なら false）
//   - release: 自分で作った（または共有している）マウントポイントを解放する関数。既存の .git を使う場合は undefined。
// 既存エントリーが記録時と別物（dev/ino 不一致）に変わっていたら、安全のため例外にする。
async function acquireGitMountPoint(workspace: string) {
  return gitMountPointMutex.runExclusive(async () => {
    const path = join(workspace, '.git');
    const entry = await readGitEntry(workspace);
    let point = gitMountPoints.get(path);
    if (point) {
      if (!entry || entry.dev !== point.dev || entry.ino !== point.ino) {
        throw new Error(
          'The shared .git mount point changed while still in use.',
        );
      }
    } else if (!entry) {
      await mkdir(path);
      const created = await lstat(path);
      if (!created.isDirectory()) {
        throw new Error('The .git mount point changed during creation.');
      }
      point = { users: 0, dev: created.dev, ino: created.ino };
      gitMountPoints.set(path, point);
    }
    const directory = !entry || entry.isDirectory();
    if (!point) return { directory, release: undefined };

    // Siblings may share a workspace; only the last owner removes its target.
    // 兄弟（同時に動く別の環境）がワークスペースを共有し得るため、最後の所有者だけが対象を削除する。
    // 【補足】release は二重呼び出しされても released フラグで 1 回分しかカウントを減らさない。
    // 削除前に dev/ino が作成時と同じ空ディレクトリであることを確かめ、ユーザーが作った本物の .git を消さないようにする。
    const owned = point;
    owned.users++;
    let released = false;
    return {
      directory,
      release: () =>
        gitMountPointMutex.runExclusive(async () => {
          if (released) return;
          if (owned.users === 1) {
            const current = await lstat(path).catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
                return undefined;
              },
            );
            if (
              current?.isDirectory() &&
              current.dev === owned.dev &&
              current.ino === owned.ino
            ) {
              await rmdir(path).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY')
                  throw error;
              });
            }
            gitMountPoints.delete(path);
          }
          owned.users--;
          released = true;
        }),
    };
  });
}

// 【補足】.git の種類（ディレクトリ／ファイル）と git-mask の種類が一致しているか確認する。
// 一致しないとバインドマウントが失敗するか意図しない状態になるため、コンテナ作成の前後で呼ばれる。
async function validateGitMask(workspace: string, gitMask: string) {
  const entry = await readGitEntry(workspace);
  if (
    (!entry || entry.isDirectory()) !== (await lstat(gitMask)).isDirectory()
  ) {
    throw new Error(
      'The workspace .git entry changed type; restart the container agent.',
    );
  }
}

// 【補足】ワーカーへ送信済みで応答待ちのリクエスト。Promise の resolve/reject を保持しておき、
// 応答行が届いたら id で引いて完了させる（リクエスト ID による非同期 RPC の対応付け）。
// update はシェル出力のストリーミング表示など、途中経過を受け取るコールバック。
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  update?: (output: ToolResultDisplay) => void;
}

// 【補足】1 つのコンテナ（＝1 つの execution-worker プロセス）を管理するクラス。
// ライフサイクル: start()（create → start --attach で起動し stdin/stdout をパイプ接続）→
// request() を何度でも → dispose()（強制停止して rm -f）。
// 通信プロトコル: ホスト→コンテナは {id, request} または {cancel: id} を 1 行 JSON で stdin に書く。
// コンテナ→ホストは {id, update} / {id, result} / {id, error} を 1 行 JSON で stdout に返す。
// プロセス異常終了時は fail() で全待機中リクエストを失敗させ、以降のリクエストも即座に失敗させる
// （再送はしない＝「操作を勝手に再実行しない」方針）。
class ContainerWorker {
  private process?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingRequest>();
  private failure?: Error;
  private disposal?: Promise<void>;
  private starting?: Promise<void>;
  private stderr = '';
  readonly name = `qwen-agent-${randomUUID()}`;

  constructor(private readonly options: ContainerExecutionOptions) {}

  start(
    worker: ExecutionWorkerOptions,
    rootless: boolean,
    gitMask: string,
    network: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    this.starting = this.startInternal(
      worker,
      rootless,
      gitMask,
      network,
      signal,
    );
    return this.starting;
  }

  // 【補足】起動手順:
  //   1. 中断確認・git-mask の整合性確認・破棄済みでないことの確認
  //   2. `create` でコンテナを作成（イメージ pull が走る場合あり）
  //   3. 再度確認したうえで `start --attach --interactive` を子プロセスとして起動
  //   4. stderr は末尾 8KB だけ保持（終了時のエラーメッセージ用）、stdout は readline で行単位に読む
  //   5. 最初のリクエスト invalidateReadCache を 30 秒タイムアウト付きで送り、ワーカーが応答可能なことを確認
  // AbortSignal.any() は複数のシグナルのどれかが中断されたら中断になる合成シグナルを作る。
  private async startInternal(
    worker: ExecutionWorkerOptions,
    rootless: boolean,
    gitMask: string,
    network: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await validateGitMask(worker.workspace, gitMask);
    signal.throwIfAborted();
    if (this.disposal)
      throw new Error('Container executor was disposed during startup.');
    debugLogger.debug(
      `Creating ${this.options.runtime} container ${this.name} with image ${this.options.image} (may pull the image; cancellation is available).`,
    );
    await runtimeCommand(
      this.options,
      workerContainerArguments(
        this.options,
        worker,
        this.name,
        rootless,
        gitMask,
        network,
      ),
      signal,
    );
    await validateGitMask(worker.workspace, gitMask);
    signal.throwIfAborted();
    if (this.disposal)
      throw new Error('Container executor was disposed during startup.');
    const child = spawn(
      this.options.runtime,
      ['start', '--attach', '--interactive', this.name],
      {
        env: this.options.runtimeEnv,
        cwd: tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    this.process = child;
    child.stderr.on('data', (data: Buffer) => {
      this.stderr = (this.stderr + data.toString()).slice(-8192);
    });
    child.on('error', (error) => this.fail(error));
    child.on('close', () =>
      this.fail(new Error(`Container executor exited. ${this.stderr}`)),
    );
    child.stdin.on('error', (error) => this.fail(error));
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      try {
        const reply = JSON.parse(line) as ExecutionWorkerReply;
        const pending = this.pending.get(reply.id);
        if (!pending) return;
        if ('update' in reply) {
          pending.update?.(reply.update);
          return;
        }
        this.pending.delete(reply.id);
        if ('error' in reply) pending.reject(new Error(reply.error));
        else pending.resolve(reply.result);
      } catch {
        this.fail(
          new Error(
            'Container executor returned an invalid protocol response.',
          ),
        );
      }
    });
    await this.request(
      { method: 'invalidateReadCache' },
      AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    );
  }

  // 【補足】ワーカーへリクエストを 1 件送り、応答を Promise で返す（ジェネリクス <T> で結果型を呼び出し側が指定）。
  // 中断（abort）されたら待機リストから外し、ワーカーへ {cancel: id} を送って reject する。
  // execute の中断時は「書き込みが完了している可能性があるので自動で再試行するな」とモデルへ伝える文言にしている。
  // 正常完了時は abort リスナーを外してリークを防ぐ。
  request<T>(
    request: ExecutionWorkerRequest,
    signal: AbortSignal,
    update?: (output: ToolResultDisplay) => void,
  ): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.disposal || !this.process)
      return Promise.reject(new Error('Container executor is closed.'));
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise<T>((resolveResult, reject) => {
      const aborted = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.process?.stdin.write(`${JSON.stringify({ cancel: id })}\n`);
        pending.reject(
          new Error(
            request.method === 'execute'
              ? 'Container execution cancelled; an interrupted write may have completed. Do not automatically retry. No operation was replayed.'
              : `Container ${request.method} cancelled. No operation was replayed.`,
          ),
        );
      };
      this.pending.set(id, {
        resolve: (value) => {
          signal.removeEventListener('abort', aborted);
          resolveResult(value as T);
        },
        reject: (error) => {
          signal.removeEventListener('abort', aborted);
          reject(error);
        },
        update,
      });
      signal.addEventListener('abort', aborted, { once: true });
      this.process!.stdin.write(`${JSON.stringify({ id, request })}\n`);
    });
  }

  private fail(error: Error): void {
    this.failure ??= new Error(
      `${error.message} Execution outcome may be unknown; no operation was replayed.`,
    );
    for (const pending of this.pending.values()) pending.reject(this.failure);
    this.pending.clear();
  }

  // 【補足】破棄処理。`??=` で一度だけ remove() を開始し、同じ Promise を共有する（多重呼び出しに冪等）。
  // 失敗した場合は disposal を undefined に戻し、後で再試行できるようにする。
  dispose(): Promise<void> {
    this.fail(new Error('Container executor disposed.'));
    this.disposal ??= this.remove().catch((error: unknown) => {
      this.disposal = undefined;
      throw error;
    });
    return this.disposal;
  }

  // 【補足】起動処理の完了（成否問わず）を待ってから子プロセスを SIGKILL し、`rm -f` でコンテナを削除する。
  // 「コンテナが存在しない」エラーは成功扱い。それ以外は ExecutionCleanupError とし、コンテナが残っている
  // 可能性があるためワークスペースを保持するよう促す。
  private async remove(): Promise<void> {
    await this.starting?.catch(() => undefined);
    this.process?.kill('SIGKILL');
    try {
      await runtimeCommand(this.options, ['rm', '-f', this.name]);
    } catch (error) {
      if (
        !/No such container|no container with (?:name or )?ID/i.test(
          String(error),
        )
      ) {
        throw new ExecutionCleanupError(
          `Could not remove container ${this.name}; preserve its workspace until cleanup succeeds: ${String(error)}`,
        );
      }
    }
  }
}

// 【補足】ExecutionEnvironment インターフェースのコンテナ実装。
// - primary: ネットワーク無効の常駐ワーカー。通常のツール実行はすべてここで行う。
// - パッケージインストール時だけ、ネットワーク有効の使い捨てワーカーを追加で起動し、実行後に破棄する。
// - invocations: ツール呼び出し ID → 担当ワーカーの対応表。prepare → permission/confirmation/confirm →
//   execute → release という 1 回のツール呼び出しの全段階を同じワーカーへ送るために使う。
// - コンストラクタは private で、生成は非同期の static create() 経由に限定している（ファクトリメソッドパターン）。
//   なお `private readonly options: ...` のようにコンストラクタ引数に修飾子を付けると、
//   TypeScript ではフィールド宣言と代入を同時に行える（パラメータプロパティ）。
export class ContainerExecutionEnvironment implements ExecutionEnvironment {
  get outputDirectory(): string {
    return join(this.temporaryDirectory, 'output');
  }
  private readonly workers = new Set<ContainerWorker>();
  private readonly invocations = new Map<string, ContainerWorker>();
  private disposal?: Promise<void>;
  private releaseGitMountPoint?: () => Promise<void>;
  private closed = false;
  private constructor(
    private readonly options: ContainerExecutionOptions,
    private readonly workerOptions: ExecutionWorkerOptions,
    private readonly rootless: boolean,
    private readonly temporaryDirectory: string,
    private readonly gitMask: string,
    private readonly primary: ContainerWorker,
  ) {
    this.workers.add(primary);
  }

  // 【補足】コンテナ実行環境を生成する。手順:
  //   1. ワークスペース・バンドル・一時ディレクトリの実パスを解決。Windows や ':' を含むパスは
  //      ボリューム指定（-v a:b）と衝突するため拒否。
  //   2. ワークスペースがホームディレクトリ・Qwen の認証情報／ランタイムディレクトリ・一時ディレクトリを
  //      内包していないこと、CLI バンドルや信頼済み依存ディレクトリと重ならないことを検証
  //      （コンテナにマウントすると秘密情報や CLI 本体を改ざん可能になるのを防ぐセキュリティチェック）。
  //   3. `info` でランタイムの状態と rootless かどうかを確認。
  //   4. Config からワーカー設定（出力切り詰め・ファイルフィルタ・シェルタイムアウト等）を作成。
  //   5. 一時ディレクトリ・出力ディレクトリ・git-mask を用意し、primary ワーカーを起動。
  //   6. 途中で失敗したら dispose() で後始末し、後始末も失敗したら retryCleanup 付きの ExecutionCleanupError を投げる。
  static async create(
    config: Config,
    options: ContainerExecutionOptions,
    signal: AbortSignal,
  ): Promise<ContainerExecutionEnvironment> {
    signal.throwIfAborted();
    const workspace = await realpath(config.getWorkingDir());
    const bundleDirectory = await realpath(options.bundleDirectory);
    const temporaryRoot = await realpath(tmpdir());
    if (
      process.platform === 'win32' ||
      workspace.includes(':') ||
      bundleDirectory.includes(':') ||
      temporaryRoot.includes(':')
    ) {
      throw new Error(
        'Container execution requires Unix paths without volume separators.',
      );
    }
    for (const protectedDirectory of [
      homedir(),
      Storage.getGlobalQwenDir(),
      Storage.getRuntimeBaseDir(),
      temporaryRoot,
    ]) {
      const canonical = resolveWorkspacePath(protectedDirectory);
      const fromWorkspace = relative(workspace, canonical);
      if (
        fromWorkspace === '' ||
        (!fromWorkspace.startsWith(`..${sep}`) &&
          fromWorkspace !== '..' &&
          !isAbsolute(fromWorkspace))
      ) {
        throw new Error(
          'Container workspace must not contain the host home, Qwen credentials or runtime directory, or the temporary directory.',
        );
      }
    }
    for (const directory of [bundleDirectory, ...options.trustedDirectories]) {
      const overlap = [
        relative(workspace, directory),
        relative(directory, workspace),
      ].some(
        (path) =>
          path === '' ||
          (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path)),
      );
      if (overlap) {
        throw new Error(
          'Container workspace must not overlap the trusted CLI bundle or dependency directories. Run an independent CLI installation outside the workspace.',
        );
      }
    }
    await access(join(bundleDirectory, 'execution-worker.js'));
    const resolvedOptions = { ...options, bundleDirectory };
    const info = await runtimeCommand(
      resolvedOptions,
      ['info', '--format', '{{json .}}'],
      signal,
    );
    const serverErrors = (
      JSON.parse(info) as { ServerErrors?: string[] | null }
    ).ServerErrors;
    if (serverErrors?.length) {
      throw new Error(
        `${options.runtime} info failed: ${serverErrors.join('; ')}`,
      );
    }
    const rootless = hasRootlessMarker(info);
    const lines = config.getTruncateToolOutputLines();
    const threshold = config.getTruncateToolOutputThreshold();
    const workerOptions: ExecutionWorkerOptions = {
      workspace,
      sessionId: `executor-${randomUUID()}`,
      // Zero disables truncation; Infinity would become null on the wire.
      // 0 は切り詰め無効を意味する。Infinity は JSON で送ると null になってしまうため 0 に置き換える。
      truncateToolOutputLines: Number.isFinite(lines) ? lines : 0,
      truncateToolOutputThreshold:
        config.isTruncateToolOutputThresholdExplicit()
          ? Number.isFinite(threshold)
            ? threshold
            : 0
          : undefined,
      fileReadCacheDisabled: config.getFileReadCacheDisabled(),
      fileFiltering: config.getFileFilteringOptions(),
      defaultFileEncoding: config.getDefaultFileEncoding(),
      shellDefaultTimeoutMs: config.getShellDefaultTimeoutMs(),
      shellHeartbeatIntervalMs: config.getShellHeartbeatIntervalMs(),
      maxBufferedOutputBytes:
        config.getShellExecutionConfig().maxBufferedOutputBytes,
    };
    await readGitEntry(workspace);
    const temporaryDirectory = await mkdtemp(
      join(temporaryRoot, 'qwen-agent-executor-'),
    );
    const gitMask = join(temporaryDirectory, 'git-mask');
    const primary = new ContainerWorker(resolvedOptions);
    const environment = new ContainerExecutionEnvironment(
      resolvedOptions,
      workerOptions,
      rootless,
      temporaryDirectory,
      gitMask,
      primary,
    );
    try {
      await mkdir(environment.outputDirectory);
      workerOptions.outputDirectory = environment.outputDirectory;
      const gitMountPoint = await acquireGitMountPoint(workspace);
      environment.releaseGitMountPoint = gitMountPoint.release;
      if (gitMountPoint.directory) await mkdir(gitMask);
      else await writeFile(gitMask, '');
      await primary.start(workerOptions, rootless, gitMask, false, signal);
      return environment;
    } catch (error) {
      await environment.dispose().catch((cleanupError: unknown) => {
        throw new ExecutionCleanupError(
          `${String(error)}; cleanup failed: ${String(cleanupError)}`,
          { cause: error, retryCleanup: () => environment.dispose() },
        );
      });
      throw error;
    }
  }

  // 【補足】ツール呼び出しの準備段階。シェルツールでコマンドがパッケージインストールと判定された場合だけ、
  // ネットワーク有効の専用ワーカーを起動して担当させる（バックグラウンド実行は不可）。
  // それ以外は primary ワーカー。担当ワーカーを invocations に登録してから prepare を送り、
  // 失敗したら release で後始末する。
  async prepare(
    request: ExecutionPreparation,
    signal: AbortSignal,
  ): Promise<PreparedExecution> {
    if (this.closed) throw new Error('Container executor is closed.');
    let worker = this.primary;
    if (
      request.toolName === ToolNames.SHELL &&
      typeof request.params['command'] === 'string' &&
      isPackageInstallation(request.params['command'])
    ) {
      if (request.params['is_background'])
        throw new Error(
          'Network-enabled package installations must run in the foreground.',
        );
      worker = new ContainerWorker(this.options);
      this.workers.add(worker);
      try {
        await worker.start(
          this.workerOptions,
          this.rootless,
          this.gitMask,
          true,
          signal,
        );
      } catch (error) {
        await worker.dispose().catch((cleanupError: unknown) => {
          throw new ExecutionCleanupError(
            `${String(error)}; cleanup failed: ${String(cleanupError)}`,
            { cause: error },
          );
        });
        this.workers.delete(worker);
        throw error;
      }
    }
    this.invocations.set(request.id, worker);
    try {
      return await worker.request({ method: 'prepare', request }, signal);
    } catch (error) {
      await this.release(request.id, AbortSignal.timeout(30_000)).catch(
        (cleanupError: unknown) => {
          throw new ExecutionCleanupError(
            `${String(error)}; cleanup failed: ${String(cleanupError)}`,
            { cause: error },
          );
        },
      );
      throw error;
    }
  }

  private invocation(id: string): ContainerWorker {
    const worker = this.invocations.get(id);
    if (!worker) throw new Error('Unknown container invocation.');
    return worker;
  }
  permission(id: string, signal: AbortSignal): Promise<PermissionDecision> {
    return this.invocation(id).request(
      { method: 'permission', invocationId: id },
      signal,
    );
  }
  confirmation(
    id: string,
    signal: AbortSignal,
  ): Promise<ExecutionConfirmation> {
    return this.invocation(id).request(
      { method: 'confirmation', invocationId: id },
      signal,
    );
  }
  confirm(
    id: string,
    outcome: ToolConfirmationOutcome,
    payload: ToolConfirmationPayload | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    return this.invocation(id).request(
      { method: 'confirm', invocationId: id, outcome, payload },
      signal,
    );
  }
  // 【補足】ツールを実行する。実行失敗時は release して例外を再送出。
  // 専用ワーカー（パッケージインストール用）だった場合は実行後に破棄し、破棄に失敗したら
  // ツール結果自体は有効である旨と「自動で再試行するな」という注記を llmContent / returnDisplay / error に追記する
  // （outputBudgetApplied を削除するのは、注記追加で出力予算の計算が変わるため【推測】）。
  async execute(
    id: string,
    signal: AbortSignal,
    update?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    const worker = this.invocation(id);
    let result: ToolResult;
    try {
      result = await worker.request<ToolResult>(
        { method: 'execute', invocationId: id },
        signal,
        update,
      );
    } catch (error) {
      await this.release(id, AbortSignal.timeout(30_000)).catch(
        () => undefined,
      );
      throw error;
    }
    this.invocations.delete(id);
    if (worker !== this.primary) {
      try {
        await worker.dispose();
        this.workers.delete(worker);
      } catch (error) {
        const notice = `\n\n[Container cleanup failed after tool execution: ${String(error)}. The tool result above is still valid; do not automatically retry the command.]`;
        delete result.outputBudgetApplied;
        result.llmContent =
          typeof result.llmContent === 'string'
            ? result.llmContent + notice
            : [
                ...(Array.isArray(result.llmContent)
                  ? result.llmContent
                  : [result.llmContent]),
                { text: notice },
              ];
        if (typeof result.returnDisplay === 'string') {
          result.returnDisplay += notice;
        } else if (isShellResultDisplay(result.returnDisplay)) {
          result.returnDisplay = {
            ...result.returnDisplay,
            text: result.returnDisplay.text + notice,
            notices: [...result.returnDisplay.notices, notice.trim()],
          };
        }
        if (result.error) result.error.message += notice;
      }
    }
    return result;
  }

  modificationContent(
    toolName: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ current: string; proposed: string }> {
    return this.primary.request(
      { method: 'modificationContent', toolName, params },
      signal,
    );
  }
  async release(id: string, signal: AbortSignal): Promise<void> {
    const worker = this.invocations.get(id);
    if (!worker) return;
    this.invocations.delete(id);
    if (worker !== this.primary) {
      await worker.dispose();
      this.workers.delete(worker);
    } else
      await worker.request({ method: 'release', invocationId: id }, signal);
  }
  async invalidateReadCache(paths?: readonly string[]): Promise<void> {
    await this.primary.request(
      { method: 'invalidateReadCache', paths },
      AbortSignal.timeout(30_000),
    );
  }
  // 【補足】環境全体の破棄。全ワーカーを並列に破棄（Promise.allSettled で全件の成否を待つ）し、
  // すべて成功した場合だけ .git マウントポイントを解放して一時ディレクトリを削除する。
  // 500ms 経っても終わらなければ「後始末がまだ保留中」と警告を出す（unref() でこのタイマーがプロセス終了を妨げないようにしている）。
  // 失敗時は disposal をリセットし、再度 dispose() で再試行できるようにする。
  dispose(): Promise<void> {
    this.closed = true;
    this.disposal ??= (async () => {
      const resources = `${[...this.workers].map((worker) => worker.name).join(', ')} (${this.options.runtime}); temporary directory ${this.temporaryDirectory}`;
      const notice = setTimeout(() => {
        // eslint-disable-next-line no-console -- report owned resources before bounded CLI exit abandons cleanup
        console.warn(
          `Container cleanup is still pending: ${resources}. Keep the workspace and verify these containers have stopped before manual removal.`,
        );
      }, 500);
      notice.unref?.();
      try {
        const results = await Promise.allSettled(
          [...this.workers].map((worker) => worker.dispose()),
        );
        const failure = results.find((result) => result.status === 'rejected');
        // A failed removal may leave a worker using these mounts. Retain the
        // lease and temporary files until a later dispose removes that worker.
        // 削除に失敗したワーカーがまだこれらのマウントを使っている可能性がある。後の dispose が
        // そのワーカーを削除できるまで、マウントポイントの確保（lease）と一時ファイルを保持し続ける。
        if (failure?.status === 'rejected') throw failure.reason;
        this.invocations.clear();
        this.workers.clear();
        await this.releaseGitMountPoint?.();
        await rm(this.temporaryDirectory, { recursive: true, force: true });
      } catch (error) {
        // eslint-disable-next-line no-console -- report the exact retained resources on startup and shutdown failure
        console.warn(
          `Container cleanup failed: ${resources}: ${String(error)}`,
        );
        throw error;
      } finally {
        clearTimeout(notice);
      }
    })().catch((error: unknown) => {
      this.disposal = undefined;
      throw error;
    });
    return this.disposal;
  }
}
