// 【補足】このファイルの役割: チャネルの「ループ（channel loop）」= cron 式で定期的にエージェントへ
// プロンプトを送り、結果をチャットへ能動送信する予約ジョブ、を JSON ファイルに永続化するストア。
// - 生成: packages/cli/src/commands/channel/start.ts（`<qwen-home>/channels/cron.json`）と
//   packages/cli/src/commands/channel/daemon-worker.ts（デーモンのワークスペース別パス）。
// - 利用: ChannelLoopScheduler（期限が来たジョブの実行と状態更新）、loop 用 MCP ツール
//   （ChannelLoopTools.ts → CLI 側の createChannelLoopController で作成/一覧/取り消し）。
// - 書き込みはプロセス内で直列化（pendingUpdate の Promise チェーン）し、一時ファイル + rename で
//   アトミックに置き換える。別プロセスとの排他は行っていない。
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SessionTarget } from './types.js';

// 【補足】直近の実行結果（成功/失敗）。
export type ChannelLoopStatus = 'ok' | 'error';

// 【補足】ループ 1 件の永続化形式。主なフィールド:
//   - target: 結果を送るチャット（チャネル名・送信者・chatId・スレッド等）、cwd: 実行時の作業ディレクトリ
//   - cron: 5 フィールドの cron 式、prompt: エージェントに送る指示、recurring: false なら 1 回で無効化
//   - enabled: 有効フラグ（取り消し・連続失敗時の自動無効化で false）
//   - lastFiredAt/lastFinishedAt: 直近の開始/終了時刻（ISO 文字列）。次回実行時刻の基準になる
//   - runningSince: 実行中の印。プロセスが落ちると残るので、スケジューラ起動時に掃除される
//   - consecutiveFailures: 連続失敗数（成功で 0 に戻る）、runCount: 累計実行回数
export interface ChannelLoop {
  id: string;
  channelName: string;
  target: SessionTarget;
  cwd: string;
  cron: string;
  prompt: string;
  label?: string;
  recurring: boolean;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  lastFiredAt?: string;
  lastFinishedAt?: string;
  lastResultPreview?: string;
  lastStatus?: ChannelLoopStatus;
  lastError?: string;
  consecutiveFailures: number;
  runningSince?: string;
  runCount: number;
}

// 【補足】新規作成時の入力型。ChannelLoop からストアが自動で埋めるフィールド（id、状態系）を
// Omit で除いた型。Java のように DTO クラスを別に書かず、既存の型から派生させるのが TS の流儀。
export type ChannelLoopInput = Omit<
  ChannelLoop,
  | 'id'
  | 'enabled'
  | 'createdAt'
  | 'lastFiredAt'
  | 'lastFinishedAt'
  | 'lastResultPreview'
  | 'lastStatus'
  | 'lastError'
  | 'consecutiveFailures'
  | 'runningSince'
  | 'runCount'
>;

// 【補足】update() で部分更新できるフィールドの型。Pick で更新可能なキーだけを選び、Partial で
// すべて省略可能にする。値に undefined を入れると、スプレッドでの上書き後に JSON.stringify で
// そのキーが出力されなくなり、実質「削除」になる（runningSince の解除などに使う）。
export type ChannelLoopPatch = Partial<
  Pick<
    ChannelLoop,
    | 'enabled'
    | 'lastFiredAt'
    | 'lastFinishedAt'
    | 'lastResultPreview'
    | 'lastStatus'
    | 'lastError'
    | 'consecutiveFailures'
    | 'runningSince'
    | 'runCount'
  >
>;

// 【補足】now/idFactory はテストで時刻や ID を固定するための差し替え口（依存性注入）。
export interface ChannelLoopStoreOptions {
  filePath: string;
  now?: () => Date;
  idFactory?: () => string;
}

export class ChannelLoopStore {
  private readonly filePath: string;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  // 【補足】直前の更新処理の Promise。更新はここに then でつなぐことで 1 件ずつ順番に実行される
  // （非同期の read-modify-write が並行して互いの変更を上書きするのを防ぐ、簡易ミューテックス）。
  private pendingUpdate: Promise<void> = Promise.resolve();

  constructor(options: ChannelLoopStoreOptions) {
    this.filePath = options.filePath;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => crypto.randomUUID());
  }

  async list(): Promise<ChannelLoop[]> {
    return this.readJobs();
  }

  // 【補足】指定チャネル・指定チャット（同一 target）に属するループだけを返す。
  // packages/cli/src/commands/channel/loop-runtime.ts のコントローラー経由で ChannelBase から使われる。
  async listForTarget(
    channelName: string,
    target: SessionTarget,
  ): Promise<ChannelLoop[]> {
    const jobs = await this.readJobs();
    return jobs.filter(
      (job) =>
        job.channelName === channelName && sameTarget(job.target, target),
    );
  }

  // 【補足】ループを作成する。updateJobs のコールバック内で生成したジョブを外側の変数に取り出して返す。
  async create(input: ChannelLoopInput): Promise<ChannelLoop> {
    let job: ChannelLoop | undefined;
    await this.updateJobs((jobs) => {
      job = this.buildLoop(input, jobs);
      return [...jobs, job];
    });
    if (!job) throw new Error('Failed to create channel loop.');
    return job;
  }

  // 【補足】チャットごとの有効ループ数の上限付きで作成する。上限に達していれば何も書かずに undefined。
  // 数え上げと追加を同じ updateJobs 内で行うので、並行した作成要求でも上限を超えない（プロセス内に限る）。
  async createForTarget(
    input: ChannelLoopInput,
    maxEnabledLoops: number,
  ): Promise<ChannelLoop | undefined> {
    let created: ChannelLoop | undefined;
    await this.updateJobs((jobs) => {
      const enabledForTarget = jobs.filter(
        (job) =>
          job.enabled &&
          job.channelName === input.channelName &&
          sameTarget(job.target, input.target),
      ).length;
      if (enabledForTarget >= maxEnabledLoops) {
        return jobs;
      }
      const job = this.buildLoop(input, jobs);
      created = job;
      return [...jobs, job];
    });
    return created;
  }

  // 【補足】id のジョブに patch をマージする。見つかったかどうかを返す（見つからなくてもファイルは書き直す）。
  async update(id: string, patch: ChannelLoopPatch): Promise<boolean> {
    let found = false;
    await this.updateJobs((jobs) =>
      jobs.map((job) => {
        if (job.id !== id) return job;
        found = true;
        return { ...job, ...patch };
      }),
    );
    return found;
  }

  async disable(id: string): Promise<boolean> {
    return this.update(id, { enabled: false });
  }

  // 【補足】入力から新しい ChannelLoop を組み立てる。ID が既存と衝突したら `-1`, `-2` … を付けて一意にする
  // （UUID なので通常は衝突しないが、テスト用の固定 idFactory でも壊れないようにする）。
  private buildLoop(
    input: ChannelLoopInput,
    existingLoops: ChannelLoop[],
  ): ChannelLoop {
    const existingIds = new Set(existingLoops.map((loop) => loop.id));
    const baseId = this.idFactory();
    let id = baseId;
    let suffix = 1;
    while (existingIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    return {
      ...input,
      id,
      target: normalizeTarget(input.target),
      enabled: true,
      createdAt: this.now().toISOString(),
      consecutiveFailures: 0,
      runCount: 0,
    };
  }

  // 【補足】直列化された read-modify-write。
  //   1. 前の更新（pendingUpdate）の完了を待ってからファイルを読み、mutate で変換して書く
  //   2. pendingUpdate には「失敗を握りつぶした版」を入れ、1 回の失敗で後続の更新が全部止まらないようにする
  //   3. 呼び出し元には失敗を含む元の Promise（nextUpdate）を await させ、エラーを伝える
  private async updateJobs(
    mutate: (jobs: ChannelLoop[]) => ChannelLoop[],
  ): Promise<void> {
    const nextUpdate = this.pendingUpdate.then(async () => {
      const jobs = await this.readJobs();
      await this.writeJobs(mutate(jobs));
    });
    this.pendingUpdate = nextUpdate.catch(() => {});
    await nextUpdate;
  }

  // 【補足】ファイルを読み、検証済みのジョブ配列を返す。
  // - ファイルが無い（ENOENT）→ 空配列。その他の I/O エラーはそのまま投げる
  // - JSON 不正・配列でない → 修正/削除を促すエラー（黙って空にすると次の書き込みで全ジョブを失うため）
  // - 個々の要素が不正 → stderr に警告してその要素だけ捨てる
  private async readJobs(): Promise<ChannelLoop[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(
        `Malformed JSON in ${this.filePath}; fix or delete the file.`,
      );
    }

    if (!Array.isArray(parsed)) {
      throw new Error(
        `Expected a JSON array in ${this.filePath}; fix or delete the file.`,
      );
    }
    const jobs: ChannelLoop[] = [];
    for (const [index, value] of parsed.entries()) {
      if (!isChannelLoop(value)) {
        process.stderr.write(
          `Invalid channel loop at index ${index} in ${this.filePath}: ${JSON.stringify(value)}\n`,
        );
        continue;
      }
      jobs.push(normalizeJob(value));
    }
    return jobs;
  }

  // 【補足】ジョブ配列を書き込む。プロンプト等を含むためディレクトリ 0o700・ファイル 0o600 にする。
  // ランダム名の一時ファイルに書いてから rename（アトミック置換）し、失敗時は一時ファイルを消して例外を再送出する。
  // chmod の失敗は `.catch(() => {})` で無視する（権限を変えられないファイルシステムでも動かすため）。
  private async writeJobs(jobs: ChannelLoop[]): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700).catch(() => {});
    const tmpPath = `${this.filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmpPath, JSON.stringify(jobs, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.rename(tmpPath, this.filePath);
      await fs.chmod(this.filePath, 0o600).catch(() => {});
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}

// 【補足】2 つの送信先が同じチャット（同じスレッド・ルート）を指すか。isGroup は比較しない。
function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
  return (
    a.channelName === b.channelName &&
    a.senderId === b.senderId &&
    a.chatId === b.chatId &&
    a.threadId === b.threadId &&
    a.messageRoute === b.messageRoute
  );
}

// 【補足】isGroup を「undefined か厳密な boolean」に正規化する。
function normalizeTarget(target: SessionTarget): SessionTarget {
  return {
    ...target,
    isGroup: target.isGroup === undefined ? undefined : target.isGroup === true,
  };
}

// 【補足】JSON から読んだ値が SessionTarget の形をしているかの実行時チェック（型ガード）。
// TS の型はコンパイル時にしか存在しないため、ファイルなど外部由来のデータはこうして手で検証する。
function isSessionTarget(value: unknown): value is SessionTarget {
  if (typeof value !== 'object' || value === null) return false;
  const target = value as Record<string, unknown>;
  return (
    typeof target['channelName'] === 'string' &&
    typeof target['senderId'] === 'string' &&
    typeof target['chatId'] === 'string' &&
    (target['messageRoute'] === undefined ||
      typeof target['messageRoute'] === 'string') &&
    (target['threadId'] === undefined ||
      typeof target['threadId'] === 'string') &&
    (target['isGroup'] === undefined || typeof target['isGroup'] === 'boolean')
  );
}

// 【補足】ChannelLoop の実行時チェック。runCount は後から追加されたフィールドなので undefined も許し、
// normalizeJob() で 0 を補う（古いファイルとの互換性）。
function isChannelLoop(value: unknown): value is ChannelLoop {
  if (typeof value !== 'object' || value === null) return false;
  const job = value as Record<string, unknown>;
  return (
    typeof job['id'] === 'string' &&
    typeof job['channelName'] === 'string' &&
    isSessionTarget(job['target']) &&
    typeof job['cwd'] === 'string' &&
    typeof job['cron'] === 'string' &&
    typeof job['prompt'] === 'string' &&
    (job['label'] === undefined || typeof job['label'] === 'string') &&
    typeof job['recurring'] === 'boolean' &&
    typeof job['enabled'] === 'boolean' &&
    typeof job['createdBy'] === 'string' &&
    typeof job['createdAt'] === 'string' &&
    (job['lastFiredAt'] === undefined ||
      typeof job['lastFiredAt'] === 'string') &&
    (job['lastFinishedAt'] === undefined ||
      typeof job['lastFinishedAt'] === 'string') &&
    (job['lastResultPreview'] === undefined ||
      typeof job['lastResultPreview'] === 'string') &&
    (job['lastStatus'] === undefined ||
      job['lastStatus'] === 'ok' ||
      job['lastStatus'] === 'error') &&
    (job['lastError'] === undefined || typeof job['lastError'] === 'string') &&
    typeof job['consecutiveFailures'] === 'number' &&
    (job['runningSince'] === undefined ||
      typeof job['runningSince'] === 'string') &&
    (job['runCount'] === undefined || typeof job['runCount'] === 'number')
  );
}

function normalizeJob(job: ChannelLoop): ChannelLoop {
  return {
    ...job,
    target: normalizeTarget(job.target),
    runCount: job.runCount ?? 0,
  };
}
